"use strict";

// fake whisper 로 서버 오케스트레이션을 실제 HTTP·WebSocket 으로 검증한다.
// 오디오는 브라우저 대신 테스트가 WebSocket 으로 보낸다 (원격 녹음과 같은 경로).
// 제품 함수를 그대로 호출하므로, server.js 가 잘못되면 여기서 잡힌다.

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const { spawn, execSync } = require("child_process");
const WebSocket = require("ws");

const ROOT = path.join(__dirname, "..");
const net = require("net");
let port = 0;

// 테스트 전부터 있던 미추적 파일은 오염으로 세지 않는다 (Drive 가 만든 "… 2.js" 사본 등)
const gitUntracked = () => execSync("git status --porcelain -- . ':(exclude)node_modules'", { cwd: ROOT, encoding: "utf-8" })
  .split("\n").filter((l) => l.startsWith("??"));
const untrackedBefore = new Set(gitUntracked());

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

function req(p, method = "POST", body = null, headers = {}) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : "";
    const r = http.request(
      { host: "127.0.0.1", port, path: p, method,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data), ...headers } },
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

async function waitFor(fn, timeoutMs = 5000, what = "조건") {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await fn()) return;
    await sleep(50);
  }
  throw new Error(`${what} 을(를) 기다리다 시간 초과`);
}

async function startServer(env = {}) {
  port = await freePort();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mint-"));
  const modelStub = path.join(tmp, "model.bin");
  fs.writeFileSync(modelStub, "stub");
  const cohereModel = path.join(tmp, "cohere-model");
  fs.mkdirSync(cohereModel);
  fs.writeFileSync(path.join(cohereModel, "model.safetensors"), "stub");

  const proc = spawn(process.execPath, [path.join(ROOT, "server.js")], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      WHISPER_STREAM_BIN: path.join(ROOT, "test", "fake-whisper-stream.js"),
      WHISPER_CLI_BIN: path.join(ROOT, "test", "fake-whisper-cli.js"),
      CLAUDE_BIN: path.join(ROOT, "test", "fake-claude.js"),   // 실제 claude 를 부르지 않는다
      NOTIFY: "off",                                            // 테스트마다 맥 알림을 띄우지 않는다
      STREAM_MODEL_PATH: modelStub,
      CLI_MODEL_PATH: modelStub,
      COHERE_PYTHON_BIN: path.join(ROOT, "test", "fake-cohere.js"),
      COHERE_MODEL_DIR: cohereModel,
      MEETINGS_DIR: path.join(tmp, "meetings"),
      PEOPLE_FILE: path.join(tmp, "people.json"),               // 저장소의 실제 명부를 건드리지 않는다
      OWNER_EMAIL: "",
      CF_ACCESS_TEAM_DOMAIN: "",
      CF_ACCESS_AUD: "",
      REALTIME_EOF_GRACE_MS: "500",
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
  // 1) 세션을 정상 종료해 자식(whisper-stream)을 먼저 내린다 (loopback = owner 라 clientId 없이 멈출 수 있다)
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
  try {
    const out = execSync("pgrep -f 'meeting-app/test/fake-(whisper|cohere)' || true", { encoding: "utf-8" });
    return out.trim() ? out.trim().split("\n").length : 0;
  } catch (_) { return 0; }
}

// ─── 브라우저 대역: WebSocket 으로 오디오를 보내는 녹음 기기 ───
const openClients = new Set();

// [u32 part][u32 seq][f32le…]
function frame(part, seq, n, amp) {
  const b = Buffer.alloc(8 + n * 4);
  b.writeUInt32LE(part, 0);
  b.writeUInt32LE(seq, 4);
  if (amp) for (let i = 0; i < n; i++) b.writeFloatLE(Math.sin((seq * n + i) / 30) * amp, 8 + i * 4);
  return b;
}

let clientSeq = 0;
async function connectClient(opts = {}) {
  const clientId = opts.clientId || `testclient${process.pid}x${++clientSeq}`;
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: opts.headers || {} });
  const msgs = [];
  ws.on("message", (d, isBinary) => {
    if (isBinary) return;
    try { msgs.push(JSON.parse(String(d))); } catch (_) {}
  });
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
    ws.once("unexpected-response", (_r, res) => reject(new Error(`WebSocket 거부 ${res.statusCode}`)));
  });
  openClients.add(ws);
  ws.on("close", () => openClients.delete(ws));
  ws.send(JSON.stringify({ type: "hello", clientId }));
  await sleep(60);
  const hdr = opts.headers || {};

  const c = {
    ws, clientId, msgs, part: null, seq: 0,
    async start(body = {}) {
      // 녹음·자막 테스트는 fake whisper 로 돈다. 기본 구성은 { engine: undefined } 로 따로 확인한다
      const r = await req("/api/start", "POST", { clientId, mode: "company", engine: "whisper", ...body }, hdr);
      if (r.status === 200) { c.part = r.body.part; c.seq = 0; }
      return r;
    },
    // n 샘플을 1600 샘플(100ms) 조각으로 보낸다
    send(n = 16000, { amp = 0.2, chunk = 1600 } = {}) {
      while (n > 0) {
        const k = Math.min(chunk, n);
        ws.send(frame(c.part, c.seq++, k, amp));
        n -= k;
      }
    },
    sendSeq(seq, n = 1600, amp = 0.2) { ws.send(frame(c.part, seq, n, amp)); },
    pause() { return req("/api/pause", "POST", { clientId, part: c.part, sentSeq: c.seq - 1 }, hdr); },
    async resume() {
      const r = await req("/api/resume", "POST", { clientId }, hdr);
      if (r.status === 200) { c.part = r.body.part; c.seq = 0; }
      return r;
    },
    stop() { return req("/api/stop", "POST", { clientId, part: c.part, sentSeq: c.seq - 1 }, hdr); },
    has(type, pred = () => true) { return msgs.some((m) => m.type === type && pred(m)); },
    close() {
      return new Promise((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) { resolve(); return; }
        ws.once("close", resolve);
        ws.close();
      });
    },
  };
  return c;
}

const readReport = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "capture_report.json"), "utf-8"));
const readMeta = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf-8"));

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
    if (process.env.TEST_VERBOSE && srv) console.error(srv.getLog().split("\n").slice(-40).join("\n"));
    fail++;
  } finally {
    for (const ws of [...openClients]) { try { ws.terminate(); } catch (_) {} }
    openClients.clear();
    if (srv) await stopServer(srv);
  }
}

