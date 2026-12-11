# Camera: Reolink E1 Pro over the tailnet

Live view of the NYC camera from anywhere (Hong Kong included) at roughly half a second
behind real time. Phase 1 of the camera plan: video only, viewed with go2rtc's own player.
Pan/tilt (pretzel-server, phase 2) and the Wyat page (phase 3) come next.

```
Phone / laptop on Tailscale ──WebRTC (UDP 8555, WireGuard, direct)──▶ Pretzel Pi ──RTSP (LAN)──▶ E1 Pro
            └──── HTTPS signalling: https://pretzel.<tailnet>.ts.net (tailscale serve) ────┘
```

- **go2rtc** on the Pi takes the camera's H.264 stream and passes it on as WebRTC with no
  re-encoding (light on the Pi).
- **Only the tailnet** sees it: go2rtc's API is on `127.0.0.1:1984` and is published by
  `tailscale serve`; the media port 8555 is bound to the Pi's Tailscale IP, not the home Wi-Fi.
- **No exit node** is needed. The viewing device only has to be connected to Tailscale.
- Streams: `e1pro_sub` (640×360, the default view: opens fast, under 1 Mbps) and `e1pro`
  (4MP main stream, 3–6 Mbps). No audio yet: the camera sends AAC, which WebRTC can't carry
  without transcoding.

| File | Role |
|------|------|
| [go2rtc.yaml](go2rtc.yaml) | go2rtc config, read from the checkout (no secrets in it) |
| [camera.env.example](camera.env.example) | camera address and password, Pi's Tailscale IP → `/etc/pretzel/camera.env` |
| [go2rtc.service.example](go2rtc.service.example) | systemd unit |
| [../scripts/install-go2rtc.sh](../scripts/install-go2rtc.sh) | installs a pinned go2rtc (v1.10.0), checking its SHA-256 |
| [../scripts/camera-check.sh](../scripts/camera-check.sh) | checks go2rtc, the lockdown, both streams and their codec, Wi-Fi, Tailscale |

## 1. Camera (Reolink app)

1. Join it to the home Wi-Fi and **reserve its IP** on the router.
2. **Strong admin password**, letters and digits only (it goes inside an `rtsp://` URL).
3. **Turn on RTSP** (and HTTP): Device settings → Network → Advanced → Server Settings /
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

## 3. go2rtc

```bash
cd ~/pretzel && git pull
./scripts/install-go2rtc.sh
sudo install -D -m 600 -o root -g root camera/camera.env.example /etc/pretzel/camera.env
tailscale ip -4                     # put this in PRETZEL_TAILSCALE_IP
sudo nano /etc/pretzel/camera.env   # REOLINK_HOST, REOLINK_PASSWORD, PRETZEL_TAILSCALE_IP
sudo cp camera/go2rtc.service.example /etc/systemd/system/go2rtc.service
sudo nano /etc/systemd/system/go2rtc.service   # User and the config path if not pi / ~/pretzel
sudo systemctl daemon-reload && sudo systemctl enable --now go2rtc
journalctl -u go2rtc -n 30 --no-pager
```

The unit waits for `tailscale0` before starting (go2rtc binds the media port to the
Tailscale IP once, at start) and restarts with `tailscaled`.

## 4. Tailscale

1. In the Tailscale admin console, turn on **MagicDNS** and **HTTPS certificates** (DNS page).
2. Publish go2rtc on the tailnet (check `tailscale serve status` first in case 443 is used):
   `sudo tailscale serve --bg http://127.0.0.1:1984`
3. **Direct path from Hong Kong:** on the HK device, `tailscale ping pretzel`. You want
   `pong … via <ip>:<port>`. `via DERP(hkg)` or `via DERP(nyc)` means traffic is relayed and
   slower. Forwarding **UDP 41641** on the home router to the Pi usually makes it direct.
4. **Aurora:** share the Pi with her Tailscale account (Machines → pretzel → Share) and have
   her install Tailscale. A shared user can reach every port on the Pi unless the tailnet
   policy says otherwise, so limit her to the camera ports. If the policy still has the
   default allow-all rule, change its `src` from `"*"` to `"autogroup:member"`, then add:

   ```json
   "hosts": { "pretzel": "100.x.y.z" },
   "grants": [
     { "src": ["autogroup:shared"], "dst": ["pretzel"], "ip": ["tcp:443", "tcp:8555", "udp:8555"] }
   ]
   ```

   (Use the policy editor's preview to confirm what she can reach.)

## 5. Check and watch

```bash
./scripts/camera-check.sh
```

Then, on a device on the tailnet:

- `https://pretzel.<tailnet>.ts.net/stream.html?src=e1pro_sub&mode=webrtc`: sub stream
- `https://pretzel.<tailnet>.ts.net/stream.html?src=e1pro&mode=webrtc`: main stream

**Delay:** compare the camera's OSD clock with your phone's clock (both are network-synced).
Expect about 0.4–0.6 s from Hong Kong: about 0.1 s each way on the link, plus camera encoding
and browser buffering. On a desktop, `chrome://webrtc-internals` shows the round-trip time
and the jitter buffer. If the picture is glitchy, try the HTTP-FLV sources commented in
`go2rtc.yaml`.

## Security notes

- go2rtc runs only the modules viewing needs (`exec`, `echo`, `expr` and `ffmpeg` are off,
  so a request can't make it run commands), and its API answers only the player pages,
  WebRTC signalling and a keyframe (`/api/config`, `/api/streams`, `/api/restart` are 404).
  The unit runs it with a read-only view of the system.
- **Still open until phase 2:** someone who can reach the Pi on the tailnet can ask go2rtc
  to open another `rtsp://` or `http://` address, or swap what a stream points at. Phase 2
  puts pretzel-server in front of go2rtc, with fixed stream names and a check of who is
  asking (`tailscale serve` passes the Tailscale login).
- **Don't** proxy the camera through remote-ui (8080): anyone on the home Wi-Fi can open it.
