#!/bin/bash
# 회의록 맥 앱을 만든다:  ~/Applications/회의록.app
#
#   bash tools/build-mac-app.sh
#
# 환경변수로 바꿀 수 있다: APP_NAME, DEST(설치 폴더), PORT
# 다시 빌드하면 서명이 바뀌어 마이크 권한을 한 번 더 물을 수 있다.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="${APP_NAME:-회의록}"
DEST="${DEST:-$HOME/Applications}"
PORT="${PORT:-3456}"
LOG_FILE="$HOME/Library/Logs/meeting-app/server.log"
NODE_BIN="$(command -v node || true)"
APP="$DEST/$APP_NAME.app"

if [ -z "$NODE_BIN" ]; then
  echo "node 를 찾을 수 없습니다. PATH 를 확인하세요." >&2
  exit 1
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# 경로에 / 가 들어가므로 구분자로 | 를 쓴다
sed -e "s|__APP_DIR__|$ROOT|" \
    -e "s|__NODE_BIN__|$NODE_BIN|" \
    -e "s|__PORT__|$PORT|" \
    -e "s|__LOG_FILE__|$LOG_FILE|" \
    "$ROOT/mac/MeetingApp.applescript" > "$work/app.applescript"

mkdir -p "$DEST"
rm -rf "$APP"
osacompile -s -o "$APP" "$work/app.applescript"   # -s: stay-open (⌘Q 전까지 떠 있음)

PLIST="$APP/Contents/Info.plist"
plist_set() {   # osacompile 이 이미 넣어 둔 키도 있다 — 있으면 덮고 없으면 추가한다
  /usr/libexec/PlistBuddy -c "Set :$1 $2" "$PLIST" 2>/dev/null \
    || /usr/libexec/PlistBuddy -c "Add :$1 string $2" "$PLIST"
}
plist_set CFBundleIdentifier "com.dogdduddy.meeting-app"
plist_set NSMicrophoneUsageDescription "회의를 녹음해 텍스트로 변환합니다."

# 아이콘: mac/icon.svg → icns. 렌더링 도구가 따로 없어도 되게 QuickLook(qlmanage)을 쓴다.
# 애플릿은 Assets.car(CFBundleIconName)를 applet.icns 보다 우선하므로 둘 다 걷어내고 icns 만 남긴다.
if [ -f "$ROOT/mac/icon.svg" ]; then
  qlmanage -t -s 1024 -o "$work" "$ROOT/mac/icon.svg" >/dev/null 2>&1
  src="$work/icon.svg.png"
  if [ -f "$src" ]; then
    set_dir="$work/icon.iconset"
    mkdir -p "$set_dir"
    for size in 16 32 128 256 512; do
      sips -z "$size" "$size" "$src" --out "$set_dir/icon_${size}x${size}.png" >/dev/null
      sips -z $((size * 2)) $((size * 2)) "$src" --out "$set_dir/icon_${size}x${size}@2x.png" >/dev/null
    done
    iconutil -c icns "$set_dir" -o "$APP/Contents/Resources/applet.icns"
    rm -f "$APP/Contents/Resources/Assets.car"
    /usr/libexec/PlistBuddy -c "Delete :CFBundleIconName" "$PLIST" 2>/dev/null || true
  else
    echo "아이콘 렌더링 실패 — 기본 아이콘으로 빌드합니다" >&2
  fi
fi

# Info.plist 를 고쳤으니 다시 서명한다 (ad-hoc). 서명이 깨져 있으면 마이크 권한이 저장되지 않는다.
codesign --force --deep -s - "$APP"

echo "설치 완료: $APP"
echo "서버 로그: $LOG_FILE"
