"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createReolink, ReolinkError } = require("./reolink");

/** Fake camera: `handlers[cmd](body, url)` → [status, json] or a Response. Records calls. */
function fakeCamera(handlers) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const u = new URL(url);
    const cmd = u.searchParams.get("cmd");
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ cmd, token: u.searchParams.get("token"), body });
    const h = handlers[cmd];
    if (!h) return Response.json([{ cmd, code: 1, error: { detail: "not supported", rspCode: -9 } }]);
    const out = await h(body, u);
    if (out instanceof Response) return out;
    const [status, json] = out;
    return Response.json(json, { status });
  };
  return { impl, calls };
}

const ok = (cmd, value = {}) => [200, [{ cmd, code: 0, value }]];
const loginOk = (name = "tok1", leaseTime = 3600) => () => ok("Login", { Token: { name, leaseTime } });

test("logs in once and reuses the token", async () => {
  const cam = fakeCamera({ Login: loginOk(), PtzCtrl: () => ok("PtzCtrl", { rspCode: 200 }) });
  const r = createReolink({ host: "10.0.0.5", password: "pw", fetchImpl: cam.impl });
  await r.ptz("Left", { speed: 20 });
  await r.ptz("Stop");
  assert.deepEqual(cam.calls.map((c) => c.cmd), ["Login", "PtzCtrl", "PtzCtrl"]);
  assert.deepEqual(cam.calls[0].body[0].param.User, { Version: "0", userName: "admin", password: "pw" });
  assert.equal(cam.calls[1].token, "tok1");
  assert.deepEqual(cam.calls[1].body[0].param, { channel: 0, op: "Left", speed: 20 });
  assert.deepEqual(cam.calls[2].body[0].param, { channel: 0, op: "Stop" });
});

test("concurrent first calls share one login", async () => {
  const cam = fakeCamera({ Login: loginOk(), PtzCtrl: () => ok("PtzCtrl") });
  const r = createReolink({ host: "h", password: "pw", fetchImpl: cam.impl });
  await Promise.all([r.ptz("Up"), r.ptz("Down"), r.presets().catch(() => {})]);
  assert.equal(cam.calls.filter((c) => c.cmd === "Login").length, 1);
});

test("refreshes the token before its lease runs out", async () => {
  let t = 0;
  let n = 0;
  const cam = fakeCamera({ Login: () => ok("Login", { Token: { name: `tok${++n}`, leaseTime: 3600 } }), PtzCtrl: () => ok("PtzCtrl") });
  const r = createReolink({ host: "h", password: "pw", fetchImpl: cam.impl, now: () => t });
  await r.ptz("Up");
  t = 3539 * 1000; // within lease minus a minute
  await r.ptz("Up");
  t = 3541 * 1000;
  await r.ptz("Up");
  assert.deepEqual(cam.calls.filter((c) => c.cmd === "PtzCtrl").map((c) => c.token), ["tok1", "tok1", "tok2"]);
});

test("logs in again once when the camera says the token expired", async () => {
  let n = 0;
  let refused = false;
  const cam = fakeCamera({
    Login: () => ok("Login", { Token: { name: `tok${++n}`, leaseTime: 3600 } }),
    PtzCtrl: (body, u) => {
      if (u.searchParams.get("token") === "tok1" && !refused) {
        refused = true;
        return [200, [{ cmd: "PtzCtrl", code: 1, error: { detail: "please login first", rspCode: -6 } }]];
      }
      return ok("PtzCtrl");
    },
  });
  const r = createReolink({ host: "h", password: "pw", fetchImpl: cam.impl });
  await r.ptz("Right");
  assert.deepEqual(cam.calls.map((c) => `${c.cmd}:${c.token ?? ""}`), ["Login:", "PtzCtrl:tok1", "Login:", "PtzCtrl:tok2"]);
});

test("a refused command is a ReolinkError with the camera's detail", async () => {
  const cam = fakeCamera({
    Login: loginOk(),
    PtzCtrl: () => [200, [{ cmd: "PtzCtrl", code: 1, error: { detail: "not support", rspCode: -9 } }]],
  });
  const r = createReolink({ host: "h", password: "pw", fetchImpl: cam.impl });
  await assert.rejects(r.ptz("Up"), (e) => e instanceof ReolinkError && e.status === 502 && /not support/.test(e.message));
});

