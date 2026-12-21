#!/bin/bash
set -euo pipefail
src=$(cd "$(dirname "$0")" && pwd)
app=$1
out="$app/Contents/PlugIns/LinxiqStorage.appex"
helper="$app/Contents/MacOS/linxiq-storage"
mkdir -p "$out/Contents/MacOS" "$app/Contents/MacOS"
target="$(uname -m)-apple-macos12"
swiftc -O -target "$target" -parse-as-library "$src/StorageDomain.swift" -o "$helper"
swiftc -O -target "$target" -application-extension -parse-as-library -module-name LinxiqStorage -emit-executable \
  "$src/StorageProvider.swift" -Xlinker -e -Xlinker _NSExtensionMain -o "$out/Contents/MacOS/LinxiqStorage"
cat > "$out/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.linxiq.desktop.storage</string>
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
for item in "$helper" "$out"; do
  codesign --force --sign "${LINXIQ_MACOS_SIGN_IDENTITY:--}" ${keychain[@]+"${keychain[@]}"} --options runtime --entitlements "$src/storage.entitlements" "$item"
done
