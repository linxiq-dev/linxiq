#!/usr/bin/env bash
# Build linxiq.app for local development, update its development components, or make a distribution DMG.
#   bundle.sh              -> .artifacts/linxiq/linxiq.app
#   bundle.sh --update     -> <LINXIQ_HOME>/app
#   bundle.sh --dmg        -> linxiq-<version>-macos-<arch>.dmg (self-contained; LINXIQ_NODE_DIR reuses
#                             an installed linxiq.app's Node instead of downloading it)
# Set LINXIQ_MACOS_OUT to choose the output directory.
# Signing: LINXIQ_MACOS_SIGN_IDENTITY (a code signing certificate's name or SHA-1, optionally in the keychain
# LINXIQ_MACOS_KEYCHAIN) signs the app with that certificate. macOS keeps Screen Recording and Accessibility for an app
# by its designated requirement: signed ad hoc (the default without one) that is the app's hash, so every build is a
# new app to it and asks again; with the same certificate every build is the same app.
set -euo pipefail
root=$(cd "$(dirname "$0")/../../.." && pwd)
mode=${1:-}
case "$#" in
  0) mode= ;;
  1) case "$mode" in --update|--dmg) ;; *) echo "Usage: $0 [--update|--dmg]" >&2; exit 2 ;; esac ;;
  *) echo "Usage: $0 [--update|--dmg]" >&2; exit 2 ;;
esac
out=${LINXIQ_MACOS_OUT:-$root/.artifacts/linxiq}
mkdir -p "$out"
out=$(cd "$out" && pwd -P)
version=$(node -p 'require(process.argv[1]).version' "$root/products/linxiq-computer/package.json")
runtime="$out/linxiq.mjs"
app="$out/linxiq.app"
minimum=12.0
if [ "$mode" = --dmg ]; then
  stage=$(mktemp -d "$out/macos-build.XXXXXX")
  trap 'rm -rf "$stage"' EXIT
  disk="$stage/image"
  app="$disk/linxiq.app"
  runtime="$stage/linxiq.mjs"
fi

node "$root/products/linxiq-computer/build.mjs" --out "$runtime" >/dev/null
# The browser extension linxiq installs into the browsers here (browser-install.js), next to the runtime.
extension="$out/browser-extension"
node "$root/products/linxiq-browser/build.mjs" --out "$extension" >/dev/null
for crate in products/linxiq-computer/tray products/linxiq-computer/view products/linxiq-computer/mcp products/linxiq-computer/pet products/linxiq-computer/pages products/dsh-screen; do
  cargo build --locked --release --manifest-path "$root/$crate/Cargo.toml" --target-dir "$root/$crate/target"
done
tray="$root/products/linxiq-computer/tray/target/release"
view="$root/products/linxiq-computer/view/target/release/linxiq-view"
# What Agents run as their linxiq MCP server (mcp-hub.js).
mcp="$root/products/linxiq-computer/mcp/target/release/linxiq-mcp"
# The desktop pet's window (pet.js); its character frames are not bundled, they download when switched on.
pet="$root/products/linxiq-computer/pet/target/release/linxiq-pet"
# The company's window and the canvas Agents draw on (company/pages.js).
pages="$root/products/linxiq-computer/pages/target/release/linxiq-pages"
screen="$root/products/dsh-screen/target/release/dsh-screen"
if [ "$mode" = --update ]; then
  dest="${LINXIQ_HOME:-$HOME/.local/share/linxiq}/app"
  mkdir -p "$dest"
  cp "$runtime" "$tray/linxiq-tray" "$view" "$pet" "$pages" "$mcp" "$screen" "$dest/"
  rm -rf "$dest/browser-extension" && cp -R "$extension" "$dest/browser-extension"
  for part in preview skills canvas terminal; do rm -rf "$dest/$part" && cp -R "$(dirname "$runtime")/$part" "$dest/$part"; done
  echo "$dest (restart linxiq to load the update)"
  exit 0
fi

