"use strict";
// tools/cohere_stt.py 의 단위 테스트를 돌린다. Transcribe Nano 를 설치하지 않은 맥에서는 건너뛴다.
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const python = path.join(__dirname, "..", ".venv-cohere", "bin", "python");
if (!fs.existsSync(python)) {
  console.log("[Transcribe Nano 실행기] 설치되지 않아 건너뜀 (bash tools/setup-cohere.sh)\n");
} else {
  console.log("[Transcribe Nano 실행기]");
  const r = spawnSync(python, [path.join(__dirname, "cohere_stt_test.py")], { stdio: "inherit" });
  process.exitCode = r.status === 0 ? 0 : 1;
}
