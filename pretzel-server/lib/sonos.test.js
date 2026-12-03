"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { wyatApiBase, createWyatSonos, createSonosRouter } = require("./sonos");

const KEY = "wyat_0123456789abcdef";

const GROUP = "RINCON_74CA606F3D4701400:1026241249";

/** Fake fetch: routes are `"METHOD /path"` → [status, body]. Records calls. */
function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, init) => {
    const path = new URL(url).pathname;
    const key = `${init.method} ${decodeURIComponent(path)}`;
    calls.push({ key, url, body: init.body, auth: init.headers.Authorization });
    const hit = routes[key];
    if (!hit) return new Response("{}", { status: 404 });
    if (hit instanceof Error) throw hit;
    const [status, body] = hit;
    return new Response(body === undefined ? "" : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return { impl, calls };
}

async function withApp(routes, fn, opts = {}) {
  const apiKey = "apiKey" in opts ? opts.apiKey : KEY;
  const fake = fakeFetch(routes);
  const app = express();
  app.use(express.json());
  app.use(
    "/pretzel/sonos",
    createSonosRouter(
      createWyatSonos({ baseUrl: "https://wyat.test/", apiKey, fetchImpl: fake.impl }),
    ),
  );
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/pretzel/sonos`;
  try {
    await fn(base, fake.calls);
  } finally {
    server.close();
  }
}

test("defaults the Wyat base URL and trims trailing slashes", () => {
  assert.equal(wyatApiBase(undefined), "https://api.wyat.ai");
  assert.equal(wyatApiBase("  "), "https://api.wyat.ai");
  assert.equal(wyatApiBase("http://localhost:3001/"), "http://localhost:3001");
});

test("lists groups across households", async () => {
  await withApp(
    {
      "GET /mcp/sonos/households": [200, { households: [{ id: "Sonos_a.b" }] }],
      "GET /mcp/sonos/households/Sonos_a.b/groups": [
        200,
        {
          groups: [
            { id: GROUP, name: "Living Room", playbackState: "PLAYBACK_STATE_PAUSED" },
          ],
        },
      ],
    },
    async (base, calls) => {
      const r = await fetch(`${base}/groups`);
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), {
        groups: [
          {
            id: GROUP,
            name: "Living Room",
            playbackState: "PLAYBACK_STATE_PAUSED",
            householdId: "Sonos_a.b",
          },
        ],
      });
      assert.ok(calls.every((c) => c.url.startsWith("https://wyat.test/mcp/sonos/")));
      assert.ok(calls.every((c) => c.auth === `Bearer ${KEY}`));
    },
  );
});

test("combines playback, metadata and volume into one status", async () => {
  await withApp(
    {
      [`GET /mcp/sonos/groups/${GROUP}/playback`]: [
        200,
        { playbackState: "PLAYBACK_STATE_PLAYING" },
      ],
      [`GET /mcp/sonos/groups/${GROUP}/playback/metadata`]: [
        200,
        {
          container: { name: "Morning" },
          currentItem: { track: { name: "Song", artist: { name: "Band" } } },
        },
      ],
      [`GET /mcp/sonos/groups/${GROUP}/volume`]: [200, { volume: 23, muted: false }],
    },
    async (base) => {
      const r = await fetch(`${base}/groups/${encodeURIComponent(GROUP)}`);
      assert.deepEqual(await r.json(), {
        playbackState: "PLAYBACK_STATE_PLAYING",
        track: "Song",
        artist: "Band",
        source: "Morning",
        volume: 23,
        muted: false,
      });
    },
  );
});

test("status survives a metadata failure", async () => {
  await withApp(
    {
      [`GET /mcp/sonos/groups/${GROUP}/playback`]: [200, { playbackState: "PLAYBACK_STATE_IDLE" }],
      [`GET /mcp/sonos/groups/${GROUP}/playback/metadata`]: [502, { error: "nope" }],
      [`GET /mcp/sonos/groups/${GROUP}/volume`]: [200, { volume: 5 }],
    },
    async (base) => {
      const body = await (await fetch(`${base}/groups/${GROUP}`)).json();
      assert.equal(body.playbackState, "PLAYBACK_STATE_IDLE");
      assert.equal(body.track, null);
      assert.equal(body.volume, 5);
    },
  );
});

test("forwards play, pause and volume", async () => {
  await withApp(
    {
      [`POST /mcp/sonos/groups/${GROUP}/playback/play`]: [200, { status: "ok" }],
      [`POST /mcp/sonos/groups/${GROUP}/playback/pause`]: [200, { status: "ok" }],
      [`POST /mcp/sonos/groups/${GROUP}/volume`]: [200, { status: "ok" }],
    },
    async (base, calls) => {
      const post = (path, body) =>
        fetch(`${base}/groups/${GROUP}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      assert.equal((await post("/play")).status, 200);
      assert.equal((await post("/pause")).status, 200);
      const v = await post("/volume", { volume: 40 });
      assert.deepEqual(await v.json(), { ok: true, volume: 40 });
      assert.equal(calls.at(-1).body, JSON.stringify({ volume: 40 }));
    },
  );
});

test("rejects bad volumes and ids without calling Wyat", async () => {
  await withApp({}, async (base, calls) => {
    for (const volume of [-1, 101, 2.5, "10", undefined]) {
      const r = await fetch(`${base}/groups/${GROUP}/volume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ volume }),
      });
      assert.equal(r.status, 400, `volume ${volume}`);
    }
    const r = await fetch(`${base}/groups/${encodeURIComponent("a/../b")}`);
    assert.equal(r.status, 400);
    assert.equal(calls.length, 0);
  });
});

test("without WYAT_HOME_KEY it says so and does not call Wyat", async () => {
  for (const apiKey of [undefined, "", "  "]) {
    await withApp(
      {},
      async (base, calls) => {
        const r = await fetch(`${base}/groups`);
        assert.equal(r.status, 503);
        assert.match((await r.json()).error, /WYAT_HOME_KEY is not set/);
        assert.equal(calls.length, 0);
      },
      { apiKey },
    );
  }
});

test("explains key problems and passes Wyat errors through", async () => {
  await withApp(
    { "GET /mcp/sonos/households": [401, { error: "unauthorized" }] },
    async (base) => {
      const r = await fetch(`${base}/groups`);
      assert.equal(r.status, 401);
      assert.match((await r.json()).error, /rejected WYAT_HOME_KEY/);
    },
  );
  await withApp(
    {
      "GET /mcp/sonos/households": [
        403,
        { error: "forbidden", missing_scope: "home:read" },
      ],
    },
    async (base) => {
      const r = await fetch(`${base}/groups`);
      assert.equal(r.status, 403);
      assert.match((await r.json()).error, /WYAT_HOME_KEY lacks home:read/);
    },
  );
  await withApp(
    {
      "GET /mcp/sonos/households": [
        401,
        { error: "No Sonos tokens found. Please authenticate first via /sonos/auth" },
      ],
    },
    async (base) => {
      const r = await fetch(`${base}/groups`);
      assert.match((await r.json()).error, /No Sonos tokens/);
    },
  );
  await withApp(
    { "GET /mcp/sonos/households": new TypeError("fetch failed") },
    async (base) => {
      const r = await fetch(`${base}/groups`);
      assert.equal(r.status, 502);
      assert.match((await r.json()).error, /Could not reach Wyat/);
    },
  );
});
