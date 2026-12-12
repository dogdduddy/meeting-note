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
const { PcmRecorder } = require("./lib/recorder");
const { createAccess, canSee } = require("./lib/access");
const cohere = require("./lib/cohere");

// ─── 설정 ───────────────────────────────────────────
const PORT = Number(process.env.PORT) || 3456;
// 기본은 이 맥에서만 받는다. 바깥 접속은 cloudflared(같은 맥)가 대신 받아 넘긴다.
// LAN 에 직접 열려면 HOST=0.0.0.0 — 그때는 Cloudflare Access 설정이 없으면 누구나 guest 로 들어온다.
const HOST = process.env.HOST || "127.0.0.1";

// 접속자 식별 (lib/access.js). OWNER_EMAIL 로 로그인한 사람만 개인 모드를 쓰고 본다.
const access = createAccess({
  ownerEmail: process.env.OWNER_EMAIL,
  teamDomain: process.env.CF_ACCESS_TEAM_DOMAIN,
  aud: process.env.CF_ACCESS_AUD,
  certsUrl: process.env.CF_ACCESS_CERTS_URL,
});
// Origin 이 Host 와 다른 요청을 막는다 (다른 사이트가 브라우저를 시켜 녹음을 조작하는 것 방지).
// 프록시가 Host 를 바꾸는 구성이면 허용할 Origin 을 쉼표로 적는다.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);

// 녹음 기기(브라우저) 연결이 끊긴 뒤 자동 일시정지까지 기다리는 시간
const SOURCE_GRACE_MS = Number(process.env.SOURCE_GRACE_MS) || 90 * 1000;
// 일시정지·실패 상태에서 녹음 기기가 돌아오지 않으면 자동 종료 (서버는 한 번에 한 회의만 녹음한다)
const ABANDON_MS = Number(process.env.ABANDON_MS) || 30 * 60 * 1000;
// pause/stop 때 브라우저가 이미 보낸 조각이 다 도착하기를 기다리는 최대 시간
const FLUSH_TIMEOUT_MS = Number(process.env.FLUSH_TIMEOUT_MS) || 15 * 1000;
// 녹음 기기는 붙어 있는데 오디오가 이만큼 안 들어오면 경고한다
const STALL_WARN_MS = 5000;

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

// ─── 음성인식 엔진 ──────────────────────────────────
// 모델마다 실시간 자막과 정밀 전사를 어떻게 하는지 적는다.
//   missing()          정밀 전사를 할 수 없는 이유 (할 수 있으면 null)
//   realtimeMissing()  실시간 자막을 할 수 없는 이유
//   cpuRetry           자막이 준비 전에 죽으면 CPU 로 한 번 더 띄워 볼 것인가
//   usesPrompt         정밀 전사에서 주제·참석자 이름을 인식 힌트로 쓰는가
//   isNoise(text)      자막 화면에서 뺄 줄인가
const STT = {
  whisper: {
    label: "Whisper",
    usesPrompt: true,
    cpuRetry: true,
    missing() {
      const exec = ensureExecutable(WHISPER_CLI);
      if (!exec.ok) return exec.error;
      return fs.existsSync(CLI_MODEL) ? null : `정밀 STT 모델을 찾을 수 없습니다: ${CLI_MODEL}`;
    },
    realtimeMissing() {
      const exec = ensureExecutable(WHISPER_STREAM);
      if (!exec.ok) return exec.error;
      return fs.existsSync(STREAM_MODEL) ? null : `실시간 STT 모델이 없습니다: ${STREAM_MODEL}`;
    },
    realtimeCommand: (forceCpu) => [WHISPER_STREAM, [
      "-m", STREAM_MODEL, "-l", "ko",
      "--step", "3000", "--length", "8000", "-vth", "0.6", "--keep", "200",
      "--json", "--pcm-stdin",
      ...(forceCpu ? ["-ng"] : []),
    ]],
    // 사용 모드와 파라미터를 기록한다 (PLAN.md 결정 20)
    streamMeta: { mode: "sliding", step_ms: 3000, length_ms: 8000, keep_ms: 200, vad_thold: 0.6 },
    isNoise: isHallucination,
    transcribe: async (wavPath, { prompt }) => (await runWhisperCli(wavPath, prompt)).lines,
  },
  nano: {
    label: "Transcribe 2.0 Nano",
    usesPrompt: false,   // 모델이 자유 프롬프트를 받지 않는다
    cpuRetry: false,
    missing: () => cohere.missingReason(),
    realtimeMissing: () => cohere.missingReason(),
    realtimeCommand: () => [cohere.PYTHON, cohere.streamArgs()],
    streamMeta: { mode: "utterance", max_ms: 10000, pause_ms: 600 },
    // isHallucination 은 whisper 가 무음에서 지어내는 문구용이다. 이 모델에 쓰면
    // "네.", "감사합니다." 처럼 실제로 한 말까지 지운다. 글자가 없는 줄만 뺀다.
    isNoise: (text) => !/[\p{L}\p{N}]/u.test(text),
    transcribe: async (wavPath, { onProgress }) => {
      const segments = await cohere.transcribeFile(wavPath, {
        onSpawn: (proc) => {
          preciseProc = proc;
          proc.once("exit", () => { if (preciseProc === proc) preciseProc = null; });
        },
        onProgress: ({ done, total }) => onProgress(Math.round((done / total) * 100)),
      });
      return segments
        .map((seg) => ({ time: kstISO(), text: seg.text.trim() }))
        .filter((l) => !STT.nano.isNoise(l.text));
    },
  },
};

// 화면에서 고르는 구성. 회의를 시작할 때 하나를 고르고 meta.json 의 engine 에 id 를 남긴다.
// 자막은 Nano 가, 정밀 전사는 whisper 가 나아서 둘을 나눠 쓰는 구성이 기본이다.
const ENGINES = {
  "nano-whisper": { label: "Nano 자막 + Whisper 전사", realtime: STT.nano, precise: STT.whisper },
  whisper: { label: "Whisper", realtime: STT.whisper, precise: STT.whisper },
  "cohere-nano": { label: "Transcribe 2.0 Nano", realtime: STT.nano, precise: STT.nano },
};

// 이 구성으로 시작할 수 없는 이유. 자막은 없어도 녹음은 되지만, 자막 모델을 따로 고른 구성은
// 그 모델이 없으면 고르는 뜻이 없다.
const engineMissing = (e) => e.precise.missing() || (e.realtime !== e.precise ? e.realtime.realtimeMissing() : null);
// Nano 를 설치하지 않은 맥에서는 whisper 만으로 녹음한다
const defaultEngine = () => (engineMissing(ENGINES["nano-whisper"]) ? "whisper" : "nano-whisper");
// engine 이 없는 meta.json 은 고르는 기능이 생기기 전, whisper 로만 전사하던 때의 회의다
const engineOf = (meta) => ENGINES[meta && meta.engine] || ENGINES.whisper;

// ─── 상태 ───────────────────────────────────────────
let realtimeProc = null;   // 실시간 자막 자식 (whisper-stream 또는 cohere_stt.py stream)
let preciseProc = null;    // 정밀 전사 자식 (whisper-cli 또는 cohere_stt.py file)
const claudeSummaryProcs = new Set();
const summarizingDirs = new Set();   // 회의록 작성 중인 회의 (연달아 끝낸 회의·다시 만들기가 겹칠 수 있다)
const activeFfmpeg = new Set();   // 변환·concat 자식도 종료 시 정리한다
let isRecording = false;
let isPaused = false;
let currentMeetingDir = null;
let currentPrompt = "";
let currentMeta = null;
let realtimeLines = [];   // 실시간 STT 결과
let transcriptLines = []; // 정밀 전사 결과 (기존 호환)
let fileSizeInterval = null;
let recordingWavPath = "";

// ── 단일 캡처 세션 상태 (PLAN.md Phase 3) ──
// part 번호는 WAV 파일 개수로 세지 않는다. 무효 part 가 WAV 로 변환되지 않으면
// 다음 재개에서 같은 번호를 재사용해 .f32 를 덮어쓰게 된다.
let nextPartIndex = 0;
let parts = [];          // { index, recorder, attempts, pcmPath, wavPath, status, stats, sampleOffset, nextSeq, … }
let currentPart = null;
let sessionWorkDir = null;

