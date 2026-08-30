#!/usr/bin/env node
"use strict";
// 테스트용 fake whisper-stream.
// 실제 바이너리 대신 spawn 해서 서버 오케스트레이션을 검증한다.
// 시나리오는 FAKE_MODE 환경변수로 고른다.

const fs = require("fs");

const args = process.argv.slice(2);
const pcmOut = args[args.indexOf("--pcm-out") + 1];
const mode = process.env.FAKE_MODE || "normal";
const samples = Number(process.env.FAKE_SAMPLES || 16000);

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");

function writePcm(n) {
  if (!pcmOut) return 0;
  fs.writeFileSync(pcmOut, Buffer.alloc(n * 4));
  return n;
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

function emitStatsAndExit() {
  if (mode === "no-stats") { process.exit(0); return; }
  const st = {
    type: "stats",
    captured_samples: written, queued_samples: written, written_samples: written,
    overflow: false, write_error: false, ok: true,
    cb_count: 10, cb_max_us: 30, cb_avg_us: 4,
  };
  if (mode === "bad-stats") { st.ok = false; st.write_error = true; }
  out(st);
  if (mode === "dup-stats") out(st);
  process.stdout.write("", () => process.exit(mode === "exit7" || mode === "bad-stats" ? 7 : 0));
}

process.on("SIGTERM", () => {
  if (mode === "ignore-sigterm") return;   // SIGKILL 경로 테스트
  emitStatsAndExit();
});

setInterval(() => {}, 1000);   // 살아있기
