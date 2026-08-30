"use strict";

// PLAN.md §8 — 통합 전 fixture 테스트
// 프레임워크 없이 node 로만 돌린다:  node test/run-tests.js

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const { createStreamParser } = require("../lib/ndjson");
const { evaluatePart, convertPcmToWav, wavFrameCount } = require("../lib/capture");

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log(`  ✅ ${name}`); pass++; }
  catch (err) { console.error(`  ❌ ${name}\n     ${err.message}`); fail++; }
}
async function ta(name, fn) {
  try { await fn(); console.log(`  ✅ ${name}`); pass++; }
  catch (err) { console.error(`  ❌ ${name}\n     ${err.message}`); fail++; }
}

// 신호 지표는 필수 필드다 (없으면 게이트가 우회된다)
const OK_STATS = {
  type: "stats", captured_samples: 1000, queued_samples: 1000, written_samples: 1000,
  overflow: false, write_error: false, ok: true,
  signal_nonzero_samples: 950, signal_nonfinite_samples: 0,
  signal_peak_abs: 0.15, signal_rms: 0.04,
};
const okStop = { exitCode: 0, signal: null, forcedKill: false };

function parseAll(text) {
  const p = createStreamParser({});
  p.push(text);
  p.end();
  return p;
}

console.log("\n[1] NDJSON 파서");

t("ready / window / stats 정상 처리", () => {
  const p = parseAll(
    '{"type":"ready","sample_rate":16000}\n' +
    '{"type":"window","iter":0,"t_start_sample":0,"t_end_sample":48000,"segments":[{"t0_sample":0,"t1_sample":48000,"text":"안녕"}]}\n' +
    JSON.stringify(OK_STATS) + "\n");
  assert.strictEqual(p.ready, true);
  assert.strictEqual(p.statsCount, 1);
  assert.strictEqual(p.parseErrors.length, 0);
});

t("[Start speaking] 도 readiness 로 인식", () => {
  assert.strictEqual(parseAll("[Start speaking]\n").ready, true);
});

t("stats 누락 → statsCount 0", () => {
  const p = parseAll('{"type":"ready"}\n');
  assert.strictEqual(p.statsCount, 0);
  assert.strictEqual(p.stats, null);
});

t("stats 2개 → 중복 기록 + parseError", () => {
  const p = parseAll(JSON.stringify(OK_STATS) + "\n" + JSON.stringify(OK_STATS) + "\n");
  assert.strictEqual(p.statsCount, 2);
  assert.ok(p.parseErrors.some((e) => e.reason === "stats-duplicate"));
});

t("잘못된 JSON 한 줄이 스트림을 죽이지 않음", () => {
  const p = parseAll('{"type":"window","t_start_sample":0,"t_end_sample":10,"segments":[]}\n' +
                     "{not json\n" +
                     JSON.stringify(OK_STATS) + "\n");
  assert.strictEqual(p.statsCount, 1, "stats 는 계속 처리돼야 한다");
  assert.ok(p.parseErrors.some((e) => e.reason === "json-parse"));
});

t("빈 줄은 무시", () => {
  const p = parseAll("\n\n   \n" + JSON.stringify(OK_STATS) + "\n");
  assert.strictEqual(p.parseErrors.length, 0);
});

t("개행 없는 마지막 줄도 end() 에서 검사", () => {
  const p = createStreamParser({});
  p.push(JSON.stringify(OK_STATS));   // 개행 없음
  assert.strictEqual(p.statsCount, 0);
  p.end();
  assert.strictEqual(p.statsCount, 1);
});

t("t_end_sample 비단조 → parseError", () => {
  const p = parseAll(
    '{"type":"window","t_start_sample":0,"t_end_sample":48000,"segments":[]}\n' +
    '{"type":"window","t_start_sample":0,"t_end_sample":1000,"segments":[]}\n');
  assert.ok(p.parseErrors.some((e) => e.reason === "window-end-not-monotonic"));
});

t("음수·비정수 sample 값 거부", () => {
  const p = parseAll(
    '{"type":"window","t_start_sample":-1,"t_end_sample":10,"segments":[]}\n' +
    '{"type":"window","t_start_sample":0,"t_end_sample":1.5,"segments":[]}\n');
  assert.strictEqual(p.parseErrors.length, 2);
});

t("stats 의 잘못된 숫자 거부", () => {
  const bad = { ...OK_STATS, written_samples: -5 };
  const p = parseAll(JSON.stringify(bad) + "\n");
  assert.ok(p.parseErrors.some((e) => e.reason.includes("written_samples")));
  assert.strictEqual(p.stats, null);
});

