const express = require("express");
const http = require("http");
const { WebSocketServer } = require("ws");
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { createStreamParser } = require("./lib/ndjson");
const { evaluatePart, convertPcmToWav, wavFrameCount, BYTES_PER_SAMPLE } = require("./lib/capture");
const { summarizeMeeting, resolveClaudeBin } = require("./lib/claude-summary");
const { notify } = require("./lib/notify");
const people = require("./lib/people");

// ─── 설정 ───────────────────────────────────────────
const PORT = Number(process.env.PORT) || 3456;

// 경로는 테스트에서 재정의할 수 있어야 한다 (바이너리·모델 부재 시 동작 검증)
const WHISPER_CLI = process.env.WHISPER_CLI_BIN || "build/bin/whisper-cli";
const WHISPER_STREAM = process.env.WHISPER_STREAM_BIN || "build/bin/whisper-stream";

// PLAN.md Phase 1-3 — 실시간/정밀 모델 분리.
// 근거는 오류 독립성이 아니라 실시간성이다 (§10 결정 2, 리스크 4).
// large-v3-turbo 는 [Start speaking] 까지 35초를 넘긴다 (§2-4).
const STREAM_MODEL = process.env.STREAM_MODEL_PATH || "models/ggml-small.bin";
const CLI_MODEL = process.env.CLI_MODEL_PATH || "models/ggml-large-v3-turbo-q5_0.bin";

// readiness: SLA 초과는 "느림" 경고, hard timeout 초과는 "실패" (§7 Phase 1-4)
const READY_SLA_MS = 5000;   // small 실측 1초 (PLAN.md §2-10). 여유 5배
const READY_HARD_TIMEOUT_MS = 120000;
const MEETINGS_DIR = process.env.MEETINGS_DIR || "meetings";

// PCM 은 **Drive 가 아닌 로컬 디스크**에 쓴다 (PLAN.md 결정 21).
// 회의 폴더는 Google Drive 아래라 동기화 지연이 writer 를 막을 수 있다.
// 무결성 검증을 통과한 뒤에만 WAV 로 변환해 회의 폴더에 넣는다.
const WORK_ROOT = path.join(os.tmpdir(), "meeting-app-capture");

// 후처리(merge) 직후 Claude Code CLI 로 summary.md 를 자동 생성한다.
// 사용자 결정(2026-10-30)으로 PLAN.md 의 "외부 AI 미사용" 원칙에서 요약 단계만 예외로 둔다.
// 회의 전문이 claude CLI(로그인한 계정)로 전송된다. CLAUDE_SUMMARY=off 로 끈다.
const CLAUDE_SUMMARY_ENABLED = process.env.CLAUDE_SUMMARY !== "off";

// ─── KST 시간 유틸 ──────────────────────────────────
function kstNow() {
  return new Date(Date.now() + 9 * 60 * 60 * 1000);
}

