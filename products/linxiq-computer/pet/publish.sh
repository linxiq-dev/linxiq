#!/usr/bin/env bash
# Pack the desktop pet's character frames and publish them to the Remote server's resource hosting, where a linxiq
# computer downloads them when its person switches 小糯米 on (pet.js). They are not part of the installers.
#
#   products/linxiq-computer/pet/publish.sh <assets dir> <version>            pack and publish
#   products/linxiq-computer/pet/publish.sh <assets dir> <version> --pack     only pack (into ./linxiq-pet-<version>/)
#
# <assets dir> holds clips.json and clips/<clip>/<NNN>.webp (the nuomi-pet repository's pet/assets). Writes
# linxiq-pet/<version>/nuomi-<version>.tar and SHA256SUMS, then linxiq-pet/current/release.json last. The upload runs
# on the server itself over SSH: the publish token stays in its .env (as windows/publish.sh). The frames are not
# secret; a server may list linxiq-pet in DSH_SERVER_PUBLIC_RESOURCES, otherwise computers read them signed in.
#
#   LINXIQ_PUBLISH_HOST   SSH destination of the server   (default operator@remote.example.com)
#   LINXIQ_PUBLISH_DIR    its Remote deployment directory  (default /opt/ds-harness-remote)
set -euo pipefail

assets=${1:-}
version=${2:-}
[ -f "$assets/clips.json" ] && [ -d "$assets/clips" ] || { echo "Usage: $0 <assets dir with clips.json and clips/> <version> [--pack]" >&2; exit 2; }
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "The version must be major.minor.patch: $version" >&2; exit 2; }
name="nuomi-$version.tar"
out="linxiq-pet-$version"
mkdir -p "$out"
# Plain ustar, files only, no macOS metadata: the runtime unpacks exactly clips.json and clips/<clip>/<NNN>.webp.
( cd "$assets" && COPYFILE_DISABLE=1 tar --format ustar -cf - clips.json $(find clips -type f -name '*.webp' | sort) ) > "$out/$name"
sum=$(shasum -a 256 "$out/$name" | cut -d' ' -f1)
size=$(wc -c < "$out/$name" | tr -d ' ')
printf '%s  %s\n' "$sum" "$name" > "$out/SHA256SUMS"
printf '{"version":"%s","file":"%s","sha256":"%s","size":%s}\n' "$version" "$name" "$sum" "$size" > "$out/release.json"
echo "$out/$name  $((size / 1024 / 1024)) MB  sha256 $sum"
[ "${3:-}" = --pack ] && exit 0

host=${LINXIQ_PUBLISH_HOST:-operator@remote.example.com}
dir=${LINXIQ_PUBLISH_DIR:-/opt/ds-harness-remote}
remote="$dir/release-linxiq-pet-$version"
ssh "$host" "mkdir -p '$remote'"
scp -q "$out/$name" "$out/SHA256SUMS" "$out/release.json" "$host:$remote/"
ssh "$host" bash -s -- "$dir" "$version" "$name" <<'REMOTE'
set -euo pipefail
dir=$1 version=$2 name=$3
cd "$dir/release-linxiq-pet-$version"
sha256sum -c --quiet SHA256SUMS
TOKEN=$(grep '^DSH_SERVER_PUBLISH_TOKEN=' "$dir/.env" | cut -d= -f2-)
put() {
  sum=$(sha256sum "$1" | cut -d' ' -f1)
  curl -fsS --max-time 900 -X PUT -H "authorization: Bearer $TOKEN" -H "content-type: application/octet-stream" -H "x-content-sha256: $sum" \
    --data-binary "@$1" "http://127.0.0.1:8080/api/v1/resources/$2" -o /dev/null
  echo "published $2"
}
put "$name" "linxiq-pet/$version/$name"
put SHA256SUMS "linxiq-pet/$version/SHA256SUMS"
put release.json linxiq-pet/current/release.json
REMOTE
