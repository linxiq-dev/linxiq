#!/usr/bin/env bash
# Publish a Windows installer (built with build.ps1) to the Remote server's resource hosting, where every linxiq
# computer updates itself from (update.js, createAutoUpdate):
#
#   products/linxiq-computer/windows/publish.sh <linxiq-setup-<version>.exe>
#
# Writes linxiq-windows/<version>/<installer> and SHA256SUMS, then linxiq-windows/current/release.json last
# (the release the computers install). The upload runs on the server itself over SSH: the publish token stays in
# its .env, never printed or copied. The browser extension entry of the release before is kept. A version that is
# not newer than the published one is refused (computers only move forward).
#
#   LINXIQ_PUBLISH_HOST   SSH destination of the server   (default operator@remote.example.com)
#   LINXIQ_PUBLISH_DIR    its Remote deployment directory  (default /opt/ds-harness-remote)
#   LINXIQ_SERVER         its public address               (default http://127.0.0.1:8080)
set -euo pipefail

setup=${1:-}
[ -f "$setup" ] || { echo "Usage: $0 <linxiq-setup-<version>.exe>" >&2; exit 2; }
name=$(basename "$setup")
version=${name#linxiq-setup-}; version=${version%.exe}
[[ $name =~ ^linxiq-setup-[0-9]+\.[0-9]+\.[0-9]+[A-Za-z0-9.-]*\.exe$ ]] || { echo "Not a linxiq-setup-<version>.exe: $name" >&2; exit 2; }
host=${LINXIQ_PUBLISH_HOST:-operator@remote.example.com}
dir=${LINXIQ_PUBLISH_DIR:-/opt/ds-harness-remote}
server=${LINXIQ_SERVER:-http://127.0.0.1:8080}

sum=$(shasum -a 256 "$setup" | cut -d' ' -f1)
current=$(curl -fsS --max-time 30 "$server/api/v1/resources/linxiq-windows/current/release.json" || echo '{}')
release=$(node --input-type=module -e '
  const [current, version, installer, sha256, commit] = process.argv.slice(1)
  const before = JSON.parse(current)
  const parts = v => String(v ?? "0").split(/[.+-]/).slice(0, 3).map(n => Number.parseInt(n, 10) || 0)
  const [a, b] = [parts(version), parts(before.version)]
  const newer = a.findIndex((n, i) => n !== b[i])
  if (before.version && (newer < 0 || a[newer] < b[newer])) { console.error(`${version} is not newer than the published ${before.version}`); process.exit(1) }
  console.log(JSON.stringify({ version, installer, sha256, ...(before.browser ? { browser: before.browser } : {}), commit }))
' "$current" "$version" "$name" "$sum" "$(git -C "$(dirname "$0")" rev-parse --short HEAD 2>/dev/null || echo unknown)")

remote="$dir/release-linxiq-$version"
ssh "$host" "mkdir -p '$remote'"
scp -q "$setup" "$host:$remote/$name"
printf '%s  %s\n' "$sum" "$name" | ssh "$host" "cat > '$remote/SHA256SUMS'"
printf '%s\n' "$release" | ssh "$host" "cat > '$remote/release.json'"
ssh "$host" bash -s -- "$dir" "$version" "$name" <<'REMOTE'
set -euo pipefail
dir=$1 version=$2 name=$3
cd "$dir/release-linxiq-$version"
sha256sum -c --quiet SHA256SUMS
TOKEN=$(grep '^DSH_SERVER_PUBLISH_TOKEN=' "$dir/.env" | cut -d= -f2-)
put() {
  sum=$(sha256sum "$1" | cut -d' ' -f1)
  curl -fsS --max-time 900 -X PUT -H "authorization: Bearer $TOKEN" -H "content-type: application/octet-stream" -H "x-content-sha256: $sum" \
    --data-binary "@$1" "http://127.0.0.1:8080/api/v1/resources/$2" -o /dev/null
  echo "published $2"
}
put "$name" "linxiq-windows/$version/$name"
put SHA256SUMS "linxiq-windows/$version/SHA256SUMS"
put release.json linxiq-windows/current/release.json
REMOTE
echo "linxiq $version: $server/api/v1/resources/linxiq-windows/$version/$name"
