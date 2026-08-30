const express = require("express");
const http = require("http");
const { WebSocketServer } = require("ws");
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { createStreamParser } = require("./lib/ndjson");
const { evaluatePart, convertPcmToWav, wavFrameCount, BYTES_PER_SAMPLE } = require("./lib/capture");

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

// ─── KST 시간 유틸 ──────────────────────────────────
function kstNow() {
  return new Date(Date.now() + 9 * 60 * 60 * 1000);
}

function kstDirName() {
  const now = kstNow();
  const y = now.getUTCFullYear();
  const mo = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  const h = String(now.getUTCHours()).padStart(2, "0");
  const mi = String(now.getUTCMinutes()).padStart(2, "0");
  return `${y}${mo}${d}_${h}${mi}`;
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

function buildWhisperPrompt(mode, topic) {
  let prompt = MODE_PROMPTS[mode] || MODE_PROMPTS.company;
  if (topic && topic.trim().length > 0) {
    prompt += ` 오늘 주제: ${topic.trim()}.`;
  }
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

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

function broadcast(type, data) {
  const msg = JSON.stringify({ type, ...data });
  wss.clients.forEach((client) => {
    if (client.readyState === 1) client.send(msg);
  });
}

// ─── whisper-stream 실시간 STT ──────────────────────
let sttAttemptSeq = 0;

function startWhisperStream(opts = {}) {
  const forceCpu = !!opts.forceCpu;
  const part = opts.part;
  // attempt 단위로 오류를 다룬다. GPU 시도가 실패하고 CPU 재시도가 성공하면
  // GPU 시도의 오류는 사용자에게 남으면 안 된다.
  const attemptId = ++sttAttemptSeq;
  const pendingErrors = [];

  // 단일 캡처 이후 whisper-stream 은 유일한 녹음기다.
  // "실시간 STT 만 건너뛰고 정밀 녹음은 계속" 이라는 상태가 존재하지 않으므로,
  // 아래 조건은 전부 **녹음 시작 실패**다 (예전처럼 경고 후 계속하지 않는다).
  if (!fs.existsSync(WHISPER_STREAM)) {
    return Promise.reject(new Error(`whisper-stream 바이너리가 없습니다: ${WHISPER_STREAM}`));
  }
  if (!fs.existsSync(STREAM_MODEL)) {
    return Promise.reject(new Error(`실시간 STT 모델이 없습니다: ${STREAM_MODEL}`));
  }

  // attempt 마다 다른 PCM 경로를 쓴다. GPU 시도가 파일을 만든 뒤 실패하고
  // CPU 재시도가 같은 경로를 덮어쓰면 앞부분이 유실된다.
  const pcmPath = path.join(sessionWorkDir, `part_${String(part.index).padStart(3, "0")}_a${attemptId}.f32`);

  // PLAN.md Phase 1-1 — 이 빌드의 whisper-stream 에는 --prompt 가 없다 (§2-1).
  // PLAN.md Phase 1-2 — -c 1 제거, 기본값(-1) 사용.
  // PLAN.md 결정 20 — 기본 모드는 sliding. --json 이 샘플 단위 창 경계를 준다.
  const args = [
    "-m", STREAM_MODEL,
    "-l", "ko",
    "--step", "3000",
    "--length", "8000",
    "-vth", "0.6",
    "--keep", "200",
    "--json",
    "--pcm-out", pcmPath,
  ];
  if (forceCpu) args.push("-ng");

  console.log(`[System] whisper-stream 시작 (part ${part.index}, attempt ${attemptId}${forceCpu ? ", CPU 폴백" : ""})`);
  console.log(`[System]   pcm-out: ${pcmPath}`);

  // 테스트 훅 환경변수가 부모 셸에 남아 있으면 실제 녹음을 고의로 실패시킬 수 있다.
  // 제품 바이너리는 훅을 컴파일하지 않지만(§2-12), 이중으로 막는다.
  const childEnv = { ...process.env };
  delete childEnv.WHISPER_PCM_QUEUE_SEC;
  delete childEnv.WHISPER_PCM_FAIL_AFTER;

  const proc = spawn(WHISPER_STREAM, args, { cwd: __dirname, env: childEnv });
  whisperStreamProc = proc;

  const spawnedAt = Date.now();
  let ready = false;
  let settled = false;
  let slaTimer = null;
  let hardTimer = null;

  const clearTimers = () => {
    if (slaTimer) clearTimeout(slaTimer);
    if (hardTimer) clearTimeout(hardTimer);
    slaTimer = hardTimer = null;
  };

  return new Promise((resolve, reject) => {
    const settleOk = () => {
      if (settled) return;
      settled = true;
      resolve({ attemptId, pcmPath, proc, parser, cpu: forceCpu });
    };
    const settleFail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    // ── 엄격한 NDJSON 파서 (PLAN.md Phase 2-2) ──
    const parser = createStreamParser({
      onReady: () => {
        if (ready) return;
        ready = true;
        clearTimers();
        const elapsed = Date.now() - spawnedAt;
        console.log(`[System] whisper-stream readiness ${elapsed}ms (SLA ${READY_SLA_MS}ms)`);
        pendingErrors.length = 0;
        broadcast("stt-ready", { elapsedMs: elapsed, cpu: forceCpu, attemptId });
        settleOk();
      },
      onWindow: (w) => {
        // raw observation. 표시용 텍스트는 여기서 만든다 (필터는 표시 계층에서만 — §2-3)
        for (const seg of w.segments) {
          const text = (seg.text || "").trim();
          if (!text) continue;
          const entry = {
            time: kstISO(),
            text,
            source: "realtime",
            part: part.index,
            t0_sample: seg.t0_sample,
            t1_sample: seg.t1_sample,
          };
          realtimeLines.push(entry);
          if (text.length >= 2 && !isHallucination(text)) {
            broadcast("transcript", { line: entry });
          }
        }
      },
      onStats: (st) => {
        // stats 는 transcript/observation 으로 저장하지 않는다
        console.log(`[System] part ${part.index} stats: captured=${st.captured_samples} queued=${st.queued_samples} written=${st.written_samples} ok=${st.ok}`);
      },
      onParseError: (e) => {
        console.error(`[System] stdout 파싱 실패 (${e.reason}): ${e.line}`);
      },
    });

    slaTimer = setTimeout(() => {
      if (!ready) {
        const msg = `실시간 STT 준비가 ${READY_SLA_MS / 1000}초를 넘겼습니다 (모델 로딩 중)`;
        console.log(`[System] ${msg}`);
        broadcast("recording-error", { message: msg, severity: "warn", attemptId });
      }
    }, READY_SLA_MS);

    hardTimer = setTimeout(() => {
      if (!ready) {
        const msg = `실시간 STT가 ${READY_HARD_TIMEOUT_MS / 1000}초 안에 준비되지 않았습니다`;
        console.error(`[System] ${msg}`);
        proc.kill("SIGKILL");
      }
    }, READY_HARD_TIMEOUT_MS);

    proc.stdout.on("data", (chunk) => parser.push(chunk));

    proc.stderr.on("data", (chunk) => {
      const msg = chunk.toString().trim();
      if (!msg) return;
      console.log(`[whisper-stream] ${msg}`);

      if (/\berror\b:/i.test(msg) || /failed to/i.test(msg)) {
        const line = msg.split("\n")[0];
        if (ready) {
          broadcast("recording-error", { message: `실시간 STT: ${line}`, severity: "error", attemptId });
        } else {
          pendingErrors.push(line);
          console.log(`[System] attempt ${attemptId} 오류 보관: ${line}`);
        }
      }
      if (/capture device/i.test(msg)) {
        broadcast("log", { message: msg.split("\n").find((l) => /capture device/i.test(l)) || msg });
      }
    });

    proc.on("close", (code, signal) => {
      clearTimers();
      parser.end(); // 개행 없이 남은 마지막 줄도 검사
      const alive = Date.now() - spawnedAt;
      console.log(`[System] whisper-stream 종료 (code ${code}, signal ${signal}, 생존 ${alive}ms, readiness ${ready ? "도달" : "미도달"})`);
      if (whisperStreamProc === proc) whisperStreamProc = null;

      // readiness 전 종료면 실패다 (code 0 이어도 — §2-1의 교훈)
      if (!ready) {
        if (!forceCpu) {
          console.log(`[System] attempt ${attemptId} readiness 전 종료 — CPU(-ng)로 1회 재시도`);
          broadcast("recording-error", {
            message: "실시간 STT가 준비 전에 종료돼 CPU 모드로 재시도합니다",
            severity: "warn",
            attemptId,
          });
          // 실패한 attempt 의 PCM 은 채택하지 않는다. 남아 있으면 지운다.
          try { if (fs.existsSync(pcmPath)) fs.unlinkSync(pcmPath); } catch (_) {}
          startWhisperStream({ forceCpu: true, part }).then(settleOk_forward, settleFail);
        } else {
          const detail = pendingErrors.length ? ` / ${pendingErrors[0]}` : "";
          settleFail(new Error(`실시간 STT가 CPU 재시도에서도 준비 전에 종료됐습니다 (code ${code}${detail})`));
        }
      }
    });

    // CPU 재시도 결과를 이 Promise 로 그대로 전달한다
    function settleOk_forward(res) {
      if (settled) return;
      settled = true;
      resolve(res);
    }

    proc.on("error", (err) => {
      clearTimers();
      if (whisperStreamProc === proc) whisperStreamProc = null;
      settleFail(new Error(`whisper-stream 실행 실패: ${err.message}`));
    });
  });
}

// SIGTERM 후 정상 종료를 기다리는 시간.
// whisper-stream 은 writer drain 에 최대 5초를 쓴다(§2-12). 3초 만에 SIGKILL 하면
// stats·exit 7·write_error 를 받기 전에 죽어 녹음 무결성을 판정할 수 없다.
const STREAM_GRACE_MS = 8000;

function stopWhisperStream(part) {
  return new Promise((resolve) => {
    const parser = part && part.parser;
    const done = (r) => resolve({
      ...r,
      stats: parser ? parser.stats : null,
      statsCount: parser ? parser.statsCount : 0,
      statsParseError: parser ? parser.parseErrors : [],
    });

    if (!whisperStreamProc) { done({ exitCode: null, signal: null, forcedKill: false }); return; }

    const proc = whisperStreamProc;
    let forcedKill = false;

    const timer = setTimeout(() => {
      if (whisperStreamProc === proc) {
        forcedKill = true;
        console.error(`[System] whisper-stream 이 ${STREAM_GRACE_MS}ms 안에 종료되지 않음 — SIGKILL`);
        proc.kill("SIGKILL");
      }
    }, STREAM_GRACE_MS);

    proc.on("close", (code, signal) => {
      clearTimeout(timer);
      // close 핸들러 순서상 parser.end() 는 startWhisperStream 쪽에서 이미 호출된다.
      // 여기서는 그 결과만 읽는다.
      setImmediate(() => done({ exitCode: code, signal, forcedKill }));
    });

    proc.kill("SIGTERM");
  });
}

// ─── part 단위 캡처 (PLAN.md Phase 3) ───────────────

// part 번호는 단조 증가한다. 실패한 번호도 재사용하지 않는다.
async function beginPart() {
  const part = {
    index: nextPartIndex++,
    attemptId: null,
    pcmPath: null,
    wavPath: path.join(currentMeetingDir, `part_${String(nextPartIndex - 1).padStart(3, "0")}.wav`),
    status: "recording",
    stats: null,
    stopResult: null,
    sampleOffset: nextSampleOffset(),
    parser: null,
  };
  parts.push(part);
  currentPart = part;

  broadcast("status", { preparing: true, part: part.index });

  const res = await startWhisperStream({ part });
  part.attemptId = res.attemptId;
  part.pcmPath = res.pcmPath;
  part.parser = res.parser;

  broadcast("status", { preparing: false, part: part.index });
  return part;
}

// close 이후 채택 판정 → 통과한 경우에만 WAV 변환
async function finishPart(part) {
  if (!part || part.status !== "recording") return part;

  const stopResult = await stopWhisperStream(part);
  part.stopResult = stopResult;
  part.stats = stopResult.stats;

  const verdict = evaluatePart({
    stopResult,
    stats: stopResult.stats,
    statsCount: stopResult.statsCount,
    parseErrors: stopResult.statsParseError,
    pcmPath: part.pcmPath,
  });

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

  // 여기까지 통과한 경우에만 변환한다.
  // 원본 .f32 는 지우지 않는다 — 변환·검증 실패 시 복구 가능해야 한다.
  try {
    await convertPcmToWav(part.pcmPath, part.wavPath);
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
      message: `part ${part.index} WAV 변환 실패 — ${err.message} (원본 PCM은 ${part.pcmPath} 에 남아 있습니다)`,
      severity: "error",
    });
  }
  return part;
}

