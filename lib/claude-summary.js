"use strict";

// 회의 폴더의 STT 결과로 Claude Code CLI(`claude -p`)를 불러 summary.md 를 만든다.
//
// API 키가 아니라 사용자가 로그인해 둔 Claude Code 구독을 쓴다. 그래서 --bare 를 쓰지 않는다
// (--bare 는 OAuth·키체인을 읽지 않아 ANTHROPIC_API_KEY 없이는 인증이 안 된다).
// 도구는 모두 끈다 — 원문은 stdin 으로 넣고, 결과는 stdout 의 JSON 에서 받는다.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const people = require("./people");

const DEFAULT_MODEL = "claude-opus-5-5";
const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000;
const SAMPLE_RATE = 16000;
const TEMPLATE_PATH = path.join(__dirname, "..", "prompts", "meeting-summary.md");

const SYSTEM_PROMPT =
  "너는 회의 녹취록을 회의록으로 정리하는 작성자다. 사용자 메시지의 지침과 형식을 따르고, " +
  "회의록 마크다운 본문만 출력한다. 도구는 사용할 수 없다.";

// 서버를 GUI·launchd 에서 띄우면 PATH 에 Homebrew 경로가 없을 수 있다.
function resolveClaudeBin() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  const candidates = [
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
    path.join(os.homedir(), ".local", "bin", "claude"),
    path.join(os.homedir(), ".claude", "local", "claude"),
  ];
  return candidates.find((p) => fs.existsSync(p)) || "claude";
}

// 실시간 STT 에서 whisper 환각 줄을 걷어낸다. 프롬프트에만 쓰고 파일은 건드리지 않는다.
//   "[감사합니다]", "(끝)", "[구독 / 좋아요]", "-끝-" 같은 줄이 실측 기준 절반 가까이 된다.
const NOISE_LINE = /^(끝|감사합니다|구독.*좋아요.*|끝까지.*|두 번째.*|안녕~?)$/;
function cleanRealtime(text) {
  const out = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\[[^\]]*\]|\([^)]*\)/g, "").trim();
    const core = line.replace(/^[-–—\s]+|[-–—.\s]+$/g, "");
    if (!core || NOISE_LINE.test(core)) continue;
    if (out.length && out[out.length - 1] === line) continue;
    out.push(line);
  }
  return out.join("\n");
}

function readIfExists(p) {
  return fs.existsSync(p) ? fs.readFileSync(p, "utf-8") : "";
}

// capture_report 의 accepted part 샘플 수가 기준이다. 없으면 full.wav 크기로 추정한다.
function recordingSeconds(meetingDir) {
  try {
    const report = JSON.parse(fs.readFileSync(path.join(meetingDir, "capture_report.json"), "utf-8"));
    const samples = (report.parts || [])
      .filter((p) => p.status === "accepted" && p.stats)
      .reduce((sum, p) => sum + p.stats.written_samples, 0);
    if (samples > 0) return Math.round(samples / SAMPLE_RATE);
  } catch {}
  const wav = path.join(meetingDir, "full.wav");
  if (fs.existsSync(wav)) return Math.round((fs.statSync(wav).size - 44) / (SAMPLE_RATE * 2));
  return 0;
}

function formatDuration(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.round((sec % 3600) / 60);
  return h > 0 ? `${h}시간 ${m}분` : `${m}분`;
}

function kstParts(date) {
  const k = new Date(date.getTime() + 9 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  const days = ["일", "월", "화", "수", "목", "금", "토"];
  return {
    date: `${k.getUTCFullYear()}-${pad(k.getUTCMonth() + 1)}-${pad(k.getUTCDate())} (${days[k.getUTCDay()]})`,
    time: `${pad(k.getUTCHours())}:${pad(k.getUTCMinutes())}`,
  };
}

function buildPrompt(meetingDir) {
  const merged = readIfExists(path.join(meetingDir, "merged.txt"));
  const precise = readIfExists(path.join(meetingDir, "precise.txt"));
  const realtime = cleanRealtime(readIfExists(path.join(meetingDir, "realtime.txt")));

  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(path.join(meetingDir, "meta.json"), "utf-8")); } catch {}

  const main = merged.trim() ? merged : precise;
  if (main.trim().length < 10 && realtime.trim().length < 10) {
    throw new Error("요약할 텍스트가 부족합니다 (merged/precise/realtime 모두 비어 있음)");
  }

  // 병합이 아직 정밀 STT 그대로면 같은 글을 두 번 보내지 않는다.
  const sections = [];
  const sources = [];
  if (main.trim()) {
    const label = merged.trim() ? "병합 원문 (merged.txt)" : "정밀 STT (precise.txt)";
    sections.push(`## ${label}\n\n${main}`);
    sources.push(label);
  }
  if (merged.trim() && precise.trim() && precise !== merged) {
    sections.push(`## 정밀 STT (precise.txt)\n\n${precise}`);
    sources.push("정밀 STT (precise.txt)");
  }
  if (realtime.trim()) {
    sections.push(`## 실시간 STT (realtime.txt, 환각 줄 제거본 · 보조 자료)\n\n${realtime}`);
    sources.push("실시간 STT (보조)");
  }

  const seconds = recordingSeconds(meetingDir);
  const started = meta.startedAt ? new Date(meta.startedAt) : fs.statSync(meetingDir).birthtime;
  const start = kstParts(started);
  const end = kstParts(new Date(started.getTime() + seconds * 1000));

  const vars = {
    DATE: start.date,
    START_TIME: start.time,
    END_TIME: seconds ? end.time : "?",
    DURATION: seconds ? formatDuration(seconds) : "알 수 없음",
    MODE: meta.mode === "personal" ? "개인 메모" : "회사 업무 회의",
    TOPIC: meta.topic || "(없음)",
    PARTICIPANTS: people.describeParticipants(
      people.cleanParticipants(meta.participants), people.loadPeopleSafe(),
    ) || "(입력 없음)",
    SOURCES: sources.join(", "),
  };
  const template = fs.readFileSync(TEMPLATE_PATH, "utf-8");
  const head = template.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in vars ? vars[k] : m));

  return `${head}\n\n---\n\n# 첨부 원문\n\n${sections.join("\n\n---\n\n")}\n`;
}

