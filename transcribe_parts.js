/**
 * transcribe_parts.js
 *
 * meetings 폴더 내 특정 세션의 part_*.wav 파일들을 각각 whisper-cli로 변환하고,
 * 순서대로 합쳐서 final_transcript.txt로 저장.
 *
 * 사용법:
 *   node transcribe_parts.js <meeting_dir>
 *
 * 예시:
 *   node transcribe_parts.js meetings/20250424_1430
 *
 * 기존 server.js의 설정을 그대로 사용.
 * Gemini 병합은 건너뛰고 whisper-cli 정밀 변환만 수행.
 */

const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");

// ─── 설정 (server.js와 동일) ────────────────────────
const WHISPER_CLI = "build/bin/whisper-cli";
const WHISPER_MODEL = "models/ggml-large-v3-turbo-q5_0.bin";

// ─── 환각 필터 (server.js와 동일) ───────────────────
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

// ─── whisper-cli 실행 (파일 단위) ───────────────────
function runWhisperCli(wavPath, prompt) {
  return new Promise((resolve, reject) => {
    const args = [
      "-m", WHISPER_MODEL,
      "-f", wavPath,
      "-l", "ko",
      "-bs", "5",
      "-bo", "5",
      "--no-timestamps",
    ];
    if (prompt) args.push("--prompt", prompt);

    const stat = fs.statSync(wavPath);
    const sizeMB = (stat.size / 1024 / 1024).toFixed(1);
    const durationMin = Math.ceil(stat.size / (16000 * 2) / 60);
    console.log(`  변환 중: ${path.basename(wavPath)} (${sizeMB}MB, ~${durationMin}분)`);

    const whisper = spawn(WHISPER_CLI, args, { cwd: process.cwd() });
    let stdout = "";
    let stderr = "";
    const lines = [];

    whisper.stdout.on("data", (chunk) => {
      const text = chunk.toString();
      stdout += text;

      const rawLines = text.split("\n").filter((l) => l.trim());
      for (const line of rawLines) {
        const cleaned = line
          .replace(/\[\d{2}:\d{2}[:\.][\d.]+ --> \d{2}:\d{2}[:\.][\d.]+\]\s*/g, "")
          .replace(/\[.*?\]/g, "")
          .replace(/^[\s\-–—]+/, "")
          .trim();
        if (cleaned.length >= 3 && !isHallucination(cleaned)) {
          lines.push(cleaned);
        }
      }
    });

    whisper.stderr.on("data", (chunk) => {
      const msg = chunk.toString().trim();
      stderr += msg;
      // 진행률 표시
      if (msg.includes("progress")) {
        process.stdout.write(`\r  [진행] ${msg.split("progress").pop().trim()}`);
      }
    });

    whisper.on("close", (code) => {
      process.stdout.write("\n");
      if (code === 0) {
        console.log(`  ✅ 완료: ${lines.length}줄 추출`);
        resolve(lines);
      } else {
        reject(new Error(`whisper-cli 실패 (code: ${code}): ${stderr.slice(0, 200)}`));
      }
    });

    whisper.on("error", (err) => reject(err));
  });
}

