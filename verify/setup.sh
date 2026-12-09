#!/usr/bin/env bash
# Reproduces the verification environment when there is no root access.
# Installs npm deps, Playwright Chromium, and the shared libraries Chromium
# needs (fetched from the Debian archive and unpacked locally).
set -euo pipefail
cd "$(dirname "$0")"

npm install --no-audit --no-fund esbuild@0.25.0 source-map@0.7.4 playwright@1.65.2
npx playwright install chromium

ARCH="$(dpkg --print-architecture 2>/dev/null || uname -m)"
case "$ARCH" in
  aarch64|arm64) DEB_ARCH=arm64; LIBDIR=aarch64-linux-gnu ;;
  x86_64|amd64)  DEB_ARCH=amd64;  LIBDIR=x86_64-linux-gnu ;;
  *) echo "unsupported arch: $ARCH"; exit 1 ;;
esac

if ldd "$(find "$HOME/.cache/ms-playwright" -name chrome-headless-shell -type f | head -1)" 2>/dev/null | grep -q "not found"; then
  echo "Fetching Chromium shared libraries from the Debian archive…"
  IDX=/tmp/pkg-index.txt
  curl -s "https://deb.debian.org/debian/dists/bookworm/main/binary-${DEB_ARCH}/Packages.gz" | zcat > "$IDX"
  mkdir -p .syslibs ubuntu-debs
  python3 - "$DEB_ARCH" "$IDX" <<'PY'
import sys, subprocess, os, re
arch, idx = sys.argv[1], sys.argv[2]
want = ['libnspr4','libnss3','libatk1.0-0','libdbus-1-3','libxcomposite1','libxdamage1',
        'libxfixes3','libxrandr2','libgbm1','libxkbcommon0','libasound2','libatspi2.0-0',
        'libatk-bridge2.0-0','libcups2','libpango-1.0-0','libcairo2','libdrm2',
        'libwayland-server0','libxi6']
found={}; cur={}
for line in open(idx, errors='ignore'):
    line=line.rstrip('\n')
    if not line:
        if cur.get('Package') in want: found[cur['Package']]=cur.get('Filename')
        cur={}; continue
    if ': ' in line:
        k,v=line.split(': ',1); cur[k]=v
for p in want:
    fn=found.get(p)
    if not fn: print('missing', p); continue
    out='/tmp/'+os.path.basename(fn)
    subprocess.run(['curl','-s','-o',out,'https://deb.debian.org/debian/'+fn],check=True)
PY
  for d in /tmp/libnspr4*.deb /tmp/libnss3*.deb /tmp/libatk1.0*.deb /tmp/libdbus-1*.deb \
           /tmp/libxcomposite1*.deb /tmp/libxdamage1*.deb /tmp/libxfixes3*.deb /tmp/libxrandr2*.deb \
           /tmp/libgbm1*.deb /tmp/libxkbcommon0*.deb /tmp/libasound2*.deb /tmp/libatspi2.0*.deb \
           /tmp/libatk-bridge2.0*.deb /tmp/libcups2*.deb /tmp/libpango-1.0*.deb /tmp/libcairo2*.deb \
           /tmp/libdrm2*.deb /tmp/libwayland-server0*.deb /tmp/libxi6*.deb; do
    [ -e "$d" ] || continue
    ( cd .syslibs && ar x "$d" && tar xf data.tar.* && rm -f data.tar.* control.tar.* debian-binary )
  done
  LDI=".syslibs/usr/lib/${LIBDIR}"; [ -d "$LDI" ] || LDI=".syslibs/usr/lib"
  for so in "libXcomposite.so.1.0.0:libXcomposite.so.1" "libXdamage.so.1.1.0:libXdamage.so.1" \
            "libXfixes.so.3.1.0:libXfixes.so.3" "libXrandr.so.2.2.0:libXrandr.so.2" \
            "libasound.so.2.0.0:libasound.so.2" "libatk-1.0.so.0.24609.1:libatk-1.0.so.0" \
            "libatk-bridge-2.0.so.0.0.0:libatk-bridge-2.0.so.0" "libatspi.so.0.0.1:libatspi.so.0" \
            "libcairo.so.2.11600.0:libcairo.so.2" "libdbus-1.so.3.32.4:libdbus-1.so.3" \
            "libdrm.so.2.4.0:libdrm.so.2" "libgbm.so.1.0.0:libgbm.so.1" \
            "libpango-1.0.so.0.5000.12:libpango-1.0.so.0" "libxkbcommon.so.0.0.0:libxkbcommon.so.0"; do
    src="${so%%:*}"; dst="${so##*:}"
    [ -e "$LDI/$src" ] && ln -sf "$src" "$LDI/$dst"
  done
  WSERVER=$(ls "$LDI"/libwayland-server.so.0.* 2>/dev/null | head -1); [ -n "$WSERVER" ] && ln -sf "$(basename "$WSERVER")" "$LDI/libwayland-server.so.0"
  XI=$(ls "$LDI"/libXi.so.6.* 2>/dev/null | head -1); [ -n "$XI" ] && ln -sf "$(basename "$XI")" "$LDI/libXi.so.6"
fi

echo "Environment ready. Build with: node build.mjs ; verify with: node verify/e2e.mjs"