(async () => {
  console.log("\n[통합] 브라우저 스트리밍 녹음");

  await t("start → 오디오 → pause → resume → stop, 두 part WAV 와 정확한 샘플 수", async () => {
    const c = await connectClient();
    let r = await c.start({ topic: "t" });
    assert.strictEqual(r.status, 200, r.raw);
    assert.strictEqual(r.body.part, 0);
    const dir = r.body.meetingDir;
    c.send(32000);

    r = await c.pause();
    assert.strictEqual(r.status, 200, r.raw);
    r = await c.resume();
    assert.strictEqual(r.status, 200, r.raw);
    assert.strictEqual(r.body.part, 1);
    c.send(16000);

    r = await c.stop();
    assert.strictEqual(r.status, 200, `stop 실패: ${r.raw}`);
    for (const f of ["part_000.wav", "part_001.wav", "full.wav"]) {
      assert.ok(fs.existsSync(path.join(dir, f)), `${f} 없음`);
    }
    const rep = readReport(dir);
    assert.deepStrictEqual(rep.parts.map((p) => p.stats.written_samples), [32000, 16000]);
    assert.deepStrictEqual(rep.parts.map((p) => p.transport.chunks), [20, 10]);
    assert.strictEqual(readMeta(dir).capture.source, "browser");
    await waitState("idle");
  });

  await t("observation JSONL 의 absolute offset 이 part offset 만큼 밀린다", async () => {
    const c = await connectClient();
    const r = await c.start();
    const dir = r.body.meetingDir;
    c.send(32000);
    await c.pause();
    await c.resume();
    c.send(32000);
    await c.stop();

    const p1 = path.join(dir, "part_001.observations.jsonl");
    assert.ok(fs.existsSync(p1), "part_001 observation 없음");
    const obs = fs.readFileSync(p1, "utf-8").trim().split("\n").map(JSON.parse);
    assert.ok(obs.length > 0, "observation 이 비어 있다");
    const o = obs[0];
    assert.strictEqual(o.type, "observation");
    assert.strictEqual(o.part, 1);
    assert.strictEqual(o.part_sample_offset, 32000, "part 0 의 written_samples 만큼 밀려야 한다");
    assert.strictEqual(o.attempt_input_offset, 0);
    assert.strictEqual(o.window.absolute_t_start_sample, 32000 + o.window.t_start_sample);
    assert.strictEqual(o.window.segments[0].absolute_t0_sample, 32000 + o.window.segments[0].t0_sample);
    assert.ok("t_start_sample" in o.window && "iter" in o.window, "원본 필드 보존");
    await waitState("idle");
  });

  await t("실시간 자막 window 가 접속자에게 transcript 로 전달된다", async () => {
    const c = await connectClient();
    const viewer = await connectClient();
    await c.start();
    c.send(32000);
    await waitFor(() => viewer.has("transcript"), 5000, "다른 접속자의 transcript");
    assert.ok(c.has("audio-ack"), "녹음 기기가 ack 를 받지 못했다");
    assert.ok(!viewer.has("audio-ack"), "ack 는 녹음 기기에게만 간다");
    await c.stop();
    await waitState("idle");
  });

  await t("동시 start 두 건 중 하나만 성공", async () => {
    const c = await connectClient();
    const [a, b] = await Promise.all([c.start(), c.start()]);
    const ok = [a, b].filter((x) => x.status === 200).length;
    const conflict = [a, b].filter((x) => x.status === 409).length;
    assert.strictEqual(ok, 1, `성공 ${ok}건 (409: ${conflict})`);
    assert.strictEqual(conflict, 1);
  });

  await t("WebSocket 이 없는 브라우저의 start 는 거부된다 (오디오를 받을 길이 없다)", async () => {
    const r = await req("/api/start", "POST", { clientId: "nosocketclient1", mode: "company" });
    assert.strictEqual(r.status, 409, r.raw);
    const r2 = await req("/api/start", "POST", { mode: "company" });
    assert.strictEqual(r2.status, 400, r2.raw);
    const st = await req("/api/status", "GET");
    assert.strictEqual(st.body.state, "idle");
  });

  await t("오디오 없이 stop → 400, 다음 회의를 시작할 수 있다", async () => {
    const c = await connectClient();
    await c.start();
    const r = await c.stop();
    assert.strictEqual(r.status, 400, r.raw);
    assert.ok(/오디오가 없습니다/.test(r.body.error), r.raw);
    await waitState("idle");
    const again = await c.start();
    assert.strictEqual(again.status, 200, again.raw);
  });

  await t("실시간 자막이 녹음 중 죽어도 녹음은 계속되고 채택된다", { FAKE_MODE: "die-after-ready" }, async () => {
    const c = await connectClient();
    const r = await c.start();
    assert.strictEqual(r.status, 200, r.raw);
    c.send(16000);
    await sleep(800);   // fake 가 300ms 뒤 죽는다
    const st = await req("/api/status", "GET");
    assert.strictEqual(st.body.state, "recording", `자막이 죽었다고 녹음을 멈추면 안 된다: ${st.body.state}`);
    c.send(16000);
    const stop = await c.stop();
    assert.strictEqual(stop.status, 200, stop.raw);
    const rep = readReport(r.body.meetingDir);
    assert.strictEqual(rep.parts[0].status, "accepted");
    assert.strictEqual(rep.parts[0].stats.written_samples, 32000);
    assert.ok(rep.parts[0].realtimeLost.length > 0, "자막 중단이 기록되지 않았다");
    assert.ok(c.has("recording-error", (m) => /실시간 자막을 쓸 수 없습니다/.test(m.message)), "경고가 전달되지 않았다");
    await waitState("idle");
  });

  await t("실시간 자막이 준비 전에 죽으면 CPU 로 한 번 재시도한다", { FAKE_MODE: "die-unless-cpu" }, async () => {
    const c = await connectClient();
    const r = await c.start();
    assert.strictEqual(r.status, 200, r.raw);
    await sleep(300);
    c.send(32000);
    const stop = await c.stop();
    assert.strictEqual(stop.status, 200, stop.raw);
    const rep = readReport(r.body.meetingDir);
    const attempts = rep.parts[0].attempts;
    assert.strictEqual(attempts.length, 2, JSON.stringify(attempts));
    assert.strictEqual(attempts[0].cpu, false);
    assert.strictEqual(attempts[1].cpu, true);
    assert.strictEqual(attempts[1].ready, true);
    const obs = fs.readFileSync(path.join(r.body.meetingDir, "part_000.observations.jsonl"), "utf-8").trim();
    assert.ok(obs.length > 0, "CPU 재시도 자막이 기록되지 않았다");
    await waitState("idle");
  });

  {
    // spawn 이 EACCES 로 실패할 때 error 뒤에 close 가 와도 CPU 재시도를 시작하면 안 된다 (고아 방지).
    // 디렉터리는 X_OK 검사를 통과(탐색 가능)하므로 ensureExecutable 이 손대지 않고,
    // spawn 은 EACCES 로 실패한다. 녹음은 서버가 하므로 회의는 그대로 성공해야 한다.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mint-noexec-"));
    const noexec = path.join(tmp, "not-executable");
    fs.mkdirSync(noexec);

    const before = countFakeChildren();
    await t("실시간 자막 실행 실패(실행할 수 없는 대상) → 녹음은 성공, 재시도·고아 없음",
      { WHISPER_STREAM_BIN: noexec }, async () => {
        const c = await connectClient();
        const r = await c.start();
        assert.strictEqual(r.status, 200, r.raw);
        c.send(16000);
        await sleep(300);
        const stop = await c.stop();
        assert.strictEqual(stop.status, 200, stop.raw);
        const rep = readReport(r.body.meetingDir);
        assert.strictEqual(rep.parts[0].attempts.length, 1, "실행 자체가 안 되면 CPU 재시도를 하지 않는다");
        assert.ok(rep.parts[0].attempts[0].spawnError, JSON.stringify(rep.parts[0].attempts[0]));
        // 후처리의 fake whisper-cli 가 끝난 뒤에 센다
        await waitState("idle");
        assert.strictEqual(countFakeChildren(), before, "고아 fake 프로세스가 생겼다");
      });
  }

  {
    // 이 프로젝트는 Google Drive 동기화 폴더 안에 있고, Drive 가 바이너리를 다시
    // 내려받으면 실행 비트가 날아간다. /api/start 가 실행 비트까지 확인하고 복구한다.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mint-norepair-"));
    const stripped = path.join(tmp, "fake-whisper-stream.js");
    fs.copyFileSync(path.join(__dirname, "fake-whisper-stream.js"), stripped);
    fs.chmodSync(stripped, 0o644);   // Drive 가 실행 비트를 떨어뜨린 상태

    await t("실행 비트가 유실된 바이너리는 start 전에 복구된다",
      { WHISPER_STREAM_BIN: stripped }, async () => {
        const c = await connectClient();
        const r = await c.start();
        assert.strictEqual(r.status, 200, `복구 후 시작해야 한다: ${r.raw}`);
        assert.ok(fs.statSync(stripped).mode & 0o111, "실행 비트가 복구되지 않았다");
        const st = await req("/api/status", "GET");
        assert.strictEqual(st.body.whisperStreamExecutable, true, "status 가 실행 가능으로 보고하지 않는다");
        c.send(8000);
        await c.stop();
        await waitState("idle");
      });
  }

  await t("stdin EOF·SIGTERM 을 무시하는 자막 프로세스도 SIGKILL 로 내리고 녹음은 채택한다",
    { FAKE_MODE: "ignore-eof" }, async () => {
      const c = await connectClient();
      const r = await c.start();
      c.send(16000);
      const t0 = Date.now();
      const stop = await c.stop();
      const elapsed = Date.now() - t0;
      assert.strictEqual(stop.status, 200, stop.raw);
      assert.ok(elapsed >= 3000, `EOF 유예 + SIGTERM 유예를 기다려야 한다 (${elapsed}ms)`);
      const rep = readReport(r.body.meetingDir);
      assert.strictEqual(rep.parts[0].status, "accepted");
      assert.strictEqual(rep.parts[0].attempts[0].result.forcedKill, true);
      await waitState("idle");
    });

  await t("pause 중 stop 이 409 로 막힌다 (같은 part 를 두 번 변환하지 않음)", async () => {
    const c = await connectClient();
    await c.start();
    c.send(8000);
    const [p, st] = await Promise.all([c.pause(), c.stop()]);
    const codes = [p.status, st.status].sort();
    assert.ok(codes.includes(409), `409 가 없다: ${JSON.stringify(codes)}`);
  });

  await t("같은 세션 두 개가 서로 다른 폴더를 쓴다", async () => {
    const c = await connectClient();
    const a = await c.start();
    assert.strictEqual(a.status, 200, a.raw);
    c.send(8000);
    const sa = await c.stop();
    assert.strictEqual(sa.status, 200, sa.raw);
    await waitState("idle");

    const b = await c.start();
    assert.strictEqual(b.status, 200, `두 번째 start 실패: ${b.raw}`);
    c.send(8000);
    const sb = await c.stop();
    assert.strictEqual(sb.status, 200, sb.raw);
    await waitState("idle");
    assert.notStrictEqual(a.body.meetingDir, b.body.meetingDir, "같은 폴더를 재사용했다");
  });

  await t("과거 회의 GET 이 활성 세션 경로를 바꾸지 않는다", async () => {
    const c = await connectClient();
    const first = await c.start();
    c.send(8000);
    await c.stop();
    await waitState("idle");

    const second = await c.start();
    assert.strictEqual(second.status, 200, `두 번째 start 실패: ${second.raw}`);
    const activeDir = second.body.meetingDir;
    await req("/api/meetings", "GET");
    await req(`/api/meetings/${path.basename(first.body.meetingDir)}`, "GET");
    c.send(8000);
    const s2 = await c.stop();
    assert.strictEqual(s2.status, 200, s2.raw);
    await waitState("idle");
    assert.ok(fs.existsSync(path.join(activeDir, "capture_report.json")), `활성 세션 폴더에 capture_report 가 없다: ${activeDir}`);
    assert.ok(fs.existsSync(path.join(activeDir, "precise.txt")), "활성 세션에 precise.txt 없음");
  });

  await t("후처리가 실제로 완료되고 precise/merged/summary 에 결과가 들어간다",
    { FAKE_CLI_TEXT: "MARKER_ALPHA_9137", FAKE_CLI_DELAY_MS: "700", FAKE_CLI_SPLIT: "1" },
    async () => {
      const c = await connectClient();
      const r = await c.start();
      assert.strictEqual(r.status, 200, r.raw);
      const dir1 = r.body.meetingDir;
      c.send(16000);
      const stop = await c.stop();
      assert.strictEqual(stop.status, 200, stop.raw);

      // 응답 직후에는 후처리 중이고, 후처리 중 새 start 는 **반드시** 409
      const st = await req("/api/status", "GET");
      assert.strictEqual(st.body.state, "processing", `stop 직후 상태: ${st.body.state}`);
      const blocked = await c.start();
      assert.strictEqual(blocked.status, 409, `후처리 중 start 가 ${blocked.status}`);

      await waitState("idle");
      const precise = path.join(dir1, "precise.txt");
      assert.ok(fs.readFileSync(precise, "utf-8").includes("MARKER_ALPHA_9137"), "precise.txt 에 마커 없음");
      assert.ok(fs.readFileSync(path.join(dir1, "merged.txt"), "utf-8").includes("MARKER_ALPHA_9137"), "merged.txt 에 마커 없음");

      // merge 뒤 회의록이 자동 생성된다 — 원문을 담아 지정 모델·도구 없이 호출했는지 본다
      const summary = path.join(dir1, "summary.md");
      for (let i = 0; i < 40 && !fs.existsSync(summary); i++) await sleep(100);
      assert.ok(fs.existsSync(summary), "summary.md 가 자동 생성되지 않았다");
      const sm = fs.readFileSync(summary, "utf-8");
      assert.ok(sm.includes("--model claude-opus-5-5"), `모델 인자 누락: ${sm}`);
      assert.ok(sm.includes("--tools "), `도구 비활성화 인자 누락: ${sm}`);
      assert.ok(sm.includes("input-has-precise: true"), `원문이 프롬프트에 없다: ${sm}`);
      await waitFor(() => c.has("summary", (m) => m.meetingId === path.basename(dir1)), 3000, "summary 메시지");

      // 두 번째 회의는 첫 번째 파일을 건드리지 않는다
      const before = fs.readFileSync(precise, "utf-8");
      const r2 = await c.start();
      assert.strictEqual(r2.status, 200, `후처리 완료 후 start 실패: ${r2.raw}`);
      c.send(8000);
      const stop2 = await c.stop();
      assert.strictEqual(stop2.status, 200, stop2.raw);
      await waitState("idle");
      assert.strictEqual(fs.readFileSync(precise, "utf-8"), before, "첫 회의 파일이 변경됐다");
    });

  await t("회의록 생성이 실패해도 후처리 결과는 남고 summary.md 는 만들지 않는다",
    { FAKE_CLAUDE_FAIL: "1" }, async (srv) => {
      const c = await connectClient();
      const r = await c.start();
      const dir = r.body.meetingDir;
      c.send(8000);
      const stop = await c.stop();
      assert.strictEqual(stop.status, 200, stop.raw);
      await waitState("idle");
      await waitFor(() => c.has("summary-status", (m) => m.summarizing === false && m.error), 5000, "실패 알림");
      assert.ok(fs.existsSync(path.join(dir, "merged.txt")), "merged.txt 없음");
      assert.ok(!fs.existsSync(path.join(dir, "summary.md")), "실패했는데 summary.md 가 생겼다");
      assert.ok(srv.getLog().includes("Claude 회의록 실패"), "실패 로그가 없다");
      const again = await c.start();
      assert.strictEqual(again.status, 200, `요약 실패 뒤 새 회의를 시작할 수 없다: ${again.raw}`);
    });

  await t("CLAUDE_SUMMARY=off 면 회의록을 만들지 않는다", { CLAUDE_SUMMARY: "off" }, async () => {
    const c = await connectClient();
    const r = await c.start();
    c.send(8000);
    await c.stop();
    await waitState("idle");
    await sleep(800);
    assert.ok(!fs.existsSync(path.join(r.body.meetingDir, "summary.md")), "꺼져 있는데 summary.md 가 생겼다");
    const again = await req(`/api/meetings/${path.basename(r.body.meetingDir)}/summary`, "POST", {});
    assert.strictEqual(again.status, 403, `꺼져 있으면 다시 만들기도 막는다: ${again.raw}`);
  });

  await t("SIGTERM 을 무시하는 whisper-cli 도 서버 종료 시 정리된다",
    { FAKE_CLI_IGNORE_SIGTERM: "1", FAKE_CLI_DELAY_MS: "60000" },
    async () => {
      const c = await connectClient();
      await c.start();
      c.send(8000);
      const stop = await c.stop();
      assert.strictEqual(stop.status, 200, stop.raw);
      await sleep(500);   // whisper-cli 가 떠 있는 상태
      // teardown 이 SIGKILL 까지 해서 고아를 남기지 않는지는 아래 총계에서 확인한다
    });

  await t("3초 이상 digital zero → rejected + capture report 에 signal 기록", async () => {
    const c = await connectClient();
    const r = await c.start();
    const dir = r.body.meetingDir;
    c.send(80000, { amp: 0 });
    await waitFor(() => c.has("mic-signal", (m) => m.state === "missing"), 3000, "mic-signal missing");
    const stop = await c.stop();
    assert.notStrictEqual(stop.status, 200, "digital zero 인데 성공했다");
    const reasons = (stop.body.parts[0].reasons || []).join(" ");
    assert.ok(/신호가 없습니다/.test(reasons), reasons);
    const rep = readReport(dir);
    assert.strictEqual(rep.parts[0].status, "rejected");
    assert.strictEqual(rep.parts[0].signal.nonzero_samples, 0);
  });

  await t("신호가 있으면 accepted 되고 report 에 peak 가 남는다", async () => {
    const c = await connectClient();
    const r = await c.start();
    c.send(80000);
    const stop = await c.stop();
    assert.strictEqual(stop.status, 200, `신호가 있는데 실패: ${stop.raw}`);
    const rep = readReport(r.body.meetingDir);
    assert.strictEqual(rep.parts[0].status, "accepted");
    assert.ok(rep.parts[0].signal.peak_abs > 0.1, JSON.stringify(rep.parts[0].signal));
    await waitState("idle");
  });

  await t("녹음 도중 신호 유실 → missing 후 restored, report 에 구간 기록", async () => {
    const c = await connectClient();
    const r = await c.start();
    c.send(16000);
    c.send(64000, { amp: 0 });   // 4초 무신호
    c.send(16000);
    await waitFor(() => c.has("mic-signal", (m) => m.state === "restored"), 3000, "mic-signal restored");
    assert.ok(c.has("mic-signal", (m) => m.state === "missing"));
    const stop = await c.stop();
    assert.strictEqual(stop.status, 200, `신호가 회복됐으므로 성공해야 한다: ${stop.raw}`);
    const p0 = readReport(r.body.meetingDir).parts[0];
    assert.strictEqual(p0.status, "accepted", "중간 유실은 hard reject 가 아니다");
    assert.strictEqual(p0.signalLoss.length, 1, JSON.stringify(p0.signalLoss));
    assert.ok(p0.signalLoss[0].samples >= 64000, JSON.stringify(p0.signalLoss));
    assert.ok((p0.warnings || []).some((w) => w.includes("신호 유실")), JSON.stringify(p0.warnings));
    await waitState("idle");
  });

  console.log("\n[통합] 전송 안정성 (끊김·재전송·자동 정리)");

  await t("pause 는 녹음 기기가 이미 보낸 조각이 다 도착할 때까지 기다린다", async () => {
    const c = await connectClient();
    const r = await c.start();
    c.send(16000);   // seq 0..9
    // 아직 보내지 않은 10조각까지 보냈다고 알리고, 조금 뒤에 보낸다 (네트워크 지연 흉내)
    const pausing = req("/api/pause", "POST", { clientId: c.clientId, part: c.part, sentSeq: 19 });
    await sleep(300);
    c.send(16000);   // seq 10..19
    const p = await pausing;
    assert.strictEqual(p.status, 200, p.raw);
    await c.stop();
    const rep = readReport(r.body.meetingDir);
    assert.strictEqual(rep.parts[0].stats.written_samples, 32000, "flush 전에 part 를 닫았다");
    assert.strictEqual(rep.parts[0].transport.flushTimeout, false);
  });

  await t("연결이 끊겼다 붙으면 nextSeq 부터 이어 받고 중복은 버린다", async () => {
    const c = await connectClient();
    const r = await c.start();
    c.send(16000);   // seq 0..9
    await waitFor(() => c.has("audio-ack", (m) => m.seq === 9), 3000, "seq 9 ack");
    await c.close();
    await sleep(200);
    const st = await req("/api/status", "GET");
    assert.strictEqual(st.body.state, "recording", "유예 시간 안에는 녹음 상태를 유지한다");
    assert.strictEqual(st.body.sourceConnected, false);

    const c2 = await connectClient({ clientId: c.clientId });
    await waitFor(() => c2.has("capture-resume"), 2000, "capture-resume");
    const resume = c2.msgs.find((m) => m.type === "capture-resume");
    assert.deepStrictEqual([resume.state, resume.part, resume.nextSeq], ["recording", 0, 10]);
    // 브라우저는 ack 를 못 받은 조각부터 다시 보낸다 — 일부러 겹치게 보낸다
    c2.part = 0;
    for (let s = 5; s < 20; s++) c2.sendSeq(s);
    c2.seq = 20;
    const stop = await c2.stop();
    assert.strictEqual(stop.status, 200, stop.raw);
    const p0 = readReport(r.body.meetingDir).parts[0];
    assert.strictEqual(p0.stats.written_samples, 20 * 1600, "중복이 들어갔거나 빠졌다");
    assert.deepStrictEqual(p0.transport.gaps, []);
  });

  await t("조각이 빠지면 누락 구간을 기록하고 경고한다", async () => {
    const c = await connectClient();
    const r = await c.start();
    for (const s of [0, 1, 2, 3, 4, 8, 9]) c.sendSeq(s);
    c.seq = 10;
    await waitFor(() => c.has("recording-error", (m) => /도착하지 않았습니다/.test(m.message)), 3000, "누락 경고");
    const stop = await c.stop();
    assert.strictEqual(stop.status, 200, stop.raw);
    const p0 = readReport(r.body.meetingDir).parts[0];
    assert.deepStrictEqual(p0.transport.gaps.map((g) => [g.fromSeq, g.toSeq]), [[5, 7]]);
    assert.strictEqual(p0.stats.written_samples, 7 * 1600);
    assert.ok(p0.warnings.some((w) => /도착하지 않은 오디오 조각 3개/.test(w)), JSON.stringify(p0.warnings));
  });

  await t("녹음 기기가 아닌 접속자가 보낸 오디오는 무시한다", async () => {
    const c = await connectClient();
    const other = await connectClient();
    const r = await c.start();
    c.send(16000);
    other.part = 0;
    for (let s = 10; s < 20; s++) other.sendSeq(s);
    await sleep(200);
    const stop = await c.stop();
    assert.strictEqual(stop.status, 200, stop.raw);
    assert.strictEqual(readReport(r.body.meetingDir).parts[0].stats.written_samples, 16000);
  });

  await t("녹음 기기가 돌아오지 않으면 자동 일시정지 → 자동 종료(보고서 보존)",
    { SOURCE_GRACE_MS: "400", ABANDON_MS: "800" }, async () => {
      const c = await connectClient();
      const viewer = await connectClient();
      const r = await c.start();
      c.send(16000);
      await waitFor(() => c.has("audio-ack", (m) => m.seq === 9), 3000, "ack");
      await c.close();
      await waitFor(() => viewer.has("source", (m) => m.state === "lost"), 2000, "source lost 알림");
      await waitState("paused", 3000);
      await waitFor(async () => {
        const s = await req("/api/status", "GET");
        return ["processing", "idle"].includes(s.body.state);
      }, 5000, "자동 종료");
      await waitState("idle");
      const p0 = readReport(r.body.meetingDir).parts[0];
      assert.strictEqual(p0.status, "accepted");
      assert.strictEqual(p0.stats.written_samples, 16000);
      assert.ok(fs.existsSync(path.join(r.body.meetingDir, "precise.txt")), "자동 종료 뒤 후처리가 돌지 않았다");
    });

  await t("자동 일시정지 뒤 같은 브라우저가 돌아와 재개할 수 있다", { SOURCE_GRACE_MS: "300" }, async () => {
    const c = await connectClient();
    const r = await c.start();
    c.send(16000);
    await waitFor(() => c.has("audio-ack", (m) => m.seq === 9), 3000, "ack");
    await c.close();
    await waitState("paused", 3000);
    const c2 = await connectClient({ clientId: c.clientId });
    const st = await req(`/api/status?clientId=${c.clientId}`, "GET");
    assert.strictEqual(st.body.canControl, true);
    assert.strictEqual(st.body.isSource, true);
    const res = await c2.resume();
    assert.strictEqual(res.status, 200, res.raw);
    c2.send(16000);
    const stop = await c2.stop();
    assert.strictEqual(stop.status, 200, stop.raw);
    assert.deepStrictEqual(readReport(r.body.meetingDir).parts.map((p) => p.stats.written_samples), [16000, 16000]);
  });

  console.log("\n[통합] 접속 권한 (개인 모드·조작 권한·Cloudflare Access)");

  // cloudflared(빠른 터널)를 거친 요청은 loopback 이어도 이 헤더가 붙는다
  const GUEST = { "cf-ray": "test-ray", "cf-connecting-ip": "203.0.113.7" };
  function seedMeetings(srv) {
    const md = path.join(srv.tmp, "meetings");
    const mk = (id, meta, files = {}) => {
      fs.mkdirSync(path.join(md, id), { recursive: true });
      if (meta) fs.writeFileSync(path.join(md, id, "meta.json"), JSON.stringify(meta));
      for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(md, id, f), body);
    };
    mk("20261001_100000", { mode: "company", topic: "회사회의" }, { "merged.txt": "회사 회의 전사 내용입니다. 다음 배포 일정과 QA 범위를 논의했습니다.\n", "summary.md": "# 회사 회의록" });
    mk("20261002_100000", { mode: "personal", topic: "개인메모" }, { "merged.txt": "개인 전사", "summary.md": "# 개인 회의록" });
    mk("20261003_100000", null, { "realtime.txt": "모드 모름" });
  }

  await t("게스트는 개인 모드·모드 모르는 회의를 보지 못하고, 회사 회의만 본다", async (srv) => {
    seedMeetings(srv);
    const owner = await req("/api/meetings", "GET");
    assert.deepStrictEqual(owner.body.map((m) => m.id).sort(), ["20261001_100000", "20261002_100000", "20261003_100000"]);

    const guest = await req("/api/meetings", "GET", null, GUEST);
    assert.strictEqual(guest.status, 200, guest.raw);
    assert.deepStrictEqual(guest.body.map((m) => m.id), ["20261001_100000"]);

    for (const p of ["/api/meetings/20261002_100000", "/api/meetings/20261003_100000", "/api/meetings/20261002_100000/download"]) {
      const r = await req(p, "GET", null, GUEST);
      assert.strictEqual(r.status, 404, `${p} → ${r.status}`);
    }
    const put = await req("/api/meetings/20261002_100000/participants", "PUT", { participants: ["x"] }, GUEST);
    assert.strictEqual(put.status, 404, put.raw);
    const regen = await req("/api/meetings/20261002_100000/summary", "POST", {}, GUEST);
    assert.strictEqual(regen.status, 404, regen.raw);

    const ok = await req("/api/meetings/20261001_100000", "GET", null, GUEST);
    assert.strictEqual(ok.status, 200, ok.raw);
    assert.strictEqual(ok.body.summary, "# 회사 회의록");

    const st = await req("/api/status", "GET", null, GUEST);
    assert.deepStrictEqual(st.body.you, { role: "guest", email: null, via: "remote" });
    assert.strictEqual(st.body.whisperDir, null, "게스트에게 경로를 보여주지 않는다");
  });

  await t("게스트는 개인 모드로 녹음할 수 없고, 남의 녹음을 멈출 수 없다", async () => {
    const guest = await connectClient({ headers: GUEST });
    const personal = await guest.start({ mode: "personal" });
    assert.strictEqual(personal.status, 403, personal.raw);

    const owner = await connectClient();
    const r = await owner.start({ mode: "company" });
    assert.strictEqual(r.status, 200, r.raw);
    owner.send(8000);
    for (const p of ["/api/pause", "/api/stop"]) {
      const x = await req(p, "POST", { clientId: guest.clientId }, GUEST);
      assert.strictEqual(x.status, 403, `${p} → ${x.status}`);
    }
    const st = await req(`/api/status?clientId=${guest.clientId}`, "GET", null, GUEST);
    assert.strictEqual(st.body.canControl, false);
    assert.strictEqual(st.body.sessionVisible, true, "회사 회의는 게스트도 본다");
    // owner(loopback)는 남이 시작한 녹음도 멈출 수 있다
    const stop = await req("/api/stop", "POST", {});
    assert.strictEqual(stop.status, 200, stop.raw);
    await waitState("idle");
  });

  await t("게스트가 시작한 회의는 그 브라우저가 멈출 수 있다", async () => {
    const guest = await connectClient({ headers: GUEST });
    const r = await guest.start({ mode: "company" });
    assert.strictEqual(r.status, 200, r.raw);
    guest.send(16000);
    const p = await guest.pause();
    assert.strictEqual(p.status, 200, p.raw);
    const s = await guest.stop();
    assert.strictEqual(s.status, 200, s.raw);
    await waitState("idle");
  });

  await t("개인 모드 녹음의 자막·상태 내용은 게스트에게 가지 않는다", async () => {
    const guest = await connectClient({ headers: GUEST });
    const owner = await connectClient();
    const r = await owner.start({ mode: "personal" });
    assert.strictEqual(r.status, 200, r.raw);
    owner.send(32000);
    await waitFor(() => owner.has("transcript"), 5000, "owner transcript");
    await sleep(200);
    assert.ok(!guest.has("transcript"), "게스트가 개인 모드 자막을 받았다");
    const st = guest.msgs.filter((m) => m.type === "status").pop();
    assert.strictEqual(st.state, "recording", "녹음 중이라는 사실은 알린다");
    assert.strictEqual(st.sessionVisible, false);
    assert.strictEqual(st.meetingId, null);
    await owner.stop();
    await waitState("idle");
  });

  await t("다른 사이트(Origin)에서 온 조작 요청과 WebSocket 은 거부한다", async () => {
    const r = await req("/api/start", "POST", { clientId: "evilclient01" }, { origin: "http://evil.example" });
    assert.strictEqual(r.status, 403, r.raw);
    const same = await req("/api/people", "POST", { name: "Jim" }, { origin: `http://127.0.0.1:${port}` });
    assert.strictEqual(same.status, 201, same.raw);
    await assert.rejects(connectClient({ headers: { origin: "http://evil.example" } }), /403/);
  });

  {
    // Cloudflare Access: 서버는 Cloudflare 가 서명한 JWT 만 믿는다
    const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const other = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
    const jwks = http.createServer((q, s) => {
      s.setHeader("content-type", "application/json");
      s.end(JSON.stringify({ keys: [jwk] }));
    });
    await new Promise((r) => jwks.listen(0, "127.0.0.1", r));
    const ISS = "https://team.cloudflareaccess.com";
    const sign = (claims, key = privateKey, kid = "k1") => {
      const h = Buffer.from(JSON.stringify({ alg: "RS256", kid, typ: "JWT" })).toString("base64url");
      const p = Buffer.from(JSON.stringify(claims)).toString("base64url");
      const sig = crypto.sign("RSA-SHA256", Buffer.from(`${h}.${p}`), key).toString("base64url");
      return `${h}.${p}.${sig}`;
    };
    const now = Math.floor(Date.now() / 1000);
    const base = { aud: ["aud-test"], iss: ISS, exp: now + 600, iat: now };
    const viaAccess = (token) => ({ "cf-ray": "r", "cf-access-jwt-assertion": token });

    await t("Cloudflare Access: 서명·aud·만료를 검증하고 이메일로 주인/멤버를 가른다", {
      CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
      CF_ACCESS_AUD: "aud-test",
      CF_ACCESS_CERTS_URL: `http://127.0.0.1:${jwks.address().port}/certs`,
      OWNER_EMAIL: "Owner@Example.com",
    }, async (srv) => {
      seedMeetings(srv);
      // 토큰 없이 터널로 들어오면 거부
      let r = await req("/api/status", "GET", null, { "cf-ray": "r" });
      assert.strictEqual(r.status, 401, r.raw);
      r = await req("/", "GET", null, { "cf-ray": "r" });
      assert.strictEqual(r.status, 401, "페이지도 주지 않는다");

      r = await req("/api/status", "GET", null, viaAccess(sign({ ...base, email: "member@example.com" })));
      assert.strictEqual(r.status, 200, r.raw);
      assert.deepStrictEqual(r.body.you, { role: "member", email: "member@example.com", via: "access" });
      r = await req("/api/meetings", "GET", null, viaAccess(sign({ ...base, email: "member@example.com" })));
      assert.deepStrictEqual(r.body.map((m) => m.id), ["20261001_100000"]);

      r = await req("/api/meetings", "GET", null, viaAccess(sign({ ...base, email: "owner@example.com" })));
      assert.strictEqual(r.body.length, 3, "주인 이메일이면 개인 모드도 본다");

      // 쿠키로도 받는다 (브라우저 WebSocket)
      r = await req("/api/status", "GET", null, { "cf-ray": "r", cookie: `CF_Authorization=${sign({ ...base, email: "owner@example.com" })}` });
      assert.strictEqual(r.body.you.role, "owner");

      for (const [why, token] of [
        ["다른 키로 서명", sign({ ...base, email: "owner@example.com" }, other.privateKey)],
        ["모르는 kid", sign({ ...base, email: "owner@example.com" }, privateKey, "k9")],
        ["aud 불일치", sign({ ...base, aud: ["other"], email: "owner@example.com" })],
        ["iss 불일치", sign({ ...base, iss: "https://evil.cloudflareaccess.com", email: "owner@example.com" })],
        ["만료", sign({ ...base, exp: now - 120, email: "owner@example.com" })],
        ["이메일 없음 (서비스 토큰)", sign({ ...base })],
        ["형식 오류", "abc.def"],
      ]) {
        r = await req("/api/status", "GET", null, viaAccess(token));
        assert.strictEqual(r.status, 401, `${why} → ${r.status}`);
      }

      // Access 를 쓰더라도 이 맥에서 직접 연 브라우저는 주인이다
      r = await req("/api/status", "GET");
      assert.strictEqual(r.body.you.role, "owner");

      // WebSocket 도 같은 규칙
      await assert.rejects(connectClient({ headers: { "cf-ray": "r" } }), /401/);
      const m = await connectClient({ headers: viaAccess(sign({ ...base, email: "member@example.com" })) });
      const start = await m.start({ mode: "company" });
      assert.strictEqual(start.status, 200, start.raw);
      assert.strictEqual(readMeta(start.body.meetingDir).startedBy, "member@example.com");
      m.send(8000);
      await m.stop();
      await waitState("idle");
    });
    jwks.close();
  }

  console.log("\n[통합] 회의록 다시 만들기");

  await t("끝난 회의의 회의록을 다시 만들고, 작성 중에는 중복 요청을 막는다",
    { FAKE_CLAUDE_DELAY_MS: "600" }, async (srv) => {
      seedMeetings(srv);
      const c = await connectClient();
      const id = "20261001_100000";
      const sumPath = path.join(srv.tmp, "meetings", id, "summary.md");
      let r = await req(`/api/meetings/${id}/summary`, "POST", {});
      assert.strictEqual(r.status, 202, r.raw);
      r = await req(`/api/meetings/${id}/summary`, "POST", {});
      assert.strictEqual(r.status, 409, `작성 중 중복 요청: ${r.raw}`);
      const st = await req("/api/status", "GET");
      assert.deepStrictEqual(st.body.summarizingIds, [id]);
      await waitFor(() => fs.readFileSync(sumPath, "utf-8").includes("fake summary"), 5000, "summary.md 갱신");
      await waitFor(() => c.has("summary", (m) => m.meetingId === id), 3000, "summary 메시지");
      assert.ok(c.has("summary-status", (m) => m.meetingId === id && m.summarizing === true));

      // 정밀 STT 결과가 없는 회의
      r = await req("/api/meetings/20261003_100000/summary", "POST", {});
      assert.strictEqual(r.status, 400, r.raw);
      r = await req("/api/meetings/..%2Fetc/summary", "POST", {});
      assert.strictEqual(r.status, 404, r.raw);
    });

  await t("녹음 중인 회의는 다시 만들기를 막는다", async () => {
    const c = await connectClient();
    const r = await c.start();
    const id = path.basename(r.body.meetingDir);
    const x = await req(`/api/meetings/${id}/summary`, "POST", {});
    assert.strictEqual(x.status, 409, x.raw);
    c.send(8000);
    await c.stop();
    await waitState("idle");
  });

  console.log("\n[통합] 참석자 · 사람 명부");

  await t("참석자가 meta.json·정밀 STT 프롬프트·회의록 프롬프트에 들어가고 녹음 중 수정도 반영된다",
    { FAKE_CLI_ECHO_PROMPT: "1" }, async (srv) => {
      fs.writeFileSync(path.join(srv.tmp, "people.json"), JSON.stringify({
        people: [{ name: "Jim", aliases: ["김지민"] }, { name: "Alice" }],
      }));
      const c = await connectClient();
      let r = await c.start({ mode: "company", topic: "t", participants: ["Jim", " jim ", ""] });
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

      c.send(8000);
      r = await c.stop();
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

  console.log("\n[통합] 음성인식 모델 선택");

  const NANO = "cohere-nano";
  const HYBRID = "nano-whisper";
  const readText = (dir, f) => fs.readFileSync(path.join(dir, f), "utf-8");

  await t("Transcribe Nano 로 녹음하면 자막·정밀 전사 모두 그 모델로 하고 meta·목록에 남는다", async () => {
    const c = await connectClient();
    const r = await c.start({ engine: NANO });
    assert.strictEqual(r.status, 200, r.raw);
    c.send(16000);
    // whisper 용 환각 필터를 타면 "네." 와 "감사합니다." 가 사라진다
    await waitFor(() => c.has("transcript", (m) => m.line.text === "네."), 5000, "Nano 자막");
    const st = await req(`/api/status?clientId=${c.clientId}`, "GET");
    assert.strictEqual(st.body.engine, NANO);
    // 일시정지 뒤에도 같은 모델로 이어진다
    await c.pause();
    await c.resume();
    c.send(16000);
    await waitFor(() => c.msgs.filter((m) => m.type === "transcript" && m.line.text === "네.").length >= 2, 5000, "재개 뒤 자막");
    await c.stop();
    await waitState("idle");
    assert.strictEqual(readText(r.body.meetingDir, "precise.txt"), "나노가 전사한 첫 문장입니다.\n감사합니다.");
    assert.strictEqual(readMeta(r.body.meetingDir).engine, NANO);
    const list = await req("/api/meetings", "GET");
    assert.strictEqual(list.body[0].engineLabel, "Transcribe 2.0 Nano");
  });

  await t("기본 구성은 자막 Nano, 정밀 전사 whisper 다", async () => {
    const st = await req("/api/status", "GET");
    assert.strictEqual(st.body.defaultEngine, HYBRID);
    assert.ok(st.body.engines.find((e) => e.id === HYBRID).usesPrompt, "정밀 전사가 whisper 라 힌트를 쓴다");
    const c = await connectClient();
    const r = await c.start({ engine: undefined, topic: "로드맵" });
    assert.strictEqual(r.status, 200, r.raw);
    c.send(16000);
    // whisper 용 환각 필터가 Nano 자막에 걸리면 "네." 가 사라진다
    await waitFor(() => c.has("transcript", (m) => m.line.text === "네."), 5000, "Nano 자막");
    await c.stop();
    await waitState("idle");
    assert.ok(/fake precise transcript/.test(readText(r.body.meetingDir, "precise.txt")));
    assert.ok(!/나노가/.test(readText(r.body.meetingDir, "precise.txt")));
    const meta = readMeta(r.body.meetingDir);
    assert.strictEqual(meta.engine, HYBRID);
    assert.strictEqual(meta.stream.mode, "utterance");
    assert.ok(/로드맵/.test(meta.prompt));
    // 모델을 기록하기 전의 회의는 기본 구성이 바뀌어도 whisper 로 보인다
    let list = await req("/api/meetings", "GET");
    assert.strictEqual(list.body[0].engineLabel, "Nano 자막 + Whisper 전사");
    const old = path.join(path.dirname(r.body.meetingDir), "20200101_000000");
    fs.mkdirSync(old);
    fs.writeFileSync(path.join(old, "meta.json"), JSON.stringify({ ...meta, engine: undefined }));
    list = await req("/api/meetings", "GET");
    assert.strictEqual(list.body.find((m) => m.id === "20200101_000000").engineLabel, "Whisper");
  });

  await t("whisper 를 고르면 자막·정밀 전사 모두 whisper, 모르는 모델은 400", async () => {
    const c = await connectClient();
    for (const engine of ["nope", "toString", 3, null]) {
      const bad = await c.start({ engine });
      assert.strictEqual(bad.status, 400, `${engine}: ${bad.raw}`);
    }
    const r = await c.start({ engine: "whisper" });
    assert.strictEqual(r.status, 200, r.raw);
    assert.strictEqual(readMeta(r.body.meetingDir).engine, "whisper");
    assert.strictEqual(readMeta(r.body.meetingDir).stream.mode, "sliding");
    c.send(16000);
    await c.stop();
    await waitState("idle");
    assert.ok(/fake precise transcript/.test(readText(r.body.meetingDir, "precise.txt")));
  });

  await t("설치하지 않은 모델은 목록에 이유가 나오고 시작을 막는다. 다른 모델은 쓸 수 있다",
    { COHERE_MODEL_DIR: "/nonexistent/cohere" }, async () => {
      const st = await req("/api/status", "GET");
      const byId = Object.fromEntries(st.body.engines.map((e) => [e.id, e]));
      assert.ok(byId.whisper.available && !byId[NANO].available && !byId[HYBRID].available);
      assert.strictEqual(st.body.defaultEngine, "whisper", "Nano 가 없으면 whisper 로 시작한다");
      assert.ok(/setup-cohere/.test(byId[NANO].reason));
      const guest = await req("/api/status", "GET", null, { "cf-ray": "x" });
      const seen = guest.body.engines.find((e) => e.id === NANO);
      assert.ok(!seen.available && !/nonexistent/.test(seen.reason), "게스트에게 서버 경로를 보이면 안 된다");
      const c = await connectClient();
      assert.strictEqual((await c.start({ engine: NANO })).status, 500);
      assert.strictEqual((await c.start({ engine: HYBRID })).status, 500);
      const r = await c.start({ engine: undefined });
      assert.strictEqual(r.status, 200, r.raw);
      assert.strictEqual(readMeta(r.body.meetingDir).engine, "whisper");
    });

  await t("whisper 가 없어도 Nano 로는 녹음할 수 있다", { CLI_MODEL_PATH: "/nonexistent/model" }, async () => {
    const c = await connectClient();
    assert.strictEqual((await c.start()).status, 500);
    assert.strictEqual((await c.start({ engine: HYBRID })).status, 500);
    assert.strictEqual((await c.start({ engine: NANO })).status, 200);
  });

  await t("기본 구성에서 Nano 자막이 죽어도 whisper 정밀 전사는 된다", { FAKE_COHERE: "die-before-ready" }, async () => {
    const c = await connectClient();
    const r = await c.start({ engine: HYBRID });
    await waitFor(() => c.has("recording-error", (m) => /실시간 자막을 쓸 수 없습니다/.test(m.message)), 5000, "자막 중단 안내");
    c.send(16000);
    assert.strictEqual((await c.stop()).status, 200);
    await waitState("idle");
    assert.ok(/fake precise transcript/.test(readText(r.body.meetingDir, "precise.txt")));
  });

  await t("Nano 자막이 준비 전에 죽으면 재시도 없이 알리고 녹음은 계속된다",
    { FAKE_COHERE: "die-before-ready" }, async () => {
      const c = await connectClient();
      const r = await c.start({ engine: NANO });
      await waitFor(() => c.has("recording-error", (m) => /실시간 자막을 쓸 수 없습니다/.test(m.message)), 5000, "자막 중단 안내");
      assert.ok(!c.has("recording-error", (m) => /CPU/.test(m.message)));
      c.send(16000);
      assert.strictEqual((await c.stop()).status, 200);
      await waitState("idle");
      assert.ok(fs.existsSync(path.join(r.body.meetingDir, "precise.txt")));
    });

  for (const [kind, what] of [["truncated", "끝까지"], ["fail", "simulated failure"]]) {
    await t(`Nano 정밀 전사 실패(${kind})는 완료로 표시하지 않고 녹음을 남긴다`, { FAKE_COHERE: kind }, async () => {
      const c = await connectClient();
      const r = await c.start({ engine: NANO });
      c.send(16000);
      await c.stop();
      await waitFor(() => c.has("transcribing", (m) => m.status === "error" && m.message.includes(what)), 5000, "전사 실패 안내");
      await waitState("idle");
      assert.ok(!fs.existsSync(path.join(r.body.meetingDir, "precise.txt")));
      assert.ok(fs.existsSync(path.join(r.body.meetingDir, "full.wav")));
    });
  }

  const leftover = countFakeChildren();
  console.log(`\n테스트 종료 후 남은 fake 자식: ${leftover}`);
  if (leftover > 0) { console.error("  ❌ 고아 프로세스가 남았다"); fail++; }
  else { console.log("  ✅ 고아 프로세스 없음"); pass++; }

  // 저장소 루트가 오염되지 않았는지 (테스트 전부터 있던 미추적 파일은 제외)
  const dirty = gitUntracked().filter((l) => !untrackedBefore.has(l));
  if (dirty.length) { console.error(`  ❌ 저장소에 새 파일: ${dirty.join(", ")}`); fail++; }
  else { console.log("  ✅ 저장소 루트 오염 없음"); pass++; }

  // process.exit() 는 파이프로 나가는 stdout 을 잘라먹는다. exitCode 만 세우고 자연 종료한다.
  console.log(`\n통합 결과: ${pass} 통과 / ${fail} 실패\n`);
  process.exitCode = fail === 0 ? 0 : 1;
})().catch((err) => {
  console.error("[debug] 테스트 러너 예외:", err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