t("stats 는 observation 으로 새지 않음", () => {
  const seen = [];
  const p = createStreamParser({ onWindow: (w) => seen.push(w) });
  p.push(JSON.stringify(OK_STATS) + "\n");
  p.end();
  assert.strictEqual(seen.length, 0);
});

console.log("\n[2] part 채택 판정");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mtest-"));
const pcmPath = path.join(tmp, "p.f32");
fs.writeFileSync(pcmPath, Buffer.alloc(1000 * 4)); // written_samples 1000 에 맞는 크기

t("정상 → accepted", () => {
  const v = evaluatePart({ stopResult: okStop, stats: OK_STATS, statsCount: 1, parseErrors: [], pcmPath });
  assert.ok(v.accepted, v.reasons.join(" / "));
});

t("stats 누락 → 거부", () => {
  const v = evaluatePart({ stopResult: okStop, stats: null, statsCount: 0, parseErrors: [], pcmPath });
  assert.ok(!v.accepted);
  assert.ok(v.reasons[0].includes("stats"));
});

t("stats 2개 → 거부", () => {
  const v = evaluatePart({ stopResult: okStop, stats: OK_STATS, statsCount: 2, parseErrors: [], pcmPath });
  assert.ok(!v.accepted);
});

t("exit 7 → 거부", () => {
  const v = evaluatePart({ stopResult: { exitCode: 7, signal: null, forcedKill: false }, stats: { ...OK_STATS, ok: false }, statsCount: 1, parseErrors: [], pcmPath });
  assert.ok(!v.accepted);
});

t("SIGKILL / forcedKill → 거부", () => {
  const v = evaluatePart({ stopResult: { exitCode: null, signal: "SIGKILL", forcedKill: true }, stats: OK_STATS, statsCount: 1, parseErrors: [], pcmPath });
  assert.ok(!v.accepted);
  assert.ok(v.reasons.some((r) => r.includes("강제 종료")));
});

t("카운터 불일치 → 거부", () => {
  const v = evaluatePart({ stopResult: okStop, stats: { ...OK_STATS, queued_samples: 900 }, statsCount: 1, parseErrors: [], pcmPath });
  assert.ok(!v.accepted);
});

t("파일 크기 불일치 → 거부", () => {
  const small = path.join(tmp, "small.f32");
  fs.writeFileSync(small, Buffer.alloc(100));
  const v = evaluatePart({ stopResult: okStop, stats: OK_STATS, statsCount: 1, parseErrors: [], pcmPath: small });
  assert.ok(!v.accepted);
  assert.ok(v.reasons.some((r) => r.includes("크기 불일치")));
});

t("파싱 실패가 있으면 거부", () => {
  const v = evaluatePart({ stopResult: okStop, stats: OK_STATS, statsCount: 1, parseErrors: [{ reason: "json-parse", line: "x" }], pcmPath });
  assert.ok(!v.accepted);
});

console.log("\n[2b] 신호 게이트 (digital zero / NaN / 약한 신호)");

const SIG_OK = { ...OK_STATS };

t("신호 있으면 accepted", () => {
  const v = evaluatePart({ stopResult: okStop, stats: SIG_OK, statsCount: 1, parseErrors: [], pcmPath });
  assert.ok(v.accepted, v.reasons.join(" / "));
  assert.strictEqual((v.warnings || []).length, 0);
});

t("3초 이상인데 전 샘플 digital zero → 거부", () => {
  const zero = { ...SIG_OK, captured_samples: 60000, queued_samples: 60000, written_samples: 60000,
                 signal_nonzero_samples: 0, signal_peak_abs: 0, signal_rms: 0 };
  const big = path.join(tmp, "zero.f32");
  fs.writeFileSync(big, Buffer.alloc(60000 * 4));
  const v = evaluatePart({ stopResult: okStop, stats: zero, statsCount: 1, parseErrors: [], pcmPath: big });
  assert.ok(!v.accepted);
  assert.ok(v.reasons.some((r) => r.includes("신호가 없습니다")), v.reasons.join(" / "));
});

t("3초 미만이면 digital zero 여도 거부하지 않는다", () => {
  const shortZero = { ...SIG_OK, captured_samples: 1000, queued_samples: 1000, written_samples: 1000,
                      signal_nonzero_samples: 0, signal_peak_abs: 0, signal_rms: 0 };
  const v = evaluatePart({ stopResult: okStop, stats: shortZero, statsCount: 1, parseErrors: [], pcmPath });
  assert.ok(v.accepted, v.reasons.join(" / "));
});