// 같은 분 안에 회의를 두 번 시작하면 폴더가 겹쳐 meta.json·part·full.wav 를 덮어쓴다.
// 초를 포함하고, 그래도 존재하면 단조 증가 suffix 를 붙여 **항상 새 디렉터리**를 만든다.
function createMeetingDir() {
  const base = path.join(MEETINGS_DIR, kstDirName());
  let dir = base;
  let n = 1;
  while (fs.existsSync(dir)) {
    dir = `${base}-${n++}`;
  }
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function kstDirName() {
  const now = kstNow();
  const y = now.getUTCFullYear();
  const mo = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  const h = String(now.getUTCHours()).padStart(2, "0");
  const mi = String(now.getUTCMinutes()).padStart(2, "0");
  const sec = String(now.getUTCSeconds()).padStart(2, "0");
  return `${y}${mo}${d}_${h}${mi}${sec}`;
}

function kstISO() {
  const now = kstNow();
  return now.toISOString().replace("Z", "+09:00");
}

// ─── STT 프롬프트 생성 ──────────────────────────────
const MODE_PROMPTS = {
  company:
    "회사 업무 회의를 시작하겠습니다. 참석자 여러분 안녕하세요. 오늘 안건을 논의하겠습니다. 스프린트, 배포, API, 서버, 클라이언트, 백엔드, 프론트엔드, 일정, 마일스톤, QA, 리뷰, PR, 머지, 디자인, 기획, KPI, OKR, 회고.",
  personal:
    "개인 메모를 녹음합니다. 일상 대화, 아이디어 정리, 독서 메모, 일기, 감상, 계획, 할 일 목록.",
};

// 참석자 이름은 맨 끝에 붙인다. whisper 는 프롬프트가 길면 앞쪽을 버린다.
function buildWhisperPrompt(mode, topic, participants = []) {
  let prompt = MODE_PROMPTS[mode] || MODE_PROMPTS.company;
  if (topic && topic.trim().length > 0) {
    prompt += ` 오늘 주제: ${topic.trim()}.`;
  }
  const terms = people.participantTerms(participants, people.loadPeopleSafe());
  if (terms.length) prompt += ` 참석자: ${terms.join(", ")}.`;
  return prompt;
}

// ─── 환각 필터 ──────────────────────────────────────
const HALLUCINATION_PATTERNS = [
  /MBC/i, /KBS/i, /SBS/i, /YTN/i, /JTBC/i, /TV조선/i, /채널A/i,
  /뉴스입니다/, /뉴스였습니다/, /앵커/, /리포터/,
  /구독.*좋아요/, /채널.*구독/, /좋아요.*구독/, /알림.*설정/,
  /시청해/, /시청자/, /영상.*끝/,
  /자막.*제공/, /번역.*자막/, /자막.*번역/,
  /감사합니다\.*$/, /고맙습니다\.*$/,
  /^\(.*\)$/, /^\[.*\]$/,
  /^\.+$/, /^,+$/, /^!+$/,
  /^(아|어|음|으|응|네|예)+$/,
  /空/, /♪/, /♫/, /🎵/,
  /(.)\1{3,}/,
  /^.{1,2}$/,
];

function isHallucination(text) {
  const trimmed = text.trim();
  if (trimmed.length < 3) return true;
  if (HALLUCINATION_PATTERNS.some((p) => p.test(trimmed))) return true;
  return false;
}

// ─── 상태 ───────────────────────────────────────────
let whisperStreamProc = null;
let whisperCliProc = null;
let claudeSummaryProc = null;
let autoSummaryRunning = 0;   // 회의록 작성 중인 회의 수 (연달아 끝낸 회의는 겹칠 수 있다)
const activeFfmpeg = new Set();   // 변환·concat 자식도 종료 시 정리한다
let isRecording = false;
let isPaused = false;
let currentMeetingDir = null;
let currentPrompt = "";
let currentMeta = null;
let realtimeLines = [];   // 실시간 STT 결과
let transcriptLines = []; // whisper-cli 정밀 결과 (기존 호환)
let fileSizeInterval = null;
let recordingWavPath = "";

// ── 단일 캡처 세션 상태 (PLAN.md Phase 3) ──
// part 번호는 WAV 파일 개수로 세지 않는다. 무효 part 가 WAV 로 변환되지 않으면
// 다음 재개에서 같은 번호를 재사용해 .f32 를 덮어쓰게 된다.
let nextPartIndex = 0;
let parts = [];          // { index, attemptId, pcmPath, wavPath, status, stats, stopResult, sampleOffset }
let currentPart = null;
let sessionWorkDir = null;

function acceptedParts() {
  return parts.filter((p) => p.status === "accepted");
}

// 파트 오프셋은 벽시계나 마지막 window 시간이 아니라
// 이전에 accepted 된 part 들의 written_samples 누적이다 (PLAN.md Phase 3-5).
function nextSampleOffset() {
  return acceptedParts().reduce((sum, p) => sum + p.stats.written_samples, 0);
}

// ─── Express + WebSocket ────────────────────────────
const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

fs.mkdirSync(WORK_ROOT, { recursive: true });

// 서버가 죽을 때 자식을 남기지 않는다. Node 부모를 죽인다고 자식이 함께 죽지는 않는다.
let shuttingDown = false;
async function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[System] ${sig} — 자식 프로세스 정리`);
  try {
    if (currentPart && currentPart.activeAttempt) {
      await stopAttempt(currentPart.activeAttempt);
    } else if (whisperStreamProc) {
      whisperStreamProc.kill("SIGTERM");
    }
  } catch (err) {
    console.error(`[System] 정리 중 오류: ${err.message}`);
  }
  // whisper-cli 와 ffmpeg 도 실제로 죽을 때까지 기다린다.
  // SIGTERM 을 보내고 바로 exit 하면 제품 프로세스가 고아가 될 수 있다.
  const kids = [whisperCliProc, claudeSummaryProc, ...activeFfmpeg].filter(Boolean);
  await Promise.all(kids.map((p) => new Promise((resolve) => {
    if (p.exitCode !== null || p.signalCode !== null) { resolve(); return; }
    const timer = setTimeout(() => { try { p.kill("SIGKILL"); } catch (_) {} resolve(); }, 3000);
    p.once("exit", () => { clearTimeout(timer); resolve(); });
    try { p.kill("SIGTERM"); } catch (_) { clearTimeout(timer); resolve(); }
  })));
  process.exit(0);
}
process.on("SIGTERM", () => { shutdown("SIGTERM"); });
process.on("SIGINT", () => { shutdown("SIGINT"); });

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

function broadcast(type, data) {
  const msg = JSON.stringify({ type, ...data });
  wss.clients.forEach((client) => {
    if (client.readyState === 1) client.send(msg);
  });
}

// ─── 세션 상태 기계 (PLAN.md Phase 3) ───────────────
//
//   idle → preparing → recording → pausing → paused
//                            └───→ stopping → idle
//   paused → preparing → recording
//   모든 단계 → failed
//
// readiness 를 기다리는 동안에는 isRecording 이 아직 false 다.
// 상태 없이 isRecording 만 보면 시작 버튼을 두 번 눌렀을 때 세션과 whisper-stream 이
// 두 개 만들어진다. 상태 전이는 **비동기 작업을 시작하기 전에** 한다.
const S = {
  IDLE: "idle", PREPARING: "preparing", RECORDING: "recording",
  PAUSING: "pausing", PAUSED: "paused", STOPPING: "stopping",
  PROCESSING: "processing", FAILED: "failed",
};
let sessionState = S.IDLE;

// 상태 snapshot 은 한 곳에서만 만든다. /api/status 와 broadcast 가 같은 값을 쓴다.
// state 가 기준값이고 레거시 boolean 은 여기서만 파생한다.
function stateSnapshot() {
  return {
    state: sessionState,
    preparing: sessionState === S.PREPARING,
    // 사용자 관점의 "녹음 중" — 준비 중이나 종료 중은 아니다
    isRecording: sessionState === S.RECORDING || sessionState === S.PAUSED,
    isPaused: sessionState === S.PAUSED,
  };
}

function setState(next, extra = {}) {
  sessionState = next;
  const snap = stateSnapshot();
  isRecording = snap.isRecording;
  isPaused = snap.isPaused;
  broadcast("status", { ...snap, ...extra });
}

function reject409(res, allowed) {
  return res.status(409).json({
    error: `현재 상태(${sessionState})에서는 처리할 수 없습니다. 허용 상태: ${allowed.join(", ")}`,
    state: sessionState,
  });
}

// ─── whisper-stream 실시간 STT ──────────────────────
let sttAttemptSeq = 0;

// attempt 하나의 수명. terminal 결정은 **정확히 한 번만** 내린다.
// Node 는 spawn 실패 시 error 뒤에 close 를 보낼 수 있어서, 두 핸들러가 각자
// 재시도를 결정하면 /api/start 는 실패를 반환했는데 CPU whisper-stream 이
// 백그라운드에서 마이크를 잡는 고아 프로세스가 생긴다.
function startAttempt(part, opts = {}) {
  const forceCpu = !!opts.forceCpu;
  const attemptId = ++sttAttemptSeq;

  if (!fs.existsSync(WHISPER_STREAM)) {
    return Promise.reject(new Error(`whisper-stream 바이너리가 없습니다: ${WHISPER_STREAM}`));
  }
  if (!fs.existsSync(STREAM_MODEL)) {
    return Promise.reject(new Error(`실시간 STT 모델이 없습니다: ${STREAM_MODEL}`));
  }

  // attempt 마다 다른 PCM 경로. 실패한 attempt 가 만든 파일을 재시도가 덮어쓰면 안 된다.
  const pcmPath = path.join(sessionWorkDir, `part_${String(part.index).padStart(3, "0")}_a${attemptId}.f32`);

  const args = [
    "-m", STREAM_MODEL, "-l", "ko",
    "--step", "3000", "--length", "8000", "-vth", "0.6", "--keep", "200",
    "--json", "--pcm-out", pcmPath,
  ];
  if (forceCpu) args.push("-ng");

  const childEnv = { ...process.env };
  delete childEnv.WHISPER_PCM_QUEUE_SEC;
  delete childEnv.WHISPER_PCM_FAIL_AFTER;

  console.log(`[System] whisper-stream 시작 (part ${part.index}, attempt ${attemptId}${forceCpu ? ", CPU" : ""}) → ${pcmPath}`);

  const attempt = {
    attemptId, forceCpu, pcmPath,
    proc: null, parser: null,
    ready: false, terminal: null,     // "ready" | "failed" | "closed"
    spawnError: null,
    result: null,                     // { exitCode, signal, forcedKill, stats, statsCount, parseErrors }
    stopRequested: false,
    pendingErrors: [],
  };
  part.attempts.push(attempt);
  part.activeAttempt = attempt;

  return new Promise((resolve, reject) => {
    const spawnedAt = Date.now();
    let slaTimer = null, hardTimer = null;
    const clearTimers = () => {
      if (slaTimer) clearTimeout(slaTimer);
      if (hardTimer) clearTimeout(hardTimer);
      slaTimer = hardTimer = null;
    };

    // 종료 처리는 여기 한 곳에서만 한다 (P1-2)
    let settled = false;
    function finalize(kind, payload) {
      if (settled) return;
      settled = true;
      clearTimers();
      if (kind === "ok") resolve(payload || attempt);
      else reject(payload);
    }

    const parser = createStreamParser({
      onReady: () => {
        if (attempt.ready) return;
        attempt.ready = true;
        attempt.terminal = "ready";
        const elapsed = Date.now() - spawnedAt;
        console.log(`[System] readiness ${elapsed}ms (attempt ${attemptId})`);
        attempt.pendingErrors.length = 0;
        broadcast("stt-ready", { elapsedMs: elapsed, cpu: forceCpu, attemptId });
        finalize("ok");
      },
      onWindow: (w) => recordObservation(part, w),
      onStats: (st) => {
        console.log(`[System] part ${part.index} stats: captured=${st.captured_samples} written=${st.written_samples} ok=${st.ok} peak=${st.signal_peak_abs}`);
      },
      onLevel: (lv) => {
        part.lastLevel = lv;
        broadcast("level", { part: part.index, ...lv });

        // **구간 지표로 판정한다.** 누적값만 보면 시작 직후 nonzero 가 하나라도 있으면
        // 이후 29분이 digital zero 여도 영영 missing 이 되지 않는다.
        const ivWritten = lv.interval_written_samples;
        const ivNonzero = lv.interval_nonzero_samples;
        if (typeof ivWritten !== "number" || typeof ivNonzero !== "number") return;

        if (ivWritten > 0 && ivNonzero === 0) {
          part.zeroRunSamples = (part.zeroRunSamples || 0) + ivWritten;
        } else if (ivNonzero > 0) {
          if (part.noSignalWarned) {
            part.noSignalWarned = false;
            const lost = part.zeroRunSamples || 0;
            part.signalLoss = part.signalLoss || [];
            part.signalLoss.push({ atSample: Math.max(0, lv.written_samples - lost), samples: lost });
            console.log(`[System] part ${part.index} 마이크 신호 회복 (유실 ${(lost / 16000).toFixed(1)}초)`);
            broadcast("mic-signal", { state: "restored" });
          }
          part.zeroRunSamples = 0;
        }

        // 연속 3초가 digital zero 면 알린다 (시작부터든 도중이든)
        if ((part.zeroRunSamples || 0) >= 16000 * 3 && !part.noSignalWarned) {
          part.noSignalWarned = true;
          console.error(`[System] part ${part.index} 마이크 입력 신호 없음 (연속 ${(part.zeroRunSamples / 16000).toFixed(1)}초)`);
          broadcast("mic-signal", {
            state: "missing",
            message: "마이크 입력 신호가 감지되지 않습니다. 마이크 권한과 입력 장치를 확인하세요.",
          });
        }
      },
      onParseError: (e) => console.error(`[System] stdout 파싱 실패 (${e.reason}): ${e.line}`),
    });
    attempt.parser = parser;

    let proc;
    try {
      proc = spawn(WHISPER_STREAM, args, { cwd: __dirname, env: childEnv });
    } catch (err) {
      attempt.spawnError = err;
      finalize("fail", new Error(`whisper-stream 실행 실패: ${err.message}`));
      return;
    }
    attempt.proc = proc;
    whisperStreamProc = proc;

    slaTimer = setTimeout(() => {
      if (!attempt.ready) {
        broadcast("recording-error", {
          message: `실시간 STT 준비가 ${READY_SLA_MS / 1000}초를 넘겼습니다 (모델 로딩 중)`,
          severity: "warn", attemptId,
        });
      }
    }, READY_SLA_MS);

    hardTimer = setTimeout(() => {
      if (!attempt.ready) {
        console.error(`[System] readiness 타임아웃 — SIGKILL (attempt ${attemptId})`);
        proc.kill("SIGKILL");
      }
    }, READY_HARD_TIMEOUT_MS);

    proc.stdout.on("data", (c) => parser.push(c));

    proc.stderr.on("data", (chunk) => {
      const msg = chunk.toString().trim();
      if (!msg) return;
      console.log(`[whisper-stream] ${msg}`);
      if (/\berror\b:/i.test(msg) || /failed to/i.test(msg)) {
        const line = msg.split("\n")[0];
        if (attempt.ready) {
          broadcast("recording-error", { message: `실시간 STT: ${line}`, severity: "error", attemptId });
        } else {
          attempt.pendingErrors.push(line);
        }
      }
      if (/capture device/i.test(msg)) {
        broadcast("log", { message: msg.split("\n").find((l) => /capture device/i.test(l)) || msg });
      }
    });

    proc.on("error", (err) => {
      // spawn 실패. 이 attempt 는 여기서 끝이며 close 에서 재시도하지 않는다.
      attempt.spawnError = err;
      attempt.terminal = attempt.terminal || "failed";
      if (whisperStreamProc === proc) whisperStreamProc = null;
      finalize("fail", new Error(`whisper-stream 실행 실패: ${err.message}`));
    });

    proc.on("close", (code, signal) => {
      clearTimers();
      parser.end();
      const alive = Date.now() - spawnedAt;
      if (whisperStreamProc === proc) whisperStreamProc = null;

      attempt.result = {
        exitCode: code, signal,
        forcedKill: !!attempt.forcedKill,
        stats: parser.stats, statsCount: parser.statsCount, parseErrors: parser.parseErrors,
      };
      console.log(`[System] whisper-stream 종료 (attempt ${attemptId}, code ${code}, signal ${signal}, ${alive}ms, ready=${attempt.ready})`);

      if (attempt.closeResolve) attempt.closeResolve(attempt.result);

      // ① spawn error 로 이미 끝난 attempt → 재시도하지 않는다 (고아 방지)
      if (attempt.spawnError) return;

      // ② readiness 전 종료
      if (!attempt.ready) {
        attempt.terminal = "failed";
        try { if (fs.existsSync(pcmPath)) fs.unlinkSync(pcmPath); } catch (_) {}
        if (!forceCpu && !settled) {
          console.log(`[System] attempt ${attemptId} readiness 전 종료 — CPU 재시도`);
          broadcast("recording-error", {
            message: "실시간 STT가 준비 전에 종료돼 CPU 모드로 재시도합니다",
            severity: "warn", attemptId,
          });
          // 재시도 결과를 그대로 상위로 전달한다 (원본 attempt 를 resolve 하면 안 된다)
          startAttempt(part, { forceCpu: true }).then(
            (a) => finalize("ok", a),
            (e) => finalize("fail", e),
          );
        } else {
          const detail = attempt.pendingErrors.length ? ` / ${attempt.pendingErrors[0]}` : "";
          finalize("fail", new Error(`실시간 STT가 준비 전에 종료됐습니다 (code ${code}${detail})`));
        }
        return;
      }

      // ③ readiness 이후 종료 — 우리가 요청한 것이 아니면 녹음이 끊긴 것이다 (P1-1)
      if (!attempt.stopRequested) {
        console.error(`[System] part ${part.index} 녹음 프로세스가 예기치 않게 종료됨`);
        onCaptureLost(part, `녹음 프로세스가 예기치 않게 종료됐습니다 (code ${code}, signal ${signal})`);
      }
    });
  });
}

// readiness 이후 캡처가 끊긴 경우: 조용히 두지 않고 즉시 실패 상태로 전환한다.
function onCaptureLost(part, message) {
  if (part.status === "recording") {
    part.status = "rejected";
    part.reasons = [message];
    if (part.activeAttempt && part.activeAttempt.result) {
      part.stopResult = part.activeAttempt.result;
      part.stats = part.activeAttempt.result.stats;
    }
  }
  if (currentPart === part) currentPart = null;
  setState(S.FAILED);
  broadcast("recording-error", { message: `${message} — 녹음이 중단됐습니다.`, severity: "error" });
}

// SIGTERM 후 정상 종료를 기다리는 시간.
// whisper-stream 은 writer drain 에 최대 5초를 쓴다(§2-12).
const STREAM_GRACE_MS = 8000;

// 전역 whisperStreamProc 이 아니라 **그 part 의 attempt** 를 종료한다.
function stopAttempt(attempt) {
  return new Promise((resolve) => {
    if (!attempt || !attempt.proc || attempt.result) {
      resolve(attempt && attempt.result ? attempt.result : { exitCode: null, signal: null, forcedKill: false, stats: null, statsCount: 0, parseErrors: [] });
      return;
    }
    attempt.stopRequested = true;
    attempt.closeResolve = (r) => resolve(r);

    const timer = setTimeout(() => {
      if (!attempt.result) {
        attempt.forcedKill = true;
        console.error(`[System] attempt ${attempt.attemptId} 가 ${STREAM_GRACE_MS}ms 안에 종료되지 않음 — SIGKILL`);
        attempt.proc.kill("SIGKILL");
      }
    }, STREAM_GRACE_MS);

    const orig = attempt.closeResolve;
    attempt.closeResolve = (r) => { clearTimeout(timer); orig(r); };

    attempt.proc.kill("SIGTERM");
  });
}

// ─── raw observation 기록 (PLAN.md §3-1) ────────────
// window 를 **원본 그대로** 보존하고 절대 샘플 위치를 함께 적는다.
// 절대 위치 = part.sampleOffset + part 내부 상대 위치.
function recordObservation(part, w) {
  const off = part.sampleOffset;
  const obs = {
    type: "observation",
    part: part.index,
    part_sample_offset: off,
    window: {
      ...w,
      absolute_t_start_sample: off + w.t_start_sample,
      absolute_t_end_sample: off + w.t_end_sample,
      segments: w.segments.map((seg) => ({
        ...seg,
        absolute_t0_sample: off + seg.t0_sample,
        absolute_t1_sample: off + seg.t1_sample,
      })),
    },
  };
  try {
    fs.appendFileSync(part.observationPath, JSON.stringify(obs) + "\n", "utf-8");
  } catch (err) {
    // 조용히 넘기면 "window 가 없었다" 와 구분되지 않는다.
    // 오디오 무결성과 observation 무결성은 별개로 표시한다.
    console.error(`[System] observation 기록 실패: ${err.message}`);
    part.observationError = part.observationError || err.message;
  }

  // 표시용 (필터는 표시 계층에서만 — §2-3)
  for (const seg of w.segments) {
    const text = seg.text.trim();
    if (!text) continue;
    const entry = {
      time: kstISO(), text, source: "realtime", part: part.index,
      absolute_t0_sample: off + seg.t0_sample,
      absolute_t1_sample: off + seg.t1_sample,
    };
    realtimeLines.push(entry);
    if (text.length >= 2 && !isHallucination(text)) broadcast("transcript", { line: entry });
  }
}

// ─── part 단위 캡처 (PLAN.md Phase 3) ───────────────

async function beginPart() {
  const index = nextPartIndex++;
  const part = {
    index,
    attempts: [],
    activeAttempt: null,
    attemptId: null,
    pcmPath: null,
    wavPath: path.join(currentMeetingDir, `part_${String(index).padStart(3, "0")}.wav`),
    observationPath: path.join(sessionWorkDir, `part_${String(index).padStart(3, "0")}.observations.jsonl`),
    status: "recording",
    stats: null,
    stopResult: null,
    sampleOffset: nextSampleOffset(),
    reasons: [],
  };
  // 빈 파일을 먼저 만들어 "window 가 없음" 과 "파일 생성 실패" 를 구분한다
  try {
    fs.writeFileSync(part.observationPath, "", "utf-8");
  } catch (err) {
    part.observationError = err.message;
  }

  parts.push(part);
  currentPart = part;

  try {
    const attempt = await startAttempt(part);
    part.attemptId = attempt.attemptId;
    part.pcmPath = attempt.pcmPath;
    part.activeAttempt = attempt;
    return part;
  } catch (err) {
    // 실패한 part 를 recording 상태로 남기면 최종 검사에서 빠진다 (P1-3)
    part.status = "rejected";
    part.reasons = [err.message];
    const last = part.attempts[part.attempts.length - 1];
    if (last && last.result) part.stopResult = last.result;
    if (currentPart === part) currentPart = null;
    throw err;
  }
}

async function finishPart(part) {
  if (!part) return part;
  if (part.status !== "recording") return part;   // 이미 rejected 면 다시 변환하지 않는다

  part.status = "finishing";   // 중복 finish 방지
  const stopResult = await stopAttempt(part.activeAttempt);
  part.stopResult = stopResult;
  part.stats = stopResult.stats;

  const verdict = evaluatePart({
    stopResult,
    stats: stopResult.stats,
    statsCount: stopResult.statsCount,
    parseErrors: stopResult.parseErrors,
    pcmPath: part.pcmPath,
  });

  // 끝까지 신호가 없던 구간도 기록한다
  if ((part.zeroRunSamples || 0) > 0) {
    part.signalLoss = part.signalLoss || [];
    part.signalLoss.push({
      atSample: Math.max(0, (part.lastLevel ? part.lastLevel.written_samples : 0) - part.zeroRunSamples),
      samples: part.zeroRunSamples,
      openEnded: true,
    });
  }

  part.warnings = verdict.warnings || [];
  if (part.signalLoss && part.signalLoss.length) {
    const total = part.signalLoss.reduce((a, b) => a + b.samples, 0);
    part.warnings.push(`녹음 중 신호 유실 ${part.signalLoss.length}구간 / 합계 ${(total / 16000).toFixed(1)}초`);
  }
  for (const w of part.warnings) {
    console.log(`[System] part ${part.index} 경고: ${w}`);
    broadcast("recording-error", { message: `part ${part.index}: ${w}`, severity: "warn" });
  }

  if (!verdict.accepted) {
    part.status = "rejected";
    part.reasons = verdict.reasons;
    console.error(`[System] part ${part.index} 채택 실패: ${verdict.reasons.join(" / ")}`);
    broadcast("recording-error", {
      message: `part ${part.index} 녹음 무결성 실패 — ${verdict.reasons[0]}`,
      severity: "error",
    });
    return part;
  }

  try {
    await convertPcmToWav(part.pcmPath, part.wavPath, 16000, activeFfmpeg);
    const frames = wavFrameCount(part.wavPath);
    if (frames !== part.stats.written_samples) {
      throw new Error(`WAV 샘플 수 불일치: ${frames} != ${part.stats.written_samples}`);
    }
    part.status = "accepted";
    console.log(`[System] part ${part.index} 채택 (${part.stats.written_samples} 샘플, offset ${part.sampleOffset})`);
  } catch (err) {
    part.status = "rejected";
    part.reasons = [err.message];
    console.error(`[System] part ${part.index} 변환 실패: ${err.message}`);
    broadcast("recording-error", {
      message: `part ${part.index} WAV 변환 실패 — ${err.message} (원본 PCM: ${part.pcmPath})`,
      severity: "error",
    });
  }
  return part;
}

// ─── 바이너리 실행 권한 ─────────────────────────────
// 이 프로젝트는 Google Drive 동기화 폴더 안에 있다. Drive 가 바이너리를 다시 내려받으면
// 실행 비트가 날아가고, spawn 은 EACCES 로 죽는다 (실측: 3.7시간 녹음을 마친 직후
// 정밀 STT 단계에서 `spawn build/bin/whisper-cli EACCES`).
// existsSync 만으로는 이 상태를 못 잡는다 — 파일은 분명히 있다.
//
// 그래서 두 곳에서 본다.
//   1. /api/start — 녹음을 시작하기 전에 막아야 한다. 3.7시간 떠든 뒤에 알게 되면 늦다.
//   2. spawn 직전 — 회의 도중 Drive 가 권한을 떨어뜨릴 수 있으므로 그때 복구한다.
// 복구는 chmod 한 번으로 끝나는 문제이니, 실패를 보고하기 전에 직접 고쳐본다.
function ensureExecutable(binPath) {
  if (!fs.existsSync(binPath)) {
    return { ok: false, error: `실행 파일을 찾을 수 없습니다: ${binPath}` };
  }
  try {
    fs.accessSync(binPath, fs.constants.X_OK);
    return { ok: true, repaired: false };
  } catch {
    // 실행 비트만 없는 상태. 소유자가 우리이면 chmod 로 되돌릴 수 있다.
  }
  try {
    fs.chmodSync(binPath, 0o755);
    fs.accessSync(binPath, fs.constants.X_OK);
    console.log(`[System] 실행 권한 복구: ${binPath} (Google Drive 동기화로 유실된 것으로 보임)`);
    return { ok: true, repaired: true };
  } catch (err) {
    return {
      ok: false,
      error: `실행 권한이 없고 복구에도 실패했습니다: ${binPath} — chmod +x 로 직접 고쳐주세요 (${err.message})`,
    };
  }
}

// ─── whisper-cli 정밀 변환 ──────────────────────────
function cleanWhisperLine(rawLine) {
  return rawLine
    .replace(/\[\d{2}:\d{2}[:\.][\d.]+ --> \d{2}:\d{2}[:\.][\d.]+\]\s*/g, "")
    .replace(/\[.*?\]/g, "")
    .replace(/^[\s\-–—]+/, "")
    .trim();
}

// 전역 transcriptLines 를 만지지 않고 **결과 배열을 반환**한다.
// stop 응답 이후에도 후처리가 계속되므로, 그 사이 새 회의가 시작되면
// 이전 회의의 정밀 결과가 새 회의로 섞일 수 있다.
function runWhisperCli(wavPath, prompt) {
  return new Promise((resolve, reject) => {
    const lines = [];
    const args = [
      "-m", CLI_MODEL,
      "-f", wavPath,
      "-l", "ko",
      "-bs", "5",
      "-bo", "5",
      // 타임스탬프를 **끄지 않는다**. --no-timestamps 를 주면 whisper-cli 가 개행 없이
      // 한 줄로 내보내고, 아래 stdout.split(/\r?\n/) 이 1줄만 만들어 세그먼트별
      // isHallucination 이 통째로 무력화된다 (13223초 회의에서 실측: 22906자가 1줄).
      // cleanWhisperLine 의 타임스탬프 제거 정규식과 test/fake-whisper-cli.js 의
      // 출력 형식이 둘 다 타임스탬프 있는 출력을 전제한다.
      //
      // -mc 0: 이전 세그먼트 출력을 다음 창의 프롬프트로 싣지 않는다. 기본값(-1)이면
      // 한 번 생긴 반복이 자기 출력을 컨텍스트로 되먹여 무한 증폭된다 (실측: 같은 회의에서
      // "I'm going to go" 1168회, 출력의 89%). 조용한 입력일 때 특히 잘 터진다.
      "-mc", "0",
    ];
    // -mc 0 은 이전 텍스트 컨텍스트를 모두 버리므로 초기 프롬프트도 함께 날아간다.
    // --carry-initial-prompt 는 초기 프롬프트만 매 창에 다시 붙인다 (이전 출력은 안 붙는다).
    // 따라서 도메인 어휘 유도는 유지되고 루프 되먹임은 차단된다.
    if (prompt) args.push("--prompt", prompt, "--carry-initial-prompt");

    // 녹음은 이미 끝난 시점이다. 여기서 EACCES 로 죽으면 회의 전체의 정밀 STT 를 잃는다.
    const exec = ensureExecutable(WHISPER_CLI);
    if (!exec.ok) {
      reject(new Error(exec.error));
      return;
    }

    console.log(`[System] Whisper-cli 실행: ${args.join(" ")}`);

    const whisper = spawn(WHISPER_CLI, args, { cwd: __dirname });
    whisperCliProc = whisper;
    let stdout = "";
    let stderr = "";

    // stdout 을 끝까지 모아 close 에서 한 번에 파싱한다.
    // chunk 마다 split("\n") 하면 chunk 경계에서 문장이 잘린다.
    whisper.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });

    whisper.stderr.on("data", (chunk) => {
      const msg = chunk.toString().trim();
      stderr += msg;
      if (msg.includes("progress")) {
        broadcast("transcribing", { status: "progress", message: msg });
      }
    });

    whisper.on("close", (code) => {
      console.log(`[System] Whisper-cli 종료 (exit code: ${code})`);
      if (whisperCliProc === whisper) whisperCliProc = null;
      if (code !== 0) {
        reject(new Error(`whisper-cli 실패 (code: ${code}): ${stderr}`));
        return;
      }
      for (const rawLine of stdout.split(/\r?\n/)) {
        const cleaned = cleanWhisperLine(rawLine);
        if (cleaned.length >= 3 && !isHallucination(cleaned)) {
          lines.push({ time: kstISO(), text: cleaned });
        }
      }
      resolve({ stdout, lines });
    });

    whisper.on("error", (err) => {
      if (whisperCliProc === whisper) whisperCliProc = null;
      reject(err);
    });
  });
}

// ─── Gemini CLI: 텍스트 병합 (교차 검증) ────────────
function runGeminiMerge(realtimeText, preciseText, meta) {
  return new Promise((resolve, reject) => {
    const modeLabel = meta.mode === "personal" ? "개인 메모" : "회사 업무 회의";
    const topicLine = meta.topic ? `주제: ${meta.topic}` : "";

    const prompt = `당신은 음성 인식 텍스트 교정 전문가입니다.

같은 음성을 두 가지 방식으로 STT 변환한 결과가 있습니다:

1. **실시간 STT** (whisper-stream): 녹음 중 실시간 변환. 빠르지만 부정확할 수 있음.
2. **정밀 STT** (whisper-cli): 녹음 완료 후 전체 파일 정밀 변환. 더 정확하지만 여전히 오류 가능.

두 텍스트를 교차 비교하여 **하나의 최종 교정 텍스트**를 만들어주세요.

규칙:
- 양쪽에 공통으로 나타나는 내용 → 높은 신뢰도로 채택
- 한쪽에만 있는 내용 → 문맥상 자연스러우면 포함, 환각이면 제거
- 맞춤법·띄어쓰기 교정
- 전문 용어·고유명사는 더 정확해 보이는 쪽 채택
- 시간 순서 유지, 중복 제거
- 뉴스 앵커 멘트, 유튜브 구독 문구 등 환각 패턴 완전 제거
- **결과는 순수 텍스트만 출력** (마크다운 서식·설명·주석 없이)

맥락:
- 유형: ${modeLabel}
${topicLine ? `- ${topicLine}` : ""}

---
## 실시간 STT 결과:
${realtimeText || "(없음)"}

---
## 정밀 STT 결과:
${preciseText || "(없음)"}

---
위 두 텍스트를 교차 검증하여 최종 교정 텍스트만 출력하세요.`;

    // 프롬프트 저장
    if (currentMeetingDir) {
      fs.writeFileSync(path.join(currentMeetingDir, "merge_prompt.txt"), prompt, "utf-8");
    }

    console.log("[System] Gemini 텍스트 병합 시작");

    const gemini = spawn("gemini", ["--output-format", "json"], {
      cwd: currentMeetingDir || __dirname,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    gemini.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    gemini.stderr.on("data", (chunk) => { stderr += chunk.toString(); });

    gemini.on("close", (code) => {
      if (code === 0) {
        let result = stdout.trim();
        try {
          const parsed = JSON.parse(result);
          result = parsed.response || parsed.text || parsed.candidates?.[0]?.content?.parts?.[0]?.text || result;
        } catch {}
        console.log("[System] Gemini 텍스트 병합 완료");
        resolve(typeof result === "string" ? result.trim() : JSON.stringify(result));
      } else {
        reject(new Error(`Gemini merge 실패 (code: ${code}): ${stderr}`));
      }
    });

    gemini.on("error", (err) => reject(err));
    gemini.stdin.write(prompt);
    gemini.stdin.end();
  });
}

// ─── Gemini CLI: 요약 ───────────────────────────────
function runGeminiSummary(text, meta) {
  return new Promise((resolve, reject) => {
    let metaContext = "";
    if (meta.topic) metaContext += `회의 주제: ${meta.topic}\n`;
    if (meta.mode === "personal") metaContext += `이것은 개인 메모/녹음이다.\n`;
    else metaContext += `이것은 회사 업무 회의이다.\n`;

    const prompt = `아래는 회의 트랜스크립트이다.
도구를 사용하지 말고 텍스트로만 응답해라.
화자별로 정리하고 핵심 논의사항과 액션아이템을 요약해서 마크다운으로 작성해라.
${metaContext}
---

${text}`;

    if (currentMeetingDir) {
      fs.writeFileSync(path.join(currentMeetingDir, "summary_prompt.txt"), prompt, "utf-8");
    }

    const gemini = spawn("gemini", ["--output-format", "json"], {
      cwd: currentMeetingDir || __dirname,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    gemini.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    gemini.stderr.on("data", () => {});

    gemini.on("close", (code) => {
      let summary = stdout.trim();
      try {
        const parsed = JSON.parse(summary);
        summary = parsed.response || parsed.text || parsed.candidates?.[0]?.content?.parts?.[0]?.text || summary;
      } catch {}
      if (typeof summary !== "string") summary = JSON.stringify(summary);

      if (currentMeetingDir) {
        fs.writeFileSync(path.join(currentMeetingDir, "summary.md"), summary, "utf-8");
      }
      resolve(summary);
    });

    gemini.on("error", (err) => reject(err));
    gemini.stdin.write(prompt);
    gemini.stdin.end();
  });
}

// ─── API: 상태 확인 ─────────────────────────────────
app.get("/api/status", (req, res) => {
  res.json({
    state: sessionState,
    preparing: sessionState === S.PREPARING,
    isRecording,
    isPaused,
    currentMeetingDir,
    lineCount: realtimeLines.length,
    whisperExists: fs.existsSync(WHISPER_CLI),
    whisperStreamExists: fs.existsSync(WHISPER_STREAM),
    // 존재와 실행 가능은 별개다 — Drive 동기화가 실행 비트만 떨어뜨릴 수 있다.
    whisperExecutable: ensureExecutable(WHISPER_CLI).ok,
    whisperStreamExecutable: ensureExecutable(WHISPER_STREAM).ok,
    modelExists: fs.existsSync(CLI_MODEL),
    streamModelExists: fs.existsSync(STREAM_MODEL),
    whisperDir: __dirname,
    // 맥 앱이 종료 전에 확인한다 — 회의록 작성 중에 서버를 내리면 작업이 사라진다
    summarizing: autoSummaryRunning > 0,
  });
});

// ─── API: 녹음 시작 ─────────────────────────────────
app.post("/api/start", async (req, res) => {
  // 상태 전이를 **비동기 작업 시작 전에** 한다. 그래야 두 번째 요청이 409 로 막힌다.
  // FAILED 에서는 새 세션을 허용하지 않는다. /api/stop 으로 실패 보고서와
  // observation 을 보존한 뒤에만 다음 회의를 시작할 수 있다.
  if (sessionState !== S.IDLE) {
    return reject409(res, [S.IDLE]);
  }

  // 존재 여부만 보지 않고 실행 가능한지까지 본다. 회의를 다 끝낸 뒤 EACCES 로
  // 정밀 STT 가 통째로 날아가는 것을 여기서 막는다.
  const cliExec = ensureExecutable(WHISPER_CLI);
  if (!cliExec.ok) {
    return res.status(500).json({ error: cliExec.error });
  }
  const streamExec = ensureExecutable(WHISPER_STREAM);
  if (!streamExec.ok) {
    return res.status(500).json({ error: streamExec.error });
  }
  if (!fs.existsSync(CLI_MODEL)) {
    return res.status(500).json({ error: `정밀 STT 모델을 찾을 수 없습니다: ${CLI_MODEL}` });
  }

  setState(S.PREPARING, { part: 0 });

  // 새 세션
  currentMeetingDir = createMeetingDir();
  sessionWorkDir = fs.mkdtempSync(path.join(WORK_ROOT, "s-"));
  realtimeLines = [];
  transcriptLines = [];
  parts = [];
  currentPart = null;
  nextPartIndex = 0;

  const mode = req.body.mode || "company";
  const topic = req.body.topic || "";
  const participants = people.cleanParticipants(req.body.participants);
  currentPrompt = buildWhisperPrompt(mode, topic, participants);
  currentMeta = {
    mode, topic, participants, prompt: currentPrompt, startedAt: kstISO(),
    // 사용 모드와 파라미터를 기록한다 (PLAN.md 결정 20)
    stream: { mode: "sliding", step_ms: 3000, length_ms: 8000, keep_ms: 200, vad_thold: 0.6 },
  };

  console.log(`[System] 모드: ${mode}, 주제: "${topic}", 참석자: ${participants.length}명 / work: ${sessionWorkDir}`);
  fs.writeFileSync(path.join(currentMeetingDir, "meta.json"), JSON.stringify(currentMeta, null, 2), "utf-8");

  // **readiness 를 기다린 뒤에 녹음 시작으로 표시한다.**
  // whisper-stream 이 유일한 녹음기이므로, 준비 전에는 오디오가 전혀 저장되지 않는다.
  // 사용자가 시작 버튼 직후에 말해도 앞부분이 빠지지 않도록 시점을 일치시킨다.
  try {
    await beginPart();
  } catch (err) {
    console.error(`[System] 녹음 시작 실패: ${err.message}`);
    currentPart = null;
    setState(S.FAILED);
    return res.status(500).json({ error: `녹음을 시작할 수 없습니다: ${err.message}` });
  }

  setState(S.RECORDING);
  res.json({ ok: true, meetingDir: currentMeetingDir, state: sessionState });
});

// ─── API: 일시정지 ──────────────────────────────────
app.post("/api/pause", async (req, res) => {
  if (sessionState !== S.RECORDING) return reject409(res, [S.RECORDING]);

  setState(S.PAUSING);
  const part = await finishPart(currentPart);
  currentPart = null;

  if (part && part.status === "rejected") {
    setState(S.FAILED);
    return res.status(500).json({
      error: `part ${part.index} 녹음 무결성 실패`,
      part: { index: part.index, status: part.status, reasons: part.reasons },
    });
  }

  setState(S.PAUSED);
  res.json({ ok: true, part: part ? { index: part.index, status: part.status } : null, state: sessionState });
});

// ─── API: 재개 ──────────────────────────────────────
app.post("/api/resume", async (req, res) => {
  if (sessionState !== S.PAUSED) return reject409(res, [S.PAUSED]);

  setState(S.PREPARING, { part: nextPartIndex });

  // start 와 동일하게 readiness 를 기다린 뒤에만 재개로 표시한다
  try {
    await beginPart();
  } catch (err) {
    console.error(`[System] 재개 실패: ${err.message}`);
    // beginPart 가 이미 part 를 rejected 로 확정했다. 회의는 더 이상 성공할 수 없다.
    setState(S.FAILED);
    return res.status(500).json({ error: `재개할 수 없습니다: ${err.message}`, state: sessionState });
  }

  setState(S.RECORDING);
  res.json({ ok: true, state: sessionState });
});

// ─── API: 녹음 종료 → 정밀 STT → Gemini 병합 ──────
app.post("/api/stop", async (req, res) => {
  if (![S.RECORDING, S.PAUSED, S.FAILED].includes(sessionState)) {
    return reject409(res, [S.RECORDING, S.PAUSED, S.FAILED]);
  }

  const wasFailed = sessionState === S.FAILED;
  setState(S.STOPPING);

  if (currentPart) {
    await finishPart(currentPart);
  }
  currentPart = null;

  // ① 실시간 STT 결과 저장
  const realtimeText = realtimeLines.map((l) => l.text).join("\n");
  if (currentMeetingDir) {
    fs.writeFileSync(path.join(currentMeetingDir, "realtime.txt"), realtimeText, "utf-8");
  }

  // ── part 채택 결과 정리 (PLAN.md Phase 3-3~3-6) ──
  const accepted = acceptedParts();
  // "rejected 가 없음" 이 아니라 "**전부 accepted**" 여야 한다.
  // recording/finishing 처럼 accepted 가 아닌 상태가 남아 있어도 실패다.
  const notAccepted = parts.filter((p) => p.status !== "accepted");

  // observation JSONL 을 회의 폴더로 보존한다
  for (const p of parts) {
    try {
      if (p.observationPath && fs.existsSync(p.observationPath)) {
        fs.copyFileSync(p.observationPath, path.join(currentMeetingDir, path.basename(p.observationPath)));
      }
    } catch (err) {
      console.error(`[System] observation 보존 실패 (part ${p.index}): ${err.message}`);
      p.observationError = p.observationError || err.message;
    }
  }

  // part 별 무결성 기록을 남긴다
  fs.writeFileSync(
    path.join(currentMeetingDir, "capture_report.json"),
    JSON.stringify({
      parts: parts.map((p) => ({
        index: p.index, attemptId: p.attemptId, status: p.status,
        sampleOffset: p.sampleOffset, stats: p.stats,
        stopResult: p.stopResult ? {
          exitCode: p.stopResult.exitCode, signal: p.stopResult.signal,
          forcedKill: p.stopResult.forcedKill, statsCount: p.stopResult.statsCount,
          parseErrors: p.stopResult.parseErrors,
        } : null,
        observationError: p.observationError || null,
        warnings: p.warnings || [],
        signalLoss: p.signalLoss || [],
        signal: p.stats ? {
          nonzero_samples: p.stats.signal_nonzero_samples,
          nonfinite_samples: p.stats.signal_nonfinite_samples,
          peak_abs: p.stats.signal_peak_abs,
          rms: p.stats.signal_rms,
        } : null,
        attempts: (p.attempts || []).map((a) => ({
          attemptId: a.attemptId, cpu: a.forceCpu, ready: a.ready,
          spawnError: a.spawnError ? a.spawnError.message : null,
          result: a.result ? {
            exitCode: a.result.exitCode, signal: a.result.signal,
            forcedKill: a.result.forcedKill, statsCount: a.result.statsCount,
            parseErrors: a.result.parseErrors,
          } : null,
        })),
        reasons: p.reasons || [],
        pcmPath: p.pcmPath, wavPath: p.wavPath,
      })),
    }, null, 2),
    "utf-8",
  );

  // **실패한 part 를 조용히 빼고 정상 완료로 표시하지 않는다.**
  // 사용자가 실제로 말한 구간이 사라진 것이므로 회의 결과를 무결성 실패로 처리한다.
  if (parts.length === 0) {
    setState(S.IDLE);
    return res.status(400).json({ error: "녹음된 파일이 없습니다" });
  }

  if (notAccepted.length > 0 || wasFailed) {
    const msg = `녹음 무결성 실패 — part ${notAccepted.map((p) => `${p.index}(${p.status})`).join(", ") || "없음"}`;
    console.error(`[System] ${msg}`);
    // 실패 보고서와 observation 은 위에서 이미 저장했다.
    // 보존이 끝났으므로 다음 회의를 시작할 수 있도록 IDLE 로 내린다 (응답은 500).
    setState(S.IDLE);
    broadcast("recording-error", { message: `${msg}. 원본 PCM은 ${sessionWorkDir} 에 남아 있습니다.`, severity: "error" });
    return res.status(500).json({
      error: msg,
      parts: parts.map((p) => ({ index: p.index, status: p.status, reasons: p.reasons || [] })),
      workDir: sessionWorkDir,
    });
  }

  const partWavs = accepted.map((p) => p.wavPath);
  const fullWavPath = path.join(currentMeetingDir, "full.wav");

  try {
    if (partWavs.length === 1) {
      fs.copyFileSync(partWavs[0], fullWavPath);
    } else {
      // sox 는 더 이상 쓰지 않는다 (미설치이며 단일 캡처로 불필요)
      const listPath = path.join(sessionWorkDir, "concat.txt");
      fs.writeFileSync(listPath, partWavs.map((p) => `file '${path.resolve(p)}'`).join("\n"), "utf-8");
      await new Promise((resolve, reject) => {
        const concat = spawn("ffmpeg", ["-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", fullWavPath]);
        activeFfmpeg.add(concat);
        concat.on("exit", () => activeFfmpeg.delete(concat));
        let err = "";
        concat.stderr.on("data", (d) => { err += d.toString(); });
        concat.on("close", (code) => {
          if (code === 0) resolve();
          else reject(new Error(`ffmpeg concat 실패 (code ${code}): ${err.trim().split("\n")[0]}`));
        });
        concat.on("error", reject);
      });
    }

    // concat 결과가 accepted part 들의 written_samples 합과 일치하는지 확인
    const expectedFrames = accepted.reduce((sum, p) => sum + p.stats.written_samples, 0);
    const actualFrames = wavFrameCount(fullWavPath);
    if (actualFrames !== expectedFrames) {
      throw new Error(`full.wav 샘플 수 불일치: ${actualFrames} != ${expectedFrames}`);
    }

    const stat = fs.statSync(fullWavPath);
    const durationSec = Math.floor(stat.size / (16000 * 2));
    console.log(`[System] 녹음 완료: ${(stat.size / 1024 / 1024).toFixed(1)}MB, ~${durationSec}초`);

    // 후처리(정밀 STT)가 끝날 때까지 새 회의를 막는다.
    // stop 응답 직후 새 start 가 들어와 전역을 갈아엎으면
    // 이전 회의의 정밀 결과가 새 회의 폴더에 기록될 수 있다.
    setState(S.PROCESSING);
    res.json({ ok: true, duration: durationSec, fileSize: stat.size, parts: parts.length, state: sessionState });

    // 이 회의의 값을 **여기서 캡처**한다. 아래 후처리는 전역이 아니라 이 지역 변수만 쓴다.
    const sess = {
      meetingDir: currentMeetingDir,
      prompt: currentPrompt,
      workDir: sessionWorkDir,
    };

    // ─── 백그라운드 파이프라인 ───
    // STEP 1: 정밀 STT
    broadcast("transcribing", {
      status: "start",
      step: "precise",
      duration: durationSec,
      message: `정밀 STT 변환 중... (~${Math.ceil(durationSec / 60)}분 분량)`,
    });

    const cliResult = await runWhisperCli(fullWavPath, sess.prompt);
    const sessionTranscript = cliResult.lines;
    transcriptLines = sessionTranscript;   // 기존 UI 호환

    const preciseText = sessionTranscript.map((l) => l.text).join("\n");
    fs.writeFileSync(path.join(sess.meetingDir, "precise.txt"), preciseText, "utf-8");

    broadcast("transcribing", {
      status: "precise-done",
      step: "precise",
      message: "정밀 STT 완료",
    });

    // ② 정밀 텍스트를 프론트에 전송 (비교용)
    broadcast("precise-transcript", {
      text: preciseText,
      lineCount: sessionTranscript.length,
    });

    // STEP 2: 병합
    //
    // PLAN.md Phase 0-1 — 외부 AI(Gemini CLI) 호출을 제거했다.
    // 이것은 "기본 비활성화"가 아니라 무조건 우회다. 환경변수·설정·숨은 플래그 등
    // 다시 켤 수 있는 경로를 두지 않는다 (PLAN.md §10 결정 7).
    // 로컬 정렬 기반 병합은 Phase 6~7에서 lib/align.js + lib/merge.js 로 들어온다.
    // 그때까지 merged.txt 는 precise.txt 와 동일하다 — 이는 §4-8 불변조건 5(폴백 항등성)와
    // 같은 상태이므로, 병합이 붙어도 이 파일의 의미는 바뀌지 않는다.
    broadcast("transcribing", {
      status: "merging",
      step: "merge",
      message: "로컬 병합 미구현 — 정밀 STT 결과를 그대로 사용합니다",
    });

    const mergedText = preciseText;

    fs.writeFileSync(path.join(sess.meetingDir, "merged.txt"), mergedText, "utf-8");

    // ③ 최종 병합 텍스트를 프론트에 전송
    broadcast("merged-transcript", {
      text: mergedText,
      lineCount: mergedText.split("\n").filter((l) => l.trim()).length,
    });

    broadcast("transcribing", { status: "done" });
    setState(S.IDLE);   // 후처리 완료 — 이제 새 회의를 시작할 수 있다

    // STEP 3: 회의록 — 수 분 걸리므로 새 회의를 막지 않고 뒤에서 돈다.
    // sess.meetingDir 만 쓰므로 그 사이 새 회의가 시작돼도 섞이지 않는다.
    if (CLAUDE_SUMMARY_ENABLED) runAutoSummary(sess.meetingDir);
  } catch (err) {
    console.error(`[Error] ${err.message}`);
    setState(S.IDLE);
    broadcast("transcribing", { status: "error", message: err.message });
  }
});

// ─── Claude 회의록 자동 생성 ────────────────────────
async function runAutoSummary(meetingDir) {
  const claudeBin = resolveClaudeBin();
  // 경로로 지정된 바이너리는 Drive 동기화로 실행 비트가 빠졌을 수 있다 (whisper 와 같은 사정)
  if (claudeBin.includes("/")) {
    const exec = ensureExecutable(claudeBin);
    if (!exec.ok) {
      broadcast("recording-error", { message: `회의록 생성 실패: ${exec.error}` });
      notify("회의록 생성 실패", exec.error, { sound: "Basso" });
      return;
    }
  }

  console.log(`[System] Claude 회의록 생성 시작: ${meetingDir}`);
  broadcast("status", { summarizing: true });
  autoSummaryRunning++;
  try {
    const r = await summarizeMeeting(meetingDir, {
      claudeBin,
      onSpawn: (proc) => {
        claudeSummaryProc = proc;
        proc.once("exit", () => { if (claudeSummaryProc === proc) claudeSummaryProc = null; });
      },
    });
    const cost = typeof r.costUSD === "number" ? `, $${r.costUSD.toFixed(2)}` : "";
    console.log(`[System] Claude 회의록 완료: ${r.summaryPath} (${r.model}${cost})`);
    broadcast("status", { summarizing: false });
    notify("회의록 정리 완료", `${path.basename(meetingDir)} · 클릭하면 summary.md 를 엽니다`, {
      openPath: r.summaryPath,
    });
    // 그 사이 다른 회의를 보고 있으면 패널을 덮어쓰지 않는다
    if (!currentMeetingDir || currentMeetingDir === meetingDir) {
      broadcast("summary", { content: r.content });
    }
  } catch (err) {
    console.error(`[Error] Claude 회의록 실패: ${err.message}`);
    broadcast("status", { summarizing: false });
    notify("회의록 생성 실패", `${path.basename(meetingDir)} · node summarize.js 로 다시 만들 수 있습니다`, {
      sound: "Basso",
    });
    broadcast("recording-error", {
      message: `회의록 생성 실패: ${err.message} — 나중에 \`node summarize.js ${meetingDir}\` 로 다시 만들 수 있습니다`,
    });
  } finally {
    autoSummaryRunning--;
  }
}

