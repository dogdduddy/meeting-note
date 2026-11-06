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

  console.log("\n[6] Claude 회의록 — 프롬프트 구성");
  {
    const { buildPrompt, cleanRealtime } = require("../lib/claude-summary");

    t("실시간 STT 환각 줄을 걷어내고 실제 발화는 남긴다", () => {
      const raw = ["[감사합니다]", "(끝)", "-끝-", "[구독 / 좋아요]", "글자 수를 380자로 줄이자",
        "글자 수를 380자로 줄이자", "[끝] 이거 제일 좋아해 봐 그냥.", "-감사합니다."].join("\n");
      assert.strictEqual(cleanRealtime(raw), "글자 수를 380자로 줄이자\n이거 제일 좋아해 봐 그냥.");
    });

    const dir = fs.mkdtempSync(path.join(tmp, "summary-"));
    fs.writeFileSync(path.join(dir, "meta.json"),
      JSON.stringify({ mode: "company", topic: "", startedAt: "2026-10-30T15:01:47.456+09:00" }));
    fs.writeFileSync(path.join(dir, "capture_report.json"), JSON.stringify({
      parts: [{ status: "accepted", stats: { written_samples: 16000 * 6228 } }],
    }));
    fs.writeFileSync(path.join(dir, "precise.txt"), "PRECISE_BODY 정밀 원문");
    fs.writeFileSync(path.join(dir, "merged.txt"), "PRECISE_BODY 정밀 원문");
    fs.writeFileSync(path.join(dir, "realtime.txt"), "[감사합니다]\nREALTIME_BODY");

    t("merged 와 precise 가 같으면 원문을 한 번만 넣는다", () => {
      const p = buildPrompt(dir);
      assert.strictEqual(p.split("PRECISE_BODY").length - 1, 1, "같은 원문이 두 번 들어갔다");
      assert.ok(p.includes("REALTIME_BODY") && !p.includes("[감사합니다]\nREALTIME_BODY"));
    });

    t("회의 정보(KST 일시·길이)를 템플릿에 채운다", () => {
      const p = buildPrompt(dir);
      assert.ok(p.includes("2026-10-30 (금) 15:01 ~ 16:45"), p.slice(0, 400));
      assert.ok(p.includes("1시간 44분"));
      assert.ok(!/\{\{\w+\}\}/.test(p), "치환되지 않은 placeholder 가 남았다");
    });

    t("merged 가 precise 와 다르면 둘 다 넣는다", () => {
      fs.writeFileSync(path.join(dir, "merged.txt"), "MERGED_BODY");
      const p = buildPrompt(dir);
      assert.ok(p.includes("MERGED_BODY") && p.includes("PRECISE_BODY"));
    });

    t("원문이 비어 있으면 claude 를 부르기 전에 실패한다", () => {
      const empty = fs.mkdtempSync(path.join(tmp, "summary-empty-"));
      assert.throws(() => buildPrompt(empty), /텍스트가 부족/);
    });

    t("참석자가 없으면 '(입력 없음)', 있으면 명부의 별칭·팀과 함께 넣는다", () => {
      const prevEnv = process.env.PEOPLE_FILE;
      process.env.PEOPLE_FILE = path.join(tmp, "summary-people.json");
      try {
        assert.ok(buildPrompt(dir).includes("- 참석자(입력값): (입력 없음)"));
        fs.writeFileSync(process.env.PEOPLE_FILE, JSON.stringify({
          people: [{ name: "Jim", aliases: ["짐", "김지민"], team: "앱" }],
        }));
        fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({
          mode: "company", topic: "", startedAt: "2026-10-30T15:01:47.456+09:00",
          participants: ["Jim", "외부손님"],
        }));
        const p = buildPrompt(dir);
        assert.ok(p.includes("- 참석자(입력값): Jim (별칭: 짐, 김지민 · 팀: 앱), 외부손님"), p.slice(0, 600));
        assert.ok(!/\{\{\w+\}\}/.test(p), "치환되지 않은 placeholder 가 남았다");
      } finally {
        if (prevEnv === undefined) delete process.env.PEOPLE_FILE; else process.env.PEOPLE_FILE = prevEnv;
      }
    });

    t("명부가 깨져 있어도 회의록 프롬프트는 만들어진다", () => {
      const prevEnv = process.env.PEOPLE_FILE;
      process.env.PEOPLE_FILE = path.join(tmp, "broken-people.json");
      fs.writeFileSync(process.env.PEOPLE_FILE, "{ not json");
      try {
        assert.ok(buildPrompt(dir).includes("- 참석자(입력값): Jim, 외부손님"));
      } finally {
        if (prevEnv === undefined) delete process.env.PEOPLE_FILE; else process.env.PEOPLE_FILE = prevEnv;
      }
    });
  }

  console.log("\n[6-1] 사람 명부 (people.json)");
  {
    const people = require("../lib/people");
    const file = path.join(tmp, "people.json");

    t("파일이 없으면 빈 명부, 깨진 JSON 은 오류로 알린다", () => {
      assert.deepStrictEqual(people.loadPeople(path.join(tmp, "nope.json")), []);
      const bad = path.join(tmp, "bad.json");
      fs.writeFileSync(bad, "{ people: [");
      assert.throws(() => people.loadPeople(bad), /형식 오류/);
    });

    t("손으로 쓴 형식을 너그럽게 받는다 (문자열 항목·배열 파일·중복 이름)", () => {
      const f = path.join(tmp, "loose.json");
      fs.writeFileSync(f, JSON.stringify(["Jim", { name: " jim " }, { name: "Alice", aliases: "앨리스", inactive: 1 }, {}]));
      assert.deepStrictEqual(people.loadPeople(f), [
        { name: "Jim", aliases: [] },
        { name: "Alice", aliases: ["앨리스"], inactive: true },
      ]);
    });

    t("등록은 기존 필드를 보존하고, 이미 있는 이름·별칭이면 새로 만들지 않는다", () => {
      fs.writeFileSync(file, JSON.stringify({ note: "keep", people: [{ name: "Jim", aliases: ["짐"], team: "앱", extra: 1 }] }));
      const a = people.addPerson({ name: "  Alice  " }, file);
      assert.strictEqual(a.created, true);
      assert.strictEqual(a.person.name, "Alice");
      const b = people.addPerson({ name: "짐" }, file);
      assert.strictEqual(b.created, false);
      assert.strictEqual(b.person.name, "Jim");
      const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
      assert.strictEqual(raw.note, "keep");
      assert.deepStrictEqual(raw.people, [{ name: "Jim", aliases: ["짐"], team: "앱", extra: 1 }, { name: "Alice" }]);
      assert.ok(!fs.existsSync(`${file}.tmp`), "임시 파일이 남았다");
    });

    t("빈 명부 파일이 없을 때 등록하면 새로 만든다", () => {
      const f = path.join(tmp, "fresh-people.json");
      people.addPerson({ name: "박도윤" }, f);
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(f, "utf-8")), { people: [{ name: "박도윤" }] });
    });

    t("참석자 입력 정리: 공백·중복(대소문자)·비배열", () => {
      assert.deepStrictEqual(people.cleanParticipants([" Jim ", "jim", "", null, "Alice  Kim"]), ["Jim", "Alice Kim"]);
      assert.deepStrictEqual(people.cleanParticipants("Jim"), []);
      assert.deepStrictEqual(people.cleanParticipants(undefined), []);
    });

    t("whisper 용 이름 목록은 이름+별칭, 중복 없이, 개수 제한", () => {
      const dirPeople = [{ name: "Jim", aliases: ["짐", "김지민"] }, { name: "Alice", aliases: ["jim"] }];
      assert.deepStrictEqual(people.participantTerms(["Jim", "Alice", "손님"], dirPeople), ["Jim", "짐", "김지민", "Alice", "손님"]);
      assert.strictEqual(people.participantTerms(["Jim", "Alice", "손님"], dirPeople, 2).length, 2);
    });

    t("참석 횟수와 마지막 참석자를 회의 폴더에서 센다", () => {
      const md = fs.mkdtempSync(path.join(tmp, "stats-"));
      const mk = (id, meta) => { fs.mkdirSync(path.join(md, id)); fs.writeFileSync(path.join(md, id, "meta.json"), JSON.stringify(meta)); };
      mk("20261001_100000", { participants: ["Jim", "Alice"] });
      mk("20261002_100000", { participants: ["jim"] });
      mk("20261003_100000", { topic: "참석자 없음" });
      fs.mkdirSync(path.join(md, "20261004_100000"));   // meta.json 없는 폴더
      const { counts, lastParticipants } = people.participationStats(md);
      assert.strictEqual(counts.get("jim").count, 2);
      assert.strictEqual(counts.get("jim").last, "20261002_100000");
      assert.strictEqual(counts.get("alice").count, 1);
      assert.deepStrictEqual(lastParticipants, ["jim"]);
    });
  }

  console.log("\n[6-2] UI — 참석자 자동완성 매칭");
  {
    const vm = require("vm");
    const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf-8");
    const start = html.indexOf("const CHO =");
    const end = html.indexOf("// 이름·별칭 중 가장 잘 맞는 것으로");
    assert.ok(start > 0 && end > start, "index.html 에서 매칭 코드를 찾지 못했다");
    const ctx = {};
    vm.runInNewContext(`${html.slice(start, end)}\nthis.matchScore = matchScore;`, ctx);
    const m = ctx.matchScore;

    t("영문: 대소문자 무시, 맨 앞 > 단어 첫머리 > 중간", () => {
      assert.strictEqual(m("Jim", "J"), 0);
      assert.strictEqual(m("Jim", "ji"), 0);
      assert.strictEqual(m("Alice Kim", "ki"), 1);
      assert.strictEqual(m("Benjamin", "jam"), 2);
      assert.strictEqual(m("Jim", "x"), -1);
    });

    t("한글: 완성형·초성·초성 섞어 쓰기", () => {
      assert.strictEqual(m("김지민", "김지"), 0);
      assert.strictEqual(m("김지민", "ㄱㅈ"), 0);
      assert.strictEqual(m("김지민", "김ㅈ"), 0);
      assert.strictEqual(m("김지민", "ㅈㅁ"), 2);
      assert.strictEqual(m("김지민", "ㄴ"), -1);
    });

    t("한글: 조합 중인 마지막 글자 (지→짐, 박동→박도윤)", () => {
      assert.strictEqual(m("짐", "지"), 0);
      assert.strictEqual(m("박도윤", "박동"), 0);
      assert.strictEqual(m("박도윤", "박돈"), -1);
      assert.strictEqual(m("김지민", "짐"), 2, "'짐' 은 '지민' 을 치는 중일 수 있다");
      assert.strictEqual(m("지민", "지"), 0);
      assert.strictEqual(m("김지민", "기지"), -1, "가운데 글자는 완성된 글자로 본다");
    });
  }

  console.log("\n[7] API — 바이너리/모델 부재 시 녹음 성공을 반환하지 않음");

  // 실시간 자막 모델은 없어도 녹음은 된다 (서버가 녹음한다). 정밀 STT 모델은 반드시 있어야 한다.
  await ta("CLI_MODEL(정밀 STT) 이 없으면 /api/start 가 실패한다", async () => {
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
      CLI_MODEL_PATH: path.join(tmp, "no-such-model.bin"),
      WHISPER_CLI_BIN: path.join(__dirname, "fake-whisper-cli.js"),
      MEETINGS_DIR: path.join(tmp, "meetings"),
    };
    const r = spawnSync(process.execPath, [path.join(__dirname, "api-probe.js")], {
      env, encoding: "utf-8", timeout: 30000,
    });
    const out = (r.stdout || "").trim();
    assert.ok(out.includes("START_FAILED") && out.includes("정밀 STT 모델"), `기대: START_FAILED(정밀 STT 모델), 실제: ${out}\n${r.stderr}`);
  });

  console.log("\n[8] 서버 녹음기 (PcmRecorder)");
  {
    const { PcmRecorder, ZERO_RUN_ALERT_SAMPLES } = require("../lib/recorder");
    const f32 = (arr) => { const b = Buffer.alloc(arr.length * 4); arr.forEach((v, i) => b.writeFloatLE(v, i * 4)); return b; };
    const sine = (n, amp = 0.2) => f32(Array.from({ length: n }, (_, i) => Math.sin((i + 1) / 30) * amp));   // 첫 샘플도 0 이 아니게
    const zeros = (n) => Buffer.alloc(n * 4);

    t("쓴 만큼 파일과 stats 가 일치하고 evaluatePart 가 채택한다", () => {
      const p = path.join(tmp, "rec1.f32");
      const r = new PcmRecorder(p).open();
      assert.ok(r.write(sine(16000)).ok);
      assert.ok(r.write(sine(32000)).ok);
      const st = r.close();
      assert.strictEqual(st.written_samples, 48000);
      assert.strictEqual(st.captured_samples, 48000);
      assert.strictEqual(fs.statSync(p).size, 48000 * 4);
      assert.ok(st.signal_peak_abs > 0.19 && st.signal_rms > 0);
      const v = evaluatePart({ stopResult: okStop, stats: st, statsCount: 1, parseErrors: [], pcmPath: p });
      assert.ok(v.accepted, v.reasons.join(" / "));
    });

    t("연속 3초 digital zero → missing, 신호가 돌아오면 restored 와 유실 구간", () => {
      const events = [];
      const r = new PcmRecorder(path.join(tmp, "rec2.f32"), {
        onSignalMissing: (e) => events.push(["missing", e.samples]),
        onSignalRestored: (e) => events.push(["restored", e.atSample, e.samples]),
      }).open();
      r.write(sine(16000));
      r.write(zeros(ZERO_RUN_ALERT_SAMPLES - 1600));
      assert.deepStrictEqual(events, [], "3초 전에는 알리지 않는다");
      r.write(zeros(1600 * 5));
      assert.strictEqual(events.length, 1);
      assert.strictEqual(events[0][0], "missing");
      r.write(sine(1600));
      assert.strictEqual(events[1][0], "restored");
      assert.strictEqual(events[1][1], 16000, "유실 시작 위치");
      assert.strictEqual(events[1][2], ZERO_RUN_ALERT_SAMPLES - 1600 + 8000);
      const st = r.close();
      assert.strictEqual(r.signalLoss.length, 1);
      assert.ok(st.signal_nonzero_samples > 0);
    });

    t("끝까지 이어진 1초 이상 zero 구간은 openEnded 로 기록, 짧은 zero 는 무시", () => {
      const a = new PcmRecorder(path.join(tmp, "rec3.f32")).open();
      a.write(sine(16000)); a.write(zeros(20000)); a.close();
      assert.deepStrictEqual(a.signalLoss, [{ atSample: 16000, samples: 20000, openEnded: true }]);
      const b = new PcmRecorder(path.join(tmp, "rec4.f32")).open();
      b.write(sine(16000)); b.write(zeros(800)); b.close();
      assert.deepStrictEqual(b.signalLoss, []);
    });

    t("NaN 샘플은 nonfinite 로 세고 evaluatePart 가 거부한다", () => {
      const p = path.join(tmp, "rec5.f32");
      const r = new PcmRecorder(p).open();
      r.write(f32([0.1, NaN, 0.2, Infinity]));
      const st = r.close();
      assert.strictEqual(st.signal_nonfinite_samples, 2);
      const v = evaluatePart({ stopResult: okStop, stats: st, statsCount: 1, parseErrors: [], pcmPath: p });
      assert.ok(!v.accepted && v.reasons.some((x) => x.includes("NaN")));
    });

    t("닫힌 뒤 write 는 실패를 돌려준다 (조용히 버리지 않는다)", () => {
      const r = new PcmRecorder(path.join(tmp, "rec6.f32")).open();
      r.close();
      assert.strictEqual(r.write(sine(160)).ok, false);
    });
  }

  console.log("\n[9] 접속자 식별 (lib/access.js)");
  {
    const { createAccess, canSee, isLoopback } = require("../lib/access");
    const reqOf = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers });

    await ta("loopback + 프록시 헤더 없음 → owner, 프록시를 거치면 guest, 바깥 주소도 guest", async () => {
      const a = createAccess({ ownerEmail: "Me@X.com" });
      assert.deepStrictEqual(await a.identify(reqOf("127.0.0.1")), { role: "owner", email: "me@x.com", via: "local" });
      assert.strictEqual((await a.identify(reqOf("::ffff:127.0.0.1"))).role, "owner");
      // cloudflared 도 loopback 으로 들어온다 — 헤더로 구분한다
      assert.strictEqual((await a.identify(reqOf("127.0.0.1", { "cf-ray": "x" }))).role, "guest");
      assert.strictEqual((await a.identify(reqOf("127.0.0.1", { "x-forwarded-for": "1.2.3.4" }))).role, "guest");
      assert.strictEqual((await a.identify(reqOf("192.168.0.20"))).role, "guest");
    });

    await ta("Access 설정이 있으면 토큰 없는 바깥 요청은 null(401), 이메일 헤더만으로는 통과하지 못한다", async () => {
      const a = createAccess({ teamDomain: "t.cloudflareaccess.com", aud: "x", fetch: async () => { throw new Error("no network"); }, log: () => {} });
      assert.strictEqual(await a.identify(reqOf("127.0.0.1", { "cf-ray": "x" })), null);
      assert.strictEqual(await a.identify(reqOf("127.0.0.1", { "cf-ray": "x", "cf-access-authenticated-user-email": "boss@x.com" })), null);
      assert.strictEqual(await a.identify(reqOf("127.0.0.1", { "cf-access-jwt-assertion": "a.b.c" })), null);
      assert.strictEqual((await a.identify(reqOf("127.0.0.1"))).role, "owner");
    });

    t("canSee: 개인 모드와 모드 모르는 회의는 owner 만", () => {
      const owner = { role: "owner" }, member = { role: "member" }, guest = { role: "guest" };
      assert.ok(canSee(owner, { mode: "personal" }) && canSee(owner, null));
      assert.ok(canSee(member, { mode: "company" }) && canSee(guest, { mode: "company" }));
      assert.ok(!canSee(member, { mode: "personal" }) && !canSee(guest, null) && !canSee(null, { mode: "company" }));
    });

    t("isLoopback", () => {
      assert.ok(isLoopback("127.0.0.1") && isLoopback("::1") && isLoopback("::ffff:127.0.0.1") && isLoopback("127.0.0.2"));
      assert.ok(!isLoopback("192.168.1.1") && !isLoopback("::ffff:10.0.0.1") && !isLoopback(undefined));
    });
  }

  console.log(`\n결과: ${pass} 통과 / ${fail} 실패\n`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exitCode = fail === 0 ? 0 : 1;
})();
