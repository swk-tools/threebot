#!/bin/sh
# Install Threebot:  curl -fsSL https://raw.githubusercontent.com/swk-tools/threebot/main/install.sh | sh
# Nightly channel:   curl -fsSL https://raw.githubusercontent.com/swk-tools/threebot/main/install.sh | sh -s -- --nightly
#
# Downloads a release from GitHub, checks it against the release's SHA256SUMS, and installs it in
# $THREEBOT_HOME/runtime/versions/<version>, with `current` pointing at it, like T3 Code's installer.
# Then run `threebot up` to set it up and start it in the background.
#
# Settings (environment variables):
#   THREEBOT_VERSION           exact version to install (default: newest release)
#   THREEBOT_CHANNEL           release channel: stable or nightly (default: stable; preview aliases nightly)
#   THREEBOT_HOME              data and installs (default: ~/.threebot)
#   THREEBOT_INSTALL_BIN_DIR   where the `threebot` command goes (default: ~/.local/bin)
#   THREEBOT_RELEASE_BASE_URL  download mirror; files are read from <base>/v<version>/
set -eu

REPO="swk-tools/threebot"
HOME_DIR="${THREEBOT_HOME:-$HOME/.threebot}"
BIN_DIR="${THREEBOT_INSTALL_BIN_DIR:-$HOME/.local/bin}"
BASE_URL="${THREEBOT_RELEASE_BASE_URL:-https://github.com/$REPO/releases/download}"

say() { printf '%s\n' "$*"; }
die() { printf 'threebot install: %s\n' "$*" >&2; exit 1; }

CHANNEL="${THREEBOT_CHANNEL:-stable}"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --nightly|--preview)
      CHANNEL="nightly"
      ;;
    --stable)
      CHANNEL="stable"
      ;;
    --channel)
      [ "$#" -ge 2 ] || die "--channel requires stable or nightly"
      shift
      CHANNEL="$1"
      ;;
    --channel=*)
      CHANNEL="${1#--channel=}"
      ;;
    --help|-h)
      say "Usage: install.sh [--nightly | --stable | --channel <stable|nightly>]"
      exit 0
      ;;
    *)
      die "unknown option: $1"
      ;;
  esac
  shift
done
case "$CHANNEL" in
  stable) CHANNEL="stable" ;;
  nightly|preview) CHANNEL="nightly" ;;
  *) die "unknown channel: $CHANNEL (expected stable or nightly)" ;;
esac

fetch() { # fetch <url> <file>
  if command -v curl >/dev/null 2>&1; then curl -fsSL --retry 3 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then wget -q -O "$2" "$1"
  else die "needs curl or wget"; fi
}
sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  else die "needs sha256sum or shasum"; fi
}

# Threebot runs on Node next to T3 Code.
command -v node >/dev/null 2>&1 || die "Node.js 22.18 or newer is required: https://nodejs.org"
command -v npm >/dev/null 2>&1 || die "npm is required (it comes with Node.js)"
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=18)?0:1)' \
  || die "Node.js 22.18 or newer is required; this is $(node --version)"
command -v tar >/dev/null 2>&1 || die "needs tar"

VERSION="${THREEBOT_VERSION:-}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT INT TERM
if [ -z "$VERSION" ]; then
  if [ "$CHANNEL" = "nightly" ]; then
    RELEASES_URL="${THREEBOT_RELEASES_URL:-https://api.github.com/repos/$REPO/releases?per_page=50}"
    fetch "$RELEASES_URL" "$TMP/releases.json" || die "couldn't list releases"
    VERSION="$(node --input-type=commonjs - "$TMP/releases.json" "${THREEBOT_RELEASE_BASE_URL:+1}" <<'EOF'
const fs = require("node:fs");
const list = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const mirror = process.argv[3] === "1";
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const NUM = /^\d+$/;
const cmp = (a, b) => {
  const x = SEMVER.exec(a), y = SEMVER.exec(b);
  for (let i = 1; i <= 3; i++) if (+x[i] !== +y[i]) return +x[i] - +y[i];
  if (!x[4] || !y[4]) return x[4] ? -1 : y[4] ? 1 : 0;
  const pa = x[4].split("."), pb = y[4].split(".");
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    if (pa[i] === pb[i]) continue;
    const na = NUM.test(pa[i]), nb = NUM.test(pb[i]);
    if (na && nb) return BigInt(pa[i]) < BigInt(pb[i]) ? -1 : 1;
    if (na !== nb) return na ? -1 : 1;
    return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
};
const hasAssets = (r, v) => {
  if (mirror) return true;
  const names = new Set((r.assets || []).map((a) => a && a.name));
  return names.has(`threebot-${v}.tar.gz`) && names.has("SHA256SUMS");
};
const prereleases = (Array.isArray(list) ? list : [])
  .filter((r) => r && !r.draft && typeof r.tag_name === "string")
  .map((r) => ({ r, v: r.tag_name.replace(/^v/, "") }))
  .filter(({ r, v }) => SEMVER.test(v) && (r.prerelease || v.includes("-")) && hasAssets(r, v));