// ─── whisper-cli 정밀 변환 ──────────────────────────
function runWhisperCli(wavPath, prompt) {
  return new Promise((resolve, reject) => {
    const args = [
      "-m", CLI_MODEL,
      "-f", wavPath,
      "-l", "ko",
      "-bs", "5",
      "-bo", "5",
      "--no-timestamps",
    ];
    if (prompt) args.push("--prompt", prompt);

    console.log(`[System] Whisper-cli 실행: ${args.join(" ")}`);

    const whisper = spawn(WHISPER_CLI, args, { cwd: __dirname });
    let stdout = "";
    let stderr = "";

    whisper.stdout.on("data", (chunk) => {
      const text = chunk.toString();
      stdout += text;

      // 정밀 변환 결과도 실시간으로 라인별 파싱
      const lines = text.split("\n").filter((l) => l.trim());
      for (const line of lines) {
        const cleaned = line
          .replace(/\[\d{2}:\d{2}[:\.][\d.]+ --> \d{2}:\d{2}[:\.][\d.]+\]\s*/g, "")
          .replace(/\[.*?\]/g, "")
          .replace(/^[\s\-–—]+/, "")
          .trim();
        if (cleaned.length >= 3 && !isHallucination(cleaned)) {
          transcriptLines.push({ time: kstISO(), text: cleaned });
        }
      }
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
      if (code === 0) resolve(stdout);
      else reject(new Error(`whisper-cli 실패 (code: ${code}): ${stderr}`));
    });

    whisper.on("error", (err) => reject(err));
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
    isRecording,
    isPaused,
    currentMeetingDir,
    lineCount: realtimeLines.length,
    whisperExists: fs.existsSync(WHISPER_CLI),
    whisperStreamExists: fs.existsSync(WHISPER_STREAM),
    modelExists: fs.existsSync(CLI_MODEL),
    streamModelExists: fs.existsSync(STREAM_MODEL),
    whisperDir: __dirname,
  });
});

