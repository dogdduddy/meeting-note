#!/usr/bin/env node
"use strict";
// 테스트용 fake 파이썬 — COHERE_PYTHON_BIN 자리에 놓여 tools/cohere_stt.py 대신 응답한다.
// 호출 모양: fake-cohere.js -I <스크립트> stream|file <모델 폴더> [wav]
//
// FAKE_COHERE:
//   normal            정상
//   die-before-ready  자막이 준비 전에 죽는다
//   truncated         정밀 전사가 중간까지만 내고 exit 0
//   fail              정밀 전사가 exit 1

const [iso, script, cmd, , wav] = process.argv.slice(2);
if (iso !== "-I" || !/cohere_stt\.py$/.test(script || "")) {
  process.stderr.write("fake-cohere: 예상하지 못한 인자\n");
  process.exit(2);
}
const mode = process.env.FAKE_COHERE || "normal";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");

if (cmd === "stream") {
  if (mode === "die-before-ready") {
    process.stderr.write("error: simulated init failure\n");
    process.exit(1);
  }
  out({ type: "ready", sample_rate: 16000, mode: "utterance", input: "stdin" });
  let total = 0, last = 0, iter = 0;
  process.stdin.on("data", (d) => {
    total += d.length / 4;
    while (total - last >= 16000) {
      out({
        type: "window", iter: iter++, mode: "utterance", t_start_sample: last, t_end_sample: last + 16000,
        segments: [{ t0_sample: last, t1_sample: last + 16000, text: "네." }],
      });
      last += 16000;
    }
  });
  process.stdin.on("end", () => process.stdout.write("", () => process.exit(0)));
} else {
  if (!require("fs").existsSync(wav)) { process.stderr.write("error: wav 없음\n"); process.exit(1); }
  if (mode === "fail") { process.stderr.write("error: simulated failure\n"); process.exit(1); }
  out({ type: "segment", start: 0, end: 1, text: "나노가 전사한 첫 문장입니다." });
  out({ type: "progress", done: 1, total: 2 });
  if (mode !== "truncated") {
    out({ type: "segment", start: 1, end: 1.5, text: "감사합니다." });
    out({ type: "segment", start: 1.5, end: 2, text: "..." });
    out({ type: "progress", done: 2, total: 2 });
  }
}
