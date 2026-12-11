"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createCamera } = require("./camera");

/** Manual timers: run(ms) fires everything due. */
function fakeTimers() {
  let now = 0;
  let seq = 0;
  const pending = new Map();
  return {
    setTimeout(fn, ms) {
      const id = ++seq;
      pending.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimeout(id) {
      pending.delete(id);
    },
    async run(ms) {
      now += ms;
      for (const [id, t] of [...pending].sort((a, b) => a[1].at - b[1].at)) {
        if (t.at <= now) {
          pending.delete(id);
          t.fn();
        }
      }
      await new Promise((r) => setImmediate(r)); // let queued PTZ calls settle
    },
    get count() {
      return pending.size;
    },
  };
}

function fakeReolink({ failFirstStop = false, failMove = false } = {}) {
  const calls = [];
  let stopFails = failFirstStop ? 1 : 0;
  return {
    calls,
    async ptz(op, opts = {}) {
      calls.push(op === "ToPos" ? `${op}:${opts.id}` : op);
      if (op === "Stop" && stopFails > 0) {
        stopFails--;
        throw new Error("timeout");
      }
      if (op !== "Stop" && failMove) throw new Error("camera offline");
    },
    presets: async () => [{ id: 1, name: "Door" }],
    async savePreset(id, name) {
      calls.push(`save:${id}:${name}`);
    },
    deviceInfo: async () => ({ model: "E1 Pro", firmware: "x", name: "NYC" }),
    snapshot: async () => Buffer.from("jpeg"),
  };
}

const quiet = { log() {}, warn() {}, error() {} };

test("a nudge moves, then the Pi stops it on its own", async () => {
  const timers = fakeTimers();
  const reolink = fakeReolink();
  const cam = createCamera({ reolink, timers, log: quiet });
  assert.deepEqual(await cam.nudge("left", 400), { moving: "left", stopsInMs: 400 });
  assert.deepEqual(reolink.calls, ["Left"]);
  await timers.run(399);
  assert.deepEqual(reolink.calls, ["Left"]);
  await timers.run(1);
  assert.deepEqual(reolink.calls, ["Left", "Stop"]);
});

test("repeating the same direction only pushes the stop back", async () => {
  const timers = fakeTimers();
  const reolink = fakeReolink();
  const cam = createCamera({ reolink, timers, log: quiet });
  await cam.nudge("up", 400);
  await timers.run(250);
  await cam.nudge("up", 400);
  await timers.run(250);
  await cam.nudge("up", 400);
  await timers.run(399);
  assert.deepEqual(reolink.calls, ["Up"]);
  await timers.run(1);
  assert.deepEqual(reolink.calls, ["Up", "Stop"]);
  assert.equal(timers.count, 0);
});

test("a new direction turns at once and only the last move is stopped", async () => {
  const timers = fakeTimers();
  const reolink = fakeReolink();
  const cam = createCamera({ reolink, timers, log: quiet });
  await cam.nudge("left", 400);
  await cam.nudge("down-right", 400);
  await timers.run(400);
  assert.deepEqual(reolink.calls, ["Left", "RightDown", "Stop"]);
});

test("stop cancels the timer and stops now", async () => {
  const timers = fakeTimers();
  const reolink = fakeReolink();
  const cam = createCamera({ reolink, timers, log: quiet });
  await cam.nudge("right");
  assert.deepEqual(await cam.stop(), { moving: null });
  await timers.run(2000);
  assert.deepEqual(reolink.calls, ["Right", "Stop"]);
});

test("a failed stop is retried once", async () => {
  const timers = fakeTimers();
  const reolink = fakeReolink({ failFirstStop: true });
  const cam = createCamera({ reolink, timers, log: quiet });
  await cam.nudge("up", 100);
  await timers.run(100);
  await timers.run(0);
  assert.deepEqual(reolink.calls, ["Up", "Stop", "Stop"]);
});

test("a move the camera refuses leaves no stop timer behind", async () => {
  const timers = fakeTimers();
  const cam = createCamera({ reolink: fakeReolink({ failMove: true }), timers, log: quiet });
  await assert.rejects(cam.nudge("left"), /offline/);
  assert.equal(timers.count, 0);
});

test("clamps the nudge length and rejects unknown directions", async () => {
  const timers = fakeTimers();
  const cam = createCamera({ reolink: fakeReolink(), timers, log: quiet });
  assert.equal((await cam.nudge("left", 99999)).stopsInMs, 1500);
  assert.equal((await cam.nudge("right", 1)).stopsInMs, 100);
  assert.equal((await cam.nudge("up", NaN)).stopsInMs, 400);
  await assert.rejects(cam.nudge("sideways"), (e) => e.status === 400);
  await assert.rejects(cam.nudge(undefined), (e) => e.status === 400);
});

test("going to a preset cancels a move in progress", async () => {
  const timers = fakeTimers();
  const reolink = fakeReolink();
  const cam = createCamera({ reolink, timers, log: quiet });
  await cam.nudge("left");
  assert.deepEqual(await cam.gotoPreset("2"), { preset: 2 });
  await timers.run(2000);
  assert.deepEqual(reolink.calls, ["Left", "ToPos:2"]);
  await assert.rejects(cam.gotoPreset("64"), (e) => e.status === 400);
  await assert.rejects(cam.gotoPreset("1; rm"), (e) => e.status === 400);
});

test("saves presets with a checked name", async () => {
  const reolink = fakeReolink();
  const cam = createCamera({ reolink, timers: fakeTimers(), log: quiet });
  assert.deepEqual(await cam.savePreset(3, "  Front door "), { id: 3, name: "Front door" });
  assert.deepEqual(reolink.calls, ["save:3:Front door"]);
  await assert.rejects(cam.savePreset(3, ""), (e) => e.status === 400);
  await assert.rejects(cam.savePreset(3, "<script>"), (e) => e.status === 400);
  await assert.rejects(cam.savePreset(3, "x".repeat(32)), (e) => e.status === 400);
});

test("passes an offer for a known stream to go2rtc and returns the answer", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    return new Response("v=0\r\nanswer", { status: 201 });
  };
  const cam = createCamera({ reolink: fakeReolink(), fetchImpl, go2rtcUrl: "http://127.0.0.1:1984/", log: quiet });
  assert.equal(await cam.webrtcOffer("main", "v=0\r\noffer"), "v=0\r\nanswer");
  assert.equal(seen[0].url, "http://127.0.0.1:1984/api/webrtc?src=e1pro");
  assert.equal(seen[0].init.headers["Content-Type"], "application/sdp");
});