// ─── API: 녹음 시작 ─────────────────────────────────
app.post("/api/start", async (req, res) => {
  if (isRecording && !isPaused) return res.status(400).json({ error: "이미 녹음 중" });

  if (!fs.existsSync(WHISPER_CLI)) {
    return res.status(500).json({ error: `whisper-cli를 찾을 수 없습니다: ${WHISPER_CLI}` });
  }
  if (!fs.existsSync(CLI_MODEL)) {
    return res.status(500).json({ error: `정밀 STT 모델을 찾을 수 없습니다: ${CLI_MODEL}` });
  }

  // 새 세션
  currentMeetingDir = path.join(MEETINGS_DIR, kstDirName());
  fs.mkdirSync(currentMeetingDir, { recursive: true });
  sessionWorkDir = fs.mkdtempSync(path.join(WORK_ROOT, "s-"));
  realtimeLines = [];
  transcriptLines = [];
  parts = [];
  currentPart = null;
  nextPartIndex = 0;

  const mode = req.body.mode || "company";
  const topic = req.body.topic || "";
  currentPrompt = buildWhisperPrompt(mode, topic);
  currentMeta = {
    mode, topic, prompt: currentPrompt, startedAt: kstISO(),
    // 사용 모드와 파라미터를 기록한다 (PLAN.md 결정 20)
    stream: { mode: "sliding", step_ms: 3000, length_ms: 8000, keep_ms: 200, vad_thold: 0.6 },
  };

  console.log(`[System] 모드: ${mode}, 주제: "${topic}" / work: ${sessionWorkDir}`);
  fs.writeFileSync(path.join(currentMeetingDir, "meta.json"), JSON.stringify(currentMeta, null, 2), "utf-8");

  // **readiness 를 기다린 뒤에 녹음 시작으로 표시한다.**
  // whisper-stream 이 유일한 녹음기이므로, 준비 전에는 오디오가 전혀 저장되지 않는다.
  // 사용자가 시작 버튼 직후에 말해도 앞부분이 빠지지 않도록 시점을 일치시킨다.
  try {
    await beginPart();
  } catch (err) {
    console.error(`[System] 녹음 시작 실패: ${err.message}`);
    isRecording = false;
    isPaused = false;
    currentPart = null;
    broadcast("status", { isRecording: false, isPaused: false, preparing: false });
    return res.status(500).json({ error: `녹음을 시작할 수 없습니다: ${err.message}` });
  }

  isRecording = true;
  isPaused = false;

  broadcast("status", { isRecording: true, isPaused: false });
  res.json({ ok: true, meetingDir: currentMeetingDir });
});

