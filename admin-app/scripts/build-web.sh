#!/usr/bin/env bash
# Builds the operator app for the browser into admin-app/web-dist, which the
# server serves at /admin-app. The output is committed: a push that changes it
# deploys it, the same way admin-web/dist works.
set -euo pipefail
cd "$(dirname "$0")/.."
export WEB_BASE_PATH=/admin-app EXPO_NO_TELEMETRY=1
rm -rf web-dist
npx expo export --platform web --output-dir web-dist
# Fails here rather than in the browser if the sub-path was not applied.
grep -q 'src="/admin-app/_expo/' web-dist/index.html
# And here if the phone's version of a file was bundled instead of its .web
# twin. For dialogs that means every «حذف» silently does nothing.
grep -q 'alertdialog' web-dist/_expo/static/js/web/*.js
grep -q 'expo-secure-store\|ExpoSecureStore' web-dist/_expo/static/js/web/*.js && { echo 'phone storage in the web build'; exit 1; }
echo "built: $(du -sh web-dist | cut -f1)"