test("only the fixed streams can be asked for", async () => {
  let called = false;
  const cam = createCamera({ reolink: fakeReolink(), fetchImpl: async () => { called = true; }, log: quiet });
  await assert.rejects(cam.webrtcOffer("exec:touch /tmp/x", "v=0"), (e) => e.status === 400);
  await assert.rejects(cam.webrtcOffer("e1pro", "v=0"), (e) => e.status === 400);
  await assert.rejects(cam.webrtcOffer("sub", "not sdp"), (e) => e.status === 400);
  await assert.rejects(cam.webrtcOffer("sub", `v=0${"a".repeat(40000)}`), (e) => e.status === 400);
  assert.equal(called, false);
});

test("go2rtc down is a 502", async () => {
  const cam = createCamera({ reolink: fakeReolink(), fetchImpl: async () => { throw new Error("ECONNREFUSED"); }, log: quiet });
  await assert.rejects(cam.webrtcOffer("sub", "v=0\r\n"), (e) => e.status === 502);
});

test("status reports the camera and go2rtc", async () => {
  const cam = createCamera({ reolink: fakeReolink(), fetchImpl: async () => new Response("", { status: 404 }), log: quiet });
  assert.deepEqual(await cam.status(), {
    camera: { online: true, model: "E1 Pro", firmware: "x", name: "NYC" },
    go2rtc: { online: true },
    moving: null,
    streams: ["sub", "main"],
  });
});
