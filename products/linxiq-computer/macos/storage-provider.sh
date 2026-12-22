#!/bin/bash
set -euo pipefail
src=$(cd "$(dirname "$0")" && pwd)
app=$1
host="$app/Contents/Helpers/linxiq-storage.app"
out="$host/Contents/PlugIns/LinxiqStorage.appex"
helper="$host/Contents/MacOS/linxiq-storage"
mkdir -p "$out/Contents/MacOS" "$host/Contents/MacOS"
cat > "$host/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.linxiq.desktop.storagehost</string>
<key>CFBundleExecutable</key><string>linxiq-storage</string>
<key>CFBundleName</key><string>灵栖共享存储</string>
<key>CFBundleDisplayName</key><string>灵栖共享存储</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>${2:-1}</string>
<key>CFBundleShortVersionString</key><string>${2:-1}</string>
<key>LSMinimumSystemVersion</key><string>12.0</string>
<key>LSUIElement</key><true/>
</dict></plist>
PLIST
target="$(uname -m)-apple-macos12"
swiftc -O -target "$target" -parse-as-library "$src/StorageChannel.swift" "$src/StorageDomain.swift" -o "$helper"
swiftc -O -target "$target" -application-extension -parse-as-library -module-name LinxiqStorage -emit-executable \
  "$src/StorageChannel.swift" "$src/StorageProvider.swift" -Xlinker -e -Xlinker _NSExtensionMain -o "$out/Contents/MacOS/LinxiqStorage"
cat > "$out/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.linxiq.desktop.storagehost.provider</string>
<key>CFBundleExecutable</key><string>LinxiqStorage</string>
<key>CFBundleName</key><string>LinxiqStorage</string>
<key>CFBundleDisplayName</key><string>灵栖共享存储</string>
<key>CFBundlePackageType</key><string>XPC!</string>
<key>CFBundleVersion</key><string>${2:-1}</string>
<key>CFBundleShortVersionString</key><string>${2:-1}</string>
<key>LSMinimumSystemVersion</key><string>12.0</string>
<key>NSExtension</key><dict>
<key>NSExtensionPointIdentifier</key><string>com.apple.fileprovider-nonui</string>
<key>NSExtensionPrincipalClass</key><string>StorageProvider</string>
<key>NSExtensionFileProviderDocumentGroup</key><string>group.com.linxiq.desktop.storage</string>
<key>NSExtensionFileProviderSupportsEnumeration</key><true/>
</dict></dict></plist>
PLIST
if [ -n "${LINXIQ_STORAGE_PROFILE:-}" ]; then cp "$LINXIQ_STORAGE_PROFILE" "$out/Contents/embedded.provisionprofile"; fi
keychain=()
if [ -n "${LINXIQ_MACOS_KEYCHAIN:-}" ]; then keychain=(--keychain "$LINXIQ_MACOS_KEYCHAIN"); fi
if [ -n "${LINXIQ_STORAGE_HOST_PROFILE:-}" ]; then cp "$LINXIQ_STORAGE_HOST_PROFILE" "$host/Contents/embedded.provisionprofile"; fi
for item in "$out" "$host"; do
  codesign --force --sign "${LINXIQ_MACOS_SIGN_IDENTITY:--}" ${keychain[@]+"${keychain[@]}"} --options runtime --entitlements "$src/storage.entitlements" "$item"
done