macos="$app/Contents/MacOS"
resources="$app/Contents/Resources"
viewer_app="$app/Contents/Helpers/linxiq-view.app/Contents"
viewer_binary="$viewer_app/MacOS/linxiq-view"
rm -rf "$app"
mkdir -p "$resources" "$viewer_app/MacOS" "$viewer_app/Resources"
# linxiq's icon (brand/, make-icons.py), for the app and its remote window (Finder, Spotlight, the privacy panes).
cp "$root/products/linxiq-computer/brand/generated/AppIcon.icns" "$resources/AppIcon.icns"
cp "$root/products/linxiq-computer/brand/generated/AppIcon.icns" "$viewer_app/Resources/AppIcon.icns"
if [ "$mode" = --dmg ]; then
  node "$root/products/dsh-screen/bundle.mjs" --out "$macos" --binary "$screen" --viewer-binary "$view" --viewer-out "$viewer_binary"

  case "$(uname -m)" in
    arm64) arch=arm64; chip='Apple 芯片' ;;
    x86_64) arch=x64; chip='Intel 芯片' ;;
    *) echo 'Unsupported macOS architecture' >&2; exit 2 ;;
  esac
  node_version=v26.15.0
  node_dist=node-$node_version-darwin-$arch
  mkdir -p "$resources/node/bin"
  # LINXIQ_NODE_DIR: a folder with bin/node and LICENSE of this version (an installed linxiq.app's Contents/Resources/node)
  # instead of downloading Node (about 48 MB) again.
  if [ -n "${LINXIQ_NODE_DIR:-}" ]; then
    [ "$("$LINXIQ_NODE_DIR/bin/node" --version)" = "$node_version" ] || { echo "LINXIQ_NODE_DIR is not Node $node_version" >&2; exit 2; }
    cp "$LINXIQ_NODE_DIR/bin/node" "$resources/node/bin/"
    cp "$LINXIQ_NODE_DIR/LICENSE" "$resources/node/"
  else
    node_url=https://nodejs.org/dist/$node_version
    curl -fsSL --retry 3 --max-time 120 "$node_url/$node_dist.tar.gz" -o "$stage/$node_dist.tar.gz"
    curl -fsSL --retry 3 --max-time 25 "$node_url/SHASUMS256.txt" -o "$stage/SHASUMS256.txt"
    (
      cd "$stage"
      awk -v file="$node_dist.tar.gz" '$2 == file { print; matched=1 } END { if (!matched) exit 1 }' SHASUMS256.txt | shasum -a 256 -c -
      tar -xzf "$node_dist.tar.gz" "$node_dist/bin/node" "$node_dist/LICENSE"
    )
    cp "$stage/$node_dist/bin/node" "$resources/node/bin/"
    cp "$stage/$node_dist/LICENSE" "$resources/node/"
  fi

else
  mkdir -p "$macos"
  cp "$view" "$viewer_binary"
  cp "$screen" "$macos/"
fi
cp "$tray/linxiq-app" "$tray/linxiq-tray" "$mcp" "$macos/"
swiftc -O -target "$(uname -m)-apple-macos${minimum}" "$root/products/linxiq-computer/macos/device-key.swift" -o "$macos/linxiq-device-key"
# Give the device and remote windows their own application identity so LaunchServices can
# launch the menu bar app even when a window is already open.
cat > "$viewer_app/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>linxiq-view</string>
  <key>CFBundleDisplayName</key><string>灵栖远程</string>
  <key>CFBundleIdentifier</key><string>com.linxiq.desktop.viewer</string>
  <key>CFBundleExecutable</key><string>linxiq-view</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>LSUIElement</key><true/>
</dict></plist>
PLIST
# 小糯米 is an app of her own inside linxiq.app (as browsers' helpers are): in Contents/MacOS her process counted as
# linxiq itself, and while she ran (the runtime keeps her when the app quits, e.g. for a permission change) opening
# linxiq only brought her forward instead of starting it.
helper="$app/Contents/Helpers/linxiq-pet.app"
mkdir -p "$helper/Contents/MacOS"
cp "$pet" "$helper/Contents/MacOS/"
cat > "$helper/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>小糯米</string>
  <key>CFBundleDisplayName</key><string>小糯米</string>
  <key>CFBundleIdentifier</key><string>com.linxiq.desktop.pet</string>
  <key>CFBundleExecutable</key><string>linxiq-pet</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>LSUIElement</key><true/>
