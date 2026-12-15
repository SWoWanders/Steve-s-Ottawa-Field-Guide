#!/usr/bin/env bash
# Wraps this repo's web app (index.html + assets) in a Capacitor Android shell
# and builds an unsigned release APK. Run by .github/workflows/android-apk.yml.
# The website itself is never changed.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$HERE")"
cd "$HERE"

APP_ID="$(node -p "require('./capacitor.config.json').appId")"
VERSION_CODE="${VERSION_CODE:-1}"
VERSION_NAME="${VERSION_NAME:-1.0.$VERSION_CODE}"

echo "==> Copying web files into www/"
rm -rf www && mkdir www
tar -C "$ROOT" -cf - \
  --exclude './.git' --exclude './.github' --exclude './android-app' --exclude './windows-app' \
  --exclude './archive' --exclude './public-pilot' \
  --exclude './README.md' --exclude './.nojekyll' . | tar -C www -xf -
if [ ! -f www/index.html ]; then
  ENTRY="$(ls www/*.html 2>/dev/null | head -1)"
  [ -n "$ENTRY" ] || { echo "::error::no .html file found in repo root"; exit 1; }
  echo "Using $ENTRY as the start page"; cp "$ENTRY" www/index.html
fi

# App-only tweaks (the website itself is never changed):
#   overrides/  files copied over the web files
#   inject.html snippet inserted right after <head> in index.html
if [ -d overrides ]; then cp -r overrides/. www/; fi
if [ -f inject.html ]; then
  node -e '
    const fs=require("fs"); const f="www/index.html";
    const html=fs.readFileSync(f,"utf8"); const snip=fs.readFileSync("inject.html","utf8");
    if(!/<head[^>]*>/i.test(html)){console.error("::error::no <head> tag to inject into");process.exit(1)}
    fs.writeFileSync(f, html.replace(/<head[^>]*>/i, m=>m+"\n"+snip));
  '
fi

echo "==> Installing Capacitor"
npm install --no-audit --no-fund --legacy-peer-deps

echo "==> Creating Android project"
rm -rf android
npx cap add android
npx cap sync android

echo "==> Version $VERSION_NAME ($VERSION_CODE)"
sed -i -E "s/versionCode [0-9]+/versionCode $VERSION_CODE/; s/versionName \"[^\"]*\"/versionName \"$VERSION_NAME\"/" android/app/build.gradle

if [ -f permissions.txt ]; then
  echo "==> Android permissions"
  M=android/app/src/main/AndroidManifest.xml
  while read -r perm; do
    [ -z "$perm" ] && continue
    grep -q "\"$perm\"" "$M" || sed -i "s#</manifest>#    <uses-permission android:name=\"$perm\" />\n</manifest>#" "$M"
  done < permissions.txt
  grep uses-permission "$M"
fi

# Background location: make sure the plugin's foreground service is declared in the app manifest.
BGDIR=node_modules/@capacitor-community/background-geolocation/android/src/main
if [ -d "$BGDIR" ]; then
  echo "==> Background location plugin found"
  M=android/app/src/main/AndroidManifest.xml
  if ! grep -q "BackgroundGeolocationService" "$BGDIR/AndroidManifest.xml" 2>/dev/null && ! grep -q "BackgroundGeolocationService" "$M"; then
    SVC="$(grep -rl 'class BackgroundGeolocationService' "$BGDIR/java" | head -1)"
    if [ -n "$SVC" ]; then
      FQCN="$(echo "${SVC#$BGDIR/java/}" | sed 's#\.java$##; s#/#.#g')"
      echo "Declaring service $FQCN"
      sed -i "s#</application>#    <service android:name=\"$FQCN\" android:enabled=\"true\" android:exported=\"false\" android:foregroundServiceType=\"location\" />\n    </application>#" "$M"
    fi
  fi
  grep -n "service" "$M" || true
fi

# Android 11+ hides other apps (including the text-to-speech engine) unless the manifest asks to see them.
M=android/app/src/main/AndroidManifest.xml
if ! grep -q "android.intent.action.TTS_SERVICE" "$M"; then
  echo "==> Declaring text-to-speech visibility"
  sed -i "s#</manifest>#    <queries>\n        <intent><action android:name=\"android.intent.action.TTS_SERVICE\" /></intent>\n    </queries>\n</manifest>#" "$M"
fi
grep -n -A3 "<queries>" "$M" || true

echo "==> App icons"
cp -r res/* android/app/src/main/res/

if [ -d native ]; then
  echo "==> Custom native code"
  PKG_DIR="android/app/src/main/java/$(echo "$APP_ID" | tr . /)"
  cp native/*.java "$PKG_DIR"/
fi

echo "==> Gradle build"
cd android
chmod +x gradlew
./gradlew assembleRelease --no-daemon --stacktrace
ls -la app/build/outputs/apk/release/