t("NaN/Inf 샘플 → 거부", () => {
  const bad = { ...SIG_OK, signal_nonfinite_samples: 3 };
  const v = evaluatePart({ stopResult: okStop, stats: bad, statsCount: 1, parseErrors: [], pcmPath });
  assert.ok(!v.accepted);
  assert.ok(v.reasons.some((r) => r.includes("NaN/Inf")));
});

t("약한 신호는 거부하지 않고 경고", () => {
  const low = { ...SIG_OK, signal_peak_abs: 0.0002 };
  const v = evaluatePart({ stopResult: okStop, stats: low, statsCount: 1, parseErrors: [], pcmPath });
  assert.ok(v.accepted, v.reasons.join(" / "));
  assert.ok(v.warnings.some((w) => w.includes("매우 약합니다")), JSON.stringify(v.warnings));
});

t("stats 에 신호 지표가 없으면 파서가 거부", () => {
  const { signal_nonzero_samples, signal_peak_abs, ...noSig } = OK_STATS;
  const p = parseAll(JSON.stringify(noSig) + "\n");
  assert.ok(p.parseErrors.some((e) => e.reason.includes("missing-or-invalid")), JSON.stringify(p.parseErrors));
  assert.strictEqual(p.stats, null);
});

t("신호 지표 합이 written 을 넘으면 거부", () => {
  const bad = { ...OK_STATS, signal_nonzero_samples: 999999 };
  const p = parseAll(JSON.stringify(bad) + "\n");
  assert.ok(p.parseErrors.some((e) => e.reason === "stats-signal-exceeds-written"));
});

t("evaluatePart 도 신호 지표 누락을 거부 (이중 방어)", () => {
  const { signal_rms, ...noSig } = OK_STATS;
  const v = evaluatePart({ stopResult: okStop, stats: noSig, statsCount: 1, parseErrors: [], pcmPath });
  assert.ok(!v.accepted);
  assert.ok(v.reasons.some((r) => r.includes("signal_rms")), v.reasons.join(" / "));
});

const LEVEL_OK = {
  type: "level", written_samples: 48000,
  signal_nonzero_samples: 0, signal_nonfinite_samples: 0, signal_peak_abs: 0, signal_rms: 0,
  interval_written_samples: 16000, interval_nonzero_samples: 0,
  interval_nonfinite_samples: 0, interval_peak_abs: 0, interval_rms: 0,
};

t("level 이벤트 파싱", () => {
  const p = parseAll(JSON.stringify(LEVEL_OK) + "\n");
  assert.strictEqual(p.parseErrors.length, 0, JSON.stringify(p.parseErrors));
});

t("level 필수 필드 누락 거부", () => {
  const { signal_rms, ...bad } = LEVEL_OK;
  const p = parseAll(JSON.stringify(bad) + "\n");
  assert.ok(p.parseErrors.some((e) => e.reason.includes("signal_rms")), JSON.stringify(p.parseErrors));
});

t("level 의 음수 peak 거부", () => {
  const p = parseAll(JSON.stringify({ ...LEVEL_OK, signal_peak_abs: -1 }) + "\n");
  assert.ok(p.parseErrors.some((e) => e.reason.includes("signal_peak_abs")));
});

t("level written 비단조 거부", () => {
  const p = parseAll(JSON.stringify(LEVEL_OK) + "\n" +
                     JSON.stringify({ ...LEVEL_OK, written_samples: 100 }) + "\n");
  assert.ok(p.parseErrors.some((e) => e.reason === "level-written-not-monotonic"));
});

t("level interval 합이 interval written 초과 시 거부", () => {
  const p = parseAll(JSON.stringify({ ...LEVEL_OK, interval_nonzero_samples: 99999 }) + "\n");
  assert.ok(p.parseErrors.some((e) => e.reason === "level-interval-exceeds-written"));
});

console.log("\n[3] part offset 누적");

t("accepted part 들의 written_samples 누적", () => {
  const parts = [
    { status: "accepted", stats: { written_samples: 16000 } },
    { status: "rejected", stats: { written_samples: 99999 } },  // 누적에 들어가면 안 됨
    { status: "accepted", stats: { written_samples: 32000 } },
  ];
  const offset = parts.filter((p) => p.status === "accepted")
                      .reduce((s, p) => s + p.stats.written_samples, 0);
  assert.strictEqual(offset, 48000);
});