</dict></plist>
PLIST
# The company's window is an app of its own too: in the Dock while it is open, and never taken for linxiq itself.
pages_app="$app/Contents/Helpers/linxiq-pages.app/Contents"
mkdir -p "$pages_app/MacOS" "$pages_app/Resources"
cp "$pages" "$pages_app/MacOS/"
cp "$root/products/linxiq-computer/brand/generated/AppIcon.icns" "$pages_app/Resources/AppIcon.icns"
cat > "$pages_app/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>灵栖</string>
  <key>CFBundleDisplayName</key><string>灵栖</string>
  <key>CFBundleIdentifier</key><string>com.linxiq.desktop.pages</string>
  <key>CFBundleExecutable</key><string>linxiq-pages</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>LSUIElement</key><true/>
</dict></plist>
PLIST
cp "$runtime" "$resources/linxiq.mjs"
# The vault guard (vault-guard-main.mjs): installed by the person from the 保险箱 page, as root, from this signed copy.
cp "$(dirname "$runtime")/linxiq-vault-guard.mjs" "$resources/linxiq-vault-guard.mjs"
# The Agents linxiq runs here (agent-runtime/): their keeper, and what an Agent needs to speak ACP.
cp "$(dirname "$runtime")/linxiq-agent-keeper.mjs" "$resources/linxiq-agent-keeper.mjs"
rm -rf "$resources/adapters" && cp -R "$(dirname "$runtime")/adapters" "$resources/adapters"
# The desktop driver exactly as the lockfile pins it, as the Windows installer carries it: the runtime uses it from
# here (LINXIQ_BUNDLED_DRIVERS, computer/drivers.js), so a Mac never needs "linxiq drivers" (nor npm) for it.
drivers="$resources/drivers"
rm -rf "$drivers" && mkdir -p "$drivers"
cp "$root/products/linxiq-computer/computer/driver-deps/package.json" "$root/products/linxiq-computer/computer/driver-deps/package-lock.json" "$drivers/"
[ "$(uname -m | sed 's/x86_64/x64/')" = "$arch" ] || { echo "The desktop driver is installed for this Mac's own chip: build $arch on such a Mac" >&2; exit 1; }
(cd "$drivers" && npm ci --ignore-scripts --no-audit --no-fund >/dev/null)
[ -f "$drivers/node_modules/@trycua/cua-driver/dist/index.js" ] && [ -d "$drivers/node_modules/@trycua/cua-driver-darwin-$arch" ] || { echo 'The Mac desktop driver package is missing' >&2; exit 1; }
cp -R "$extension" "$resources/browser-extension"
# Beside the runtime (build.mjs writes them there): an Agent's live preview page, the linxiq skill, the canvas's drawing libraries, and an AI company's
# program and pages.
for part in preview skills company canvas terminal; do rm -rf "$resources/$part" && cp -R "$(dirname "$runtime")/$part" "$resources/$part"; done
if [ "$mode" = --dmg ]; then
  minimum=$(
    {
      printf '%s\n' "$minimum"
      while IFS= read -r -d '' binary; do
        vtool -show-build "$binary" | awk '$1 == "minos" { print $2 }'
      done < <(find "$macos" "$viewer_app/MacOS" "$pages_app/MacOS" "$resources/node/bin" -type f -perm -100 -print0)
    } | sort -t . -k1,1n -k2,2n -k3,3n | tail -1
  )
fi
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>linxiq</string>
  <key>CFBundleDisplayName</key><string>灵栖 linxiq</string>
  <key>CFBundleIdentifier</key><string>com.linxiq.desktop</string>
  <key>CFBundleExecutable</key><string>linxiq-app</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>LSMinimumSystemVersion</key><string>$minimum</string>
  <key>LSUIElement</key><true/>
  <key>NSScreenCaptureUsageDescription</key><string>让账号里的其他电脑远程查看这台 Mac 的屏幕。</string>
  <key>NSAppleEventsUsageDescription</key><string>在终端里登录 Remote 账号。</string>