const nightlies = prereleases.filter(({ v }) => /-nightly\.\d{8}\.\d+$/.test(v));
const pool = nightlies.length ? nightlies : prereleases;
pool.sort((a, b) => cmp(b.v, a.v));
if (pool[0]) process.stdout.write(pool[0].v);
EOF
)"
    [ -n "$VERSION" ] || die "couldn't find a nightly release"
  else
    RELEASES_URL="${THREEBOT_RELEASES_URL:-https://api.github.com/repos/$REPO/releases/latest}"
    fetch "$RELEASES_URL" "$TMP/latest.json" || die "couldn't find the latest release"
    VERSION="$(node --input-type=commonjs - "$TMP/latest.json" <<'EOF'
const fs = require("node:fs");
const data = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (Array.isArray(data)) {
  const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
  const stables = data
    .filter((r) => r && !r.draft && !r.prerelease && typeof r.tag_name === "string")
    .map((r) => r.tag_name.replace(/^v/, ""))
    .filter((v) => SEMVER.test(v))
    .sort((a, b) => {
      const x = a.split(".").map(Number), y = b.split(".").map(Number);
      for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] - x[i];
      return 0;
    });
  if (stables[0]) process.stdout.write(stables[0]);
} else if (data && typeof data.tag_name === "string") {
  process.stdout.write(data.tag_name.replace(/^v/, ""));
}
EOF
)"
    [ -n "$VERSION" ] || die "couldn't read the latest release"
  fi
fi
VERSION="${VERSION#v}"
ARCHIVE="threebot-$VERSION.tar.gz"

say "Downloading Threebot $VERSION"
fetch "$BASE_URL/v$VERSION/$ARCHIVE" "$TMP/$ARCHIVE" || die "download failed: $BASE_URL/v$VERSION/$ARCHIVE"
fetch "$BASE_URL/v$VERSION/SHA256SUMS" "$TMP/SHA256SUMS" || die "download failed: SHA256SUMS"
EXPECTED="$(awk -v f="$ARCHIVE" '$2==f || $2=="*"f {print $1}' "$TMP/SHA256SUMS")"
[ -n "$EXPECTED" ] || die "SHA256SUMS has no entry for $ARCHIVE"
ACTUAL="$(sha256 "$TMP/$ARCHIVE")"
[ "$EXPECTED" = "$ACTUAL" ] || die "checksum mismatch for $ARCHIVE (expected $EXPECTED, got $ACTUAL)"

VERSIONS="$HOME_DIR/runtime/versions"
TARGET="$VERSIONS/$VERSION"
mkdir -p "$VERSIONS"
if [ ! -f "$TARGET/.install-complete" ]; then
  STAGING="$(mktemp -d "$VERSIONS/.staging-XXXXXX")"
  tar -xzf "$TMP/$ARCHIVE" -C "$STAGING" --strip-components=1
  say "Installing server dependencies"
  (cd "$STAGING/server" && npm ci --omit=dev --no-audit --no-fund --loglevel=error) || { rm -rf "$STAGING"; die "npm ci failed"; }
  date > "$STAGING/.install-complete"
  rm -rf "$TARGET"
  mv "$STAGING" "$TARGET"
fi

# `current` is the version the service runs; the one it replaces stays as `previous`.
RUNTIME="$HOME_DIR/runtime"
if [ -L "$RUNTIME/current" ] && [ "$(readlink "$RUNTIME/current")" != "$TARGET" ]; then
  ln -sfn "$(readlink "$RUNTIME/current")" "$RUNTIME/previous"
fi
ln -sfn "$TARGET" "$RUNTIME/current"

mkdir -p "$BIN_DIR"
NODE="$(command -v node)"
cat > "$BIN_DIR/threebot" <<EOF
#!/bin/sh
# Written by the Threebot installer: runs the installed version.
THREEBOT_HOME="\${THREEBOT_HOME:-$HOME_DIR}" exec "$NODE" "$RUNTIME/current/server/cli.mjs" "\$@"
EOF
chmod 755 "$BIN_DIR/threebot"

say ""
say "Threebot $VERSION is installed."
case ":$PATH:" in *":$BIN_DIR:"*) ;; *) say "Add $BIN_DIR to your PATH, or run $BIN_DIR/threebot directly." ;; esac
say "Next: run \`threebot up\` — it installs T3 Code automatically if needed, starts Threebot in the background, and guides you through setting up an AI provider."