// ─── API: 일시정지 ──────────────────────────────────
app.post("/api/pause", async (req, res) => {
  if (!isRecording || isPaused) {
    return res.status(400).json({ error: "녹음 중이 아니거나 이미 일시정지됨" });
  }

  isPaused = true;
  const part = await finishPart(currentPart);
  currentPart = null;

  broadcast("status", { isRecording: true, isPaused: true });
  res.json({ ok: true, part: { index: part.index, status: part.status, reasons: part.reasons || [] } });
});

// ─── API: 재개 ──────────────────────────────────────
app.post("/api/resume", async (req, res) => {
  if (!isRecording || !isPaused) {
    return res.status(400).json({ error: "일시정지 상태가 아닙니다" });
  }

  // start 와 동일하게 readiness 를 기다린 뒤에만 재개로 표시한다
  try {
    await beginPart();
  } catch (err) {
    console.error(`[System] 재개 실패: ${err.message}`);
    broadcast("status", { isRecording: true, isPaused: true, preparing: false });
    return res.status(500).json({ error: `재개할 수 없습니다: ${err.message}` });
  }

  isPaused = false;
  broadcast("status", { isRecording: true, isPaused: false });
  res.json({ ok: true });
});

// ─── API: 녹음 종료 → 정밀 STT → Gemini 병합 ──────
app.post("/api/stop", async (req, res) => {
  if (!isRecording) return res.status(400).json({ error: "녹음 중이 아닙니다" });

  isRecording = false;

  if (!isPaused && currentPart) {
    await finishPart(currentPart);
  }
  currentPart = null;
  isPaused = false;

  // ① 실시간 STT 결과 저장
  const realtimeText = realtimeLines.map((l) => l.text).join("\n");
  if (currentMeetingDir) {
    fs.writeFileSync(path.join(currentMeetingDir, "realtime.txt"), realtimeText, "utf-8");
  }

  // ── part 채택 결과 정리 (PLAN.md Phase 3-3~3-6) ──
  const accepted = acceptedParts();
  const rejected = parts.filter((p) => p.status === "rejected");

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
          parseErrors: p.stopResult.statsParseError,
        } : null,
        reasons: p.reasons || [],
        pcmPath: p.pcmPath, wavPath: p.wavPath,
      })),
    }, null, 2),
    "utf-8",
  );

  // **실패한 part 를 조용히 빼고 정상 완료로 표시하지 않는다.**
  // 사용자가 실제로 말한 구간이 사라진 것이므로 회의 결과를 무결성 실패로 처리한다.
  if (rejected.length > 0) {
    const msg = `녹음 무결성 실패 — part ${rejected.map((p) => p.index).join(", ")} 를 사용할 수 없습니다`;
    console.error(`[System] ${msg}`);
    broadcast("status", { isRecording: false, isPaused: false });
    broadcast("recording-error", { message: `${msg}. 원본 PCM은 ${sessionWorkDir} 에 남아 있습니다.`, severity: "error" });
    return res.status(500).json({
      error: msg,
      parts: parts.map((p) => ({ index: p.index, status: p.status, reasons: p.reasons || [] })),
      workDir: sessionWorkDir,
    });
  }

  if (accepted.length === 0) {
    broadcast("status", { isRecording: false, isPaused: false });
    return res.status(400).json({ error: "녹음된 파일이 없습니다" });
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

    broadcast("status", { isRecording: false, isPaused: false });
    res.json({ ok: true, duration: durationSec, fileSize: stat.size });

    // ─── 백그라운드 파이프라인 ───
    // STEP 1: 정밀 STT
    broadcast("transcribing", {
      status: "start",
      step: "precise",
      duration: durationSec,
      message: `정밀 STT 변환 중... (~${Math.ceil(durationSec / 60)}분 분량)`,
    });

    transcriptLines = [];
    await runWhisperCli(fullWavPath, currentPrompt);

    const preciseText = transcriptLines.map((l) => l.text).join("\n");
    fs.writeFileSync(path.join(currentMeetingDir, "precise.txt"), preciseText, "utf-8");

    broadcast("transcribing", {
      status: "precise-done",
      step: "precise",
      message: "정밀 STT 완료",
    });

    // ② 정밀 텍스트를 프론트에 전송 (비교용)
    broadcast("precise-transcript", {
      text: preciseText,
      lineCount: transcriptLines.length,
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

    fs.writeFileSync(path.join(currentMeetingDir, "merged.txt"), mergedText, "utf-8");

    // ③ 최종 병합 텍스트를 프론트에 전송
    broadcast("merged-transcript", {
      text: mergedText,
      lineCount: mergedText.split("\n").filter((l) => l.trim()).length,
    });

    broadcast("transcribing", { status: "done" });
  } catch (err) {
    console.error(`[Error] ${err.message}`);
    broadcast("status", { isRecording: false, isPaused: false });
    broadcast("transcribing", { status: "error", message: err.message });
  }
});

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
  currentMeetingDir = dir;

  res.json(result);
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
  console.log("");
});
