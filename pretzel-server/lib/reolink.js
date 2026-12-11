"use strict";

// Reolink camera HTTP API (cgi-bin/api.cgi) on the LAN: login token, pan/tilt,
// presets, snapshot, device info. Used for the E1 Pro; HTTP must be on in the
// camera (Reolink app → Network → Advanced → Server Settings).
//
// One token is kept and reused (the camera allows few sessions, so never log in
// per request), refreshed a minute before its lease runs out, and once more if
// the camera says it has expired.

const DEFAULT_TIMEOUT_MS = 8_000;

/** PtzCtrl operations Pretzel uses. */
const PTZ_OPS = new Set([
  "Stop",
  "Left",
  "Right",
  "Up",
  "Down",
  "LeftUp",
  "LeftDown",
  "RightUp",
  "RightDown",
  "ToPos",
]);

class ReolinkError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number, rspCode?: number, cmd?: string, detail?: string }} [info]
   *   status is safe to send to a client
   */
  constructor(message, { status = 502, rspCode, cmd, detail } = {}) {
    super(message);
    this.status = status;
    this.rspCode = rspCode;
    this.cmd = cmd;
    this.detail = detail;
  }
}

/**
 * True when the camera's answer means "your token is no longer valid" (rspCode
 * -6, "please login first"). Never true for a failed Login itself, so a wrong
 * password is not retried.
 */
function isLoginError(err) {
  return (
    err instanceof ReolinkError &&
    err.cmd !== "Login" &&
    (err.rspCode === -6 || /login first/i.test(err.detail || ""))
  );
}

function createReolink({
  host,
  user = "admin",
  password,
  port,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = () => Date.now(),
} = {}) {
  if (!host) throw new Error("Reolink host is required");
  const base = `http://${host}${port ? `:${port}` : ""}/cgi-bin/api.cgi`;

  let token = null; // { name, expiresAt }
  let loggingIn = null; // in-flight login, shared by concurrent callers

  async function post(url, body) {
    let r;
    try {
      r = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new ReolinkError(`Camera unreachable: ${e.message}`, { status: 504 });
    }
    let data;
    try {
      data = await r.json();
    } catch {
      throw new ReolinkError(`Camera answered HTTP ${r.status} without JSON`);
    }
    const first = Array.isArray(data) ? data[0] : data;
    if (!r.ok || !first || first.code !== 0) {
      const detail = first?.error?.detail || `HTTP ${r.status}`;
      throw new ReolinkError(`Camera refused ${body[0]?.cmd}: ${detail}`, {
        rspCode: first?.error?.rspCode,
        cmd: body[0]?.cmd,
        detail,
      });
    }
    return first.value ?? {};
  }

  async function login() {
    const value = await post(`${base}?cmd=Login`, [
      {
        cmd: "Login",
        param: { User: { Version: "0", userName: user, password } },
      },
    ]);
    const name = value?.Token?.name;
    if (!name) throw new ReolinkError("Camera login returned no token");
    const lease = Number(value.Token.leaseTime) || 3600;
    token = { name, expiresAt: now() + Math.max(lease - 60, 30) * 1000 };
    return token.name;
  }

  async function getToken() {
    if (token && now() < token.expiresAt) return token.name;
    if (!loggingIn) {
      loggingIn = login().finally(() => {
        loggingIn = null;
      });
    }
    return loggingIn;
  }

  /** One API command with the shared token; logs in again once if it expired. */
  async function command(cmd, param = {}, { action = 0 } = {}) {
    const body = [{ cmd, action, param }];
    const url = async () =>
      `${base}?cmd=${encodeURIComponent(cmd)}&token=${encodeURIComponent(await getToken())}`;
    try {
      return await post(await url(), body);
    } catch (e) {
      if (!isLoginError(e)) throw e;
      token = null;
      return post(await url(), body);
    }
  }

  return {
    /** Start a move (Left, Right, …), stop it, or go to a preset (ToPos with id). */
    async ptz(op, { speed = 32, id } = {}) {
      if (!PTZ_OPS.has(op)) throw new ReolinkError(`Unknown PTZ op ${op}`, { status: 400 });
      const param = { channel: 0, op };
      if (op !== "Stop") param.speed = speed;
      if (op === "ToPos") param.id = id;
      await command("PtzCtrl", param);
    },

    /** Saved presets: [{ id, name }], enabled ones only. */
    async presets() {
      const value = await command("GetPtzPreset", { channel: 0 }, { action: 1 });
      const list = Array.isArray(value?.PtzPreset) ? value.PtzPreset : [];
      return list
        .filter((p) => p && Number(p.enable) === 1)
        .map((p) => ({ id: Number(p.id), name: String(p.name ?? "") }))
        .sort((a, b) => a.id - b.id);
    },

    /** Save the current position as preset `id` with `name`. */
    async savePreset(id, name) {
      await command("SetPtzPreset", {
        PtzPreset: { channel: 0, enable: 1, id, name },
      });
    },

    /** Model, firmware and name, for status. */
    async deviceInfo() {
      const value = await command("GetDevInfo", {}, { action: 0 });
      const d = value?.DevInfo ?? {};
      return { model: d.model ?? null, firmware: d.firmVer ?? null, name: d.name ?? null };
    },

    /** A JPEG of the main stream, as a Buffer. */
    async snapshot() {
      const rs = Math.random().toString(36).slice(2, 10);
      const make = async () =>
        `${base}?cmd=Snap&channel=0&rs=${rs}&token=${encodeURIComponent(await getToken())}`;
      for (let attempt = 0; attempt < 2; attempt++) {
        let r;
        try {
          r = await fetchImpl(await make(), { signal: AbortSignal.timeout(timeoutMs) });
        } catch (e) {
          throw new ReolinkError(`Camera unreachable: ${e.message}`, { status: 504 });
        }
        const type = r.headers.get("content-type") || "";
        if (r.ok && type.startsWith("image/")) {
          return Buffer.from(await r.arrayBuffer());
        }
        // Errors come back as JSON; an expired token gets one retry.
        let first = null;
        try {
          const data = await r.json();
          first = Array.isArray(data) ? data[0] : data;
        } catch {
          // not JSON
        }
        const detail = first?.error?.detail || `HTTP ${r.status}`;
        const err = new ReolinkError(`Camera refused Snap: ${detail}`, {
          rspCode: first?.error?.rspCode,
          cmd: "Snap",
          detail,
        });
        if (attempt === 0 && isLoginError(err)) {
          token = null;
          continue;
        }
        throw err;
      }
      throw new ReolinkError("Camera refused Snap");
    },
  };
}

module.exports = { createReolink, ReolinkError, PTZ_OPS };
