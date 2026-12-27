#!/usr/bin/env bash
# Build a signed App Store archive of Kuber (app + Share extension), export it, and optionally upload it
# to App Store Connect for TestFlight. Run on a Mac with Xcode, from anywhere:
#
#   ios/scripts/release.sh check                       # unsigned Release archive: proves the project archives (no account needed)
#   ios/scripts/release.sh archive 0.2 7               # signed archive + .ipa, marketing version 0.2, build 7
#   ios/scripts/release.sh upload  0.2 7               # the same, then upload for TestFlight
#
# Signing is automatic with the project's team (DEVELOPMENT_TEAM) or KUBER_TEAM_ID. Upload needs an
# App Store Connect API key: KUBER_ASC_KEY_ID, KUBER_ASC_ISSUER_ID and the .p8 at KUBER_ASC_KEY_PATH.
# Nothing here stores a credential; the key stays where you keep it.
set -euo pipefail
cd "$(dirname "$0")/../Kuber"
mode="${1:-check}"; version="${2:-}"; build="${3:-}"
out="${KUBER_RELEASE_DIR:-/tmp/kuber-release}"
mkdir -p "$out"
team_args=(); [[ -n "${KUBER_TEAM_ID:-}" ]] && team_args=(DEVELOPMENT_TEAM="$KUBER_TEAM_ID")

if [[ "$mode" == "check" ]]; then
  xcodebuild -project Kuber.xcodeproj -scheme Kuber -configuration Release -destination 'generic/platform=iOS' \
    -archivePath "$out/Kuber-unsigned.xcarchive" CODE_SIGNING_ALLOWED=NO archive -quiet
  app="$out/Kuber-unsigned.xcarchive/Products/Applications/Kuber.app"
  test -d "$app/PlugIns/KuberShare.appex" || { echo "KuberShare.appex is not embedded" >&2; exit 1; }
  for b in "$app" "$app/PlugIns/KuberShare.appex"; do
    test -f "$b/PrivacyInfo.xcprivacy" || { echo "no privacy manifest in $b" >&2; exit 1; }
    plutil -lint -s "$b/PrivacyInfo.xcprivacy"
  done
  av=$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$app/Info.plist")
  ev=$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$app/PlugIns/KuberShare.appex/Info.plist")
  ab=$(/usr/libexec/PlistBuddy -c 'Print CFBundleVersion' "$app/Info.plist")
  eb=$(/usr/libexec/PlistBuddy -c 'Print CFBundleVersion' "$app/PlugIns/KuberShare.appex/Info.plist")
  [[ "$av" == "$ev" && "$ab" == "$eb" ]] || { echo "app $av ($ab) and extension $ev ($eb) versions differ" >&2; exit 1; }
  [[ "$(/usr/libexec/PlistBuddy -c 'Print ITSAppUsesNonExemptEncryption' "$app/Info.plist")" == "false" ]] || { echo "export compliance key missing" >&2; exit 1; }
  if /usr/libexec/PlistBuddy -c 'Print NSAppTransportSecurity:NSAllowsArbitraryLoads' "$app/Info.plist" >/dev/null 2>&1; then echo "Release build allows arbitrary loads" >&2; exit 1; fi
  echo "release check passed: Release archive builds; app and extension $av ($ab); privacy manifests present; export compliance set; no ATS exception"
  exit 0
fi

[[ "$version" =~ ^[0-9]+\.[0-9]+(\.[0-9]+)?$ && "$build" =~ ^[0-9]+$ ]] || { echo "usage: release.sh archive|upload <marketing version e.g. 0.2> <build number e.g. 7>" >&2; exit 2; }
archive="$out/Kuber-$version-$build.xcarchive"
xcodebuild -project Kuber.xcodeproj -scheme Kuber -configuration Release -destination 'generic/platform=iOS' \
  -archivePath "$archive" -allowProvisioningUpdates MARKETING_VERSION="$version" CURRENT_PROJECT_VERSION="$build" "${team_args[@]}" archive -quiet
xcodebuild -exportArchive -archivePath "$archive" -exportPath "$out/Kuber-$version-$build" \
  -exportOptionsPlist ../scripts/ExportOptions-AppStore.plist -allowProvisioningUpdates "${team_args[@]}"
ipa="$out/Kuber-$version-$build/Kuber.ipa"
echo "exported $ipa"

if [[ "$mode" == "upload" ]]; then
  : "${KUBER_ASC_KEY_ID:?set KUBER_ASC_KEY_ID}" "${KUBER_ASC_ISSUER_ID:?set KUBER_ASC_ISSUER_ID}" "${KUBER_ASC_KEY_PATH:?set KUBER_ASC_KEY_PATH to the .p8 file}"
  mkdir -p "$HOME/.appstoreconnect/private_keys"
  ln -sf "$KUBER_ASC_KEY_PATH" "$HOME/.appstoreconnect/private_keys/AuthKey_${KUBER_ASC_KEY_ID}.p8"
  xcrun altool --validate-app -f "$ipa" -t ios --apiKey "$KUBER_ASC_KEY_ID" --apiIssuer "$KUBER_ASC_ISSUER_ID"
  xcrun altool --upload-app -f "$ipa" -t ios --apiKey "$KUBER_ASC_KEY_ID" --apiIssuer "$KUBER_ASC_ISSUER_ID"
  echo "uploaded build $version ($build); it appears in App Store Connect → TestFlight after processing"
fi
