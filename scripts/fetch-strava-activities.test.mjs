import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fetchStravaActivities } from "./fetch-strava-activities.mjs";

const activity = (id, total_photo_count = 1) => ({
  id, total_photo_count, start_date_local: "2026-12-27T12:00:00",
  name: `Activity ${id}`, type: "Ride", distance: 1000, moving_time: 600,
});

async function setup(t, activities, responses, { cache, useCache = false } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "strava-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async (input) => {
    const endpoint = new URL(input).pathname;
    calls.push(endpoint);
    if (endpoint === "/api/v3/athlete") return Response.json({ id: 1 });
    if (endpoint === "/api/v3/athlete/activities") return Response.json(activities);
    const response = responses[endpoint];
    if (response === undefined) throw new Error(`Unexpected request: ${endpoint}`);
    return typeof response === "number"
      ? new Response(null, { status: response })
      : Response.json(response);
  });
  const outputPath = path.join(dir, "activities.json");
  const photoCachePath = cache || useCache ? path.join(dir, "photos.json") : undefined;
  if (cache) await writeFile(photoCachePath, JSON.stringify(cache));
  return { calls, photoCachePath, run: async () => {
    await fetchStravaActivities({
      accessToken: "test-token", outputPath, photoCachePath,
    });
    return JSON.parse(await readFile(outputPath, "utf8")).activities;
  }};
}

const endpoint = (id, suffix = "") => `/api/v3/activities/${id}${suffix}`;

test("handles missing video thumbnails and fetches detail only as a fallback", async (t) => {
  const { calls, run } = await setup(t, [activity(1), activity(2), activity(3), activity(4, 0)], {
    [endpoint(1, "/photos")]: [
      { urls: null, media_type: 2 },
      null,
      { urls: { "600": "photo-small", "2048": "photo-large" } },
      { urls: { "2048": null, "600": "thumbnail" }, media_type: 2 },
    ],
    [endpoint(2, "/photos")]: [{ urls: null }],
    [endpoint(2)]: { photos: { primary: { urls: { "600": "fallback" } } } },
    [endpoint(3, "/photos")]: [{ urls: {} }],
    [endpoint(3)]: { photos: { primary: { urls: null } } },
  });
  const result = await run();
  assert.deepEqual(result.map((a) => a.photos), [["photo-large", "thumbnail"], ["fallback"], [], []]);
  assert.deepEqual(calls.slice(2), [
    endpoint(1, "/photos"), endpoint(2, "/photos"), endpoint(2),
    endpoint(3, "/photos"), endpoint(3),
  ]);
});

test("a failed photo request does not drop the activity or prevent later photos", async (t) => {
  const { run } = await setup(t, [activity(1), activity(2)], {
    [endpoint(1, "/photos")]: 404,
    [endpoint(2, "/photos")]: [{ urls: { "600": "photo" } }],
  });
  assert.deepEqual((await run()).map((a) => [a.id, a.photos]), [["1", []], ["2", ["photo"]]]);
});

for (const rateLimitedEndpoint of ["photos", "detail"]) {
  test(`a 429 from ${rateLimitedEndpoint} stops optional requests but publishes all activities`, async (t) => {
    const responses = {
      [endpoint(1, "/photos")]: [{ urls: { "600": "photo" } }],
      [endpoint(2, "/photos")]: rateLimitedEndpoint === "photos" ? 429 : [],
      [endpoint(2)]: 429,
    };
    const { calls, run } = await setup(t, [activity(1), activity(2), activity(3)], responses);
    assert.deepEqual((await run()).map((a) => [a.id, a.photos]), [["1", ["photo"]], ["2", []], ["3", []]]);
    assert.deepEqual(calls.slice(2), [
      endpoint(1, "/photos"), endpoint(2, "/photos"),
      ...(rateLimitedEndpoint === "detail" ? [endpoint(2)] : []),
    ]);
  });
}

test("mandatory activity fetch errors still reject the build", async (t) => {
  const { run } = await setup(t, [], {});
  t.mock.method(globalThis, "fetch", async (input) => {
    if (new URL(input).pathname === "/api/v3/athlete") return Response.json({ id: 1 });
    return new Response(null, { status: 429 });
  });
  await assert.rejects(run(), /Strava activity fetch failed: HTTP 429/);
});

const profileUrl = "https://www.strava.com/athletes/1";
const photo = (id) => `https://images.example.test/${id}.jpg`;
const recentWithoutMedia = [activity(90, 0), activity(91, 0), activity(92, 0)];

