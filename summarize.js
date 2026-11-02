#!/usr/bin/env node
"use strict";

// 회의 폴더 하나로 summary.md 를 (다시) 만든다. 서버는 녹음 후처리 끝에 자동으로 부르고,
// 이 스크립트는 지난 회의를 다시 정리하거나 자동 실행이 실패했을 때 쓴다.
//
//   node summarize.js                      가장 최근 회의
//   node summarize.js meetings/20261030_150147
//   node summarize.js <폴더> --force        기존 summary.md 를 덮어쓴다
//   node summarize.js <폴더> --out x.md     다른 파일로 쓴다

const fs = require("fs");
const path = require("path");
const { summarizeMeeting } = require("./lib/claude-summary");
const { notify } = require("./lib/notify");

const MEETINGS_DIR = process.env.MEETINGS_DIR || path.join(__dirname, "meetings");

function latestMeeting() {
  const dirs = fs.readdirSync(MEETINGS_DIR)
    .filter((d) => fs.statSync(path.join(MEETINGS_DIR, d)).isDirectory())
    .sort();
  if (!dirs.length) throw new Error(`회의 폴더가 없습니다: ${MEETINGS_DIR}`);
  return path.join(MEETINGS_DIR, dirs[dirs.length - 1]);
}

(async () => {
  const args = process.argv.slice(2);
  const force = args.includes("--force");
  const outIdx = args.indexOf("--out");
  const outPath = outIdx >= 0 ? path.resolve(args[outIdx + 1]) : null;
  const positional = args.filter((a, i) => !a.startsWith("--") && (outIdx < 0 || i !== outIdx + 1));

  const meetingDir = path.resolve(positional[0] || latestMeeting());
  const target = outPath || path.join(meetingDir, "summary.md");
  if (fs.existsSync(target) && !force) {
    console.error(`이미 있습니다: ${target}\n덮어쓰려면 --force, 다른 파일로 쓰려면 --out <파일>`);
    process.exitCode = 1;
    return;
  }

  console.log(`[요약] ${meetingDir}`);
  const started = Date.now();
  const r = await summarizeMeeting(meetingDir, { outPath: target });
  const cost = typeof r.costUSD === "number" ? `, $${r.costUSD.toFixed(2)}` : "";
  console.log(`[요약] 완료 → ${r.summaryPath} (${r.model}, ${Math.round((Date.now() - started) / 1000)}초${cost})`);
  notify("회의록 정리 완료", `${path.basename(meetingDir)} · 클릭하면 회의록을 엽니다`, { openPath: r.summaryPath });
})().catch((err) => {
  console.error(`[요약] 실패: ${err.message}`);
  notify("회의록 생성 실패", err.message, { sound: "Basso" });
  process.exitCode = 1;
});
