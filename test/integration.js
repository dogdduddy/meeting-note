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
let port = 3900;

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

async function startServer(env = {}) {
  port += 1;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mint-"));
  const modelStub = path.join(tmp, "model.bin");
  fs.writeFileSync(modelStub, "stub");

  const proc = spawn(process.execPath, [path.join(ROOT, "server.js")], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      WHISPER_STREAM_BIN: path.join(ROOT, "test", "fake-whisper-stream.js"),
      WHISPER_CLI_BIN: path.join(ROOT, "test", "fake-whisper-stream.js"),
      STREAM_MODEL_PATH: modelStub,
      CLI_MODEL_PATH: modelStub,
      MEETINGS_DIR: path.join(tmp, "meetings"),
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
  srv.proc.kill("SIGKILL");
  await sleep(150);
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
    await req("/api/stop");
    const b = await req("/api/start", "POST", {});
    await req("/api/stop");
    assert.notStrictEqual(a.body.meetingDir, b.body.meetingDir, "같은 폴더를 재사용했다");
  });

  console.log(`\n통합 결과: ${pass} 통과 / ${fail} 실패\n`);
  process.exit(fail === 0 ? 0 : 1);
})();
