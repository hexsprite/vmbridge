#!/bin/sh
# Builds "VM Bridge.app", the menu bar app, into apps/menubar/target.
#   ./bundle.sh            build it
#   ./bundle.sh --install  build it, copy it to ~/Applications and open it
#   ./bundle.sh --release  build it for both kinds of Mac, and zip it for a GitHub release
# CODESIGN_IDENTITY picks a signing identity. Without one, and for a release, the app is signed ad hoc, and macOS asks
# about its saved password again after each new build.
set -eu
cd "$(dirname "$0")"

version="$(sed -n 's/.*"version": "\([^"]*\)".*/\1/p' ../../package.json | head -1)"
# What the app is made of, for the CLI to tell whether a release changed it. Only commits count, not edits.
trees="$(git rev-parse HEAD:./ HEAD:../web/src/assets)"
source="$(printf '%s' "$trees" | git hash-object --stdin)"
# The oldest macOS it runs on. With Rust's own default, the app for Intel would not start.
export MACOSX_DEPLOYMENT_TARGET=13.0

if [ "${1:-}" = --release ]; then
  identity=-
  binary=target/vmbridge-menubar
  rustup target add aarch64-apple-darwin x86_64-apple-darwin
  cargo build --release --locked --target aarch64-apple-darwin --target x86_64-apple-darwin
  lipo -create -output "$binary" \
    target/aarch64-apple-darwin/release/vmbridge-menubar target/x86_64-apple-darwin/release/vmbridge-menubar
else
  identity="${CODESIGN_IDENTITY:--}"
  binary=target/release/vmbridge-menubar
  cargo build --release --locked
fi

app="target/VM Bridge.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$binary" "$app/Contents/MacOS/VM Bridge"
# The icon: Assets.car has a light and a dark version, and AppIcon.icns is for a macOS that does not read those. After a
# change to assets/AppIcon.icon, rebuild Assets.car here on a Mac with Xcode 26 or later:
#   xcrun actool "$PWD/assets/AppIcon.icon" --compile "$TMPDIR" --app-icon AppIcon --platform macosx \
#     --minimum-deployment-target 26.0 --optimization space --skip-app-store-deployment \
#     --output-partial-info-plist /dev/null && mv "$TMPDIR/Assets.car" assets/
cp assets/AppIcon.icns assets/Assets.car "$app/Contents/Resources/"
# The fonts are inside the binary, and their license asks for its text beside every copy.
cp assets/fonts/MONA-SANS-LICENSE assets/fonts/FRAGMENT-MONO-LICENSE "$app/Contents/Resources/"
cat > "$app/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>dev.vmbridge.menubar</string>
  <key>CFBundleName</key><string>VM Bridge</string>
  <key>CFBundleExecutable</key><string>VM Bridge</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundleIconName</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>LSMinimumSystemVersion</key><string>$MACOSX_DEPLOYMENT_TARGET</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
  <key>VMBridgeSource</key><string>$source</string>
</dict>
</plist>
EOF
codesign --force --options runtime --sign "$identity" "$app"
echo "Built $PWD/$app ($version)"

if [ "${1:-}" = --release ]; then
  ditto -c -k --keepParent "$app" target/vmbridge-menubar-darwin.zip
  echo "Zipped $PWD/target/vmbridge-menubar-darwin.zip"
fi

if [ "${1:-}" = --install ]; then
  mkdir -p "$HOME/Applications"
  osascript -e 'quit app id "dev.vmbridge.menubar"' >/dev/null 2>&1 || true
  rm -rf "$HOME/Applications/VM Bridge.app"
  cp -R "$app" "$HOME/Applications/"
  open "$HOME/Applications/VM Bridge.app"
fi
