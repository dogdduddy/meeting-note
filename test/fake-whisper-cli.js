#!/usr/bin/env node
"use strict";
// 테스트용 fake whisper-cli.
//   FAKE_CLI_TEXT       결과 파일에서 확인할 고유 문자열
//   FAKE_CLI_DELAY_MS   PROCESSING 상태를 관찰할 수 있도록 지연
//   FAKE_CLI_SPLIT      한 줄을 두 chunk 로 쪼개 출력 (chunk 경계 파싱 검증)
//   FAKE_CLI_IGNORE_SIGTERM  SIGTERM 을 무시 (종료 제한 시간 검증)

const marker = process.env.FAKE_CLI_TEXT || "fake precise transcript";
const delay = Number(process.env.FAKE_CLI_DELAY_MS || 0);
const split = process.env.FAKE_CLI_SPLIT === "1";

if (process.env.FAKE_CLI_IGNORE_SIGTERM === "1") {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
}

const line = `[00:00:00.000 --> 00:00:02.000]   ${marker}\n`;

setTimeout(() => {
  if (split) {
    // 줄 중간에서 끊어 보낸다. chunk 마다 split("\n") 하면 여기서 깨진다.
    const cut = Math.floor(line.length / 2);
    process.stdout.write(line.slice(0, cut));
    setTimeout(() => {
      process.stdout.write(line.slice(cut), () => {
        if (process.env.FAKE_CLI_IGNORE_SIGTERM !== "1") process.exit(0);
      });
    }, 50);
  } else {
    process.stdout.write(line, () => {
      if (process.env.FAKE_CLI_IGNORE_SIGTERM !== "1") process.exit(0);
    });
  }
}, delay);