test("a wrong password fails the call (no retry loop)", async () => {
  const cam = fakeCamera({
    Login: () => [200, [{ cmd: "Login", code: 1, error: { detail: "invalid user", rspCode: -7 } }]],
  });
  const r = createReolink({ host: "h", password: "bad", fetchImpl: cam.impl });
  await assert.rejects(r.ptz("Up"), /invalid user/);
  assert.equal(cam.calls.length, 1);
});

test("an unreachable camera is a 504", async () => {
  const r = createReolink({ host: "h", password: "pw", fetchImpl: async () => { throw new Error("ECONNREFUSED"); } });
  await assert.rejects(r.ptz("Up"), (e) => e.status === 504);
});

test("rejects unknown PTZ ops without calling the camera", async () => {
  const cam = fakeCamera({ Login: loginOk() });
  const r = createReolink({ host: "h", password: "pw", fetchImpl: cam.impl });
  await assert.rejects(r.ptz("ZoomInc"), (e) => e.status === 400);
  assert.equal(cam.calls.length, 0);
});

test("goes to a preset with ToPos and its id", async () => {
  const cam = fakeCamera({ Login: loginOk(), PtzCtrl: () => ok("PtzCtrl") });
  const r = createReolink({ host: "h", password: "pw", fetchImpl: cam.impl });
  await r.ptz("ToPos", { speed: 32, id: 3 });
  assert.deepEqual(cam.calls[1].body[0].param, { channel: 0, op: "ToPos", speed: 32, id: 3 });
});

test("lists enabled presets in id order", async () => {
  const cam = fakeCamera({
    Login: loginOk(),
    GetPtzPreset: () =>
      ok("GetPtzPreset", {
        PtzPreset: [
          { channel: 0, enable: 1, id: 2, name: "Door" },
          { channel: 0, enable: 0, id: 1, name: "pos1" },
          { channel: 0, enable: 1, id: 0, name: "Couch" },
        ],
      }),
  });
  const r = createReolink({ host: "h", password: "pw", fetchImpl: cam.impl });
  assert.deepEqual(await r.presets(), [{ id: 0, name: "Couch" }, { id: 2, name: "Door" }]);
  assert.equal(cam.calls[1].body[0].action, 1);
});

test("saves a preset", async () => {
  const cam = fakeCamera({ Login: loginOk(), SetPtzPreset: () => ok("SetPtzPreset") });
  const r = createReolink({ host: "h", password: "pw", fetchImpl: cam.impl });
  await r.savePreset(4, "Window");
  assert.deepEqual(cam.calls[1].body[0].param, { PtzPreset: { channel: 0, enable: 1, id: 4, name: "Window" } });
});

test("snapshot returns the JPEG and retries once on an expired token", async () => {
  let n = 0;
  let first = true;
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const cam = fakeCamera({
    Login: () => ok("Login", { Token: { name: `tok${++n}`, leaseTime: 3600 } }),
    Snap: () => {
      if (first) {
        first = false;
        return [200, [{ cmd: "Snap", code: 1, error: { detail: "please login first", rspCode: -6 } }]];
      }
      return new Response(jpeg, { headers: { "content-type": "image/jpeg" } });
    },
  });
  const r = createReolink({ host: "h", password: "pw", fetchImpl: cam.impl });
  const out = await r.snapshot();
  assert.deepEqual(out, jpeg);
  assert.deepEqual(cam.calls.map((c) => `${c.cmd}:${c.token ?? ""}`), ["Login:", "Snap:tok1", "Login:", "Snap:tok2"]);
});

test("device info", async () => {
  const cam = fakeCamera({
    Login: loginOk(),
    GetDevInfo: () => ok("GetDevInfo", { DevInfo: { model: "E1 Pro", firmVer: "v3.1.0", name: "NYC" } }),
  });
  const r = createReolink({ host: "h", password: "pw", fetchImpl: cam.impl });
  assert.deepEqual(await r.deviceInfo(), { model: "E1 Pro", firmware: "v3.1.0", name: "NYC" });
});
