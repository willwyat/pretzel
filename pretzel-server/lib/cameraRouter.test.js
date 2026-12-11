"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createCameraApp, parseLogins } = require("./cameraRouter");
const { CameraError } = require("./camera");

const quiet = { log() {}, warn() {}, error() {} };

function fakeCamera() {
  const calls = [];
  return {
    calls,
    async nudge(dir, ms) {
      calls.push(["nudge", dir, ms]);
      if (dir === "sideways") throw new CameraError(400, "bad dir");
      return { moving: dir, stopsInMs: ms };
    },
    async stop() {
      calls.push(["stop"]);
      return { moving: null };
    },
    presets: async () => [{ id: 1, name: "Door" }],
    async gotoPreset(id) {
      calls.push(["goto", id]);
      return { preset: Number(id) };
    },
    async savePreset(id, name) {
      calls.push(["save", id, name]);
      return { id: Number(id), name };
    },
    snapshot: async () => Buffer.from([0xff, 0xd8]),
    status: async () => ({ camera: { online: true } }),
    async webrtcOffer(stream, sdp) {
      calls.push(["offer", stream, sdp]);
      return "v=0\r\nanswer";
    },
  };
}

async function withApp(logins, fn) {
  const camera = fakeCamera();
  const app = createCameraApp({ camera, allowedLogins: parseLogins(logins), log: quiet });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base, camera);
  } finally {
    server.close();
  }
}

const as = (login, init = {}) => ({ ...init, headers: { ...(init.headers || {}), "Tailscale-User-Login": login } });

test("parses the login allowlist", () => {
  assert.deepEqual([...parseLogins(" Will@x.com, aurora@y.com ,,")], ["will@x.com", "aurora@y.com"]);
  assert.equal(parseLogins(undefined).size, 0);
});

test("no allowlist: the camera is off (503), not open", async () => {
  await withApp("", async (base) => {
    const r = await fetch(`${base}/camera/status`, as("will@x.com"));
    assert.equal(r.status, 503);
  });
});

test("only allowlisted Tailscale logins get in", async () => {
  await withApp("will@x.com,aurora@y.com", async (base) => {
    assert.equal((await fetch(`${base}/camera/status`)).status, 403);
    assert.equal((await fetch(`${base}/camera/status`, as("someone@z.com"))).status, 403);
    assert.equal((await fetch(`${base}/camera/status`, as("Aurora@Y.com"))).status, 200);
    assert.equal((await fetch(`${base}/camera/snapshot`)).status, 403);
    assert.equal((await fetch(`${base}/camera/`)).status, 403);
  });
});

test("serves the page at /camera/ and redirects / and /camera", async () => {
  await withApp("will@x.com", async (base) => {
    let r = await fetch(`${base}/`, { redirect: "manual" });
    assert.equal(r.headers.get("location"), "/camera/");
    r = await fetch(`${base}/camera`, as("will@x.com", { redirect: "manual" }));
    assert.equal(r.status, 301);
    assert.equal(r.headers.get("location"), "/camera/");
    r = await fetch(`${base}/camera/`, as("will@x.com"));
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /html/);
    assert.match(await r.text(), /RTCPeerConnection/);
  });
});

test("passes the SDP offer through and answers 201 with SDP", async () => {
  await withApp("will@x.com", async (base, camera) => {
    const r = await fetch(`${base}/camera/webrtc?stream=main`, as("will@x.com", {
      method: "POST",
      headers: { "Content-Type": "application/sdp" },
      body: "v=0\r\noffer",
    }));
    assert.equal(r.status, 201);
    assert.equal(r.headers.get("content-type"), "application/sdp; charset=utf-8");
    assert.equal(await r.text(), "v=0\r\nanswer");
    assert.deepEqual(camera.calls, [["offer", "main", "v=0\r\noffer"]]);
  });
});

test("pan/tilt, presets and errors", async () => {
  await withApp("will@x.com", async (base, camera) => {
    const post = (path, body) =>
      fetch(`${base}/camera${path}`, as("will@x.com", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body ?? {}),
      }));
    let r = await post("/nudge", { dir: "left", ms: 400 });
    assert.deepEqual(await r.json(), { moving: "left", stopsInMs: 400 });
    r = await post("/nudge", { dir: "sideways" });
    assert.equal(r.status, 400);
    assert.deepEqual(await r.json(), { error: "bad dir" });
    await post("/stop");
    await post("/presets/2/goto");
    r = await fetch(`${base}/camera/presets/3`, as("will@x.com", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Door" }),
    }));
    assert.deepEqual(await r.json(), { id: 3, name: "Door" });
    r = await fetch(`${base}/camera/presets`, as("will@x.com"));
    assert.deepEqual(await r.json(), { presets: [{ id: 1, name: "Door" }] });
    r = await fetch(`${base}/camera/snapshot`, as("will@x.com"));
    assert.equal(r.headers.get("content-type"), "image/jpeg");
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.deepEqual(camera.calls.map((c) => c[0]), ["nudge", "nudge", "stop", "goto", "save"]);
  });
});
