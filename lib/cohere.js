"use strict";

// Cohere Transcribe 2.0 Nano — tools/cohere_stt.py 를 자식 프로세스로 부른다.
// 설치: bash tools/setup-cohere.sh (.venv-cohere/ 와 models/ 아래에 놓인다)

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const ROOT = path.join(__dirname, "..");
const SCRIPT = path.join(ROOT, "tools", "cohere_stt.py");
const PYTHON = process.env.COHERE_PYTHON_BIN || path.join(ROOT, ".venv-cohere", "bin", "python");
const MODEL_DIR = process.env.COHERE_MODEL_DIR || path.join(ROOT, "models", "cohere-transcribe-2.0-nano-8bit");

// 쓸 수 없으면 이유를, 쓸 수 있으면 null 을 돌려준다
function missingReason() {
  if (!fs.existsSync(PYTHON)) return `실행 환경이 없습니다: ${PYTHON} — bash tools/setup-cohere.sh 로 설치하세요`;
  if (!fs.existsSync(path.join(MODEL_DIR, "model.safetensors"))) {
    return `모델이 없습니다: ${MODEL_DIR} — bash tools/setup-cohere.sh 로 받으세요`;
  }
  return null;
}

// -I: PYTHONPATH 나 현재 폴더의 파이썬 파일이 끼어들지 않게 한다
const streamArgs = () => ["-I", SCRIPT, "stream", MODEL_DIR];

// 녹음 전체를 전사한다. [{ start, end, text }] 를 돌려준다.
function transcribeFile(wavPath, { onSpawn = () => {}, onProgress = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    const segments = [];
    const badLines = [];
    let buffer = "";
    let stderr = "";
    let finished = false;   // 마지막 progress 가 전체 길이에 닿았는가

    const proc = spawn(PYTHON, ["-I", SCRIPT, "file", MODEL_DIR, path.resolve(wavPath)], { cwd: ROOT });
    onSpawn(proc);

    const handleLine = (line) => {
      if (!line.trim()) return;
      let o;
      try { o = JSON.parse(line); } catch { badLines.push(line); return; }
      if (o.type === "segment" && typeof o.text === "string") segments.push(o);
      else if (o.type === "progress") { finished = o.done >= o.total; onProgress(o); }
      else badLines.push(line);
    };

    proc.stdout.setEncoding("utf-8");   // 한글이 chunk 경계에서 깨지지 않게 한다
    proc.stdout.on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      lines.forEach(handleLine);
    });
    proc.stderr.setEncoding("utf-8");
    proc.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000); });
    proc.on("error", reject);
    proc.on("close", (code, signal) => {
      handleLine(buffer);
      if (code !== 0) {
        reject(new Error(`Transcribe 전사 실패 (code ${code}, signal ${signal}): ${stderr.trim().split("\n").pop()}`));
      } else if (badLines.length) {
        reject(new Error(`Transcribe 출력을 읽을 수 없습니다: ${badLines[0].slice(0, 200)}`));
      } else if (!finished) {
        // 앞부분만 전사된 결과를 회의 전체인 것처럼 저장하지 않는다
        reject(new Error("Transcribe 가 녹음 끝까지 전사하지 않고 끝났습니다"));
      } else {
        resolve(segments);
      }
    });
  });
}

module.exports = { PYTHON, MODEL_DIR, missingReason, streamArgs, transcribeFile };
