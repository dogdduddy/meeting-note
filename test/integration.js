"use strict";

// fake whisper-stream 으로 서버 오케스트레이션을 실제 HTTP 로 검증한다.
// 제품 함수를 그대로 호출하므로, server.js 가 잘못되면 여기서 잡힌다.

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");

const ROOT = path.join(__dirname, "..");
const net = require("net");
let port = 0;

// OS 에게 빈 포트를 받아 쓴다. 고정 포트는 이전 실행이 남긴 프로세스와 충돌한다.
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on("error", reject);
  });
}

function req(p, method = "POST", body = null) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : "";
    const r = http.request(
      { host: "127.0.0.1", port, path: p, method,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } },
      (res) => {
        let buf = "";
        res.on("data", (d) => { buf += d; });
        res.on("end", () => {
          let json = null;
          try { json = JSON.parse(buf); } catch (_) {}
          resolve({ status: res.statusCode, body: json, raw: buf });
        });
      });
    r.on("error", (e) => resolve({ status: 0, body: null, raw: e.message }));
    r.end(data);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 상태가 목표에 도달할 때까지 기다린다
async function waitState(target, timeoutMs = 20000) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeoutMs) {
    const s = await req("/api/status", "GET");
    last = s.body && s.body.state;
    if (last === target) return true;
    await sleep(150);
  }
  throw new Error(`상태가 ${target} 이 되지 않았다 (현재: ${last})`);
}