// ── 원격 녹음: 누가 시작했고 어느 브라우저가 오디오를 보내는가 ──
// clientId 는 브라우저(localStorage)마다 하나다. 탭을 새로 열어도 같은 브라우저면 같은 녹음 기기다.
let sessionOwner = null;     // { role, email, clientId } — 녹음을 시작한 사람
let sourceClientId = null;   // 오디오를 보내는 브라우저
let sourceWs = null;         // 그 브라우저의 지금 소켓 (끊기면 null)
let sourceLostTimer = null;
let abandonTimer = null;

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

// 다른 사이트의 페이지가 브라우저를 시켜 이 서버를 조작하지 못하게 한다.
// Origin 이 없으면(curl·맥 앱) 통과 — 브라우저는 교차 출처 요청에 항상 Origin 을 붙인다.
function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

const wss = new WebSocketServer({
  server,
  maxPayload: 1024 * 1024,
  verifyClient: (info, cb) => {
    if (!originAllowed(info.req)) { cb(false, 403, "Forbidden origin"); return; }
    access.identify(info.req).then(
      (identity) => {
        if (!identity) { cb(false, 401, "Unauthorized"); return; }
        info.req.identity = identity;
        cb(true);
      },
      () => cb(false, 500, "identify failed"),
    );
  },
});

fs.mkdirSync(WORK_ROOT, { recursive: true });

