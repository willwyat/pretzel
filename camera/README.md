# Camera: Reolink E1 Pro

Live view and pan/tilt of the NYC camera from anywhere, about half a second behind real time.
The plan has three phases (the full plan is `docs/CAMERA.md` in wyat-ai):

1. **go2rtc relay** (2.5.0): the camera's H.264 as WebRTC, no re-encoding.
2. **Camera API in pretzel-server** (2.6.0, this page): pan/tilt, presets, snapshot and the video
   offer, plus a test page reachable over the tailnet at `https://pretzel.<tailnet>.ts.net/camera/`.
3. **Wyat** (next): the `/camera` page in Wyat for Will and Aurora, with no Tailscale needed.
   The Pi opens one outgoing connection to Wyat; video still goes straight from the Pi to the browser.

```
Browser on the tailnet ──HTTPS──▶ tailscale serve ──▶ 127.0.0.1:3002  pretzel-server /camera/*
        ▲                                                   │                 │
        │                                                   │ offer/answer    │ pan/tilt, presets, snapshot
        │                                                   ▼                 ▼
        └────── WebRTC video (UDP 8555, direct) ───── go2rtc (127.0.0.1:1984) ◀─RTSP─ E1 Pro (LAN, HTTP API)
```

- **go2rtc** turns the camera's stream into WebRTC. Its API is on localhost and is not
  published: pretzel-server is its only client and can ask only for the two streams, `sub`
  (640×360, the default view, under 1 Mbps) and `main` (4MP, 3–6 Mbps). No audio yet: the
  camera sends AAC, which WebRTC can't carry without transcoding.
- **pretzel-server** serves the camera on **its own port, `127.0.0.1:3002`**, not on 3001,
  which anyone on the Wi-Fi can reach (directly or through remote-ui on 8080).
  `tailscale serve` publishes it and passes each viewer's Tailscale login. Serve strips any
  copy a client sends, so only logins in `CAMERA_TAILSCALE_LOGINS` get in.
- **Pan/tilt is hold-to-move with a dead man's switch.** While a direction is held, the page
  sends a nudge every 250 ms. The Pi stops the camera 400 ms after the last one, so letting
  go, closing the tab or losing the connection all stop it.
- **The media port** (8555) is bound to the Pi's Tailscale IP only.

| File | Role |
|------|------|
| [go2rtc.yaml](go2rtc.yaml) | go2rtc config, read from the checkout (no secrets in it) |
| [camera.env.example](camera.env.example) | camera address and password, Pi's Tailscale IP, allowed logins → `/etc/pretzel/camera.env` (read by go2rtc and pretzel-server) |
| [go2rtc.service.example](go2rtc.service.example) | systemd unit for go2rtc |
| [../pretzel-server/lib/reolink.js](../pretzel-server/lib/reolink.js) | the camera's HTTP API: one reused login token, pan/tilt, presets, snapshot, device info |
| [../pretzel-server/lib/camera.js](../pretzel-server/lib/camera.js) | camera commands without a transport attached (phase 3 reuses them for Wyat) |
| [../pretzel-server/lib/cameraRouter.js](../pretzel-server/lib/cameraRouter.js) | `/camera/*` on 127.0.0.1:3002 and the Tailscale login check |
| [../pretzel-server/camera-ui/index.html](../pretzel-server/camera-ui/index.html) | test page: player, direction pad, presets, snapshot, delay readout |
| [../scripts/install-go2rtc.sh](../scripts/install-go2rtc.sh) | installs a pinned go2rtc (v1.10.0), checking its SHA-256 |
| [../scripts/camera-check.sh](../scripts/camera-check.sh) | checks go2rtc, the lockdown, both streams and their codec, the camera API, Wi-Fi, Tailscale |

## 1. Camera (Reolink app)

1. Join it to the home Wi-Fi and **reserve its IP** on the router.
2. **Strong admin password, letters and digits only.** It goes inside go2rtc's `rtsp://` URL
   and, unchanged, to the camera's HTTP API, so it can't be URL-encoded for one and not the other.
3. **Turn on RTSP and HTTP:** Device settings → Network → Advanced → Server Settings /
   Port Settings. Newer firmware ships with them off. Turn **UPnP off** there too, and don't
   forward any ports to the camera.
4. **Encoding:** H.264 on both streams. **I-frame interval** as low as offered (1× frame
   rate): a viewer's picture starts at the next keyframe. If you have Reolink Client on a
   computer, these settings are under Stream.
5. Optional: turn on the **time OSD** (with seconds), which makes the delay easy to see.

## 2. Pi Wi-Fi (Pretzel is on Wi-Fi)

The video crosses the air twice (camera → router → Pi), then once more on its way out
(Pi → router → internet), so give the Pi a good link:

- **5 GHz** if the router offers it (the Pi 5 has it). The camera can stay on 2.4 GHz if its
  signal is better there.
- **Power save off.** Raspberry Pi OS turns Wi-Fi power saving on, which causes lag spikes:

```bash
nmcli -t -f NAME,TYPE connection show --active        # the wireless connection's name
sudo nmcli connection modify "<name>" 802-11-wireless.powersave 2   # 2 = off
sudo nmcli connection up "<name>"
iw dev wlan0 get power_save                           # Power save: off
```

## 3. go2rtc and pretzel-server