async function startServer(env = {}) {
  port = await freePort();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mint-"));
  const modelStub = path.join(tmp, "model.bin");
  fs.writeFileSync(modelStub, "stub");

  const proc = spawn(process.execPath, [path.join(ROOT, "server.js")], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      WHISPER_STREAM_BIN: path.join(ROOT, "test", "fake-whisper-stream.js"),
      WHISPER_CLI_BIN: path.join(ROOT, "test", "fake-whisper-cli.js"),
      CLAUDE_BIN: path.join(ROOT, "test", "fake-claude.js"),   // 실제 claude 를 부르지 않는다
      NOTIFY: "off",                                            // 테스트마다 맥 알림을 띄우지 않는다
      STREAM_MODEL_PATH: modelStub,
      CLI_MODEL_PATH: modelStub,
      MEETINGS_DIR: path.join(tmp, "meetings"),
      PEOPLE_FILE: path.join(tmp, "people.json"),               // 저장소의 실제 명부를 건드리지 않는다
      FAKE_SAMPLES: "16000",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  proc.stdout.on("data", (d) => { log += d.toString(); });
  proc.stderr.on("data", (d) => { log += d.toString(); });

  for (let i = 0; i < 60; i++) {
    await sleep(150);
    const s = await req("/api/status", "GET");
    if (s.status === 200) return { proc, tmp, getLog: () => log };
  }
  throw new Error("서버가 뜨지 않았습니다:\n" + log);
}

async function stopServer(srv) {
  // 1) 세션을 정상 종료해 자식(whisper-stream)을 먼저 내린다
  try {
    const st = await req("/api/status", "GET");
    if (st.body && ["recording", "paused", "failed"].includes(st.body.state)) {
      await req("/api/stop");
    }
  } catch (_) {}

  // 2) 서버에 SIGTERM → 종료 핸들러가 자식을 정리한다. 실제 exit 를 기다린다.
  //
  // 이미 죽은 프로세스에 once("exit") 를 걸면 영원히 resolve 되지 않는다.
  // 그러면 러너가 조용히 멈추고 Node 는 핸들이 없어 exit 0 으로 끝난다 — 실제로 겪었다.
  if (srv.proc.exitCode !== null || srv.proc.signalCode !== null) return;

  const waitExit = (ms) => new Promise((resolve) => {
    if (srv.proc.exitCode !== null || srv.proc.signalCode !== null) { resolve("exit"); return; }
    const timer = setTimeout(() => resolve("timeout"), ms);
    srv.proc.once("exit", () => { clearTimeout(timer); resolve("exit"); });
  });

  srv.proc.kill("SIGTERM");
  if ((await waitExit(12000)) === "timeout") {
    srv.proc.kill("SIGKILL");
    await waitExit(3000);
  }
}

// 이 저장소의 fake 자식이 남아 있는지 센다
function countFakeChildren() {
  const { execSync } = require("child_process");
  try {
    const out = execSync("pgrep -f 'meeting-app/test/fake-whisper' || true", { encoding: "utf-8" });
    return out.trim() ? out.trim().split("\n").length : 0;
  } catch (_) { return 0; }
}

let pass = 0, fail = 0;
async function t(name, envOrFn, maybeFn) {
  const env = typeof envOrFn === "function" ? {} : envOrFn;
  const fn = typeof envOrFn === "function" ? envOrFn : maybeFn;
  let srv = null;
  try {
    srv = await startServer(env);
    await fn(srv);
    console.log(`  ✅ ${name}`);
    pass++;
  } catch (err) {
    console.error(`  ❌ ${name}\n     ${err.message}`);
    fail++;
  } finally {
    if (srv) await stopServer(srv);
  }
}

(async () => {
  console.log("\n[통합] fake whisper-stream 기반 HTTP 흐름");

  await t("start → pause → resume → stop, 두 part WAV 생성", async (srv) => {
    let r = await req("/api/start", "POST", { mode: "company", topic: "t" });
    assert.strictEqual(r.status, 200, r.raw);
    const dir = r.body.meetingDir;

    r = await req("/api/pause");
    assert.strictEqual(r.status, 200, r.raw);

    r = await req("/api/resume");
    assert.strictEqual(r.status, 200, r.raw);

    r = await req("/api/stop");
    assert.strictEqual(r.status, 200, `stop 실패: ${r.raw}`);

    assert.ok(fs.existsSync(path.join(dir, "part_000.wav")), "part_000.wav 없음");
    assert.ok(fs.existsSync(path.join(dir, "part_001.wav")), "part_001.wav 없음");
    assert.ok(fs.existsSync(path.join(dir, "full.wav")), "full.wav 없음");
  });

  await t("observation JSONL 의 absolute offset 이 part offset 만큼 밀린다", async (srv) => {
    let r = await req("/api/start", "POST", {});
    const dir = r.body.meetingDir;
    await req("/api/pause");
    await req("/api/resume");
    await req("/api/stop");

    const p1 = path.join(dir, "part_001.observations.jsonl");
    assert.ok(fs.existsSync(p1), "part_001 observation 없음");
    const obs = fs.readFileSync(p1, "utf-8").trim().split("\n").map(JSON.parse);
    assert.ok(obs.length > 0);
    const o = obs[0];
    assert.strictEqual(o.type, "observation");
    assert.strictEqual(o.part, 1);
    assert.strictEqual(o.part_sample_offset, 16000, "part 0 의 written_samples 만큼 밀려야 한다");
    assert.strictEqual(o.window.absolute_t_start_sample, 16000 + o.window.t_start_sample);
    assert.strictEqual(o.window.segments[0].absolute_t0_sample, 16000 + o.window.segments[0].t0_sample);
    // 원본 필드 보존
    assert.ok("t_start_sample" in o.window && "iter" in o.window);
  });

  await t("capture report 에 실제 part 상태가 남는다", async (srv) => {
    let r = await req("/api/start", "POST", {});
    const dir = r.body.meetingDir;
    await req("/api/stop");
    const rep = JSON.parse(fs.readFileSync(path.join(dir, "capture_report.json"), "utf-8"));
    assert.strictEqual(rep.parts.length, 1);
    assert.strictEqual(rep.parts[0].status, "accepted");
    assert.ok(rep.parts[0].stats.written_samples > 0);
  });

  await t("동시 start 두 건 중 하나만 성공", async (srv) => {
    const [a, b] = await Promise.all([req("/api/start", "POST", {}), req("/api/start", "POST", {})]);
    const ok = [a, b].filter((x) => x.status === 200).length;
    const conflict = [a, b].filter((x) => x.status === 409).length;
    assert.strictEqual(ok, 1, `성공 ${ok}건 (409: ${conflict})`);
    assert.strictEqual(conflict, 1);
  });

  await t("stats 누락 → stop 이 성공을 반환하지 않음", { FAKE_MODE: "no-stats" }, async (srv) => {
    await req("/api/start", "POST", {});
    const r = await req("/api/stop");
    assert.notStrictEqual(r.status, 200, "stats 없이 성공하면 안 된다");
    assert.ok(r.body.parts[0].reasons.some((x) => x.includes("stats")), JSON.stringify(r.body));
  });

  await t("readiness 후 예기치 않은 종료 → 즉시 failed", { FAKE_MODE: "die-after-ready" }, async (srv) => {
    const r = await req("/api/start", "POST", {});
    assert.strictEqual(r.status, 200, r.raw);
    await sleep(1200);   // fake 가 300ms 뒤 죽는다
    const st = await req("/api/status", "GET");
    assert.strictEqual(st.body.state, "failed", `상태: ${st.body.state}`);
    const stop = await req("/api/stop");
    assert.notStrictEqual(stop.status, 200, "무결성 실패인데 성공을 반환했다");
  });

  await t("readiness 전 종료 → start 가 실패를 반환하고 고아 프로세스가 없다", { FAKE_MODE: "die-before-ready" }, async (srv) => {
    const r = await req("/api/start", "POST", {});
    assert.notStrictEqual(r.status, 200, "실패해야 한다");
    await sleep(500);
    const st = await req("/api/status", "GET");
    assert.strictEqual(st.body.state, "failed");
  });

  await t("pause 중 stop 이 409 로 막힌다 (같은 part 를 두 번 변환하지 않음)", async (srv) => {
    await req("/api/start", "POST", {});
    const [p, st] = await Promise.all([req("/api/pause"), req("/api/stop")]);
    const codes = [p.status, st.status].sort();
    assert.ok(codes.includes(409), `409 가 없다: ${JSON.stringify(codes)}`);
  });

  await t("같은 세션 두 개가 서로 다른 폴더를 쓴다", async (srv) => {
    const a = await req("/api/start", "POST", {});
    assert.strictEqual(a.status, 200, a.raw);
    const sa = await req("/api/stop");
    assert.strictEqual(sa.status, 200, sa.raw);
    await waitState("idle");

    const b = await req("/api/start", "POST", {});
    assert.strictEqual(b.status, 200, `두 번째 start 실패: ${b.raw}`);
    const sb = await req("/api/stop");
    assert.strictEqual(sb.status, 200, sb.raw);
    await waitState("idle");

    assert.notStrictEqual(a.body.meetingDir, b.body.meetingDir, "같은 폴더를 재사용했다");
  });

  await t("resume 실패 → stop 이 성공을 반환하지 않음", { FAKE_FAIL_ON_PART: "1" }, async (srv) => {
    let r = await req("/api/start", "POST", {});
    assert.strictEqual(r.status, 200, `part 0 은 성공해야 한다: ${r.raw}`);
    r = await req("/api/pause");
    assert.strictEqual(r.status, 200, r.raw);

    r = await req("/api/resume");
    assert.notStrictEqual(r.status, 200, "part 1 은 실패해야 한다");

    const stop = await req("/api/stop");
    assert.notStrictEqual(stop.status, 200, "실패한 part 가 있는데 성공을 반환했다");
    const bad = stop.body.parts.filter((p) => p.status !== "accepted");
    assert.ok(bad.length > 0, JSON.stringify(stop.body.parts));
  });

  {
    // spawn 이 EACCES 로 실패할 때 error 뒤에 close 가 와도 CPU 재시도를 시작하면 안 된다
    // (고아 방지).
    //
    // 예전에는 0644 파일을 fixture 로 썼지만, 이제 ensureExecutable 이 그런 파일을
    // chmod 로 복구해버리므로 spawn 까지 가지 않는다. 그러면 이 테스트는 "readiness 전
    // 종료" 라는 **다른 경로**로 통과해 정작 spawn error 를 검증하지 못한다.
    // 그래서 권한으로 되돌릴 수 없는 대상 — 디렉터리 — 를 지정한다.
    // 디렉터리는 X_OK 검사를 통과(탐색 가능)하므로 ensureExecutable 이 손대지 않고,
    // spawn 은 EACCES 로 실패한다.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mint-noexec-"));
    const noexec = path.join(tmp, "not-executable");
    fs.mkdirSync(noexec);

    const before = countFakeChildren();
    await t("spawn error (실행할 수 없는 대상) → 고아 CPU 프로세스 없음",
      { WHISPER_STREAM_BIN: noexec }, async (srv) => {
        const r = await req("/api/start", "POST", {});
        assert.notStrictEqual(r.status, 200, `실패해야 한다: ${r.raw}`);
        await sleep(800);
        const st = await req("/api/status", "GET");
        assert.strictEqual(st.body.state, "failed", `상태: ${st.body.state}`);
        assert.strictEqual(countFakeChildren(), before, "고아 fake 프로세스가 생겼다");
      });
  }

  {
    // 이 프로젝트는 Google Drive 동기화 폴더 안에 있고, Drive 가 바이너리를 다시
    // 내려받으면 실행 비트가 날아간다. 실제로 3.7시간 녹음을 마친 직후 정밀 STT 가
    // `spawn build/bin/whisper-cli EACCES` 로 전멸한 적이 있다.
    // existsSync 만 보던 /api/start 는 이것을 통과시켰다 — 파일은 있었으니까.
    // 이제 /api/start 가 실행 비트까지 확인하고 복구한다.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mint-norepair-"));
    const stripped = path.join(tmp, "fake-whisper-stream.js");
    fs.copyFileSync(path.join(__dirname, "fake-whisper-stream.js"), stripped);
    fs.chmodSync(stripped, 0o644);   // Drive 가 실행 비트를 떨어뜨린 상태

    await t("실행 비트가 유실된 바이너리는 start 전에 복구된다",
      { WHISPER_STREAM_BIN: stripped }, async (srv) => {
        const r = await req("/api/start", "POST", {});
        assert.strictEqual(r.status, 200, `복구 후 시작해야 한다: ${r.raw}`);
        assert.ok(fs.statSync(stripped).mode & 0o111, "실행 비트가 복구되지 않았다");
        const st = await req("/api/status", "GET");
        assert.strictEqual(st.body.whisperStreamExecutable, true, "status 가 실행 가능으로 보고하지 않는다");
        await req("/api/stop");
      });
  }

  await t("ignore-sigterm → forcedKill 로 무결성 실패", { FAKE_MODE: "ignore-sigterm" }, async (srv) => {
    let r = await req("/api/start", "POST", {});
    assert.strictEqual(r.status, 200, r.raw);
    const t0 = Date.now();
    const stop = await req("/api/stop");
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 7500, `8초 유예를 기다려야 한다 (${elapsed}ms)`);
    assert.notStrictEqual(stop.status, 200, "SIGKILL 종료본을 채택하면 안 된다");
    const reasons = (stop.body.parts[0].reasons || []).join(" ");
    assert.ok(/강제 종료|시그널/.test(reasons), reasons);
  });

  await t("stop 후 후처리 중에는 새 start 가 409", async (srv) => {
    await req("/api/start", "POST", {});
    const stop = await req("/api/stop");
    assert.strictEqual(stop.status, 200, stop.raw);
    // 후처리(PROCESSING) 중에는 새 회의를 막는다
    const again = await req("/api/start", "POST", {});
    assert.strictEqual(again.status, 409, `후처리 중 start 는 409 여야 한다 (${again.status})`);
    await waitState("idle");
  });

  await t("과거 회의 GET 이 활성 세션 경로를 바꾸지 않는다", async (srv) => {
    const first = await req("/api/start", "POST", {});
    assert.strictEqual(first.status, 200, first.raw);
    const s1 = await req("/api/stop");
    assert.strictEqual(s1.status, 200, s1.raw);
    await waitState("idle");

    const second = await req("/api/start", "POST", {});
    assert.strictEqual(second.status, 200, `두 번째 start 실패: ${second.raw}`);
    const activeDir = second.body.meetingDir;

    const list = await req("/api/meetings", "GET");
    const oldId = path.basename(first.body.meetingDir);
    await req(`/api/meetings/${oldId}`, "GET");

    const s2 = await req("/api/stop");
    assert.strictEqual(s2.status, 200, s2.raw);
    await waitState("idle");
    // 활성 세션의 산출물이 조회한 과거 폴더가 아니라 자기 폴더에 있어야 한다
    assert.ok(fs.existsSync(path.join(activeDir, "capture_report.json")),
      `활성 세션 폴더에 capture_report 가 없다: ${activeDir}`);
    assert.ok(fs.existsSync(path.join(activeDir, "precise.txt")), "활성 세션에 precise.txt 없음");
  });

  await t("후처리가 실제로 완료되고 precise/merged 에 결과가 들어간다",
    { FAKE_CLI_TEXT: "MARKER_ALPHA_9137", FAKE_CLI_DELAY_MS: "700", FAKE_CLI_SPLIT: "1" },
    async (srv) => {
      let r = await req("/api/start", "POST", {});
      assert.strictEqual(r.status, 200, r.raw);
      const dir1 = r.body.meetingDir;

      const stop = await req("/api/stop");
      assert.strictEqual(stop.status, 200, stop.raw);

      // 응답 직후에는 후처리 중이어야 한다
      const st = await req("/api/status", "GET");
      assert.strictEqual(st.body.state, "processing", `stop 직후 상태: ${st.body.state}`);

      // 후처리 중 새 start 는 **반드시** 409
      const blocked = await req("/api/start", "POST", {});
      assert.strictEqual(blocked.status, 409, `후처리 중 start 가 ${blocked.status}`);

      await waitState("idle");

      // 서버가 살아 있어야 한다 (후처리 중 예외로 죽으면 여기서 잡힌다)
      const alive = await req("/api/status", "GET");
      assert.strictEqual(alive.status, 200, "후처리 중 서버가 죽었다");

      const precise = path.join(dir1, "precise.txt");
      const merged = path.join(dir1, "merged.txt");
      assert.ok(fs.existsSync(precise), "precise.txt 없음");
      assert.ok(fs.existsSync(merged), "merged.txt 없음");
      // chunk 를 쪼개 보냈으므로 경계 파싱이 깨지면 여기서 잡힌다
      assert.ok(fs.readFileSync(precise, "utf-8").includes("MARKER_ALPHA_9137"),
        `precise.txt 내용: ${fs.readFileSync(precise, "utf-8")}`);
      assert.ok(fs.readFileSync(merged, "utf-8").includes("MARKER_ALPHA_9137"), "merged.txt 에 마커 없음");

      // merge 뒤 회의록이 자동 생성된다 — 원문을 담아 지정 모델·도구 없이 호출했는지 본다
      const summary = path.join(dir1, "summary.md");
      for (let i = 0; i < 40 && !fs.existsSync(summary); i++) await sleep(100);
      assert.ok(fs.existsSync(summary), "summary.md 가 자동 생성되지 않았다");
      const sm = fs.readFileSync(summary, "utf-8");
      assert.ok(sm.includes("--model claude-opus-5-5"), `모델 인자 누락: ${sm}`);
      assert.ok(sm.includes("--tools "), `도구 비활성화 인자 누락: ${sm}`);
      assert.ok(sm.includes("input-has-precise: true"), `원문이 프롬프트에 없다: ${sm}`);

      // 두 번째 회의는 첫 번째 파일을 건드리지 않는다
      const before = fs.readFileSync(precise, "utf-8");
      const r2 = await req("/api/start", "POST", {});
      assert.strictEqual(r2.status, 200, `후처리 완료 후 start 실패: ${r2.raw}`);
      assert.notStrictEqual(r2.body.meetingDir, dir1);
      const stop2 = await req("/api/stop");
      assert.strictEqual(stop2.status, 200, stop2.raw);
      await waitState("idle");
      assert.strictEqual(fs.readFileSync(precise, "utf-8"), before, "첫 회의 파일이 변경됐다");
    });

  await t("회의록 생성이 실패해도 후처리 결과는 남고 summary.md 는 만들지 않는다",
    { FAKE_CLAUDE_FAIL: "1" }, async (srv) => {
      const r = await req("/api/start", "POST", {});
      const dir = r.body.meetingDir;
      const stop = await req("/api/stop");
      assert.strictEqual(stop.status, 200, stop.raw);
      await waitState("idle");
      await sleep(800);
      assert.ok(fs.existsSync(path.join(dir, "merged.txt")), "merged.txt 없음");
      assert.ok(!fs.existsSync(path.join(dir, "summary.md")), "실패했는데 summary.md 가 생겼다");
      assert.ok(srv.getLog().includes("Claude 회의록 실패"), "실패 로그가 없다");
      const again = await req("/api/start", "POST", {});
      assert.strictEqual(again.status, 200, `요약 실패 뒤 새 회의를 시작할 수 없다: ${again.raw}`);
      await req("/api/stop");
      await waitState("idle");
    });

  await t("CLAUDE_SUMMARY=off 면 회의록을 만들지 않는다", { CLAUDE_SUMMARY: "off" }, async (srv) => {
    const r = await req("/api/start", "POST", {});
    await req("/api/stop");
    await waitState("idle");
    await sleep(800);
    assert.ok(!fs.existsSync(path.join(r.body.meetingDir, "summary.md")), "꺼져 있는데 summary.md 가 생겼다");
  });

  await t("SIGTERM 을 무시하는 whisper-cli 도 서버 종료 시 정리된다",
    { FAKE_CLI_IGNORE_SIGTERM: "1", FAKE_CLI_DELAY_MS: "60000" },
    async (srv) => {
      await req("/api/start", "POST", {});
      const stop = await req("/api/stop");
      assert.strictEqual(stop.status, 200, stop.raw);
      await sleep(500);   // whisper-cli 가 떠 있는 상태
      // teardown 이 SIGKILL 까지 해서 고아를 남기지 않는지는 아래 총계에서 확인한다
    });

  await t("신호 지표가 없는(구형) 바이너리 → stop 이 rejected",
    { FAKE_MODE: "missing-signal-fields" }, async (srv) => {
      const r = await req("/api/start", "POST", {});
      assert.strictEqual(r.status, 200, r.raw);
      const stop = await req("/api/stop");
      assert.notStrictEqual(stop.status, 200, "신호 지표 없이 성공하면 게이트가 없는 것과 같다");
      const reasons = (stop.body.parts[0].reasons || []).join(" ");
      assert.ok(/신호 지표|signal/i.test(reasons), reasons);
    });

  await t("3초 이상 digital zero → rejected + capture report 에 signal 기록",
    { FAKE_SIGNAL: "zero", FAKE_SAMPLES: "80000" }, async (srv) => {
      const r = await req("/api/start", "POST", {});
      assert.strictEqual(r.status, 200, r.raw);
      const dir = r.body.meetingDir;
      const stop = await req("/api/stop");
      assert.notStrictEqual(stop.status, 200, "digital zero 인데 성공했다");
      const reasons = (stop.body.parts[0].reasons || []).join(" ");
      assert.ok(/신호가 없습니다/.test(reasons), reasons);

      const rep = JSON.parse(fs.readFileSync(path.join(dir, "capture_report.json"), "utf-8"));
      assert.strictEqual(rep.parts[0].status, "rejected");
      assert.strictEqual(rep.parts[0].signal.nonzero_samples, 0);
      assert.ok(rep.parts[0].reasons.length > 0);
    });

  await t("신호가 있으면 accepted 되고 report 에 peak 가 남는다",
    { FAKE_SAMPLES: "80000" }, async (srv) => {
      const r = await req("/api/start", "POST", {});
      const dir = r.body.meetingDir;
      const stop = await req("/api/stop");
      assert.strictEqual(stop.status, 200, `신호가 있는데 실패: ${stop.raw}`);
      const rep = JSON.parse(fs.readFileSync(path.join(dir, "capture_report.json"), "utf-8"));
      assert.strictEqual(rep.parts[0].status, "accepted");
      assert.ok(rep.parts[0].signal.peak_abs > 0, JSON.stringify(rep.parts[0].signal));
      assert.ok(rep.parts[0].signal.nonzero_samples > 0);
      await waitState("idle");
    });

  await t("녹음 도중 신호 유실 → missing 후 restored, report 에 구간 기록",
    { FAKE_LEVEL_PATTERN: "1,1,0,0,0,0,1,1", FAKE_SAMPLES: "80000" }, async (srv) => {
      const r = await req("/api/start", "POST", {});
      assert.strictEqual(r.status, 200, r.raw);
      const dir = r.body.meetingDir;
      await sleep(1500);   // 패턴이 다 흐르도록
      const stop = await req("/api/stop");
      assert.strictEqual(stop.status, 200, `신호가 회복됐으므로 성공해야 한다: ${stop.raw}`);
      await waitState("idle");

      const rep = JSON.parse(fs.readFileSync(path.join(dir, "capture_report.json"), "utf-8"));
      const p0 = rep.parts[0];
      assert.strictEqual(p0.status, "accepted", "중간 유실은 hard reject 가 아니다");
      assert.ok(p0.signalLoss && p0.signalLoss.length > 0, `유실 구간이 기록되지 않았다: ${JSON.stringify(p0.signalLoss)}`);
      const lost = p0.signalLoss.reduce((a, b) => a + b.samples, 0);
      assert.ok(lost >= 16000 * 3, `유실 샘플 ${lost} (3초 이상이어야 한다)`);
      assert.ok((p0.warnings || []).some((w) => w.includes("신호 유실")), JSON.stringify(p0.warnings));
    });

  console.log("\n[통합] 참석자 · 사람 명부");

  const readMeta = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf-8"));

  await t("참석자가 meta.json·정밀 STT 프롬프트·회의록 프롬프트에 들어가고 녹음 중 수정도 반영된다",
    { FAKE_CLI_ECHO_PROMPT: "1" }, async (srv) => {
      fs.writeFileSync(path.join(srv.tmp, "people.json"), JSON.stringify({
        people: [{ name: "Jim", aliases: ["김지민"] }, { name: "Alice" }],
      }));
      let r = await req("/api/start", "POST", { mode: "company", topic: "t", participants: ["Jim", " jim ", ""] });
      assert.strictEqual(r.status, 200, r.raw);
      const dir = r.body.meetingDir;
      const id = path.basename(dir);
      let meta = readMeta(dir);
      assert.deepStrictEqual(meta.participants, ["Jim"]);
      assert.ok(meta.prompt.endsWith("참석자: Jim, 김지민."), meta.prompt);

      // 늦게 들어온 사람
      r = await req(`/api/meetings/${id}/participants`, "PUT", { participants: ["Jim", "Alice"] });
      assert.strictEqual(r.status, 200, r.raw);
      meta = readMeta(dir);
      assert.deepStrictEqual(meta.participants, ["Jim", "Alice"]);
      assert.ok(meta.prompt.endsWith("참석자: Jim, 김지민, Alice."), meta.prompt);
      assert.strictEqual(meta.topic, "t", "다른 필드가 보존돼야 한다");

      r = await req("/api/stop");
      assert.strictEqual(r.status, 200, r.raw);
      await waitState("idle");
      const precise = fs.readFileSync(path.join(dir, "precise.txt"), "utf-8");
      assert.ok(precise.includes("참석자: Jim, 김지민, Alice."), `정밀 STT 프롬프트에 반영되지 않았다: ${precise}`);

      // 회의록 자동 생성(fake claude)이 받은 프롬프트의 참석자 줄
      const summaryPath = path.join(dir, "summary.md");
      for (let i = 0; i < 60 && !fs.existsSync(summaryPath); i++) await sleep(150);
      const summary = fs.readFileSync(summaryPath, "utf-8");
      assert.ok(summary.includes("- 참석자(입력값): Jim (별칭: 김지민), Alice"), summary);

      const list = await req("/api/meetings", "GET");
      assert.deepStrictEqual(list.body.find((m) => m.id === id).participants, ["Jim", "Alice"]);

      // 끝난 회의를 고쳐도, 이미 쓰인 STT 프롬프트 기록은 바꾸지 않는다
      r = await req(`/api/meetings/${id}/participants`, "PUT", { participants: ["Alice"] });
      assert.strictEqual(r.status, 200, r.raw);
      assert.strictEqual(r.body.hasSummary, true);
      meta = readMeta(dir);
      assert.deepStrictEqual(meta.participants, ["Alice"]);
      assert.ok(meta.prompt.endsWith("참석자: Jim, 김지민, Alice."), meta.prompt);
    });

  await t("참석자 수정 API 는 잘못된 회의 id·형식을 거부한다", async (srv) => {
    const mdir = path.join(srv.tmp, "meetings", "20260101_000000");
    fs.mkdirSync(mdir, { recursive: true });
    fs.writeFileSync(path.join(mdir, "meta.json"), JSON.stringify({ mode: "company", topic: "keep" }));

    let r = await req("/api/meetings/..%2F..%2Fetc/participants", "PUT", { participants: [] });
    assert.strictEqual(r.status, 404, r.raw);
    r = await req("/api/meetings/20990101_000000/participants", "PUT", { participants: [] });
    assert.strictEqual(r.status, 404, r.raw);
    r = await req("/api/meetings/20260101_000000/participants", "PUT", { participants: "Jim" });
    assert.strictEqual(r.status, 400, r.raw);

    r = await req("/api/meetings/20260101_000000/participants", "PUT", { participants: ["Jim"] });
    assert.strictEqual(r.status, 200, r.raw);
    assert.deepStrictEqual(readMeta(mdir), { mode: "company", topic: "keep", participants: ["Jim"] });
    assert.ok(!fs.existsSync(path.join(mdir, "meta.json.tmp")), "임시 파일이 남았다");
  });

  await t("명부 API: 조회·등록·참석 횟수·깨진 파일", async (srv) => {
    const file = path.join(srv.tmp, "people.json");
    let r = await req("/api/people", "GET");
    assert.strictEqual(r.status, 200, r.raw);
    assert.deepStrictEqual(r.body, { people: [], lastParticipants: [] });

    r = await req("/api/people", "POST", { name: " Jim " });
    assert.strictEqual(r.status, 201, r.raw);
    r = await req("/api/people", "POST", { name: "jim" });
    assert.strictEqual(r.status, 200, r.raw);
    assert.strictEqual(r.body.created, false);
    r = await req("/api/people", "POST", { name: "  " });
    assert.strictEqual(r.status, 400, r.raw);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, "utf-8")), { people: [{ name: "Jim" }] });

    const md = path.join(srv.tmp, "meetings");
    for (const [id, names] of [["20261001_100000", ["Jim", "손님"]], ["20261002_100000", ["Jim"]]]) {
      fs.mkdirSync(path.join(md, id), { recursive: true });
      fs.writeFileSync(path.join(md, id, "meta.json"), JSON.stringify({ participants: names }));
    }
    r = await req("/api/people", "GET");
    assert.deepStrictEqual(r.body.people, [{ name: "Jim", aliases: [], count: 2, lastMeeting: "20261002_100000" }]);
    assert.deepStrictEqual(r.body.lastParticipants, ["Jim"]);

    fs.writeFileSync(file, "{ broken");
    r = await req("/api/people", "GET");
    assert.strictEqual(r.status, 500);
    assert.ok(/형식 오류/.test(r.body.error), r.raw);
  });

  const leftover = countFakeChildren();
  console.log(`\n테스트 종료 후 남은 fake 자식: ${leftover}`);
  if (leftover > 0) { console.error("  ❌ 고아 프로세스가 남았다"); fail++; }
  else { console.log("  ✅ 고아 프로세스 없음"); pass++; }

  // 저장소 루트가 오염되지 않았는지
  const dirty = require("child_process")
    .execSync("git status --porcelain -- . ':(exclude)node_modules'", { cwd: ROOT, encoding: "utf-8" })
    .split("\n").filter((l) => l.startsWith("??"));
  if (dirty.length) { console.error(`  ❌ 저장소에 새 파일: ${dirty.join(", ")}`); fail++; }
  else { console.log("  ✅ 저장소 루트 오염 없음"); pass++; }

  // process.exit() 는 파이프로 나가는 stdout 을 잘라먹는다. exitCode 만 세우고 자연 종료한다.
  console.log(`\n통합 결과: ${pass} 통과 / ${fail} 실패\n`);
  process.exitCode = fail === 0 ? 0 : 1;
})().catch((err) => {
  console.error("[debug] 테스트 러너 예외:", err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
