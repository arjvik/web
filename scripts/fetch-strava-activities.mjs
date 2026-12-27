import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dayMs = 24 * 60 * 60 * 1000;

export async function fetchStravaActivities({
  accessToken, outputPath = "activities.json", photoCachePath, photoCacheSeedUrl,
}) {
  const athlete = await fetchAthlete(accessToken);
  const activities = await fetchActivities(accessToken);
  const profileUrl = `https://www.strava.com/athletes/${athlete.id}`;
  const cache = await readPhotoCache(photoCachePath, photoCacheSeedUrl, profileUrl);
  const { enriched, nextCache } = await enrichActivitiesWithPhotos(accessToken, activities, cache);
  const payload = {
    asOf: isoDate(new Date()),
    profileUrl,
    activities: enriched.map(normalizeActivity),
  };

  await mkdir(path.dirname(path.resolve(outputPath)), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(payload, null, 2)}\n`);

  if (photoCachePath) {
    await mkdir(path.dirname(path.resolve(photoCachePath)), { recursive: true });
    await writeFile(photoCachePath, `${JSON.stringify({ profileUrl, activities: [...nextCache.values()] }, null, 2)}\n`);
  }
}

function readArgument(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function isoDate(date) {
  return date.toISOString().slice(0, 10);
}

async function fetchActivities(accessToken) {
  const after = Math.floor((Date.now() - 365 * dayMs) / 1000);
  const allActivities = [];

  for (let page = 1; ; page += 1) {
    const url = new URL("https://www.strava.com/api/v3/athlete/activities");
    url.searchParams.set("after", String(after));
    url.searchParams.set("page", String(page));
    url.searchParams.set("per_page", "200");

    const response = await fetch(url, {
      headers: {
        authorization: `Bearer ${accessToken}`,
      },
    });

    if (!response.ok) {
      if (response.status === 403) {
        throw new Error(
          "Strava activity fetch failed with HTTP 403. Reauthorize the app with activity:read or activity:read_all scope.",
        );
      }
      throw new Error(`Strava activity fetch failed: HTTP ${response.status}`);
    }

    const pageActivities = await response.json();
    allActivities.push(...pageActivities);

    if (pageActivities.length < 200) {
      return allActivities;
    }
  }
}

async function fetchAthlete(accessToken) {
  const response = await fetch("https://www.strava.com/api/v3/athlete", {
    headers: {
      authorization: `Bearer ${accessToken}`,
    },
  });

  if (!response.ok) {
    throw new Error(`Strava athlete fetch failed: HTTP ${response.status}`);
  }

  return response.json();
}

async function readPhotoCache(cachePath, seedUrl, profileUrl) {
  let payload;
  if (cachePath) {
    try {
      payload = JSON.parse(await readFile(cachePath, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") {
        console.warn(`Unable to read Strava photo cache: ${error.message}`);
      }
    }
  }

  // The previous deployment is public. Never attach the Strava access token.
  if (!payload && seedUrl) {
    try {
      const response = await fetch(seedUrl, { signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      payload = await response.json();
    } catch (error) {
      console.warn(`Unable to seed Strava photo cache: ${error.message}`);
    }
  }

  if (payload?.profileUrl !== profileUrl || !Array.isArray(payload.activities)) {
    return new Map();
  }

  return new Map(payload.activities.flatMap((activity) => {
    if (!activity || typeof activity.id !== "string" || !Array.isArray(activity.photos)) return [];
    const photos = activity.photos.filter((url) => typeof url === "string" && /^https:\/\//i.test(url) && !/["<>\s]/.test(url));
    // Older deployed JSON lacks a count. Only infer it for entries with photos.
    const count = activity.photo_count ?? (photos.length || undefined);
    if (!Number.isInteger(count) || count < photos.length || photos.length !== activity.photos.length) return [];
    return [[activity.id, { id: activity.id, photo_count: count, photos }]];
  }));
}

async function enrichActivitiesWithPhotos(accessToken, activities, cache) {
  const enriched = [...activities];
  const nextCache = new Map();
  const recentIds = new Set([...activities]
    .sort((a, b) => (b.start_date ?? b.start_date_local).localeCompare(a.start_date ?? a.start_date_local))
    .slice(0, 3)
    .map((activity) => String(activity.id)));
  let rateLimited = false;
  let hits = 0;
  let misses = 0;

  // Keep using cached photos even after Strava rate-limits new photo requests.
  for (const [index, activity] of activities.entries()) {
    const id = String(activity.id);
    const count = activity.total_photo_count;
    const cached = cache.get(id);
    const forceRefresh = recentIds.has(id);
    if (!count) continue;

    if (!forceRefresh && cached && cached.photo_count === count) {
      enriched[index] = { ...activity, photos: cached.photos };
      nextCache.set(id, cached);
      hits++;
      continue;
    }

    // Keep old URLs as a fallback if refreshing recent or newly added media fails.
    // Do not preserve potentially deleted photos when the count has decreased.
    if (cached && cached.photo_count <= count) {
      enriched[index] = { ...activity, photos: cached.photos };
      nextCache.set(id, cached);
    }
    if (rateLimited) continue;

    misses++;
    try {
      const photos = await fetchActivityPhotos(accessToken, activity.id);
      let urls = extractPhotoUrls(photos);
      if (!urls.length) {
        const detail = await fetchActivityDetail(accessToken, activity.id);
        const primaryUrl = preferredPhotoUrl(detail?.photos?.primary?.urls);
        if (primaryUrl) urls = [primaryUrl];
      }
      enriched[index] = { ...activity, photos: urls };
      nextCache.set(id, { id, photo_count: count, photos: urls });
    } catch (error) {
      console.warn(`Skipping Strava photos for activity ${activity.id}: ${error.message}`);
      if (error.status === 429) {
        console.warn("Strava photo rate limit reached; using cached photos for remaining activities.");
        rateLimited = true;
      }
    }
  }

  console.log(`Strava photo cache: ${hits} hits, ${misses} activities fetched.`);
  return { enriched, nextCache };
}

async function fetchActivityDetail(accessToken, activityId) {
  const response = await fetch(`https://www.strava.com/api/v3/activities/${activityId}`, {
    headers: {
      authorization: `Bearer ${accessToken}`,
    },
  });

  if (!response.ok) {
    throw Object.assign(new Error(`Strava activity detail fetch failed for ${activityId}: HTTP ${response.status}`), { status: response.status });
  }

  return response.json();
}