```bash
cd ~/pretzel && git pull
./scripts/install-go2rtc.sh
sudo install -D -m 600 -o root -g root camera/camera.env.example /etc/pretzel/camera.env
tailscale ip -4                     # → PRETZEL_TAILSCALE_IP
sudo nano /etc/pretzel/camera.env   # REOLINK_HOST, REOLINK_PASSWORD, PRETZEL_TAILSCALE_IP,
                                    # CAMERA_TAILSCALE_LOGINS (yours and Aurora's, comma-separated)
sudo cp camera/go2rtc.service.example /etc/systemd/system/go2rtc.service
sudo nano /etc/systemd/system/go2rtc.service   # User and the config path if not pi / ~/pretzel
sudo systemctl daemon-reload && sudo systemctl enable --now go2rtc
```

Give **pretzel-server** the same file: add this line under `[Service]` in
`/etc/systemd/system/pretzel-server.service` (the leading `-` means "skip if missing"):

```ini
EnvironmentFile=-/etc/pretzel/camera.env
```

```bash
sudo systemctl daemon-reload && sudo systemctl restart pretzel-server
journalctl -u pretzel-server -n 20 --no-pager | grep -i camera
#   Camera listening on 127.0.0.1:3002 (publish with tailscale serve)
```

The go2rtc unit waits for `tailscale0` before starting (go2rtc binds the media port to the
Tailscale IP once, at start) and restarts with `tailscaled`.

Optional settings in `camera.env`:
- `CAMERA_PORT`: the localhost port, default 3002.
- `REOLINK_HTTP_PORT`: if the camera's HTTP isn't on port 80.
- `CAMERA_PTZ_SPEED`: 1–64, default 32.
- `GO2RTC_URL`: default `http://127.0.0.1:1984`.

## 4. Tailscale

1. In the Tailscale admin console, turn on **MagicDNS** and **HTTPS certificates** (DNS page).
2. Publish the camera on the tailnet (check `tailscale serve status` first in case 443 is used):
   `sudo tailscale serve --bg http://127.0.0.1:3002`
3. **Direct path from Hong Kong:** on the HK device, `tailscale ping pretzel`. You want
   `pong … via <ip>:<port>`. `via DERP(hkg)` or `via DERP(nyc)` means traffic is relayed and
   slower. Forwarding **UDP 41641** on the home router to the Pi usually makes it direct.
4. **Aurora (optional):** she'll use Wyat once phase 3 lands and won't need Tailscale. To use the
   tailnet page before then, share the Pi with her Tailscale account (Machines → pretzel →
   Share) and put her login in `CAMERA_TAILSCALE_LOGINS`. A shared user can reach every port
   on the Pi unless the tailnet policy says otherwise, so limit her to the camera ports. If
   the policy still has the default allow-all rule, change its `src` from `"*"` to
   `"autogroup:member"`, then add:

   ```json
   "hosts": { "pretzel": "100.x.y.z" },
   "grants": [
     { "src": ["autogroup:shared"], "dst": ["pretzel"], "ip": ["tcp:443", "tcp:8555", "udp:8555"] }
   ]
   ```

   (Use the policy editor's preview to confirm what she can reach.)

## 5. Check and use

```bash
./scripts/camera-check.sh
```

Then open **`https://pretzel.<tailnet>.ts.net/camera/`** on a device on the tailnet:

- **Video:** Sub / Main 4MP. The readout shows resolution, frame rate, round-trip time and the
  browser's buffer.
- **Moving:** hold an arrow on the pad (or an arrow key). Stop is in the middle.
- **Presets:** tap one to go there. To add one, point the camera, then Save with an id (0–63)
  and a name.
- **Snapshot:** a full-resolution JPEG from the camera.

**Delay:** compare the camera's OSD clock with your phone's clock (both are network-synced).
Expect about 0.4–0.6 s from Hong Kong: about 0.1 s each way on the link, plus camera encoding
and browser buffering. A pan/tilt command reaches the camera in about one round trip
(rtt in the readout). If the picture is glitchy, try the HTTP-FLV sources commented in
`go2rtc.yaml`.

### Camera API (127.0.0.1:3002, via tailscale serve)

| Route | |
|-------|---|
| `GET /camera/` | test page |
| `GET /camera/status` | camera model and firmware (or the error), go2rtc up, current move |
| `POST /camera/webrtc?stream=sub\|main` | body: SDP offer (`application/sdp`); answers 201 with the SDP answer |
| `POST /camera/nudge` `{dir, ms}` | dir: `up` `down` `left` `right` `up-left` `up-right` `down-left` `down-right`; ms 100–1500 (default 400), then the Pi stops it |
| `POST /camera/stop` | stop now |
| `GET /camera/presets` | `{ presets: [{ id, name }] }` |
| `POST /camera/presets/:id/goto` | go to a preset |
| `PUT /camera/presets/:id` `{name}` | save the current position as preset `id` (0–63) |
| `GET /camera/snapshot` | JPEG |

Every route needs a `Tailscale-User-Login` in `CAMERA_TAILSCALE_LOGINS` (403 otherwise; 503 if
the list is empty). pretzel-server logs who started watching and who saved presets.

## Security notes

- **go2rtc:** runs only the modules viewing needs (`exec`, `echo`, `expr` and `ffmpeg` are
  off, so it can't be made to run commands). Its API answers only WebRTC offers and a
  keyframe, on localhost. The unit runs it with a read-only view of the system.
- **What viewers can ask for:** pretzel-server passes offers only for the fixed `sub` and
  `main` streams, so nobody can point go2rtc at another address. Pan/tilt directions, nudge
  length, preset ids and names are all checked.
- **Where the camera isn't:** the camera routes are not on pretzel-server's LAN port (3001)
  or behind remote-ui (8080), and must stay that way. The login check is only trustworthy
  because `tailscale serve` is the only way in to 3002.
- **Credentials:** the camera password lives only in `/etc/pretzel/camera.env` (root, 600).
  pretzel-server logs in once and reuses the token, as the camera allows few sessions.
