#!/usr/bin/env node
"use strict";
// 테스트용 fake whisper-stream.
// 실제 바이너리 대신 spawn 해서 서버 오케스트레이션을 검증한다.
// 시나리오는 FAKE_MODE 환경변수로 고른다.

const fs = require("fs");

const args = process.argv.slice(2);
// indexOf 가 -1 이면 +1 은 args[0] 이다. 그대로 두면 whisper-cli 인자의 첫 값("-m")을
// 파일 경로로 오인해 저장소 루트에 "-m" 파일을 만든다. 실제로 만들었다.
const pcmIndex = args.indexOf("--pcm-out");
const pcmOut = pcmIndex >= 0 ? args[pcmIndex + 1] : null;

if (pcmIndex < 0) {
  process.stderr.write("fake-whisper-stream: --pcm-out 없이 호출됐습니다 (whisper-cli 용도라면 fake-whisper-cli.js 를 쓰세요)\n");
  process.exit(2);
}
const mode = process.env.FAKE_MODE || "normal";
const samples = Number(process.env.FAKE_SAMPLES || 16000);

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");

// SIGTERM 핸들러를 **가장 먼저** 등록한다.
// 뒤에 두면 PCM 을 쓰는 동안 도착한 SIGTERM 이 기본 동작(즉시 종료)으로 처리돼
// stats 가 나가지 않는다. 실제로 그렇게 깨졌다.
let onSigterm = () => process.exit(0);
process.on("SIGTERM", () => { onSigterm(); });

// FAKE_SIGNAL=zero 면 digital zero, 아니면 실제 신호를 쓴다.
const signalMode = process.env.FAKE_SIGNAL || "normal";

function writePcm(n) {
  if (!pcmOut) return 0;
  const buf = Buffer.alloc(n * 4);
  if (signalMode !== "zero") {
    for (let i = 0; i < n; i++) buf.writeFloatLE(Math.sin(i / 30) * 0.2, i * 4);
  }
  fs.writeFileSync(pcmOut, buf);
  return n;
}

// 실제 기록한 PCM 과 일치하는 지표를 낸다
function signalStats(n) {
  if (signalMode === "zero") {
    return { signal_nonzero_samples: 0, signal_nonfinite_samples: 0, signal_peak_abs: 0, signal_rms: 0 };
  }
  let nz = 0, peak = 0, sumsq = 0;
  for (let i = 0; i < n; i++) {
    const v = Math.sin(i / 30) * 0.2;
    if (v !== 0) nz++;
    const a = Math.abs(v);
    if (a > peak) peak = a;
    sumsq += v * v;
  }
  return {
    signal_nonzero_samples: nz, signal_nonfinite_samples: 0,
    signal_peak_abs: peak, signal_rms: n ? Math.sqrt(sumsq / n) : 0,
  };
}

// 특정 part 에서만 실패시킨다 (resume 실패 재현)
const failOnPart = process.env.FAKE_FAIL_ON_PART;
if (failOnPart && pcmOut && pcmOut.includes(`part_${String(failOnPart).padStart(3, "0")}`)) {
  process.stderr.write("error: simulated failure for this part\n");
  process.exit(1);
}

if (mode === "die-before-ready") {
  process.stderr.write("error: simulated init failure\n");
  process.exit(1);
}

// readiness
out({ type: "ready", sample_rate: 16000, mode: "sliding", input: "sdl" });

const written = writePcm(samples);
out({
  type: "window", iter: 0, mode: "sliding",
  t_start_sample: 0, t_end_sample: Math.min(48000, written),
  segments: [{ t0_sample: 0, t1_sample: Math.min(48000, written), text: "테스트 발화" }],
});

if (mode === "die-after-ready") {
  setTimeout(() => process.exit(3), 300);   // 예기치 않은 종료
}

onSigterm = () => {
  if (mode === "ignore-sigterm") return;   // SIGKILL 경로 테스트
  emitStatsAndExit();
};

function emitStatsAndExit() {
  if (mode === "no-stats") { process.exit(0); return; }
  const st = {
    type: "stats",
    captured_samples: written, queued_samples: written, written_samples: written,
    overflow: false, write_error: false, ok: true,
    cb_count: 10, cb_max_us: 30, cb_avg_us: 4,
    ...signalStats(written),
  };
  // 구형 바이너리처럼 신호 지표를 아예 내지 않는 시나리오
  if (mode === "missing-signal-fields") {
    for (const k of ["signal_nonzero_samples", "signal_nonfinite_samples", "signal_peak_abs", "signal_rms"]) {
      delete st[k];
    }
  }
  if (mode === "bad-stats") { st.ok = false; st.write_error = true; }
  out(st);
  if (mode === "dup-stats") out(st);
  process.stdout.write("", () => process.exit(mode === "exit7" || mode === "bad-stats" ? 7 : 0));
}


// level 시퀀스 주입: "1"=신호 있음, "0"=digital zero.
// 예) FAKE_LEVEL_PATTERN=1,0,0,0,0,1 → 신호 → 4초 zero → 신호
const levelPattern = (process.env.FAKE_LEVEL_PATTERN || "").split(",").filter(Boolean);
if (levelPattern.length) {
  const IV = 16000;   // 구간당 1초 분량
  let idx = 0, cumWritten = 0, cumNonzero = 0;
  const timer = setInterval(() => {
    if (idx >= levelPattern.length) { clearInterval(timer); return; }
    const hasSignal = levelPattern[idx++] === "1";
    const ivNonzero = hasSignal ? IV : 0;
    cumWritten += IV;
    cumNonzero += ivNonzero;
    out({
      type: "level",
      written_samples: cumWritten,
      signal_nonzero_samples: cumNonzero,
      signal_nonfinite_samples: 0,
      signal_peak_abs: cumNonzero ? 0.2 : 0,
      signal_rms: cumNonzero ? 0.14 : 0,
      interval_written_samples: IV,
      interval_nonzero_samples: ivNonzero,
      interval_nonfinite_samples: 0,
      interval_peak_abs: hasSignal ? 0.2 : 0,
      interval_rms: hasSignal ? 0.14 : 0,
    });
  }, 120);   // 테스트를 빠르게 하려고 실시간보다 압축한다
}

setInterval(() => {}, 1000);   // 살아있기