// 모델이 지침을 어기고 ```markdown 으로 감싸 오는 경우만 벗긴다.
function unwrapFence(text) {
  const m = text.trim().match(/^```(?:markdown|md)?\n([\s\S]*?)\n```$/);
  return m ? m[1] : text.trim();
}

function runClaude(prompt, { claudeBin, model, timeoutMs, onSpawn }) {
  return new Promise((resolve, reject) => {
    const args = [
      "-p",
      "--model", model,
      "--output-format", "json",
      "--tools", "",
      "--strict-mcp-config",
      "--no-session-persistence",
      "--system-prompt", SYSTEM_PROMPT,
    ];
    // 회의 폴더(Drive)나 저장소가 아니라 임시 디렉터리에서 돌린다 — 프로젝트 설정을 읽지 않게.
    const proc = spawn(claudeBin, args, { cwd: os.tmpdir(), stdio: ["pipe", "pipe", "pipe"] });
    if (onSpawn) onSpawn(proc);

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill("SIGTERM"); }, timeoutMs);

    proc.stdout.on("data", (c) => { stdout += c.toString(); });
    proc.stderr.on("data", (c) => { stderr += c.toString(); });
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err.code === "ENOENT"
        ? new Error(`claude CLI 를 찾을 수 없습니다 (${claudeBin}). CLAUDE_BIN 으로 경로를 지정하세요`)
        : err);
    });
    proc.on("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error(`claude 응답 시간 초과 (${Math.round(timeoutMs / 60000)}분)`));
      let parsed = null;
      try { parsed = JSON.parse(stdout); } catch {}
      if (code !== 0 || !parsed || parsed.is_error) {
        const detail = (parsed && parsed.result) || stderr.trim() || stdout.trim().slice(0, 500);
        return reject(new Error(`claude 실패 (code ${code}${signal ? `, ${signal}` : ""}): ${detail}`));
      }
      resolve(parsed);
    });

    proc.stdin.on("error", () => {});   // 자식이 먼저 죽으면 EPIPE — close 에서 보고한다
    proc.stdin.end(prompt);
  });
}

// summary.md 를 쓰고 { summaryPath, content, costUSD, durationMs } 를 돌려준다.
async function summarizeMeeting(meetingDir, opts = {}) {
  const model = opts.model || process.env.CLAUDE_SUMMARY_MODEL || DEFAULT_MODEL;
  const claudeBin = opts.claudeBin || resolveClaudeBin();
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
  const outPath = opts.outPath || path.join(meetingDir, "summary.md");

  const prompt = buildPrompt(meetingDir);
  const result = await runClaude(prompt, { claudeBin, model, timeoutMs, onSpawn: opts.onSpawn });

  const content = unwrapFence(String(result.result || ""));
  if (!content) throw new Error("claude 가 빈 결과를 반환했습니다");

  // Drive 동기화가 반쯤 쓴 파일을 올리지 않도록 임시 파일에 쓴 뒤 rename 한다.
  const tmp = `${outPath}.tmp`;
  fs.writeFileSync(tmp, content + "\n", "utf-8");
  fs.renameSync(tmp, outPath);

  return { summaryPath: outPath, content, model, costUSD: result.total_cost_usd, durationMs: result.duration_ms };
}

module.exports = { summarizeMeeting, buildPrompt, cleanRealtime, resolveClaudeBin, DEFAULT_MODEL };
