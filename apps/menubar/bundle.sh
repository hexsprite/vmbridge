#!/bin/sh
# Builds "VM Bridge.app", the menu bar app, into apps/menubar/target.
#   ./bundle.sh            build it
#   ./bundle.sh --install  build it, copy it to ~/Applications and open it
# CODESIGN_IDENTITY picks a signing identity. Without one the app is signed ad hoc, and macOS asks about its saved
# password again after each new build.
set -eu
cd "$(dirname "$0")"

version="$(sed -n 's/.*"version": "\([^"]*\)".*/\1/p' ../../package.json | head -1)"
cargo build --release --locked

app="target/VM Bridge.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp target/release/vmbridge-menubar "$app/Contents/MacOS/VM Bridge"
cp assets/AppIcon.icns "$app/Contents/Resources/"
cat > "$app/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>dev.vmbridge.menubar</string>
  <key>CFBundleName</key><string>VM Bridge</string>
  <key>CFBundleExecutable</key><string>VM Bridge</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
EOF
codesign --force --options runtime --sign "${CODESIGN_IDENTITY:--}" "$app"
echo "Built $PWD/$app ($version)"

if [ "${1:-}" = --install ]; then
  mkdir -p "$HOME/Applications"
  osascript -e 'quit app id "dev.vmbridge.menubar"' >/dev/null 2>&1 || true
  rm -rf "$HOME/Applications/VM Bridge.app"
  cp -R "$app" "$HOME/Applications/"
  open "$HOME/Applications/VM Bridge.app"
fi