async function fetchActivityPhotos(accessToken, activityId) {
  const response = await fetch(`https://www.strava.com/api/v3/activities/${activityId}/photos?size=2048`, {
    headers: {
      authorization: `Bearer ${accessToken}`,
    },
  });

  if (!response.ok) {
    throw Object.assign(new Error(`Strava activity photo fetch failed for ${activityId}: HTTP ${response.status}`), { status: response.status });
  }

  return response.json();
}

function extractPhotoUrls(photos) {
  if (!Array.isArray(photos)) {
    return [];
  }
  return photos.map((photo) => preferredPhotoUrl(photo?.urls)).filter(Boolean);
}

function preferredPhotoUrl(urls) {
  if (!urls || typeof urls !== "object" || Array.isArray(urls)) {
    return undefined;
  }
  return [urls["2048"], urls["600"], urls["300"], urls["100"], ...Object.values(urls)]
    .find((url) => typeof url === "string" && url.length > 0);
}

function normalizeActivity(activity) {
  return {
    id: String(activity.id),
    date: activity.start_date_local.slice(0, 10),
    name: activity.name,
    type: activity.type,
    sport: activity.sport_type ?? activity.type,
    category: activity.commute ? "commute" : "training",
    distance_km: round(activity.distance / 1000, 1),
    moving_time_min: Math.round(activity.moving_time / 60),
    elevation_m: Math.round(activity.total_elevation_gain ?? 0),
    photos: Array.isArray(activity.photos) ? activity.photos : [],
    map_polyline: activity.map?.summary_polyline ?? activity.map?.polyline ?? "",
  };
}

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await fetchStravaActivities({
    accessToken: requiredEnv("STRAVA_ACCESS_TOKEN"),
    outputPath: readArgument("--output") ?? "activities.json",
  });
}
