"use strict";

// part 단위 녹음 무결성 판정과 f32→WAV 변환 (PLAN.md §2-11, Phase 3)
//
// 단일 캡처 이후 whisper-stream 은 **유일한 녹음기**다.
// 따라서 "실시간 STT 만 실패하고 녹음은 계속" 이라는 상태가 존재하지 않는다.
// 아래 조건을 하나라도 만족하지 못하면 그 part 는 회의 원본으로 채택하지 않는다.

const fs = require("fs");
const { spawn } = require("child_process");

const BYTES_PER_SAMPLE = 4; // f32le

// stopResult: { exitCode, signal, forcedKill }
// parser:     lib/ndjson.js 의 파서 (stats / statsCount / parseErrors)
function evaluatePart({ stopResult, stats, statsCount, parseErrors, pcmPath }) {
  const reasons = [];

  if (statsCount === 0) reasons.push("stats 이벤트를 받지 못했습니다");
  if (statsCount > 1) reasons.push(`stats 이벤트가 ${statsCount}회 수신됐습니다 (1회여야 함)`);
  if (stopResult.forcedKill) reasons.push("정상 종료 유예 시간을 넘겨 강제 종료됐습니다");
  if (stopResult.signal) reasons.push(`시그널로 종료됐습니다 (${stopResult.signal})`);
  if (stopResult.exitCode !== 0) reasons.push(`종료 코드가 0이 아닙니다 (${stopResult.exitCode})`);

  if (stats) {
    if (stats.ok !== true) reasons.push("whisper-stream 이 녹음 무결성 실패를 보고했습니다 (ok=false)");
    if (stats.overflow === true) reasons.push("writer 큐 overflow — 캡처된 오디오 일부가 큐에 들어가지 못했습니다");
    if (stats.write_error === true) reasons.push("PCM 기록 오류 (short write / flush / close 실패)");
    if (stats.captured_samples !== stats.queued_samples) {
      reasons.push(`captured(${stats.captured_samples}) != queued(${stats.queued_samples})`);
    }
    if (stats.queued_samples !== stats.written_samples) {
      reasons.push(`queued(${stats.queued_samples}) != written(${stats.written_samples})`);
    }
  }

  // 파서가 이해하지 못한 줄이 있으면 무결성을 보장할 수 없다
  if (parseErrors && parseErrors.length) {
    reasons.push(`stdout 파싱 실패 ${parseErrors.length}건 (${parseErrors[0].reason})`);
  }

  // 실제 파일 크기 검사
  let fileBytes = null;
  if (stats && reasons.length === 0) {
    try {
      fileBytes = fs.statSync(pcmPath).size;
    } catch (err) {
      reasons.push(`PCM 파일을 읽을 수 없습니다: ${err.message}`);
    }
    if (fileBytes !== null) {
      const expected = stats.written_samples * BYTES_PER_SAMPLE;
      if (fileBytes !== expected) {
        reasons.push(`PCM 파일 크기 불일치: ${fileBytes} != ${expected} (written ${stats.written_samples} × 4)`);
      }
    }
  }

  return { accepted: reasons.length === 0, reasons, fileBytes };
}

// f32le mono 16k → WAV. 파일→파일이라 마이크 권한이 필요 없다.
function convertPcmToWav(pcmPath, wavPath, sampleRate = 16000, track = null) {
  return new Promise((resolve, reject) => {
    const p = spawn("ffmpeg", [
      "-loglevel", "error", "-y",
      "-f", "f32le", "-ar", String(sampleRate), "-ac", "1",
      "-i", pcmPath,
      wavPath,
    ]);
    if (track) track.add(p);
    let err = "";
    p.stderr.on("data", (d) => { err += d.toString(); });
    p.on("error", (e) => { if (track) track.delete(p); reject(e); });
    p.on("close", (code) => {
      if (track) track.delete(p);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg 변환 실패 (code ${code}): ${err.trim().split("\n")[0] || ""}`));
    });
  });
}

// WAV 헤더에서 샘플 수를 읽는다 (16-bit mono 가정 — data chunk 크기 / blockAlign)
function wavFrameCount(wavPath) {
  const fd = fs.openSync(wavPath, "r");
  try {
    const header = Buffer.alloc(12);
    fs.readSync(fd, header, 0, 12, 0);
    if (header.toString("ascii", 0, 4) !== "RIFF" || header.toString("ascii", 8, 12) !== "WAVE") {
      throw new Error("WAV 형식이 아닙니다");
    }
    let pos = 12;
    let blockAlign = null;
    const chunkHeader = Buffer.alloc(8);
    const size = fs.fstatSync(fd).size;
    while (pos + 8 <= size) {
      fs.readSync(fd, chunkHeader, 0, 8, pos);
      const id = chunkHeader.toString("ascii", 0, 4);
      const len = chunkHeader.readUInt32LE(4);
      if (id === "fmt ") {
        const fmt = Buffer.alloc(Math.min(len, 16));
        fs.readSync(fd, fmt, 0, fmt.length, pos + 8);
        blockAlign = fmt.readUInt16LE(12);
      } else if (id === "data") {
        if (!blockAlign) throw new Error("fmt 청크가 data 앞에 없습니다");
        return Math.floor(len / blockAlign);
      }
      pos += 8 + len + (len % 2); // 청크는 짝수 정렬
    }
    throw new Error("data 청크를 찾지 못했습니다");
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { evaluatePart, convertPcmToWav, wavFrameCount, BYTES_PER_SAMPLE };
