#!/usr/bin/env node
"use strict";
// 테스트용 fake whisper-stream (--pcm-stdin 모드).
// 실제 바이너리 대신 spawn 해서 서버 오케스트레이션을 검증한다.
//
// 녹음은 서버가 한다. 이 프로세스는 stdin 으로 같은 PCM 을 받아 window 만 낸다.
// stdin 이 닫히면 실제 바이너리처럼 스스로 끝난다.
//
// FAKE_MODE:
//   normal             ready → 1초(16000샘플)마다 window → stdin EOF 에 exit 0
//   die-before-ready   ready 전에 exit 1
//   die-unless-cpu     -ng 가 없으면 ready 전에 exit 1 (CPU 재시도 검증)
//   die-after-ready    ready 300ms 뒤 exit 3
//   ignore-eof         stdin 이 닫혀도, SIGTERM 을 받아도 끝나지 않는다 (SIGKILL 경로)

const args = process.argv.slice(2);
if (!args.includes("--pcm-stdin")) {
  process.stderr.write("fake-whisper-stream: --pcm-stdin 없이 호출됐습니다\n");
  process.exit(2);
}
const mode = process.env.FAKE_MODE || "normal";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");

process.on("SIGTERM", () => {
  if (mode === "ignore-eof") return;
  process.exit(0);
});

if (mode === "die-before-ready" || (mode === "die-unless-cpu" && !args.includes("-ng"))) {
  process.stderr.write("error: simulated init failure\n");
  process.exit(1);
}

out({ type: "ready", sample_rate: 16000, mode: "sliding", input: "stdin" });

if (mode === "die-after-ready") {
  setTimeout(() => process.exit(3), 300);
}

// 1초 분량을 받을 때마다 window 하나 (시간은 자기 stdin 기준 샘플 카운터)
let pending = Buffer.alloc(0);
let total = 0;
let lastEmit = 0;
process.stdin.on("data", (d) => {
  pending = Buffer.concat([pending, d]);
  const whole = pending.length - (pending.length % 4);
  total += whole / 4;
  pending = pending.subarray(whole);
  while (total - lastEmit >= 16000) {
    const t0 = lastEmit;
    lastEmit += 16000;
    out({
      type: "window", iter: t0 / 16000, mode: "sliding",
      t_start_sample: t0, t_end_sample: lastEmit,
      segments: [{ t0_sample: t0, t1_sample: lastEmit, text: "테스트 발화" }],
    });
  }
});
process.stdin.on("end", () => {
  if (mode === "ignore-eof") return;
  process.stdout.write("", () => process.exit(0));
});

setInterval(() => {}, 1000);   // 살아있기