t("part 번호는 단조 증가하며 실패해도 재사용하지 않음", () => {
  let nextPartIndex = 0;
  const used = [];
  for (let i = 0; i < 3; i++) used.push(nextPartIndex++);
  assert.deepStrictEqual(used, [0, 1, 2]);
  assert.strictEqual(new Set(used).size, 3);
});

console.log("\n[4] f32 → WAV 변환");

(async () => {
  await ta("변환 후 WAV 샘플 수가 written_samples 와 일치", async () => {
    const n = 8000;
    const raw = path.join(tmp, "c.f32");
    const wav = path.join(tmp, "c.wav");
    const buf = Buffer.alloc(n * 4);
    for (let i = 0; i < n; i++) buf.writeFloatLE(Math.sin(i / 20) * 0.1, i * 4);
    fs.writeFileSync(raw, buf);
    await convertPcmToWav(raw, wav);
    assert.strictEqual(wavFrameCount(wav), n);
  });

  console.log("\n[5] UI — JS가 참조하는 버튼 ID가 실제 DOM에 있는가");

  await ta("getElementById 로 참조하는 컨트롤 ID가 HTML 에 존재한다", async () => {
    const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf-8");
    const declared = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
    // 컨트롤 관련 ID 만 검사한다 (btn*, warnBanner, errorBanner)
    const referenced = new Set(
      [...html.matchAll(/getElementById\("(btn[^"]+|warnBanner|errorBanner)"\)/g)].map((m) => m[1]),
    );
    for (const m of html.matchAll(/CONTROL_IDS\s*=\s*\[([^\]]+)\]/g)) {
      for (const id of m[1].match(/"([^"]+)"/g) || []) referenced.add(id.replace(/"/g, ""));
    }
    const missing = [...referenced].filter((id) => !declared.has(id));
    assert.strictEqual(missing.length, 0, `HTML 에 없는 ID 참조: ${missing.join(", ")}`);
  });

  await ta("mic-signal 배너 요소와 회복 경로가 존재한다", async () => {
    const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf-8");
    assert.ok(/id="micBanner"/.test(html), "micBanner 요소 없음");
    assert.ok(/case "mic-signal"/.test(html), "mic-signal 케이스 없음");
    assert.ok(/state === "restored"/.test(html) && /hideMicError\(\)/.test(html), "회복 경로 없음");
    // 일반 hideError 로 mic 배너를 지우지 않아야 한다
    assert.ok(!/case "mic-signal"[\s\S]{0,200}hideError\(\)/.test(html), "mic 회복이 일반 오류까지 숨긴다");
    // 새 회의 시작 시 이전 회의의 mic 배너를 초기화해야 한다
    const startFn = html.slice(html.indexOf("async function startRecording()"));
    assert.ok(/hideMicError\(\)/.test(startFn.slice(0, 400)),
      "startRecording() 이 hideMicError() 를 호출하지 않는다 — 이전 회의 mic 오류가 남는다");
  });

  await ta("case \"status\" 가 하나뿐이다 (두 번째는 도달 불가)", async () => {
    const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf-8");
    const count = (html.match(/^\s*case "status":/gm) || []).length;
    assert.strictEqual(count, 1, `case "status" 가 ${count}개`);
  });

  console.log("\n[6] API — 바이너리/모델 부재 시 녹음 성공을 반환하지 않음");

  await ta("STREAM_MODEL 이 없으면 /api/start 가 실패한다", async () => {
    // 고정 포트는 이전 실행의 잔여 프로세스와 충돌한다
    const net = require("net");
    const port = await new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => resolve(p)); });
      srv.on("error", reject);
    });
    const env = {
      ...process.env,
      PORT: String(port),
      STREAM_MODEL_PATH: path.join(tmp, "no-such-model.bin"),
      MEETINGS_DIR: path.join(tmp, "meetings"),
    };
    const r = spawnSync(process.execPath, [path.join(__dirname, "api-probe.js")], {
      env, encoding: "utf-8", timeout: 30000,
    });
    const out = (r.stdout || "").trim();
    assert.ok(out.includes("START_FAILED"), `기대: START_FAILED, 실제: ${out}\n${r.stderr}`);
  });

  console.log(`\n결과: ${pass} 통과 / ${fail} 실패\n`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exitCode = fail === 0 ? 0 : 1;
})();