// ─── API: 요약 ──────────────────────────────────────
app.post("/api/summarize", async (req, res) => {
  // PLAN.md Phase 0-1 — 외부 AI 요약 제거. 되살릴 수 있는 경로를 두지 않는다.
  // 로컬 map-reduce 요약은 Phase 8에서 lib/summarize.js 로 들어온다 (§4-9).
  return res.status(501).json({
    error: "로컬 요약이 아직 구현되지 않았습니다 (PLAN.md Phase 8). 외부 AI 요약은 제거되었습니다.",
  });

  // eslint-disable-next-line no-unreachable
  if (isRecording) return res.status(400).json({ error: "녹음 중에는 요약 불가" });

  // merged > precise > realtime 순서로 텍스트 결정
  let text = "";
  if (currentMeetingDir) {
    const mergedPath = path.join(currentMeetingDir, "merged.txt");
    const precisePath = path.join(currentMeetingDir, "precise.txt");
    const realtimePath = path.join(currentMeetingDir, "realtime.txt");

    if (fs.existsSync(mergedPath)) text = fs.readFileSync(mergedPath, "utf-8");
    else if (fs.existsSync(precisePath)) text = fs.readFileSync(precisePath, "utf-8");
    else if (fs.existsSync(realtimePath)) text = fs.readFileSync(realtimePath, "utf-8");
  }

  if (!text || text.trim().length < 10) {
    return res.status(400).json({ error: "요약할 텍스트가 부족합니다" });
  }

  let meta = currentMeta || { mode: "company", topic: "" };
  if (currentMeetingDir) {
    const metaPath = path.join(currentMeetingDir, "meta.json");
    if (fs.existsSync(metaPath)) {
      try { meta = JSON.parse(fs.readFileSync(metaPath, "utf-8")); } catch {}
    }
  }

  broadcast("status", { summarizing: true });
  res.json({ ok: true });

  try {
    const summary = await runGeminiSummary(text, meta);
    broadcast("status", { summarizing: false });
    broadcast("summary", { content: summary });
  } catch (err) {
    console.error(`[Error] 요약 실패: ${err.message}`);
    broadcast("status", { summarizing: false });
    broadcast("recording-error", { message: `요약 실패: ${err.message}` });
  }
});

