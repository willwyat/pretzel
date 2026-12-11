"use strict";

// The camera over the tailnet: routes mounted at /camera on a listener bound to
// 127.0.0.1 (CAMERA_PORT, default 3002) and published by `tailscale serve`.
// Never mount these on pretzel-server's LAN port (3001) or behind remote-ui:
// the Tailscale identity header is only trustworthy when the sole way in is
// `tailscale serve`, which strips any copy a client sends.

const { readFileSync } = require("fs");
const { join } = require("path");
const express = require("express");
const { CameraError } = require("./camera");
const { ReolinkError } = require("./reolink");

const PAGE = join(__dirname, "..", "camera-ui", "index.html");

/** "a@x.com, B@y.com" → Set of lowercased logins. */
function parseLogins(raw) {
  return new Set(
    String(raw ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

/**
 * Allow only Tailscale logins in `allowed` (as passed by `tailscale serve`).
 * Empty list: the camera is off on the tailnet (503), never open to all.
 */
function tailscaleAuth(allowed) {
  return (req, res, next) => {
    if (allowed.size === 0) {
      return res.status(503).json({ error: "CAMERA_TAILSCALE_LOGINS is not set on the Pi" });
    }
    const login = String(req.get("Tailscale-User-Login") || "").trim().toLowerCase();
    if (!login || !allowed.has(login)) {
      return res.status(403).json({ error: "This Tailscale login may not use the camera" });
    }
    req.cameraUser = login;
    next();
  };
}

function createCameraRouter({ camera, authorize, log = console }) {
  const router = express.Router();
  router.use(authorize);
  router.use(express.json({ limit: "4kb" }));

  const fail = (res, e) => {
    const status =
      e instanceof CameraError || e instanceof ReolinkError ? e.status : 500;
    res.status(status).json({ error: e.message });
  };
  const handle = (fn) => async (req, res) => {
    try {
      res.json(await fn(req));
    } catch (e) {
      fail(res, e);
    }
  };

  let page = null;
  router.get("/", (req, res) => {
    if (!req.originalUrl.split("?")[0].endsWith("/")) {
      return res.redirect(301, `${req.baseUrl}/`);
    }
    try {
      page ??= readFileSync(PAGE, "utf8");
    } catch (e) {
      return res.status(500).type("text").send(`camera page missing: ${e.message}`);
    }
    res.set("Cache-Control", "no-store").type("html").send(page);
  });

  router.get("/status", handle(() => camera.status()));

  router.post(
    "/webrtc",
    express.text({ type: "application/sdp", limit: "64kb" }),
    async (req, res) => {
      const stream = String(req.query.stream || "sub");
      try {
        const answer = await camera.webrtcOffer(stream, req.body);
        log.log(`camera: ${req.cameraUser} watching ${stream}`);
        res.status(201).type("application/sdp").send(answer);
      } catch (e) {
        fail(res, e);
      }
    },
  );

  router.post(
    "/nudge",
    handle((req) => camera.nudge(req.body?.dir, Number(req.body?.ms))),
  );
  router.post("/stop", handle(() => camera.stop()));
  router.get("/presets", handle(async () => ({ presets: await camera.presets() })));
  router.post(
    "/presets/:id/goto",
    handle((req) => camera.gotoPreset(req.params.id)),
  );
  router.put(
    "/presets/:id",
    handle(async (req) => {
      const saved = await camera.savePreset(req.params.id, req.body?.name);
      log.log(`camera: ${req.cameraUser} saved preset ${saved.id} "${saved.name}"`);
      return saved;
    }),
  );

  router.get("/snapshot", async (req, res) => {
    try {
      const jpeg = await camera.snapshot();
      res.set("Cache-Control", "no-store").type("image/jpeg").send(jpeg);
    } catch (e) {
      fail(res, e);
    }
  });

  return router;
}

/** The tailnet listener's app: /camera/* only. */
function createCameraApp({ camera, allowedLogins, log = console }) {
  const app = express();
  app.disable("x-powered-by");
  app.get("/", (req, res) => res.redirect(302, "/camera/"));
  app.use(
    "/camera",
    createCameraRouter({ camera, authorize: tailscaleAuth(allowedLogins), log }),
  );
  return app;
}

module.exports = { parseLogins, tailscaleAuth, createCameraRouter, createCameraApp };