// 서버가 죽을 때 자식을 남기지 않는다. Node 부모를 죽인다고 자식이 함께 죽지는 않는다.
let shuttingDown = false;
async function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[System] ${sig} — 자식 프로세스 정리`);
  try {
    // 받은 오디오는 이미 파일에 있다. 닫아서 디스크에 확정한다.
    if (currentPart && currentPart.recorder) currentPart.recorder.close();
    if (currentPart && currentPart.activeAttempt) {
      await stopRealtime(currentPart.activeAttempt);
    } else if (realtimeProc) {
      realtimeProc.kill("SIGTERM");
    }
  } catch (err) {
    console.error(`[System] 정리 중 오류: ${err.message}`);
  }
  // 정밀 전사와 ffmpeg 도 실제로 죽을 때까지 기다린다.
  // SIGTERM 을 보내고 바로 exit 하면 제품 프로세스가 고아가 될 수 있다.
  const kids = [preciseProc, ...claudeSummaryProcs, ...activeFfmpeg].filter(Boolean);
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

// 모든 요청에 접속자를 붙인다. 식별할 수 없으면 페이지도 API 도 주지 않는다.
app.use(async (req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD" && !originAllowed(req)) {
    return res.status(403).json({ error: "다른 사이트에서 온 요청은 받지 않습니다" });
  }
  try {
    req.identity = await access.identify(req);
  } catch (err) {
    console.error(`[Access] 식별 실패: ${err.message}`);
    req.identity = null;
  }
  if (!req.identity) {
    if (req.path.startsWith("/api/")) {
      return res.status(401).json({ error: "접속 권한이 없습니다 (Cloudflare Access 로그인이 필요합니다)" });
    }
    return res.status(401).send("접속 권한이 없습니다");
  }
  next();
});
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

function sendTo(ws, msg) {
  if (ws.readyState === 1) ws.send(msg);
}

// 회의의 meta 로 볼 수 있는 사람을 정한다. 활성 세션은 메모리의 meta 를 쓴다.
function metaForDir(meetingDir) {
  if (!meetingDir) return null;
  if (currentMeta && currentMeetingDir && path.resolve(meetingDir) === path.resolve(currentMeetingDir)) {
    return currentMeta;
  }
  try {
    return JSON.parse(fs.readFileSync(path.join(meetingDir, "meta.json"), "utf-8"));
  } catch {
    return null;
  }
}

// 그 회의를 볼 수 있는 접속자에게만 보낸다 (개인 모드 회의의 자막·회의록은 owner 에게만).
// 기본은 지금 녹음 중인 회의다. 후처리·회의록처럼 회의가 정해진 메시지는 폴더를 넘긴다.
function broadcast(type, data, meetingDir = currentMeetingDir) {
  const meta = metaForDir(meetingDir);
  const msg = JSON.stringify({ type, ...data });
  wss.clients.forEach((client) => {
    if (canSee(client.identity, meta)) sendTo(client, msg);
  });
}

// ─── 세션 상태 기계 (PLAN.md Phase 3) ───────────────
//
//   idle → preparing → recording → pausing → paused
//                            └───→ stopping → idle
//   paused → preparing → recording
//   모든 단계 → failed
//
// 상태 없이 isRecording 만 보면 시작 버튼을 두 번 눌렀을 때 세션이 두 개 만들어진다.
// 상태 전이는 **비동기 작업을 시작하기 전에** 한다.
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

// 녹음을 멈추거나 이어갈 수 있는 사람: owner, 오디오를 보내는 브라우저, 시작한 사람(같은 이메일)
function canControl(identity, clientId) {
  if (!identity || sessionState === S.IDLE) return false;
  if (identity.role === "owner") return true;
  if (clientId && clientId === sourceClientId) return true;
  return !!(sessionOwner && sessionOwner.email && identity.email === sessionOwner.email);
}

// 접속자마다 다른 부분 (권한·녹음 기기 여부)
function sessionViewFor(identity, clientId) {
  const visible = sessionState !== S.IDLE && canSee(identity, currentMeta);
  return {
    canControl: canControl(identity, clientId),
    isSource: !!clientId && clientId === sourceClientId,
    sourceConnected: !!sourceWs,
    // 다른 사람의 개인 모드 회의면 "누군가 녹음 중" 이라는 사실만 알린다
    sessionVisible: visible,
    engine: visible && currentMeta ? currentMeta.engine : null,
    meetingId: visible && currentMeetingDir ? path.basename(currentMeetingDir) : null,
    part: currentPart ? currentPart.index : null,
  };
}

function broadcastStatus(extra = {}) {
  const snap = stateSnapshot();
  wss.clients.forEach((client) => {
    sendTo(client, JSON.stringify({
      type: "status", ...snap, ...extra, ...sessionViewFor(client.identity, client.clientId),
    }));
  });
}

function setState(next, extra = {}) {
  sessionState = next;
  const snap = stateSnapshot();
  isRecording = snap.isRecording;
  isPaused = snap.isPaused;
  broadcastStatus(extra);
}

function reject409(res, allowed) {
  return res.status(409).json({
    error: `현재 상태(${sessionState})에서는 처리할 수 없습니다. 허용 상태: ${allowed.join(", ")}`,
    state: sessionState,
  });
}

function cleanClientId(v) {
  return typeof v === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(v) ? v : null;
}

function findSocket(clientId) {
  if (!clientId) return null;
  let found = null;
  wss.clients.forEach((c) => { if (c.clientId === clientId && c.readyState === 1) found = c; });
  return found;
}

// ─── 실시간 자막 ────────────────────────────────────
//
// 녹음기는 서버(PcmRecorder)다. 자막 프로세스(whisper-stream --pcm-stdin 또는 cohere_stt.py stream)는
// 같은 샘플을 stdin 으로 받아 자막만 만든다. 두 엔진의 출력 규약은 같다 (lib/ndjson.js).
// 그래서 여기서 무엇이 실패해도 녹음은 계속된다 — 경고만 띄우고, 회의 전체는 정밀 STT 가 다시 훑는다.
let sttAttemptSeq = 0;
// stdin 에 쌓인 양이 이만큼이면 자막이 녹음을 따라가지 못하는 것이다. 자막만 내린다.
const REALTIME_BACKLOG_BYTES = 16 * 1024 * 1024;
// stdin 을 닫은 뒤 스스로 끝나기를 기다리는 시간 (그 뒤 SIGTERM, 3초 뒤 SIGKILL)
const REALTIME_EOF_GRACE_MS = Number(process.env.REALTIME_EOF_GRACE_MS) || 3000;

function startRealtime(part, opts = {}) {
  const forceCpu = !!opts.forceCpu;
  const stt = part.stt;
  const attempt = {
    attemptId: ++sttAttemptSeq, forceCpu,
    // 자막 프로세스의 샘플 위치는 **자기 stdin 기준**이다. 이 attempt 가 받은 첫 샘플이
    // part 안에서 몇 번째인지 기억해 observation 의 절대 위치를 맞춘다 (CPU 재시도는 중간부터 받는다).
    inputOffset: part.recorder ? part.recorder.written : 0,
    proc: null, parser: null, ready: false, spawnError: null, result: null,
    stopRequested: false, pendingErrors: [], spawnedAt: Date.now(), timers: [],
  };
  part.attempts.push(attempt);
  part.activeAttempt = attempt;
  if (!part.attemptId) part.attemptId = attempt.attemptId;

  const missing = stt.realtimeMissing();
  if (missing) {
    attempt.spawnError = new Error(missing);
    onRealtimeExit(part, attempt, null, null);
    return attempt;
  }

  const [bin, args] = stt.realtimeCommand(forceCpu);
  console.log(`[System] 실시간 자막 시작: ${stt.label} (part ${part.index}, attempt ${attempt.attemptId}${forceCpu ? ", CPU" : ""}, 입력 offset ${attempt.inputOffset})`);

  attempt.parser = createStreamParser({
    onReady: () => {
      if (attempt.ready) return;
      attempt.ready = true;
      const elapsed = Date.now() - attempt.spawnedAt;
      console.log(`[System] 실시간 자막 준비 ${elapsed}ms (attempt ${attempt.attemptId})`);
      broadcast("stt-ready", { elapsedMs: elapsed, cpu: forceCpu, attemptId: attempt.attemptId }, part.meetingDir);
    },
    onWindow: (w) => recordObservation(part, attempt, w),
    onParseError: (e) => console.error(`[System] 실시간 자막 stdout 파싱 실패 (${e.reason}): ${e.line}`),
  });

  let proc;
  try {
    proc = spawn(bin, args, { cwd: __dirname, stdio: ["pipe", "pipe", "pipe"] });
  } catch (err) {
    attempt.spawnError = err;
    onRealtimeExit(part, attempt, null, null);
    return attempt;
  }
  attempt.proc = proc;
  realtimeProc = proc;
  proc.stdin.on("error", () => {});   // 자식이 먼저 죽으면 EPIPE — close 에서 처리한다

  attempt.timers.push(setTimeout(() => {
    if (!attempt.ready && !attempt.result) {
      broadcast("recording-error", {
        message: `실시간 자막 준비가 ${READY_SLA_MS / 1000}초를 넘겼습니다 (모델 로딩 중) — 녹음은 진행 중입니다`,
        severity: "warn", attemptId: attempt.attemptId,
      }, part.meetingDir);
    }
  }, READY_SLA_MS));
  attempt.timers.push(setTimeout(() => {
    if (!attempt.ready && !attempt.result) {
      console.error(`[System] 실시간 자막 readiness 타임아웃 — SIGKILL (attempt ${attempt.attemptId})`);
      proc.kill("SIGKILL");
    }
  }, READY_HARD_TIMEOUT_MS));

  proc.stdout.on("data", (c) => attempt.parser.push(c));
  proc.stderr.on("data", (chunk) => {
    const msg = chunk.toString().trim();
    if (!msg) return;
    console.log(`[${stt.label} 자막] ${msg}`);
    if (/\berror\b:/i.test(msg) || /failed to/i.test(msg)) {
      const line = msg.split("\n")[0];
      if (attempt.ready) {
        broadcast("recording-error", { message: `실시간 자막: ${line}`, severity: "warn", attemptId: attempt.attemptId }, part.meetingDir);
      } else {
        attempt.pendingErrors.push(line);
      }
    }
  });
  // spawn 실패는 error 뒤에 close 가 올 수 있다. 종료 처리는 onRealtimeExit 한 곳에서 **한 번만** 한다.
  proc.on("error", (err) => {
    attempt.spawnError = attempt.spawnError || err;
    onRealtimeExit(part, attempt, null, null);
  });
  proc.on("close", (code, signal) => onRealtimeExit(part, attempt, code, signal));
  return attempt;
}

function onRealtimeExit(part, attempt, code, signal) {
  if (attempt.result) return;
  attempt.timers.forEach(clearTimeout);
  if (attempt.parser) attempt.parser.end();
  attempt.result = {
    exitCode: code, signal, forcedKill: !!attempt.forcedKill,
    parseErrors: attempt.parser ? attempt.parser.parseErrors : [],
  };
  if (attempt.proc && realtimeProc === attempt.proc) realtimeProc = null;
  console.log(`[System] 실시간 자막 종료 (attempt ${attempt.attemptId}, code ${code}, signal ${signal}, ready=${attempt.ready})`);
  if (attempt.closeResolve) attempt.closeResolve(attempt.result);

  // 우리가 내린 것이거나, 이미 끝난 part 면 할 일이 없다
  if (attempt.stopRequested || part.activeAttempt !== attempt || part.status !== "recording") return;

  // 준비 전에 죽었으면 Metal 초기화 문제일 수 있다 — CPU 로 한 번 더 (실행 자체가 안 된 경우는 제외)
  if (part.stt.cpuRetry && !attempt.ready && !attempt.forceCpu && !attempt.spawnError) {
    console.log(`[System] attempt ${attempt.attemptId} 준비 전 종료 — CPU 재시도`);
    broadcast("recording-error", {
      message: "실시간 자막이 준비 전에 종료돼 CPU 모드로 재시도합니다 — 녹음은 진행 중입니다",
      severity: "warn", attemptId: attempt.attemptId,
    }, part.meetingDir);
    startRealtime(part, { forceCpu: true });
    return;
  }

  const detail = attempt.pendingErrors.length ? ` / ${attempt.pendingErrors[0]}` : "";
  const why = attempt.spawnError
    ? `실행 실패: ${attempt.spawnError.message}`
    : attempt.ready
      ? `예기치 않게 종료됐습니다 (code ${code}, signal ${signal})`
      : `준비 전에 종료됐습니다 (code ${code}${detail})`;
  realtimeUnavailable(part, why);
}

function realtimeUnavailable(part, why) {
  part.activeAttempt = null;
  part.realtimeLost = part.realtimeLost || [];
  part.realtimeLost.push(why);
  console.error(`[System] part ${part.index} 실시간 자막 중단: ${why}`);
  broadcast("recording-error", {
    message: `실시간 자막을 쓸 수 없습니다 — ${why}. 녹음은 계속되고, 종료 후 정밀 STT 로 전사합니다.`,
    severity: "warn",
  }, part.meetingDir);
}

// 받은 샘플을 자막 프로세스에도 넘긴다 (녹음 파일에 쓴 뒤에)
function feedRealtime(part, pcm) {
  const a = part.activeAttempt;
  if (!a || !a.proc || a.result || a.stopRequested || !a.proc.stdin.writable) return;
  if (a.proc.stdin.writableLength > REALTIME_BACKLOG_BYTES) {
    // 버리면 자막 프로세스의 샘플 위치가 녹음과 어긋난다. 차라리 자막을 내린다.
    a.stopRequested = true;
    try { a.proc.kill("SIGKILL"); } catch (_) {}
    realtimeUnavailable(part, "자막 처리가 녹음 속도를 따라가지 못합니다");
    return;
  }
  a.proc.stdin.write(pcm);
}

// stdin 을 닫으면 자막 프로세스가 EOF 를 보고 스스로 끝난다.
// SIGTERM 부터 보내면 stdin reader 스레드가 fread 에 묶여 종료가 늦어진다.
function stopRealtime(attempt) {
  return new Promise((resolve) => {
    if (!attempt || !attempt.proc || attempt.result) {
      resolve(attempt ? attempt.result : null);
      return;
    }
    attempt.stopRequested = true;
    const t1 = setTimeout(() => {
      if (!attempt.result) { try { attempt.proc.kill("SIGTERM"); } catch (_) {} }
    }, REALTIME_EOF_GRACE_MS);
    const t2 = setTimeout(() => {
      if (!attempt.result) {
        attempt.forcedKill = true;
        console.error(`[System] attempt ${attempt.attemptId} 가 종료되지 않음 — SIGKILL`);
        try { attempt.proc.kill("SIGKILL"); } catch (_) {}
      }
    }, REALTIME_EOF_GRACE_MS + 3000);
    attempt.closeResolve = (r) => { clearTimeout(t1); clearTimeout(t2); resolve(r); };
    try { attempt.proc.stdin.end(); } catch (_) {}
  });
}

// ─── raw observation 기록 (PLAN.md §3-1) ────────────
// window 를 **원본 그대로** 보존하고 절대 샘플 위치를 함께 적는다.
// 절대 위치 = part.sampleOffset + attempt.inputOffset + attempt 내부 상대 위치.
function recordObservation(part, attempt, w) {
  const off = part.sampleOffset + attempt.inputOffset;
  const obs = {
    type: "observation",
    part: part.index,
    attempt: attempt.attemptId,
    part_sample_offset: part.sampleOffset,
    attempt_input_offset: attempt.inputOffset,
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
    // 이미 끝난 세션의 늦은 window 가 다음 회의의 자막에 섞이지 않게 한다
    if (part.meetingDir !== currentMeetingDir) continue;
    realtimeLines.push(entry);
    if (!part.stt.isNoise(text)) broadcast("transcript", { line: entry }, part.meetingDir);
  }
}

// ─── 브라우저 오디오 수신 ───────────────────────────
//
// 바이너리 WebSocket 프레임: [u32 part][u32 seq][f32le 16kHz mono 샘플…] (little-endian)
// 브라우저는 서버가 ack 한 조각만 버린다. 연결이 끊겼다 붙으면 capture-resume 이 알려준
// nextSeq 부터 다시 보낸다 → 끊김 없이 이어지고, 중복 조각은 여기서 무시한다.
const AUDIO_HEADER_BYTES = 8;
const MAX_CHUNK_SAMPLES = 16000 * 2;

function handleAudioFrame(ws, data) {
  if (!Buffer.isBuffer(data)) data = Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)]);
  // 녹음 기기로 지정된 소켓만 받는다 (같은 브라우저의 다른 탭 등은 무시)
  if (ws !== sourceWs) return;
  const bytes = data.length - AUDIO_HEADER_BYTES;
  if (bytes <= 0 || bytes % 4 !== 0 || bytes / 4 > MAX_CHUNK_SAMPLES) {
    console.error(`[System] 잘못된 오디오 프레임 (${data.length} bytes) — 무시`);
    return;
  }
  const partIndex = data.readUInt32LE(0);
  const seq = data.readUInt32LE(4);

  const part = currentPart;
  // 이미 닫힌 part 로 늦게 온 조각. pause/stop 은 flush 를 기다리므로 정상 흐름에서는 없다.
  if (!part || part.index !== partIndex || part.status !== "recording") {
    const p = parts.find((x) => x.index === partIndex);
    if (p) p.lateChunks = (p.lateChunks || 0) + 1;
    return;
  }

  if (seq < part.nextSeq) {   // 재연결 후 다시 보낸 조각
    sendAck(ws, part);
    return;
  }
  if (seq > part.nextSeq) {
    // 브라우저 버퍼가 넘쳐 버린 조각이 있다. 되돌릴 수 없으니 기록하고 이어간다.
    part.gaps.push({ fromSeq: part.nextSeq, toSeq: seq - 1, atSample: part.recorder.written });
    console.error(`[System] part ${part.index} 오디오 조각 누락 seq ${part.nextSeq}~${seq - 1}`);
    broadcast("recording-error", {
      message: `녹음 기기에서 오디오 일부(${seq - part.nextSeq}조각)가 도착하지 않았습니다`,
      severity: "warn",
    }, part.meetingDir);
  }

  const pcm = data.subarray(AUDIO_HEADER_BYTES);
  const r = part.recorder.write(pcm);
  if (!r.ok) {
    onCaptureLost(part, `녹음 파일 기록 실패: ${r.error}`);
    return;
  }
  part.nextSeq = seq + 1;
  feedRealtime(part, pcm);
  sendAck(ws, part);
  resolveFlushWaiters(part);
}

function sendAck(ws, part) {
  sendTo(ws, JSON.stringify({ type: "audio-ack", part: part.index, seq: part.nextSeq - 1 }));
}

// 브라우저가 "여기까지 보냈다" 고 한 seq 가 도착할 때까지 기다린다
function waitForSeq(part, seq, timeoutMs) {
  return new Promise((resolve) => {
    if (part.nextSeq > seq) { resolve(true); return; }
    const w = { seq, resolve };
    w.timer = setTimeout(() => {
      part.flushWaiters = part.flushWaiters.filter((x) => x !== w);
      resolve(false);
    }, timeoutMs);
    part.flushWaiters.push(w);
  });
}

function resolveFlushWaiters(part) {
  if (!part.flushWaiters.length) return;
  part.flushWaiters = part.flushWaiters.filter((w) => {
    if (part.nextSeq > w.seq) { clearTimeout(w.timer); w.resolve(true); return false; }
    return true;
  });
}

// ─── 녹음 기기 연결 관리 ────────────────────────────
function clearSourceTimers() {
  if (sourceLostTimer) { clearTimeout(sourceLostTimer); sourceLostTimer = null; }
  if (abandonTimer) { clearTimeout(abandonTimer); abandonTimer = null; }
}

function releaseSource() {
  clearSourceTimers();
  sourceClientId = null;
  sourceWs = null;
}

function attachSource(ws) {
  const wasLost = !sourceWs;
  sourceWs = ws;
  clearSourceTimers();
  // 어디서부터 다시 보내면 되는지 알려준다
  sendTo(ws, JSON.stringify({
    type: "capture-resume",
    state: sessionState,
    part: currentPart && currentPart.status === "recording" ? currentPart.index : null,
    nextSeq: currentPart ? currentPart.nextSeq : 0,
  }));
  if (wasLost && [S.RECORDING, S.PAUSED].includes(sessionState)) {
    console.log("[System] 녹음 기기 다시 연결됨");
    broadcast("source", { state: "connected" });
  }
  broadcastStatus();
}

function onSocketClose(ws) {
  if (ws !== sourceWs) return;
  sourceWs = null;
  if (sessionState === S.RECORDING) {
    console.error(`[System] 녹음 기기 연결 끊김 — ${SOURCE_GRACE_MS / 1000}초 안에 돌아오지 않으면 일시정지`);
    broadcast("source", { state: "lost", graceMs: SOURCE_GRACE_MS });
    sourceLostTimer = setTimeout(() => {
      sourceLostTimer = null;
      if (sessionState === S.RECORDING && !sourceWs) {
        doPause({ reason: "녹음 기기 연결이 끊겨 일시정지했습니다. 녹음한 기기에서 다시 열면 이어서 녹음할 수 있습니다." })
          .catch((err) => console.error(`[System] 자동 일시정지 실패: ${err.message}`));
      }
    }, SOURCE_GRACE_MS);
  } else {
    scheduleAbandon();
  }
  broadcastStatus();
}

// 일시정지·실패 상태로 녹음 기기가 떠나면 서버가 계속 묶인다. 일정 시간 뒤 정리한다.
function scheduleAbandon() {
  if (abandonTimer || sourceWs || ![S.PAUSED, S.FAILED].includes(sessionState)) return;
  abandonTimer = setTimeout(() => {
    abandonTimer = null;
    if (sourceWs || ![S.PAUSED, S.FAILED].includes(sessionState)) return;
    console.error("[System] 녹음 기기가 돌아오지 않아 회의를 자동 종료합니다");
    doStop({
      reason: `녹음 기기가 ${Math.round(ABANDON_MS / 60000)}분 동안 돌아오지 않아 자동 종료했습니다`,
      respond: (status, body) => {
        if (status >= 400) console.error(`[System] 자동 종료 결과 ${status}: ${body && body.error}`);
      },
    }).catch((err) => console.error(`[System] 자동 종료 실패: ${err.message}`));
  }, ABANDON_MS);
}

wss.on("connection", (ws, req) => {
  ws.identity = req.identity;
  ws.clientId = null;
  ws.on("message", (data, isBinary) => {
    if (isBinary) { handleAudioFrame(ws, data); return; }
    let msg;
    try { msg = JSON.parse(String(data)); } catch { return; }
    if (msg && msg.type === "hello") {
      ws.clientId = cleanClientId(msg.clientId);
      if (ws.clientId && ws.clientId === sourceClientId && sessionState !== S.IDLE) {
        attachSource(ws);
      } else {
        sendTo(ws, JSON.stringify({ type: "status", ...stateSnapshot(), ...sessionViewFor(ws.identity, ws.clientId) }));
      }
    }
  });
  ws.on("close", () => onSocketClose(ws));
  ws.on("error", () => {});
});

// readiness 이후 녹음이 끊긴 경우(디스크 기록 실패): 조용히 두지 않고 즉시 실패 상태로 전환한다.
function onCaptureLost(part, message) {
  if (part.status === "recording") {
    part.status = "rejected";
    part.reasons = [message];
    if (part.monitorTimer) clearInterval(part.monitorTimer);
    part.stats = part.recorder.close();
    if (part.activeAttempt) stopRealtime(part.activeAttempt);
  }
  if (currentPart === part) currentPart = null;
  setState(S.FAILED);
  broadcast("recording-error", { message: `${message} — 녹음이 중단됐습니다.`, severity: "error" }, part.meetingDir);
  scheduleAbandon();
}

// 1초마다: 녹음 기기는 붙어 있는데 오디오가 안 들어오면 알린다 (탭 정지·마이크 끊김)
function monitorPart(part) {
  if (part.status !== "recording" || sessionState !== S.RECORDING || !sourceWs) return;
  const last = part.recorder.lastWriteAt || part.startedAt;
  const stalled = Date.now() - last > STALL_WARN_MS;
  if (stalled && !part.stallWarned) {
    part.stallWarned = true;
    part.stalls = (part.stalls || 0) + 1;
    console.error(`[System] part ${part.index} 오디오가 ${STALL_WARN_MS / 1000}초 넘게 들어오지 않음`);
    broadcast("capture-stall", {
      state: "stalled",
      message: "녹음 기기에서 오디오가 들어오지 않습니다. 녹음 중인 브라우저 탭과 마이크를 확인하세요.",
    }, part.meetingDir);
  } else if (!stalled && part.stallWarned) {
    part.stallWarned = false;
    broadcast("capture-stall", { state: "flowing" }, part.meetingDir);
  }
}

// ─── part 단위 캡처 (PLAN.md Phase 3) ───────────────

function beginPart() {
  const index = nextPartIndex++;
  const pad = String(index).padStart(3, "0");
  const part = {
    index,
    meetingDir: currentMeetingDir,
    stt: engineOf(currentMeta).realtime,
    attempts: [],
    activeAttempt: null,
    attemptId: null,
    pcmPath: path.join(sessionWorkDir, `part_${pad}.f32`),
    wavPath: path.join(currentMeetingDir, `part_${pad}.wav`),
    observationPath: path.join(sessionWorkDir, `part_${pad}.observations.jsonl`),
    status: "recording",
    stats: null,
    sampleOffset: nextSampleOffset(),
    reasons: [],
    nextSeq: 0,          // 다음에 받을 오디오 조각 번호
    gaps: [],
    lateChunks: 0,
    flushWaiters: [],
    startedAt: Date.now(),
  };
  // 빈 파일을 먼저 만들어 "window 가 없음" 과 "파일 생성 실패" 를 구분한다
  try {
    fs.writeFileSync(part.observationPath, "", "utf-8");
  } catch (err) {
    part.observationError = err.message;
  }

  part.recorder = new PcmRecorder(part.pcmPath, {
    onSignalMissing: ({ samples }) => {
      console.error(`[System] part ${part.index} 마이크 입력 신호 없음 (연속 ${(samples / 16000).toFixed(1)}초)`);
      broadcast("mic-signal", {
        state: "missing",
        message: "녹음 기기의 마이크 입력이 들어오지 않습니다 (전부 0). 마이크 음소거·입력 장치·권한을 확인하세요.",
      }, part.meetingDir);
    },
    onSignalRestored: ({ samples }) => {
      console.log(`[System] part ${part.index} 마이크 신호 회복 (유실 ${(samples / 16000).toFixed(1)}초)`);
      broadcast("mic-signal", { state: "restored" }, part.meetingDir);
    },
  });

  parts.push(part);
  try {
    part.recorder.open();
  } catch (err) {
    // 실패한 part 를 recording 상태로 남기면 최종 검사에서 빠진다 (P1-3)
    part.status = "rejected";
    part.reasons = [`녹음 파일을 만들 수 없습니다: ${err.message}`];
    throw new Error(part.reasons[0]);
  }
  currentPart = part;
  part.monitorTimer = setInterval(() => monitorPart(part), 1000);
  startRealtime(part);
  return part;
}

async function finishPart(part) {
  if (!part) return part;
  if (part.status !== "recording") return part;   // 이미 rejected 면 다시 변환하지 않는다

  part.status = "finishing";   // 중복 finish 방지 — 이후 도착한 조각은 이 part 에 들어가지 않는다
  if (part.monitorTimer) clearInterval(part.monitorTimer);
  for (const w of part.flushWaiters) { clearTimeout(w.timer); w.resolve(false); }
  part.flushWaiters = [];

  const stats = part.recorder.close();
  part.stats = stats;
  part.signalLoss = part.recorder.signalLoss;
  // 자막 프로세스를 정리한다. 녹음 판정과는 무관하다.
  if (part.activeAttempt) await stopRealtime(part.activeAttempt);

  // 시작하자마자 멈춘 경우 등 — 오디오가 하나도 없다. 실패가 아니라 빈 part 다.
  if (stats.written_samples === 0 && !stats.write_error) {
    part.status = "empty";
    try { fs.unlinkSync(part.pcmPath); } catch (_) {}
    console.log(`[System] part ${part.index} 오디오 없음 — 건너뜀`);
    return part;
  }

  const verdict = evaluatePart({
    stopResult: { exitCode: 0, signal: null, forcedKill: false },
    stats, statsCount: 1, parseErrors: [], pcmPath: part.pcmPath,
  });

  part.warnings = verdict.warnings || [];
  if (part.signalLoss && part.signalLoss.length) {
    const total = part.signalLoss.reduce((a, b) => a + b.samples, 0);
    part.warnings.push(`녹음 중 신호 유실 ${part.signalLoss.length}구간 / 합계 ${(total / 16000).toFixed(1)}초`);
  }
  if (part.gaps.length) {
    part.warnings.push(`도착하지 않은 오디오 조각 ${part.gaps.reduce((a, g) => a + g.toSeq - g.fromSeq + 1, 0)}개`);
  }
  if (part.flushTimeout) {
    part.warnings.push("녹음 기기가 마지막 오디오를 다 보내기 전에 part 를 닫았습니다");
  }
  if (part.stalls) {
    // 탭 새로고침·마이크 끊김 등. 그 동안의 소리는 파일에 없다 (WAV 가 실제 시간보다 짧다).
    part.warnings.push(`녹음 기기에서 오디오가 ${STALL_WARN_MS / 1000}초 넘게 끊긴 구간 ${part.stalls}회 — 그 동안의 소리는 녹음되지 않았습니다`);
  }
  for (const w of part.warnings) {
    console.log(`[System] part ${part.index} 경고: ${w}`);
    broadcast("recording-error", { message: `part ${part.index}: ${w}`, severity: "warn" }, part.meetingDir);
  }

  if (!verdict.accepted) {
    part.status = "rejected";
    part.reasons = verdict.reasons;
    console.error(`[System] part ${part.index} 채택 실패: ${verdict.reasons.join(" / ")}`);
    broadcast("recording-error", {
      message: `part ${part.index} 녹음 무결성 실패 — ${verdict.reasons[0]}`,
      severity: "error",
    }, part.meetingDir);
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
    }, part.meetingDir);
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
    preciseProc = whisper;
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
      if (preciseProc === whisper) preciseProc = null;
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
      if (preciseProc === whisper) preciseProc = null;
      reject(err);
    });
  });
}

// ─── API: 상태 확인 ─────────────────────────────────
app.get("/api/status", (req, res) => {
  const you = req.identity;
  const clientId = cleanClientId(req.query.clientId);
  const owner = you.role === "owner";
  res.json({
    ...stateSnapshot(),
    ...sessionViewFor(you, clientId),
    you: { role: you.role, email: you.email, via: you.via },
    // 경로는 이 맥 주인에게만 보여준다
    currentMeetingDir: owner ? currentMeetingDir : null,
    lineCount: canSee(you, currentMeta) ? realtimeLines.length : 0,
    whisperExists: fs.existsSync(WHISPER_CLI),
    whisperStreamExists: fs.existsSync(WHISPER_STREAM),
    // 존재와 실행 가능은 별개다 — Drive 동기화가 실행 비트만 떨어뜨릴 수 있다.
    whisperExecutable: ensureExecutable(WHISPER_CLI).ok,
    whisperStreamExecutable: ensureExecutable(WHISPER_STREAM).ok,
    modelExists: fs.existsSync(CLI_MODEL),
    streamModelExists: fs.existsSync(STREAM_MODEL),
    engines: Object.entries(ENGINES).map(([id, e]) => {
      const missing = engineMissing(e);
      return {
        id, label: e.label, usesPrompt: e.precise.usesPrompt, available: !missing,
        // 이유에는 이 맥의 경로가 들어 있다 — 주인에게만 보여준다
        reason: missing ? (owner ? missing : "서버에 준비되지 않았습니다") : null,
      };
    }),
    defaultEngine: defaultEngine(),
    whisperDir: owner ? __dirname : null,
    // 맥 앱이 종료 전에 확인한다 — 회의록 작성 중에 서버를 내리면 작업이 사라진다
    summarizing: summarizingDirs.size > 0,
    summarizingIds: [...summarizingDirs]
      .filter((d) => canSee(you, metaForDir(d)))
      .map((d) => path.basename(d)),
    summaryEnabled: CLAUDE_SUMMARY_ENABLED,
  });
});

// ─── API: 녹음 시작 ─────────────────────────────────
// 오디오는 요청한 브라우저가 WebSocket 으로 보낸다. 그래서 그 브라우저의 소켓이 붙어 있어야 한다.
app.post("/api/start", async (req, res) => {
  const you = req.identity;
  const clientId = cleanClientId(req.body.clientId);
  if (!clientId) return res.status(400).json({ error: "clientId 가 없습니다. 페이지를 새로고침하세요." });

  // 상태 전이를 **비동기 작업 시작 전에** 한다. 그래야 두 번째 요청이 409 로 막힌다.
  // FAILED 에서는 새 세션을 허용하지 않는다. /api/stop 으로 실패 보고서와
  // observation 을 보존한 뒤에만 다음 회의를 시작할 수 있다.
  if (sessionState !== S.IDLE) {
    return reject409(res, [S.IDLE]);
  }

  const mode = req.body.mode === "personal" ? "personal" : "company";
  if (mode === "personal" && you.role !== "owner") {
    return res.status(403).json({ error: "개인 모드는 이 서버 주인만 쓸 수 있습니다" });
  }

  const engineId = req.body.engine === undefined ? defaultEngine() : req.body.engine;
  if (typeof engineId !== "string" || !Object.hasOwn(ENGINES, engineId)) {
    return res.status(400).json({ error: "알 수 없는 음성인식 모델입니다. 페이지를 새로고침하세요." });
  }
  const engine = ENGINES[engineId];
  // 존재 여부만 보지 않고 실행 가능한지까지 본다. 회의를 다 끝낸 뒤 EACCES 로
  // 정밀 STT 가 통째로 날아가는 것을 여기서 막는다.
  const missing = engineMissing(engine);
  if (missing) return res.status(500).json({ error: missing });

  const ws = findSocket(clientId);
  if (!ws) {
    return res.status(409).json({ error: "실시간 연결이 아직 없습니다. 잠시 뒤 다시 시도하세요." });
  }
  // 실시간 자막은 없어도 녹음은 된다. 실행 비트만 미리 복구해 둔다.
  const realtimeMissing = engine.realtime.realtimeMissing();
  if (realtimeMissing) console.error(`[System] ${realtimeMissing} — 실시간 자막 없이 녹음합니다`);

  setState(S.PREPARING, { part: 0 });

  // 새 세션
  currentMeetingDir = createMeetingDir();
  sessionWorkDir = fs.mkdtempSync(path.join(WORK_ROOT, "s-"));
  realtimeLines = [];
  transcriptLines = [];
  parts = [];
  currentPart = null;
  nextPartIndex = 0;
  sessionOwner = { role: you.role, email: you.email, clientId };
  sourceClientId = clientId;
  sourceWs = ws;
  clearSourceTimers();

  const topic = req.body.topic || "";
  const participants = people.cleanParticipants(req.body.participants);
  currentPrompt = buildWhisperPrompt(mode, topic, participants);
  currentMeta = {
    mode, topic, participants, engine: engineId, prompt: currentPrompt, startedAt: kstISO(),
    // 누가 어디서 녹음했는지 (원격 녹음)
    startedBy: you.email || null,
    capture: { source: "browser", via: you.via, sample_rate: 16000 },
    stream: engine.realtime.streamMeta,
  };

  console.log(`[System] 모델: ${engine.label}, 모드: ${mode}, 주제: "${topic}", 참석자: ${participants.length}명, 시작: ${you.email || you.role} / work: ${sessionWorkDir}`);
  fs.writeFileSync(path.join(currentMeetingDir, "meta.json"), JSON.stringify(currentMeta, null, 2), "utf-8");

  try {
    beginPart();
  } catch (err) {
    console.error(`[System] 녹음 시작 실패: ${err.message}`);
    currentPart = null;
    setState(S.FAILED);
    return res.status(500).json({ error: `녹음을 시작할 수 없습니다: ${err.message}` });
  }

  setState(S.RECORDING);
  res.json({
    ok: true, meetingDir: currentMeetingDir, meetingId: path.basename(currentMeetingDir),
    state: sessionState, part: currentPart.index,
  });
});

// pause/stop 요청에서: 녹음 기기 본인이 "여기까지 보냈다" 고 알려준 seq.
// 다른 사람이 멈추면 기다릴 기준이 없으니 지금까지 받은 데까지로 자른다.
function flushTarget(req) {
  const clientId = cleanClientId(req.body && req.body.clientId);
  const part = currentPart;
  if (!part || !clientId || clientId !== sourceClientId) return null;
  if (req.body.part !== part.index) return null;
  const seq = req.body.sentSeq;
  return Number.isInteger(seq) && seq >= -1 ? seq : null;
}

async function flushCurrentPart(sentSeq) {
  const part = currentPart;
  if (!part || part.status !== "recording" || sentSeq === null) return;
  const ok = await waitForSeq(part, sentSeq, FLUSH_TIMEOUT_MS);
  if (!ok) {
    part.flushTimeout = true;
    console.error(`[System] part ${part.index} flush 타임아웃 (받은 seq ${part.nextSeq - 1} / 보낸 seq ${sentSeq})`);
  }
}

function controlGuard(req, res) {
  const clientId = cleanClientId(req.body && req.body.clientId);
  if (!canControl(req.identity, clientId)) {
    res.status(403).json({ error: "다른 사람이 녹음 중인 회의입니다. 녹음한 기기나 서버 주인만 조작할 수 있습니다." });
    return false;
  }
  return true;
}

// ─── API: 일시정지 ──────────────────────────────────
async function doPause({ sentSeq = null, reason = null } = {}) {
  setState(S.PAUSING);
  if (sourceLostTimer) { clearTimeout(sourceLostTimer); sourceLostTimer = null; }
  await flushCurrentPart(sentSeq);
  const part = await finishPart(currentPart);
  currentPart = null;

  if (part && part.status === "rejected") {
    setState(S.FAILED);
    scheduleAbandon();
    return {
      status: 500,
      body: {
        error: `part ${part.index} 녹음 무결성 실패`,
        part: { index: part.index, status: part.status, reasons: part.reasons },
      },
    };
  }

  setState(S.PAUSED);
  if (reason) broadcast("recording-error", { message: reason, severity: "warn" });
  scheduleAbandon();
  return { status: 200, body: { ok: true, part: part ? { index: part.index, status: part.status } : null, state: sessionState } };
}

app.post("/api/pause", async (req, res) => {
  if (sessionState !== S.RECORDING) return reject409(res, [S.RECORDING]);
  if (!controlGuard(req, res)) return;
  const r = await doPause({ sentSeq: flushTarget(req) });
  res.status(r.status).json(r.body);
});

// ─── API: 재개 ──────────────────────────────────────
// 재개한 브라우저가 새 녹음 기기가 된다 (시작한 사람이 다른 기기에서 이어가는 경우).
app.post("/api/resume", async (req, res) => {
  if (sessionState !== S.PAUSED) return reject409(res, [S.PAUSED]);
  if (!controlGuard(req, res)) return;
  const clientId = cleanClientId(req.body.clientId);
  const ws = findSocket(clientId);
  if (!ws) return res.status(409).json({ error: "실시간 연결이 아직 없습니다. 잠시 뒤 다시 시도하세요." });

  sourceClientId = clientId;
  sourceWs = ws;
  clearSourceTimers();
  setState(S.PREPARING, { part: nextPartIndex });

  try {
    beginPart();
  } catch (err) {
    console.error(`[System] 재개 실패: ${err.message}`);
    // beginPart 가 이미 part 를 rejected 로 확정했다. 회의는 더 이상 성공할 수 없다.
    setState(S.FAILED);
    return res.status(500).json({ error: `재개할 수 없습니다: ${err.message}`, state: sessionState });
  }

  setState(S.RECORDING);
  res.json({ ok: true, state: sessionState, part: currentPart.index });
});

// ─── API: 녹음 종료 → 정밀 STT → 회의록 ────────────
app.post("/api/stop", async (req, res) => {
  if (![S.RECORDING, S.PAUSED, S.FAILED].includes(sessionState)) {
    return reject409(res, [S.RECORDING, S.PAUSED, S.FAILED]);
  }
  if (!controlGuard(req, res)) return;
  await doStop({
    sentSeq: sessionState === S.RECORDING ? flushTarget(req) : null,
    respond: (status, body) => res.status(status).json(body),
  });
});

// respond 는 응답을 보낼 시점에 한 번 불린다. 그 뒤에도 후처리(정밀 STT·회의록)는 계속된다.
async function doStop({ sentSeq = null, reason = null, respond: respondOnce }) {
  // 후처리 도중 실패해도 요청이 매달리지 않게, 응답은 정확히 한 번만 보낸다
  let responded = false;
  const respond = (status, body) => {
    if (responded) return;
    responded = true;
    respondOnce(status, body);
  };
  const wasFailed = sessionState === S.FAILED;
  setState(S.STOPPING);
  if (reason) broadcast("recording-error", { message: reason, severity: "warn" });

  if (currentPart) {
    await flushCurrentPart(sentSeq);
    await finishPart(currentPart);
  }
  currentPart = null;
  // 녹음은 끝났다. 이후 후처리에는 녹음 기기가 필요 없다.
  releaseSource();
  sessionOwner = null;
  // ① 실시간 STT 결과 저장
  const realtimeText = realtimeLines.map((l) => l.text).join("\n");
  if (currentMeetingDir) {
    fs.writeFileSync(path.join(currentMeetingDir, "realtime.txt"), realtimeText, "utf-8");
  }

  // ── part 채택 결과 정리 (PLAN.md Phase 3-3~3-6) ──
  const accepted = acceptedParts();
  // "rejected 가 없음" 이 아니라 "**전부 accepted**" 여야 한다.
  // recording/finishing 처럼 accepted 가 아닌 상태가 남아 있어도 실패다.
  // 오디오가 하나도 없던 part(시작 직후 멈춤 등)는 실패도 성공도 아니다 — 빼고 센다.
  const withAudio = parts.filter((p) => p.status !== "empty");
  const notAccepted = withAudio.filter((p) => p.status !== "accepted");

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
      capture: { source: "browser", recorder: "server" },
      parts: parts.map((p) => ({
        index: p.index, attemptId: p.attemptId, status: p.status,
        sampleOffset: p.sampleOffset, stats: p.stats,
        // 브라우저 → 서버 전송 기록
        transport: {
          chunks: p.nextSeq, gaps: p.gaps || [], lateChunks: p.lateChunks || 0,
          flushTimeout: !!p.flushTimeout, stalls: p.stalls || 0,
        },
        observationError: p.observationError || null,
        warnings: p.warnings || [],
        signalLoss: p.signalLoss || [],
        signal: p.stats ? {
          nonzero_samples: p.stats.signal_nonzero_samples,
          nonfinite_samples: p.stats.signal_nonfinite_samples,
          peak_abs: p.stats.signal_peak_abs,
          rms: p.stats.signal_rms,
        } : null,
        // 실시간 자막 프로세스 (녹음 판정과 무관)
        realtimeLost: p.realtimeLost || [],
        attempts: (p.attempts || []).map((a) => ({
          attemptId: a.attemptId, cpu: a.forceCpu, ready: a.ready, inputOffset: a.inputOffset,
          spawnError: a.spawnError ? a.spawnError.message : null,
          result: a.result ? {
            exitCode: a.result.exitCode, signal: a.result.signal,
            forcedKill: a.result.forcedKill, parseErrors: a.result.parseErrors,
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
  if (withAudio.length === 0 && !wasFailed) {
    setState(S.IDLE);
    return respond(400, { error: "녹음된 오디오가 없습니다" });
  }

  if (notAccepted.length > 0 || wasFailed) {
    const msg = `녹음 무결성 실패 — part ${notAccepted.map((p) => `${p.index}(${p.status})`).join(", ") || "없음"}`;
    console.error(`[System] ${msg}`);
    // 실패 보고서와 observation 은 위에서 이미 저장했다.
    // 보존이 끝났으므로 다음 회의를 시작할 수 있도록 IDLE 로 내린다 (응답은 500).
    setState(S.IDLE);
    broadcast("recording-error", { message: `${msg}. 원본 PCM은 ${sessionWorkDir} 에 남아 있습니다.`, severity: "error" });
    return respond(500, {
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
    respond(200, { ok: true, duration: durationSec, fileSize: stat.size, parts: parts.length, state: sessionState });

    // 이 회의의 값을 **여기서 캡처**한다. 아래 후처리는 전역이 아니라 이 지역 변수만 쓴다.
    const sess = {
      meetingDir: currentMeetingDir,
      prompt: currentPrompt,
      stt: engineOf(currentMeta).precise,
      workDir: sessionWorkDir,
    };

    // ─── 백그라운드 파이프라인 ───
    // STEP 1: 정밀 STT
    broadcast("transcribing", {
      status: "start",
      step: "precise",
      duration: durationSec,
      message: `${sess.stt.label} 로 정밀 STT 변환 중... (~${Math.ceil(durationSec / 60)}분 분량)`,
    });

    const sessionTranscript = await sess.stt.transcribe(fullWavPath, {
      prompt: sess.prompt,
      onProgress: (pct) => broadcast("transcribing", {
        status: "progress", message: `${sess.stt.label} 로 정밀 STT 변환 중... ${pct}%`,
      }, sess.meetingDir),
    });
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
    respond(500, { error: err.message });
  }
}

// ─── Claude 회의록 생성 ─────────────────────────────
// 후처리가 끝나면 자동으로 돌고, 화면의 "회의록 다시 만들기" 로도 돈다.
// 같은 회의를 동시에 두 번 만들지 않는다.
async function runAutoSummary(meetingDir) {
  const id = path.basename(meetingDir);
  if (summarizingDirs.has(meetingDir)) return { started: false, reason: "이미 만드는 중입니다" };

  const claudeBin = resolveClaudeBin();
  // 경로로 지정된 바이너리는 Drive 동기화로 실행 비트가 빠졌을 수 있다 (whisper 와 같은 사정)
  if (claudeBin.includes("/")) {
    const exec = ensureExecutable(claudeBin);
    if (!exec.ok) {
      broadcast("summary-status", { meetingId: id, summarizing: false, error: exec.error }, meetingDir);
      broadcast("recording-error", { message: `회의록 생성 실패: ${exec.error}` }, meetingDir);
      notify("회의록 생성 실패", exec.error, { sound: "Basso" });
      return { started: false, reason: exec.error };
    }
  }

  console.log(`[System] Claude 회의록 생성 시작: ${meetingDir}`);
  summarizingDirs.add(meetingDir);
  broadcast("summary-status", { meetingId: id, summarizing: true }, meetingDir);
  const done = (async () => {
    try {
      const r = await summarizeMeeting(meetingDir, {
        claudeBin,
        onSpawn: (proc) => {
          claudeSummaryProcs.add(proc);
          proc.once("exit", () => claudeSummaryProcs.delete(proc));
        },
      });
      const cost = typeof r.costUSD === "number" ? `, $${r.costUSD.toFixed(2)}` : "";
      console.log(`[System] Claude 회의록 완료: ${r.summaryPath} (${r.model}${cost})`);
      summarizingDirs.delete(meetingDir);
      broadcast("summary-status", { meetingId: id, summarizing: false }, meetingDir);
      notify("회의록 정리 완료", `${id} · 클릭하면 summary.md 를 엽니다`, { openPath: r.summaryPath });
      // 화면은 meetingId 로 지금 보고 있는 회의인지 가린다
      broadcast("summary", { meetingId: id, content: r.content }, meetingDir);
    } catch (err) {
      console.error(`[Error] Claude 회의록 실패: ${err.message}`);
      summarizingDirs.delete(meetingDir);
      broadcast("summary-status", { meetingId: id, summarizing: false, error: err.message }, meetingDir);
      notify("회의록 생성 실패", `${id} · 화면의 "회의록 다시 만들기" 로 다시 만들 수 있습니다`, { sound: "Basso" });
      broadcast("recording-error", {
        message: `회의록 생성 실패: ${err.message} — "회의록 다시 만들기" 로 다시 만들 수 있습니다`,
      }, meetingDir);
    }
  })();
  return { started: true, done };
}

// ─── API: 회의록 다시 만들기 ────────────────────────
// 자동 생성이 실패했거나 참석자를 고친 뒤에 쓴다. 기존 summary.md 를 덮어쓴다.
app.post("/api/meetings/:id/summary", async (req, res) => {
  const dir = meetingDirFor(req.params.id);
  if (!dir || !canSee(req.identity, metaForDir(dir))) {
    return res.status(404).json({ error: "회의를 찾을 수 없습니다" });
  }
  if (!CLAUDE_SUMMARY_ENABLED) {
    return res.status(403).json({ error: "이 서버는 회의록 생성이 꺼져 있습니다 (CLAUDE_SUMMARY=off)" });
  }
  // 녹음·후처리 중인 회의는 아직 정밀 STT 결과가 없다
  const busySession = sessionState !== S.IDLE && currentMeetingDir
    && path.resolve(currentMeetingDir) === path.resolve(dir);
  if (busySession) {
    return res.status(409).json({ error: "녹음과 정밀 STT 가 끝난 뒤에 만들 수 있습니다" });
  }
  if (!fs.existsSync(path.join(dir, "merged.txt")) && !fs.existsSync(path.join(dir, "precise.txt"))) {
    return res.status(400).json({ error: "정밀 STT 결과가 없는 회의입니다" });
  }
  if (summarizingDirs.has(dir)) {
    return res.status(409).json({ error: "이미 회의록을 만들고 있습니다" });
  }
  const r = await runAutoSummary(dir);
  if (!r.started) return res.status(500).json({ error: `회의록을 만들 수 없습니다: ${r.reason}` });
  console.log(`[System] 회의록 다시 만들기: ${path.basename(dir)} (${req.identity.email || req.identity.role})`);
  res.status(202).json({ ok: true, meetingId: path.basename(dir) });
});

// ─── API: 과거 회의 목록 ────────────────────────────
app.get("/api/meetings", (req, res) => {
  if (!fs.existsSync(MEETINGS_DIR)) return res.json([]);

  const dirs = fs
    .readdirSync(MEETINGS_DIR)
    .filter((d) => fs.statSync(path.join(MEETINGS_DIR, d)).isDirectory())
    .sort()
    .reverse();

  const meetings = [];
  for (const d of dirs) {
    const dir = path.join(MEETINGS_DIR, d);
    const meta = metaForDir(dir);
    // 개인 모드 회의는 owner 에게만 목록에 보인다
    if (!canSee(req.identity, meta)) continue;
    const item = {
      id: d,
      hasSummary: fs.existsSync(path.join(dir, "summary.md")),
      hasPrecise: fs.existsSync(path.join(dir, "merged.txt")) || fs.existsSync(path.join(dir, "precise.txt")),
      hasTranscript:
        fs.existsSync(path.join(dir, "merged.txt")) ||
        fs.existsSync(path.join(dir, "precise.txt")) ||
        fs.existsSync(path.join(dir, "realtime.txt")),
    };
    if (meta) {
      item.mode = meta.mode;
      item.topic = meta.topic;
      item.engineLabel = engineOf(meta).label;
      item.participants = people.cleanParticipants(meta.participants);
      item.startedBy = meta.startedBy || null;
    }
    meetings.push(item);
  }

  res.json(meetings);
});

// ─── API: 회의 상세 조회 ────────────────────────────
app.get("/api/meetings/:id", (req, res) => {
  const dir = meetingDirFor(req.params.id);
  if (!dir || !canSee(req.identity, metaForDir(dir))) {
    return res.status(404).json({ error: "회의를 찾을 수 없습니다" });
  }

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
  // "회의록 다시 만들기" 는 정밀 STT 결과가 있어야 한다
  result.hasPrecise = result.transcriptSource === "merged" || result.transcriptSource === "precise";
  result.summarizing = summarizingDirs.has(dir);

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
// 이미 만든 summary.md 는 다시 만들지 않는다 — 화면의 "회의록 다시 만들기" 로 다시 만든다.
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
  if (!dir || !canSee(req.identity, metaForDir(dir))) {
    return res.status(404).json({ error: "회의를 찾을 수 없습니다" });
  }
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
  const dir = meetingDirFor(req.params.id);
  if (!dir || !canSee(req.identity, metaForDir(dir))) {
    return res.status(404).json({ error: "회의를 찾을 수 없습니다" });
  }
  const summaryPath = path.join(dir, "summary.md");
  if (!fs.existsSync(summaryPath)) {
    return res.status(404).json({ error: "요약 파일이 없습니다" });
  }
  const dateStr = req.params.id.replace(/(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})/, "$1-$2-$3_$4시$5분");
  res.download(summaryPath, `회의록_${dateStr}.md`);
});

// ─── 서버 시작 ──────────────────────────────────────
server.listen(PORT, HOST, () => {
  console.log("");
  console.log("  ╔══════════════════════════════════════════╗");
  console.log("  ║   📝 Meeting Minutes AI  (Dual STT)     ║");
  console.log(`  ║   http://localhost:${PORT}                 ║`);
  console.log("  ╠══════════════════════════════════════════╣");
  console.log(`  ║  수신 주소:      ${HOST}`);
  console.log(`  ║  원격 로그인:    ${access.accessConfigured ? `Cloudflare Access (${access.issuer})` : "없음 — 바깥 접속은 guest(회사 모드만)"}`);
  console.log(`  ║  서버 주인:      ${access.ownerEmail || "(OWNER_EMAIL 미설정 — 이 맥에서 직접 연 사람만 주인)"}`);
  console.log(`  ║  whisper-cli:    ${fs.existsSync(WHISPER_CLI) ? "✅ found" : "❌ not found"}              ║`);
  console.log(`  ║  whisper-stream: ${fs.existsSync(WHISPER_STREAM) ? "✅ found" : "❌ not found"}              ║`);
  console.log(`  ║  Model(정밀):    ${fs.existsSync(CLI_MODEL) ? "✅ found" : "❌ not found"}              ║`);
  console.log(`  ║  Model(실시간):  ${fs.existsSync(STREAM_MODEL) ? "✅ found" : "❌ not found"}              ║`);
  console.log(`  ║  Transcribe 2.0 Nano: ${cohere.missingReason() ? "❌ 없음 (tools/setup-cohere.sh)" : "✅ found"}`);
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