test("restores old URLs and persists new URLs without repeat API calls", async (t) => {
  const { calls, run, photoCachePath } = await setup(t, [...recentWithoutMedia, activity(1), activity(2), activity(3)], {
    [endpoint(2, "/photos")]: [{ urls: { "600": photo(2) } }],
    [endpoint(3, "/photos")]: [{ urls: null }],
    [endpoint(3)]: { photos: { primary: { urls: null } } },
  }, { cache: { profileUrl, activities: [{ id: "1", photo_count: 1, photos: [photo(1)] }] } });
  assert.deepEqual((await run()).slice(3).map(a => a.photos), [[photo(1)], [photo(2)], []]);
  assert.deepEqual(calls.slice(2), [endpoint(2, "/photos"), endpoint(3, "/photos"), endpoint(3)]);
  calls.length = 0;
  assert.deepEqual((await run()).slice(3).map(a => a.photos), [[photo(1)], [photo(2)], []]);
  assert.deepEqual(calls, ["/api/v3/athlete", "/api/v3/athlete/activities"]);
  assert.doesNotMatch(await readFile(photoCachePath, "utf8"), /test-token/);
});

test("refreshes changed media counts and drops removed photos", async (t) => {
  const { calls, run } = await setup(t, [...recentWithoutMedia, activity(1), activity(2, 2), activity(3, 0)], {
    [endpoint(2, "/photos")]: [{ urls: { "600": photo(2) } }, { urls: { "600": photo(4) } }],
  }, { cache: { profileUrl, activities: [
    { id: "1", photo_count: 1, photos: [photo(1)] },
    { id: "2", photo_count: 1, photos: [photo(2)] },
    { id: "3", photo_count: 1, photos: [photo(3)] },
  ] } });
  assert.deepEqual((await run()).slice(3).map(a => a.photos), [[photo(1)], [photo(2), photo(4)], []]);
  assert.deepEqual(calls.slice(2), [endpoint(2, "/photos")]);
});

test("rate limiting still serves cached photos and retries missing or changed media later", async (t) => {
  const { calls, run, photoCachePath } = await setup(t, [...recentWithoutMedia, activity(1, 2), activity(2), activity(3, 1), activity(4, 0)], {
    [endpoint(1, "/photos")]: 429,
  }, { cache: { profileUrl, activities: [
    { id: "1", photo_count: 1, photos: [photo(1)] },
    { id: "2", photo_count: 1, photos: [photo(2)] },
    { id: "3", photo_count: 2, photos: [photo(3), photo(5)] },
    { id: "4", photo_count: 1, photos: [photo(4)] },
    { id: "5", photo_count: 1, photos: [photo(5)] },
  ] } });
  assert.deepEqual((await run()).slice(3).map(a => a.photos), [[photo(1)], [photo(2)], [], []]);
  assert.deepEqual(calls.slice(2), [endpoint(1, "/photos")]);
  const saved = JSON.parse(await readFile(photoCachePath, "utf8"));
  assert.deepEqual(saved.activities.map(a => [a.id, a.photo_count]), [["1", 1], ["2", 1]]);
});

test("refreshes exactly the three newest activities and writes the refreshed URLs to cache", async (t) => {
  const ids = [1, 2, 3, 4, 5];
  const activities = ids.map(id => ({
    ...activity(id), start_date: `2026-12-${20 + id}T12:00:00Z`,
  }));
  const { calls, run, photoCachePath } = await setup(t, activities, Object.fromEntries(
    [3, 4, 5].map(id => [endpoint(id, "/photos"), [{ urls: { "600": photo(`new-${id}`) } }]]),
  ), { cache: { profileUrl, activities: ids.map(id => ({
    id: String(id), photo_count: 1, photos: [photo(id)],
  })) } });
  const expected = [[photo(1)], [photo(2)], [photo("new-3")], [photo("new-4")], [photo("new-5")]];
  assert.deepEqual((await run()).map(a => a.photos), expected);
  assert.deepEqual(calls.slice(2), [3, 4, 5].map(id => endpoint(id, "/photos")));
  const saved = JSON.parse(await readFile(photoCachePath, "utf8"));
  assert.deepEqual(saved.activities.map(a => a.photos), expected);
  calls.length = 0;
  assert.deepEqual((await run()).map(a => a.photos), expected);
  assert.deepEqual(calls.slice(2), [3, 4, 5].map(id => endpoint(id, "/photos")));
});

test("a missing Actions cache is rebuilt directly from Strava", async (t) => {
  const { calls, run, photoCachePath } = await setup(t, [...recentWithoutMedia, activity(1)], {
    [endpoint(1, "/photos")]: [{ urls: { "600": photo(1) } }],
  }, { useCache: true });
  assert.deepEqual((await run()).slice(3).map(a => a.photos), [[photo(1)]]);
  assert.deepEqual(calls, ["/api/v3/athlete", "/api/v3/athlete/activities", endpoint(1, "/photos")]);
  assert.deepEqual(JSON.parse(await readFile(photoCachePath, "utf8")), {
    profileUrl, activities: [{ id: "1", photo_count: 1, photos: [photo(1)] }],
  });
  calls.length = 0;
  assert.deepEqual((await run()).slice(3).map(a => a.photos), [[photo(1)]]);
  assert.deepEqual(calls, ["/api/v3/athlete", "/api/v3/athlete/activities"]);
});