// ─── API: 과거 회의 목록 ────────────────────────────
app.get("/api/meetings", (req, res) => {
  if (!fs.existsSync(MEETINGS_DIR)) return res.json([]);

  const dirs = fs
    .readdirSync(MEETINGS_DIR)
    .filter((d) => fs.statSync(path.join(MEETINGS_DIR, d)).isDirectory())
    .sort()
    .reverse();

  const meetings = dirs.map((d) => {
    const dir = path.join(MEETINGS_DIR, d);
    const item = {
      id: d,
      hasSummary: fs.existsSync(path.join(dir, "summary.md")),
      hasTranscript:
        fs.existsSync(path.join(dir, "merged.txt")) ||
        fs.existsSync(path.join(dir, "precise.txt")) ||
        fs.existsSync(path.join(dir, "realtime.txt")),
    };
    const metaPath = path.join(dir, "meta.json");
    if (fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
        item.mode = meta.mode;
        item.topic = meta.topic;
        item.participants = people.cleanParticipants(meta.participants);
      } catch {}
    }
    return item;
  });

  res.json(meetings);
});

// ─── API: 회의 상세 조회 ────────────────────────────
app.get("/api/meetings/:id", (req, res) => {
  const dir = path.join(MEETINGS_DIR, req.params.id);
  if (!fs.existsSync(dir)) return res.status(404).json({ error: "회의를 찾을 수 없습니다" });

  const result = { id: req.params.id };

  const metaPath = path.join(dir, "meta.json");
  if (fs.existsSync(metaPath)) {
    try { result.meta = JSON.parse(fs.readFileSync(metaPath, "utf-8")); } catch {}
  }

  // merged > precise > realtime 순서
  if (fs.existsSync(path.join(dir, "merged.txt"))) {
    result.transcript = fs.readFileSync(path.join(dir, "merged.txt"), "utf-8");
    result.transcriptSource = "merged";
  } else if (fs.existsSync(path.join(dir, "precise.txt"))) {
    result.transcript = fs.readFileSync(path.join(dir, "precise.txt"), "utf-8");
    result.transcriptSource = "precise";
  } else if (fs.existsSync(path.join(dir, "realtime.txt"))) {
    result.transcript = fs.readFileSync(path.join(dir, "realtime.txt"), "utf-8");
    result.transcriptSource = "realtime";
  }

  if (fs.existsSync(path.join(dir, "summary.md"))) {
    result.summary = fs.readFileSync(path.join(dir, "summary.md"), "utf-8");
  }

  // 과거 회의 열람 시 현재 디렉토리 업데이트 (요약 버튼용)
  // 조회가 활성 녹음 세션의 경로를 바꾸면 안 된다.
  // 녹음 중 과거 회의를 열면 realtime·capture report·full.wav 가
  // 엉뚱한 폴더에 기록된다. 조회 대상과 활성 세션을 분리한다.

  res.json(result);
});

