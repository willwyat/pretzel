#!/bin/bash
# Check the camera relay on the Pi: go2rtc, the lockdown, both streams and their
# codec, Wi-Fi and Tailscale. No sudo needed. Usage: ./scripts/camera-check.sh
set -uo pipefail

API=http://127.0.0.1:1984
ok() { printf '  \033[32mok\033[0m    %s\n' "$*"; }
bad() { printf '  \033[31mFAIL\033[0m  %s\n' "$*"; }
info() { printf '  ·     %s\n' "$*"; }
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

echo "go2rtc"
if systemctl is-active --quiet go2rtc 2>/dev/null; then ok "go2rtc.service is running"; else bad "go2rtc.service is not running (journalctl -u go2rtc -n 40)"; fi
if [ "$(curl -s -o /dev/null -w '%{http_code}' "$API/stream.html")" = 200 ]; then ok "API answers on $API"; else bad "API does not answer on $API"; fi
code="$(curl -s -o /dev/null -w '%{http_code}' "$API/api/config")"
if [ "$code" = 404 ]; then ok "config API is locked (404)"; else bad "/api/config answered $code: check allow_paths in camera/go2rtc.yaml"; fi

echo "Streams (a keyframe from each; the time includes waiting for the next one)"
for src in e1pro_sub e1pro; do
  start=$(date +%s%N)
  code="$(curl -s -m 15 -o "$tmp/$src.mp4" -w '%{http_code}' "$API/api/frame.mp4?src=$src")"
  ms=$(( ($(date +%s%N) - start) / 1000000 ))
  size=$(stat -c %s "$tmp/$src.mp4" 2>/dev/null || echo 0)
  if [ "$code" = 200 ] && [ "$size" -gt 0 ]; then
    if grep -aq avc1 "$tmp/$src.mp4"; then codec="H.264"; elif grep -aqE 'hvc1|hev1' "$tmp/$src.mp4"; then codec="H.265 (browsers handle it poorly over WebRTC: switch it to H.264 in the Reolink app)"; else codec="unknown codec"; fi
    ok "$src: keyframe in ${ms} ms, $((size / 1024)) KB, $codec"
  else
    bad "$src: no picture (HTTP $code). Check REOLINK_* in /etc/pretzel/camera.env and that RTSP is on in the camera"
  fi
done

echo "Wi-Fi"
if command -v iw >/dev/null; then
  iface="$(iw dev | awk '/Interface/ {print $2; exit}')"
  if [ -n "$iface" ]; then
    link="$(iw dev "$iface" link)"
    freq="$(awk '/freq:/ {print int($2)}' <<<"$link")"
    signal="$(awk '/signal:/ {print $2}' <<<"$link")"
    if [ -n "$freq" ] && [ "$freq" -ge 5000 ]; then ok "$iface on ${freq} MHz (5 GHz), signal ${signal} dBm"; else bad "$iface on ${freq:-?} MHz: prefer 5 GHz for the Pi"; fi
    ps="$(iw dev "$iface" get power_save 2>/dev/null | awk '{print $NF}')"
    if [ "$ps" = off ]; then ok "power save off"; else bad "power save is ${ps:-unknown}: it adds lag spikes (see camera/README.md)"; fi
  else
    info "no Wi-Fi interface"
  fi
else
  info "iw not installed"
fi

echo "Tailscale"
if command -v tailscale >/dev/null; then
  ts_ip="$(tailscale ip -4 2>/dev/null | head -1)"
  if [ -n "$ts_ip" ]; then ok "Tailscale IP $ts_ip (must equal PRETZEL_TAILSCALE_IP)"; else bad "Tailscale is not up"; fi
  name="$(tailscale status --json 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))' 2>/dev/null)"
  if tailscale serve status 2>/dev/null | grep -q '127.0.0.1:1984'; then
    ok "tailscale serve publishes go2rtc"
    [ -n "$name" ] && info "watch: https://$name/stream.html?src=e1pro_sub&mode=webrtc"
  else
    bad "tailscale serve is not set up: sudo tailscale serve --bg http://127.0.0.1:1984"
  fi
else
  bad "tailscale not installed"
fi
