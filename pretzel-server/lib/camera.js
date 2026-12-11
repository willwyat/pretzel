"use strict";

// The NYC camera (Reolink E1 Pro), whatever the transport: the tailnet router
// (lib/cameraRouter.js) uses it today, and the Wyat connection will in phase 3.
//
// Pan/tilt is hold-to-move with a dead man's switch: a client repeats `nudge`
// while a direction is held, and the Pi sends Stop itself `ms` after the last
// one. A lost "stop" on a long link can never leave the camera turning.
//
// Video: only the fixed streams below can be asked for. The browser's WebRTC
// offer is passed to go2rtc (localhost) and its answer returned; the video then
// flows between go2rtc and the browser directly.

/** Directions a client may send → Reolink PtzCtrl op. */
const DIRECTIONS = {
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  "up-left": "LeftUp",
  "up-right": "RightUp",
  "down-left": "LeftDown",
  "down-right": "RightDown",
};

/** Stream names a client may ask for → go2rtc stream (camera/go2rtc.yaml). */
const STREAMS = { sub: "e1pro_sub", main: "e1pro" };

const NUDGE_MS = { default: 400, min: 100, max: 1500 };
const MAX_PRESET_ID = 63;
const MAX_SDP_BYTES = 32 * 1024;

class CameraError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function parsePresetId(raw) {
  const id = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : raw;
  if (!Number.isInteger(id) || id < 0 || id > MAX_PRESET_ID) {
    throw new CameraError(400, `preset id must be an integer 0–${MAX_PRESET_ID}`);
  }
  return id;
}

function createCamera({
  reolink,
  go2rtcUrl = "http://127.0.0.1:1984",
  speed = 32,
  fetchImpl = fetch,
  timers = { setTimeout, clearTimeout },
  log = console,
} = {}) {
  const go2rtc = go2rtcUrl.replace(/\/+$/, "");
  const ptzSpeed = Math.min(64, Math.max(1, Math.round(Number(speed) || 32)));

  // PTZ commands go to the camera one at a time, in order, so a Stop can never
  // overtake the move it ends.
  let queue = Promise.resolve();
  function enqueue(fn) {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  }

  let moving = null; // { dir, timer }

  function clearMove() {
    if (moving) timers.clearTimeout(moving.timer);
    moving = null;
  }

  async function sendStop() {
    try {
      await enqueue(() => reolink.ptz("Stop"));
    } catch (e) {
      // One retry: this is the command that must not get lost.
      log.warn(`camera: stop failed (${e.message}), retrying`);
      await enqueue(() => reolink.ptz("Stop"));
    }
  }

  function scheduleStop(dir, ms) {
    return timers.setTimeout(() => {
      if (moving?.dir !== dir) return;
      moving = null;
      sendStop().catch((e) => log.error(`camera: stop failed twice: ${e.message}`));
    }, ms);
  }

  return {
    DIRECTIONS,
    STREAMS,

    /**
     * Move (or keep moving) in `dir` for `ms` more milliseconds. Repeating the
     * same direction only pushes the stop back; a new direction turns at once.
     */
    async nudge(dir, ms = NUDGE_MS.default) {
      const op = DIRECTIONS[dir];
      if (!op) {
        throw new CameraError(400, `dir must be one of ${Object.keys(DIRECTIONS).join(", ")}`);
      }
      if (!Number.isFinite(ms)) ms = NUDGE_MS.default;
      ms = Math.min(NUDGE_MS.max, Math.max(NUDGE_MS.min, Math.round(ms)));

      if (moving?.dir === dir) {
        timers.clearTimeout(moving.timer);
        moving.timer = scheduleStop(dir, ms);
        return { moving: dir, stopsInMs: ms };
      }

      clearMove();
      moving = { dir, timer: scheduleStop(dir, ms) };
      try {
        await enqueue(() => reolink.ptz(op, { speed: ptzSpeed }));
      } catch (e) {
        if (moving?.dir === dir) clearMove();
        throw e;
      }
      return { moving: dir, stopsInMs: ms };
    },

    /** Stop now. */
    async stop() {
      clearMove();
      await sendStop();
      return { moving: null };
    },

    presets: () => reolink.presets(),

    async gotoPreset(rawId) {
      const id = parsePresetId(rawId);
      clearMove();
      await enqueue(() => reolink.ptz("ToPos", { speed: ptzSpeed, id }));
      return { preset: id };
    },

    /** Save where the camera points now as preset `id`. */
    async savePreset(rawId, rawName) {
      const id = parsePresetId(rawId);
      const name = typeof rawName === "string" ? rawName.trim() : "";
      if (!/^[\p{L}\p{N} _.'-]{1,31}$/u.test(name)) {
        throw new CameraError(400, "name must be 1–31 letters, digits, spaces or _ . ' -");
      }
      await enqueue(() => reolink.savePreset(id, name));
      return { id, name };
    },

    snapshot: () => reolink.snapshot(),

    /** Camera model/firmware (or the error), whether go2rtc answers, current move. */
    async status() {
      const [camera, relay] = await Promise.all([
        reolink.deviceInfo().then(
          (info) => ({ online: true, ...info }),
          (e) => ({ online: false, error: e.message }),
        ),
        fetchImpl(`${go2rtc}/api/frame.mp4`, { signal: AbortSignal.timeout(3000) }).then(
          () => ({ online: true }),
          (e) => ({ online: false, error: e.message }),
        ),
      ]);
      return { camera, go2rtc: relay, moving: moving?.dir ?? null, streams: Object.keys(STREAMS) };
    },

    /** Pass a browser's WebRTC offer (SDP) to go2rtc; resolves with the answer SDP. */
    async webrtcOffer(stream, sdp) {
      const src = STREAMS[stream];
      if (!src) {
        throw new CameraError(400, `stream must be one of ${Object.keys(STREAMS).join(", ")}`);
      }
      if (typeof sdp !== "string" || !sdp.startsWith("v=0") || Buffer.byteLength(sdp) > MAX_SDP_BYTES) {
        throw new CameraError(400, "body must be an SDP offer");
      }
      let r;
      try {
        r = await fetchImpl(`${go2rtc}/api/webrtc?src=${encodeURIComponent(src)}`, {
          method: "POST",
          headers: { "Content-Type": "application/sdp" },
          body: sdp,
          signal: AbortSignal.timeout(10_000),
        });
      } catch (e) {
        throw new CameraError(502, `go2rtc unreachable: ${e.message}`);
      }
      const text = await r.text();
      if (!r.ok) {
        throw new CameraError(502, `go2rtc refused the offer: ${text.trim() || r.status}`);
      }
      return text;
    },
  };
}

module.exports = { createCamera, CameraError, DIRECTIONS, STREAMS, NUDGE_MS };
