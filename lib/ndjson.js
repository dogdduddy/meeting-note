"use strict";

// whisper-stream --json 의 stdout 파서 (PLAN.md §2-11, Phase 2-2)
//
// 계약:
//   [Start speaking]          → readiness (JSON 아님. --json 이 아닌 빌드 호환)
//   {"type":"ready", ...}     → readiness
//   {"type":"window", ...}    → raw observation
//   {"type":"stats", ...}     → 종료 통계. **정확히 한 번만** 허용
//   빈 줄                     → 무시
//   그 외                     → parseError 로 기록 (조용히 버리지 않는다)
//
// stats 는 transcript/observation 으로 저장하지 않는다.

const isNonNegInt = (v) =>
  typeof v === "number" && Number.isFinite(v) && Number.isInteger(v) && v >= 0;

function createStreamParser(handlers = {}) {
  const onReady = handlers.onReady || (() => {});
  const onWindow = handlers.onWindow || (() => {});
  const onStats = handlers.onStats || (() => {});
  const onLevel = handlers.onLevel || (() => {});
  const onParseError = handlers.onParseError || (() => {});

  let buffer = "";
  let ready = false;
  let statsCount = 0;
  let stats = null;
  let lastEndSample = -1;
  let lastLevelWritten = -1;
  const parseErrors = [];

  const fail = (line, reason) => {
    const e = { line: line.length > 200 ? line.slice(0, 200) + "…" : line, reason };
    parseErrors.push(e);
    onParseError(e);
  };

  function handleLine(rawLine) {
    const line = rawLine.trim();
    if (!line) return;

    // --json 이 아닌 빌드의 readiness. 이 줄은 JSON 이 아니므로 먼저 처리한다.
    if (line.includes("[Start speaking]")) {
      if (!ready) { ready = true; onReady({ source: "text" }); }
      return;
    }

    let obj;
    try {
      obj = JSON.parse(line);
    } catch (err) {
      fail(line, "json-parse");
      return;
    }
    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
      fail(line, "not-object");
      return;
    }

    switch (obj.type) {
      case "ready":
        if (!ready) { ready = true; onReady(obj); }
        return;

      case "window": {
        if (!isNonNegInt(obj.t_start_sample) || !isNonNegInt(obj.t_end_sample)) {
          fail(line, "window-sample-not-nonneg-int");
          return;
        }
        if (obj.t_end_sample < obj.t_start_sample) {
          fail(line, "window-end-before-start");
          return;
        }
        // 한 part 안에서 t_end_sample 은 단조 증가해야 한다
        if (obj.t_end_sample < lastEndSample) {
          fail(line, "window-end-not-monotonic");
          return;
        }
        lastEndSample = obj.t_end_sample;
        if (!Array.isArray(obj.segments)) {
          fail(line, "window-segments-not-array");
          return;
        }
        // segment 검증 — text 가 문자열이 아니면 소비 측의 .trim() 에서 터진다
        for (const seg of obj.segments) {
          if (seg === null || typeof seg !== "object" || Array.isArray(seg)) {
            fail(line, "segment-not-object"); return;
          }
          if (!isNonNegInt(seg.t0_sample) || !isNonNegInt(seg.t1_sample)) {
            fail(line, "segment-sample-not-nonneg-int"); return;
          }
          if (seg.t1_sample < seg.t0_sample) {
            fail(line, "segment-end-before-start"); return;
          }
          if (seg.t0_sample < obj.t_start_sample || seg.t1_sample > obj.t_end_sample) {
            fail(line, "segment-outside-window"); return;
          }
          if (typeof seg.text !== "string") {
            fail(line, "segment-text-not-string"); return;
          }
        }
        onWindow(obj);
        return;
      }

      // 주기적 신호 레벨. 긴 회의를 끝낸 뒤에야 무신호를 알면 늦다.
      case "level": {
        for (const k of ["written_samples", "signal_nonzero_samples", "signal_nonfinite_samples"]) {
          if (!isNonNegInt(obj[k])) { fail(line, `level-${k}-invalid`); return; }
        }
        for (const k of ["signal_peak_abs", "signal_rms"]) {
          if (typeof obj[k] !== "number" || !Number.isFinite(obj[k]) || obj[k] < 0) {
            fail(line, `level-${k}-invalid`); return;
          }
        }
        if (obj.signal_nonzero_samples + obj.signal_nonfinite_samples > obj.written_samples) {
          fail(line, "level-signal-exceeds-written"); return;
        }
        // written 은 단조 증가해야 한다
        if (obj.written_samples < lastLevelWritten) { fail(line, "level-written-not-monotonic"); return; }
        lastLevelWritten = obj.written_samples;

        // 구간 지표 — 녹음 도중 신호 유실 탐지에 쓴다. 있으면 검증한다
        if (obj.interval_written_samples !== undefined) {
          for (const k of ["interval_written_samples", "interval_nonzero_samples", "interval_nonfinite_samples"]) {
            if (!isNonNegInt(obj[k])) { fail(line, `level-${k}-invalid`); return; }
          }
          if (obj.interval_nonzero_samples + obj.interval_nonfinite_samples > obj.interval_written_samples) {
            fail(line, "level-interval-exceeds-written"); return;
          }
        }
        onLevel(obj);
        return;
      }

      case "stats": {
        statsCount += 1;
        if (statsCount > 1) {
          fail(line, "stats-duplicate");
          return;
        }
        const keys = ["captured_samples", "queued_samples", "written_samples"];
        for (const k of keys) {
          if (!isNonNegInt(obj[k])) {
            fail(line, `stats-${k}-not-nonneg-int`);
            return;
          }
        }
        // 신호 지표는 **필수**다. 없으면 게이트가 조용히 우회된다
        // (구형 바이너리를 쓰면 digital-zero 녹음이 accepted 된다).
        for (const k of ["signal_nonzero_samples", "signal_nonfinite_samples"]) {
          if (!isNonNegInt(obj[k])) {
            fail(line, `stats-${k}-missing-or-invalid`); return;
          }
        }
        for (const k of ["signal_peak_abs", "signal_rms"]) {
          if (typeof obj[k] !== "number" || !Number.isFinite(obj[k]) || obj[k] < 0) {
            fail(line, `stats-${k}-missing-or-invalid`); return;
          }
        }
        if (obj.signal_nonzero_samples + obj.signal_nonfinite_samples > obj.written_samples) {
          fail(line, "stats-signal-exceeds-written"); return;
        }
        for (const b of ["ok", "overflow", "write_error"]) {
          if (typeof obj[b] !== "boolean") {
            fail(line, `stats-${b}-not-boolean`);
            return;
          }
        }
        stats = obj;
        onStats(obj);
        return;
      }

      default:
        fail(line, "unknown-type");
    }
  }

  return {
    push(chunk) {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop(); // 마지막 불완전한 줄은 유지
      for (const l of lines) handleLine(l);
    },
    // close 시 개행 없이 남은 마지막 buffer 도 검사한다
    end() {
      if (buffer.trim()) handleLine(buffer);
      buffer = "";
    },
    get ready() { return ready; },
    get stats() { return stats; },
    get statsCount() { return statsCount; },
    get parseErrors() { return parseErrors; },
    get lastEndSample() { return lastEndSample; },
  };
}

module.exports = { createStreamParser, isNonNegInt };
