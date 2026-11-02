"use strict";

// macOS 알림. 회의록이 끝났을 때처럼 사용자가 자리를 비웠을 수 있는 순간에 쓴다.
//
// terminal-notifier 가 있으면 그것을 쓴다 — 알림을 누르면 파일이 열린다.
// 없으면 osascript 로 띄운다 (클릭 동작은 없다).
// 알림은 부가 기능이다. 실패해도 예외를 던지지 않고 로그만 남긴다.
// NOTIFY=off 로 끈다 (테스트가 실제 알림을 띄우지 않게).

const fs = require("fs");
const { spawn } = require("child_process");
const { pathToFileURL } = require("url");

const TERMINAL_NOTIFIER_CANDIDATES = ["/opt/homebrew/bin/terminal-notifier", "/usr/local/bin/terminal-notifier"];

function notify(title, message, { openPath, sound = "Glass" } = {}) {
  if (process.platform !== "darwin" || process.env.NOTIFY === "off") return;

  const tn = TERMINAL_NOTIFIER_CANDIDATES.find((p) => fs.existsSync(p));
  let cmd, args;
  if (tn) {
    cmd = tn;
    args = ["-title", title, "-message", message, "-sound", sound, "-group", "meeting-app"];
    if (openPath) args.push("-open", pathToFileURL(openPath).href);
  } else {
    // 문자열을 스크립트에 끼워 넣지 않고 argv 로 넘긴다 — 따옴표 이스케이프가 필요 없다.
    cmd = "osascript";
    args = [
      "-e", "on run argv",
      "-e", `display notification (item 2 of argv) with title (item 1 of argv) sound name "${sound}"`,
      "-e", "end run",
      title, message,
    ];
  }

  try {
    const proc = spawn(cmd, args, { stdio: "ignore", detached: true });
    proc.on("error", (err) => console.error(`[Notify] 알림 실패: ${err.message}`));
    proc.unref();
  } catch (err) {
    console.error(`[Notify] 알림 실패: ${err.message}`);
  }
}

module.exports = { notify };