// ─── 메인 ───────────────────────────────────────────
async function main() {
  const meetingDir = process.argv[2];

  if (!meetingDir) {
    console.log("사용법: node transcribe_parts.js <meeting_dir>");
    console.log("예시:   node transcribe_parts.js meetings/20250424_1430");
    console.log("");

    // meetings 폴더 내 세션 목록 출력
    const MEETINGS_DIR = "meetings";
    if (fs.existsSync(MEETINGS_DIR)) {
      const dirs = fs.readdirSync(MEETINGS_DIR)
        .filter((d) => fs.statSync(path.join(MEETINGS_DIR, d)).isDirectory())
        .sort()
        .reverse();
      if (dirs.length > 0) {
        console.log("사용 가능한 세션:");
        for (const d of dirs) {
          const parts = fs.readdirSync(path.join(MEETINGS_DIR, d))
            .filter((f) => f.startsWith("part_") && f.endsWith(".wav"));
          const metaPath = path.join(MEETINGS_DIR, d, "meta.json");
          let topic = "";
          if (fs.existsSync(metaPath)) {
            try {
              const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
              topic = meta.topic || "";
            } catch {}
          }
          console.log(`  ${MEETINGS_DIR}/${d}  (${parts.length}개 파트${topic ? `, 주제: ${topic}` : ""})`);
        }
      }
    }
    process.exit(1);
  }

  if (!fs.existsSync(meetingDir)) {
    console.error(`❌ 디렉토리를 찾을 수 없습니다: ${meetingDir}`);
    process.exit(1);
  }

  if (!fs.existsSync(WHISPER_CLI)) {
    console.error(`❌ whisper-cli를 찾을 수 없습니다: ${WHISPER_CLI}`);
    process.exit(1);
  }

  if (!fs.existsSync(WHISPER_MODEL)) {
    console.error(`❌ 모델 파일을 찾을 수 없습니다: ${WHISPER_MODEL}`);
    process.exit(1);
  }

  // part 파일 찾기
  const parts = fs.readdirSync(meetingDir)
    .filter((f) => f.startsWith("part_") && f.endsWith(".wav"))
    .sort();

  if (parts.length === 0) {
    console.error(`❌ ${meetingDir}에 part_*.wav 파일이 없습니다.`);
    process.exit(1);
  }

  // meta에서 프롬프트 로드
  let prompt = "";
  const metaPath = path.join(meetingDir, "meta.json");
  if (fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
      const MODE_PROMPTS = {
        company: "회사 업무 회의를 시작하겠습니다. 참석자 여러분 안녕하세요.",
        personal: "개인 메모를 녹음합니다. 일상 대화, 아이디어 정리.",
      };
      prompt = MODE_PROMPTS[meta.mode] || MODE_PROMPTS.company;
      if (meta.topic) prompt += ` 오늘 주제: ${meta.topic}.`;
      console.log(`모드: ${meta.mode}, 주제: "${meta.topic || "없음"}"`);
    } catch {}
  }

  console.log(`\n📂 세션: ${meetingDir}`);
  console.log(`📁 파트 수: ${parts.length}개`);
  console.log(`─────────────────────────────────────\n`);

  const allLines = [];
  const startTime = Date.now();

  for (let i = 0; i < parts.length; i++) {
    const partPath = path.join(meetingDir, parts[i]);
    console.log(`\n[${i + 1}/${parts.length}] ${parts[i]}`);

    try {
      const lines = await runWhisperCli(partPath, prompt);
      allLines.push({
        part: parts[i],
        lines,
        text: lines.join("\n"),
      });

      // 각 파트별 개별 저장
      const partTxtPath = path.join(meetingDir, parts[i].replace(".wav", "_transcript.txt"));
      fs.writeFileSync(partTxtPath, lines.join("\n"), "utf-8");
      console.log(`  💾 저장: ${path.basename(partTxtPath)}`);

    } catch (err) {
      console.error(`  ❌ 실패: ${err.message}`);
      allLines.push({
        part: parts[i],
        lines: [],
        text: "",
        error: err.message,
      });
    }
  }

  // 전체 합본 생성
  const separator = "\n\n" + "=".repeat(60) + "\n";
  const finalParts = [];

  for (const item of allLines) {
    finalParts.push(`[${item.part}]\n${item.text}`);
  }

  const finalText = finalParts.join(separator);
  const finalPath = path.join(meetingDir, "final_transcript.txt");
  fs.writeFileSync(finalPath, finalText, "utf-8");

  // 구분자 없이 순수 텍스트만 합친 버전도 저장
  const plainText = allLines.map((item) => item.text).filter(Boolean).join("\n\n");
  const plainPath = path.join(meetingDir, "final_plain.txt");
  fs.writeFileSync(plainPath, plainText, "utf-8");

  const elapsed = ((Date.now() - startTime) / 1000 / 60).toFixed(1);
  const totalLines = allLines.reduce((sum, item) => sum + item.lines.length, 0);

  console.log(`\n─────────────────────────────────────`);
  console.log(`✅ 전체 완료!`);
  console.log(`  소요 시간: ${elapsed}분`);
  console.log(`  총 ${totalLines}줄`);
  console.log(`  파트별 텍스트: ${parts.map((p) => p.replace(".wav", "_transcript.txt")).join(", ")}`);
  console.log(`  합본 (파트 구분): ${path.basename(finalPath)}`);
  console.log(`  합본 (순수 텍스트): ${path.basename(plainPath)}`);
}

main().catch((err) => {
  console.error(`\n❌ 오류: ${err.message}`);
  process.exit(1);
});