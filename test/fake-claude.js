#!/usr/bin/env node
"use strict";
// 테스트용 fake claude CLI (`claude -p --output-format json`).
//   FAKE_CLAUDE_FAIL       1 이면 is_error 결과와 함께 exit 1
//   FAKE_CLAUDE_DELAY_MS   결과를 늦게 낸다 (작성 중 상태를 관찰하는 테스트용)
// 결과에 받은 인자와 stdin 앞부분을 넣어, 서버가 무엇을 보냈는지 테스트가 확인할 수 있게 한다.

let input = "";
process.stdin.on("data", (c) => { input += c.toString(); });
process.stdin.on("end", () => setTimeout(respond, Number(process.env.FAKE_CLAUDE_DELAY_MS || 0)));

function respond() {
  if (process.env.FAKE_CLAUDE_FAIL === "1") {
    process.stdout.write(JSON.stringify({ type: "result", is_error: true, result: "fake failure" }));
    process.exit(1);
  }
  const result = [
    "## [회의록] fake summary",
    `args: ${process.argv.slice(2).join(" ")}`,
    `input-has-precise: ${input.includes(process.env.FAKE_CLI_TEXT || "fake precise transcript")}`,
    `participants-line: ${(input.match(/^- 참석자\(입력값\): .*$/m) || ["(none)"])[0]}`,
  ].join("\n");
  process.stdout.write(JSON.stringify({
    type: "result", is_error: false, result, total_cost_usd: 0, duration_ms: 1,
  }));
}
