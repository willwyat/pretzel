#!/bin/bash
# Install a pinned go2rtc release to /usr/local/bin/go2rtc, checking its SHA-256.
# Run on the Pi (Pi 5 = linux_arm64): ./scripts/install-go2rtc.sh
# Re-run after changing VERSION below to upgrade, then: sudo systemctl restart go2rtc
set -euo pipefail

VERSION=1.10.0
case "$(uname -m)" in
  aarch64 | arm64)
    ASSET=go2rtc_linux_arm64
    SHA256=60cf1bd3fa7fe6fbcbcba94fc61fc628a7576b14e4b485609b68160c86900b58
    ;;
  x86_64)
    ASSET=go2rtc_linux_amd64
    SHA256=4446615151954aa0dd107f69f93cbc643058d891c685c02ac93c385c67c5b922
    ;;
  *)
    echo "No pinned go2rtc build for $(uname -m)" >&2
    exit 1
    ;;
esac

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

echo "Downloading go2rtc v$VERSION ($ASSET)…"
curl -fsSL -o "$tmp/go2rtc" \
  "https://github.com/AlexxIT/go2rtc/releases/download/v$VERSION/$ASSET"
echo "$SHA256  $tmp/go2rtc" | sha256sum -c --quiet -
sudo install -m 755 "$tmp/go2rtc" /usr/local/bin/go2rtc
/usr/local/bin/go2rtc -version