// ─── API: 사람 명부 ─────────────────────────────────
// 요청마다 people.json 을 다시 읽는다 — 파일을 고친 뒤 서버를 재시작할 필요가 없다.
// 참석 횟수는 회의 폴더의 meta.json 에서 그때그때 센다 (추천 순서용, 따로 저장하지 않는다).
app.get("/api/people", (req, res) => {
  let list;
  try {
    list = people.loadPeople();
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
  const { counts, lastParticipants } = people.participationStats(MEETINGS_DIR);
  res.json({
    people: list.map((p) => {
      const c = counts.get(p.name.toLowerCase());
      return { ...p, count: c ? c.count : 0, lastMeeting: c ? c.last : null };
    }),
    lastParticipants,
  });
});

// 명부에 없는 이름을 자동완성에서 "새로 등록"할 때. 이미 있으면 그 사람을 돌려준다.
app.post("/api/people", (req, res) => {
  const name = req.body && req.body.name;
  if (!name || !String(name).trim()) return res.status(400).json({ error: "이름이 비어 있습니다" });
  try {
    const r = people.addPerson({ name });
    if (r.created) console.log(`[System] 명부에 추가: ${r.person.name}`);
    res.status(r.created ? 201 : 200).json(r);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── API: 회의 참석자 수정 ──────────────────────────
// 녹음 중에도(늦게 들어온 사람), 끝난 뒤에도(깜빡한 경우) 고칠 수 있다.
// 이미 만든 summary.md 는 다시 만들지 않는다 — node summarize.js <폴더> --force.
const MEETING_ID = /^[0-9A-Za-z_-]+$/;
function meetingDirFor(id) {
  if (!MEETING_ID.test(id || "")) return null;   // ".." 같은 경로 이탈을 막는다
  const dir = path.join(MEETINGS_DIR, id);
  try { return fs.statSync(dir).isDirectory() ? dir : null; } catch { return null; }
}

// 정밀 STT 프롬프트는 stop 에서 캡처된다. 그 전까지만 참석자 이름을 프롬프트에 반영한다.
const PROMPT_EDITABLE = new Set([S.PREPARING, S.RECORDING, S.PAUSING, S.PAUSED]);

app.put("/api/meetings/:id/participants", (req, res) => {
  const dir = meetingDirFor(req.params.id);
  if (!dir) return res.status(404).json({ error: "회의를 찾을 수 없습니다" });
  if (!Array.isArray(req.body && req.body.participants)) {
    return res.status(400).json({ error: "participants 배열이 필요합니다" });
  }
  const participants = people.cleanParticipants(req.body.participants);

  const metaPath = path.join(dir, "meta.json");
  let meta = {};
  if (fs.existsSync(metaPath)) {
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
    } catch (err) {
      return res.status(500).json({ error: `meta.json 을 읽을 수 없습니다: ${err.message}` });
    }
  }
  meta.participants = participants;

  const isActive = currentMeetingDir && path.resolve(currentMeetingDir) === path.resolve(dir);
  if (isActive && currentMeta) {
    currentMeta.participants = participants;
    if (PROMPT_EDITABLE.has(sessionState)) {
      currentPrompt = buildWhisperPrompt(currentMeta.mode, currentMeta.topic, participants);
      currentMeta.prompt = currentPrompt;
      meta.prompt = currentPrompt;
    }
  }

  // 회의록 자동 생성이 같은 파일을 읽을 수 있다. 반쯤 쓴 파일을 보이지 않게 rename 한다.
  const tmp = `${metaPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 2), "utf-8");
  fs.renameSync(tmp, metaPath);
  res.json({ ok: true, participants, hasSummary: fs.existsSync(path.join(dir, "summary.md")) });
});

// ─── API: 요약 파일 다운로드 ────────────────────────
app.get("/api/meetings/:id/download", (req, res) => {
  const dir = path.join(MEETINGS_DIR, req.params.id);
  const summaryPath = path.join(dir, "summary.md");
  if (!fs.existsSync(summaryPath)) {
    return res.status(404).json({ error: "요약 파일이 없습니다" });
  }
  const dateStr = req.params.id.replace(/(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})/, "$1-$2-$3_$4시$5분");
  res.download(summaryPath, `회의록_${dateStr}.md`);
});

// ─── 서버 시작 ──────────────────────────────────────
server.listen(PORT, () => {
  console.log("");
  console.log("  ╔══════════════════════════════════════════╗");
  console.log("  ║   📝 Meeting Minutes AI  (Dual STT)     ║");
  console.log(`  ║   http://localhost:${PORT}                 ║`);
  console.log("  ╠══════════════════════════════════════════╣");
  console.log(`  ║  whisper-cli:    ${fs.existsSync(WHISPER_CLI) ? "✅ found" : "❌ not found"}              ║`);
  console.log(`  ║  whisper-stream: ${fs.existsSync(WHISPER_STREAM) ? "✅ found" : "❌ not found"}              ║`);
  console.log(`  ║  Model(정밀):    ${fs.existsSync(CLI_MODEL) ? "✅ found" : "❌ not found"}              ║`);
  console.log(`  ║  Model(실시간):  ${fs.existsSync(STREAM_MODEL) ? "✅ found" : "❌ not found"}              ║`);
  console.log("  ╚══════════════════════════════════════════╝");
  console.log("");
  console.log("  파이프라인: 실시간STT → 정밀STT → (로컬 병합 미구현: 정밀 결과 사용)");

  // 서버가 뜨는 시점에 실행 비트를 확인하고, 없으면 지금 복구한다.
  // 녹음을 시작하기 전에 알아야 의미가 있다 (/api/start 도 다시 확인한다).
  for (const bin of [WHISPER_CLI, WHISPER_STREAM]) {
    const r = ensureExecutable(bin);
    if (!r.ok) console.log(`  ⚠️  ${r.error}`);
  }
  console.log("");
});