</dict></plist>
PLIST
identity=${LINXIQ_MACOS_SIGN_IDENTITY:-}
keychain=()
if [ -n "$identity" ] && [ -n "${LINXIQ_MACOS_KEYCHAIN:-}" ]; then keychain=(--keychain "$LINXIQ_MACOS_KEYCHAIN"); fi
# Less to download and to keep: the desktop driver comes for both kinds of Mac and keeps this one's only, and Node and
# the driver lose their local symbols (the exported ones stay: the driver's addon links to Node's). Both are outside
# what --deep signs (Contents/Resources), so each is signed here; Node with the hardened runtime and the entitlements
# it was published with, as the vault guard runs a copy of it as root.
slim() { # <file> [<entitlements>]
  local file=$1
  if [ "$(lipo -archs "$file" | wc -w | tr -d ' ')" -gt 1 ]; then lipo "$file" -thin "$(uname -m)" -output "$file.thin" && mv -f "$file.thin" "$file"; fi
  strip -x "$file" 2>/dev/null
  codesign --force --sign "${identity:--}" ${keychain[@]+"${keychain[@]}"} ${2:+--options runtime --entitlements "$2"} "$file" 2>/dev/null
}
while IFS= read -r -d '' library; do slim "$library"; done < <(find "$drivers/node_modules" "$resources/terminal/node_modules" -type f \( -name '*.dylib' -o -name '*.node' -o -name spawn-helper \) -print0)
if [ -f "$resources/node/bin/node" ]; then
  codesign -d --entitlements - --xml "$resources/node/bin/node" > "$stage/node.entitlements" 2>/dev/null
  chmod u+w "$resources/node/bin/node" && slim "$resources/node/bin/node" "$stage/node.entitlements"
  # The two together, as the runtime uses them: the driver starts in this Node and names its tools.
  "$resources/node/bin/node" --input-type=module -e "
    const { CuaDriver } = await import(new URL('file://' + process.argv[1] + '/node_modules/@trycua/cua-driver/dist/index.js').href)
    const driver = CuaDriver.create({ embedded: true })
    if (!JSON.parse(await driver.listToolsJson()).tools.length) throw new Error('no tools')
    await driver.shutdown(); process.exit(0)" "$drivers" \
    || { echo 'The packaged Node does not load the desktop driver' >&2; exit 1; }
fi
if [ -n "$identity" ]; then
  codesign --force --deep --sign "$identity" ${keychain[@]+"${keychain[@]}"} "$app" >/dev/null
  signature="使用 linxiq 自有证书签名（重装、升级后不用重新授予屏幕录制和辅助功能权限），尚未经过 Apple 公证。"
else
  codesign --force --deep --sign - "$app" >/dev/null
  signature="使用临时签名，尚未经过 Apple 公证。"
fi
# A recursive forced signature strips the storage helpers' sandbox and
# App Group. Sign those last, then seal just the enclosing application.
bash "$root/products/linxiq-computer/macos/storage-provider.sh" "$app" "$version"
codesign --force --sign "${identity:--}" ${keychain[@]+"${keychain[@]}"} "$app" >/dev/null
storage_host="$app/Contents/Helpers/linxiq-storage.app"
for item in "$storage_host" "$storage_host/Contents/PlugIns/LinxiqStorage.appex"; do
  codesign --verify --strict "$item"
  codesign -d --entitlements - --xml "$item" 2>/dev/null | plutil -convert json -o - -- - | node -e '
    const e = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
    if (!e["com.apple.security.application-groups"]?.includes("group.com.linxiq.desktop.storage") ||
        e["com.apple.security.app-sandbox"] !== true || e["com.apple.security.network.client"] !== true)
      throw Error("共享存储组件缺少应用组或沙盒权限")'
done
# Exercise dyld and App Sandbox startup without accessing an account,
# registering a domain, opening a window or changing the user's election.
"$storage_host/Contents/MacOS/linxiq-storage" --check-startup </dev/null
codesign --verify --deep --strict "$app"

if [ "$mode" = --dmg ]; then
  ln -s /Applications "$disk/Applications"
  cat > "$disk/安装说明.txt" <<INSTRUCTIONS
linxiq $version
适用于 $chip 的 Mac，系统版本为 macOS $minimum 或更新版本。

将 linxiq.app 拖到 Applications（应用程序）中，然后打开。菜单栏里的 linxiq 图标提供登录和远程桌面。
这台 Mac 要作为被控端时，请在菜单栏中按需授予屏幕录制和辅助功能权限。

这个安装包${signature}首次打开若遇到系统提示，可核对官网来源与校验和后参考 Apple 的说明。
https://support.apple.com/zh-cn/102445
INSTRUCTIONS
  final="$out/linxiq-$version-macos-$arch.dmg"
  hdiutil create -quiet -volname 'linxiq' -srcfolder "$disk" -format UDZO "$stage/linxiq.dmg"
  mv -f "$stage/linxiq.dmg" "$final"
  echo "$final"
else
  echo "$app"
fi
