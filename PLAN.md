# 로컬 전용 회의록 파이프라인 전환 계획

> 작성일: 2026-08-29 · 개정 4판: 2026-08-29 (외부 평가 4회 + 실측 검증 + 바이너리 심볼 확인 반영) · 대상 저장소: `meeting-app`

---

## 0. 개정 요약 — 무엇이 바뀌었나

초판은 방향은 유지하되 **전제 몇 개가 실측과 어긋나 있었다.** 구현 전에 반드시 알아야 할 변경점:

| # | 초판 | 개정 | 근거 |
|---|---|---|---|
| 1 | realtime 0바이트 원인 = `\r` 파싱 / 캡처 디바이스 | **`--prompt` 미지원 인자로 프로세스 즉시 종료** | 재현 완료 (§2-1) |
| 2 | "개행 기준 파서가 아무것도 못 건진다" | **거짓.** 개행은 정상. 실패 지점은 **환각 필터** | 실측 (§2-2) |
| 3 | `-oj`로 `precise.jsonl` 직접 생성 | `-oj`는 **파일** 출력. `-of` 경로 지정 후 파싱 필요 | 바이너리 도움말 |
| 4 | 두 STT 시간축은 상대 오프셋으로 해결 | **해결 안 됨.** 캡처 프로세스가 2개 | §4-0 |
| 5 | 일치율이 곧 신뢰도 | **과한 결론.** 정답 전사본 없이는 품질 측정 불가 | §5 |
| 6 | 길이 85~115%가 완료 기준 | 길이는 **안전장치**. 완료 기준은 **CER** | §1 |
| 7 | `precise.txt`가 병합의 기준 원문 | **이미 필터링된 결과.** raw 계층 분리 필요 | §2-3 |
| 8 | ROVER | **ROVER 아님.** `align.js` + local resolver로 개명 | §4-3 |
| 9 | meetings WAV 현재 140MB | **논리 8.58GiB (전부 Drive placeholder)** | §2-4 |
| 10 | 0바이트 realtime 12개 | **15개** | §2-4 |

**3판에서 다시 바뀐 것 (구현 차단 사항 4건):**

| # | 2판 | 3판 | 근거 |
|---|---|---|---|
| 11 | `realtime.jsonl`에 `{t0, t1}`이 있다고 **가정** | **현재 인자로는 존재하지 않는다.** sliding-window 모드는 타임스탬프를 끈다 → `--step 0`(VAD) 전환이 선행 조건 | §2-5 (바이너리 심볼 확인) |
| 12 | 불변조건 1 = "모든 기준 span이 정확히 한 번 등장" | **병합과 모순.** 정상 병합이 전부 위반 처리된다 → 커버리지·배타적 선택으로 재정의 | §4-8 |
| 13 | 품질 게이트 = `merged CER <= precise CER` 단독 | **무효.** 아무것도 병합하지 않아도 항상 통과한다 → 안전성/유효성/기능성 3분할 + 평가 클립 3개 | §5-1 |
| 14 | Phase 1 검증 = `realtime.txt` 0바이트 아님 | **다음 Phase와 모순**(§2-2). 프로세스 생존·readiness·raw stdout으로 변경. **Phase 순서 재배열** | §7 |

**4판에서 다시 바뀐 것 (Phase 2~3 착수 전 정리):**

| # | 3판 | 4판 | 근거 |
|---|---|---|---|
| 15 | `segment_id = part-window-N`, 재출력 시 `revision` +1 | **VAD 모드에는 "같은 윈도우 재출력"이 없다.** iteration마다 새 관찰이 나온다 → **observation(원시) / canonical(안정화) 2계층 분리** | §3-1 |
| 16 | `audio_sample = 파트 오프셋 + ms × 16` | **벽시계 = 오디오 클럭 가정.** 드리프트를 그대로 보존한다 → **파트별 affine 보정**(`scale = 실제 샘플 수 / 활성 녹음 ms`) | §4-0-1 |
| 17 | 후보 B = "단일 캡처 + 구독" (이름만) | **현재 바이너리에 PCM 구독 인터페이스가 없다.** 후보 B는 셋 중 하나를 골라야 하는 **별도 설계 과제** → Phase 3을 **3A/3B/3C로 분할**, 일정 재산정 | §4-0, Phase 3 |
| 18 | 홀드아웃 = C3 1건 | **기본 활성화 판정이 클립 1건에 의존한다** → 유형별 튜닝/홀드아웃 **각 1개, 총 6개** 또는 leave-one-out | §5 |
| 19 | CER 계산 방식 미정의 | 같은 결과가 계산 방식에 따라 통과·실패로 갈린다 → **전처리 규격 고정** (§5-2) | §5-2 |

**5판 (2026-08-29, Phase 0 완료 후 소스 트리 발견):**

| # | 4판 | 5판 | 근거 |
|---|---|---|---|
| 20 | "로컬에 whisper.cpp 소스 트리 없음" | **있다.** `내 드라이브/whisper.cpp`, `v1.8.4-58-g95ea8f9b`, `CMakeCache.txt` 포함 → **증분 빌드 가능**. 재빌드 비용이 clone+full build → **58MB 다운로드**로 떨어진다 | §2-6 |
| 21 | 세그먼트 타임스탬프 상대/절대 = **미결**(Phase 2-1 실측 예정) | **`chunk_relative` 확정.** 코드가 `whisper_full_get_segment_t0`를 그대로 출력한다. `절대 = 헤더 t0 + 세그먼트 t0` | §2-7 |
| 22 | 안 B(VAD) + 후보 A(`--save-audio`)를 **둘 다 채택** | **양립 불가.** VAD 분기에서 WAV writer가 같은 2초 버퍼를 ~20회 중복 기록한다. 두 결정이 서로 모순이었다 | §2-7 |
| 23 | VAD 모드의 컨텍스트 동작 미기재 | `no_context \|= use_vad` — **VAD는 컨텍스트 미유지**. 문맥 연속성 ↓, 환각 전파 ↓ | §2-7 |

---

## 1. 목적

### 한 줄
외부 AI API(Gemini CLI) 의존을 **완전히 제거**하고, **정렬 기반 구간 판정 + 소형 로컬 LLM**으로
"두 전사본 병합"과 "요약"을 100% 로컬에서 처리한다.

### 배경 — 지금 무엇이 문제인가

현재 파이프라인:

```
실시간STT(whisper-stream) ─┐
                          ├─► Gemini CLI가 전문(全文)을 읽고 병합 ─► Gemini가 요약
정밀STT(whisper-cli) ──────┘
```

| # | 문제 | 근거 |
|---|---|---|
| 1 | 회의 전문이 외부로 전송됨 | `20260521_1116/merge_prompt.txt` = **52,518바이트**. 전문이 통째로 나간 물증 |
| 2 | **병합이 아니라 요약이 되어버림** | `20260521_1116`: precise 51KB → merged 5.7KB (**89% 손실**)<br>`20260521_1510`: 49KB → 3.5KB<br>`20260429_1456`: 55KB → 3.9KB |
| 3 | 반대로 팽창하기도 함 | `20260423_1117`: precise 176KB → merged 261KB (LLM 창작/중복) |
| 4 | 비용·속도·오프라인 불가 | 회의 길이에 비례해 토큰 소모 |

문제 2·3이 핵심이다. **전문을 통째로 LLM에 넘기면 출력 길이를 통제할 수 없다.**

### 핵심 아이디어

> 정렬하면 어디가 불일치하는지 위치가 나온다.
> 일치 구간은 LLM을 건너뛰고, 불일치 구간만 앞뒤 문맥을 붙여 소형 LLM에 던진다.

이 방식이 위 문제를 **구조적으로** 푼다:

- 일치 구간은 LLM을 거치지 않으므로 **기준 원문이 바이트 단위로 보존**된다 → 문제 2·3 소멸
- LLM 입력이 전문의 일부, 요청 하나가 수백 자 → **2~4B 소형 로컬 모델로 충분** → 문제 1·4 해결
- 구간이 독립적이므로 **병렬 처리** 가능

> **주의:** "보통 80~90%가 일치한다"는 초판의 전제는 **아직 측정되지 않았다.**
> 실측 쌍이 하나도 없기 때문이다(§2-4). **Phase 6-4 게이트**에서 확정한다.

### 완료 기준 (Definition of Done)

**필수 (하나라도 실패하면 미완):**

1. 코드에서 `gemini` 프로세스 spawn **0건**. 네트워크 차단 상태로 전체 파이프라인 동작
2. `LLM_BASE_URL` 호스트가 `localhost` / `127.0.0.1` / `::1` 이 아니면 **기동 단계에서 거부**
3. 재조립 **불변조건 전부 통과** (§4-8). 하나라도 실패 시 `merged.txt`는 기준본으로 전체 폴백
4. 요약은 `summary.md`로만 생성 (병합 산출물과 분리)
5. 30분 회의 기준, 병합 wall-clock **≤ 5분** *그리고* 정밀 STT 소요 시간 미만
   → 상대 조건만 두면 **정밀 STT가 느릴수록 병합도 느려도 통과**한다. 절대 상한을 함께 건다 (§4-7)

**품질 게이트 (병합 기능의 기본 활성화 조건) — 셋을 모두 만족해야 한다:**

6. **안전성** — 모든 평가 클립에서 `merged CER <= precise CER` (개별 클립 악화 **0건**)
7. **유효성** — 전체 CER가 **엄격히 개선**되거나, `수정 성공 건수 > 새 오류 발생 건수`
8. **기능성** — 최종 산출물에 **precise 이외로 채택된 conflict가 1건 이상** 존재

> **6번 단독은 무효한 게이트다.** 불변조건 실패 시 precise 전체로 폴백하는 설계(§4-8) 때문에
> *아무것도 병합하지 않아도* `merged == precise` → `merged CER == precise CER` 로 **항상 통과**한다.
> 6번은 안전성만 증명하고 병합의 **가치**는 증명하지 못한다. 7·8번이 그 역할을 한다. (§5-1)

> 6~8번을 만족하지 못해도 **프로젝트는 실패가 아니다.** 병합만 기본 비활성화하고
> `정밀 STT + 로컬 요약`으로 1~5번(= 외부 전송 제거라는 본래 목표)은 달성된다. §7 Phase 7 참조.

**완료 기준이 *아닌* 것:**

- ~~`merged.txt` 길이가 `precise.txt` 대비 85~115%~~
  → 길이는 **안전장치**(§4-8)일 뿐 품질 지표가 아니다. 85~115% 안에서도 내용은 전부 바뀔 수 있고,
  정상적인 중복 제거가 85% 아래로 내려갈 수도 있다.

---

## 2. 현재 상태 진단 (실측)

### 2-1. 실시간 STT 0바이트의 진짜 원인 — `--prompt`

**이 빌드의 `whisper-stream`에는 `--prompt` 옵션이 없다.**

```
$ ./build/bin/whisper-stream --prompt "테스트"
error: unknown argument: --prompt
exit code = 0        ← 인자 오류인데 정상 종료로 보고된다
stdout = 0 바이트
stderr = 1705 바이트  ← 에러 전문은 여기 있었다
```

[server.js:119](server.js:119) 가 `if (prompt) args.push("--prompt", prompt)` 를 하는데
`buildWhisperPrompt()`는 **항상 비어있지 않은 문자열**을 반환한다
(`MODE_PROMPTS[mode] || MODE_PROMPTS.company`). 따라서 `--prompt`는 **항상** 붙고,
whisper-stream은 **매 세션 즉시 종료**된다.

세 가지가 겹쳐 장애가 완전히 숨겨졌다:

1. 종료 코드가 **0** → `on("close")` 가 "정상 종료(code: 0)"로 기록
2. 에러 전문은 stderr에 있었으나 [server.js:149](server.js:149) 가 `console.log`로만 출력 → **UI에 노출 안 됨**
3. stdout이 0바이트라 파서가 조용히 아무것도 안 함

> **진단 정보가 없었던 게 아니라 보지 않은 것이다.** stderr UI 노출의 우선순위를 올린다.

**정황상 타임라인** (git 이력이 없어 파일 mtime 기반 *추정*, 확정 아님):

| 시각 | 사건 |
|---|---|
| 04-09 17:53 | `20260409_1753` — realtime 8,402B (마지막 정상) |
| 04-09 18:31 | `server.js` 최종 수정 |
| 04-20 이후 | 전 세션 realtime 0B |

**파생 제약:** 이 빌드는 실시간 STT에 초기 프롬프트(주제·용어집)를 넣을 수 없다.
재빌드하지 않는 한 실시간 전사는 **프롬프트 없이** 돌아간다. → §10 게이트 표 각주 참조.

### 2-2. `--prompt`를 고쳐도 여전히 0바이트다 — 환각 필터

초판 0-4의 *"sliding-window 모드는 `\33[2K\r`로 같은 줄을 덮어쓰므로 개행 기준 파서가
아무것도 못 건진다"* 는 **실측으로 거짓이다.**

`--prompt` 없이 90초 실행한 stdout 실측:

```
LF 개수 = 31    CR 개수 = 60    ESC[2K 개수 = 60
라인 구조   = ESC[2K \r <패딩 100자> ESC[2K \r <텍스트> \n
```

개행은 스텝마다 정상적으로 온다. 현재 파서에 넣으면 **완결 라인 31개를 정상 수신한다.**
실패는 그 다음 단계에서 일어난다:

| 단계 | 결과 |
|---|---|
| `/\[.*?\]\s*(.*)/` 매칭 | **실패** — `ESC[2K` 에는 닫는 `]` 가 없음 → ANSI·패딩이 `text`에 그대로 남음 |
| `isHallucination(text)` | **폐기** — 패딩 공백 100자가 `/(.)\1{3,}/` 에 걸림 |
| ANSI+패딩 제거 후 재판정 | **통과** |

**→ `--prompt`만 제거하면 프로세스는 살아나지만 `realtime.txt`는 여전히 0바이트다.**
반드시 함께 가야 하는 순서:

```
① --prompt 제거  →  ② ANSI/CR/패딩 스트립  →  ③ 그 다음에 필터 적용
```

②를 빼면 ①만 하고 "고쳤다"고 착각하게 된다.

**부수 관찰:** 90초 무음 구간에서 모델이 `감사합니다.` 를 **30회 연속** 출력했다.
환각 필터는 근거 없는 과잉이 아니라 **실측된 현상에 대한 대응**이다.
문제는 필터의 존재가 아니라 **원문을 삭제한다는 것**이다(§2-3).

### 2-3. `precise.txt`는 원문이 아니다

[server.js:276](server.js:276) 은 whisper-cli stdout을 환각 필터로 거른 뒤 저장한다.
따라서 **병합의 "기준 원문"으로 삼을 수 없다.** 다음이 소실된다:

- `trimmed.length < 3` → 3자 미만 전부 삭제 (`네`, `예`, `QA`)
- `/감사합니다\.*$/`, `/고맙습니다\.*$/` → 정상 발화도 삭제
- `/(.)\1{3,}/` → 같은 글자 4회 반복이면 **줄 전체** 삭제

→ 데이터 계층을 분리한다(§3 산출물 계약). 필터는 **삭제가 아니라 표시**로 강등한다.

### 2-4. 환경·데이터

| 항목 | 상태 | 영향 |
|---|---|---|
| `realtime.txt` | **2026-04-20 이후 전 세션 0 바이트 (15개 세션)** | 병합의 한쪽 입력 부재 → 최우선 수리 |
| `sox` | **미설치** | 녹음 현재 동작 불가. `ffmpeg`는 설치됨 |
| `build/bin/whisper-cli` | 실행권한 없음 (`-rw-------`) → **2026-08-29 복구** | **git에는 `100755`로 기록돼 있었다** — 유실은 작업 트리에서만 일어난 Drive 동기화 문제로 **확인**됐다. 재클론하면 정상이다 |
| `build/bin/whisper-stream` | 정상 (SDL2 OK, 마이크 캡처 확인) | — |
| 캡처 디바이스 | **`#0` 하나뿐** (`MacBook Pro 마이크`) | 코드의 `-c 1` 은 SDL 폴백으로 동작하나 제거 대상 |
| whisper-cli 옵션 | `--no-timestamps` 사용 중 | 정밀 전사본에 시간 정보 없음 → 시간 기반 창 정렬 불가 |
| **whisper-stream 시간 정보** | `--step 3000`(sliding-window) = **타임스탬프 출력 없음** | 계획의 `realtime.jsonl {t0,t1}` 전제가 **현재는 성립하지 않는다** → §2-5 |
| whisper.cpp 소스 트리 | **없음** (`build/bin`에 바이너리 2개, `CMakeCache.txt` 없음) | 재빌드하려면 clone부터. 디스크 압박과 충돌 |
| `realtimeLines[].time` | 벽시계(`kstISO()`) | 일시정지/재개 시 오디오 오프셋과 어긋남 |
| **readiness 지연** | `large-v3-turbo`로 `[Start speaking]` 까지 **35초 초과, 90초 내** | UI가 1분 가까이 죽은 것처럼 보임. §10 결정2의 독립 근거 |
| 로컬 LLM 런타임 | ollama·llama.cpp **둘 다 없음** | 새로 도입 필요 |
| **meetings WAV** | **논리 8.58GiB / 47개, 전부 Drive placeholder** (`du` = 16K, 블록 0) | 과거 WAV 재처리 시 8.58GiB 다운로드 필요 |
| 디스크 여유 | **18GiB** (2026-08-29 재측정. 이전 기록 9.1GiB) | 완화됐지만 여유는 아니다: WAV 8.58 + LLM 모델 2.5 + `small` 0.5 + 재빌드 1 ≈ **12.6GiB** |
| `models/` | `ggml-large-v3-turbo-q5_0.bin` (547MB) **하나뿐** | Phase 1-3의 `small`(~500MB)은 **아직 없다. 내려받아야 한다** |
| git 작업 속도 | Drive 마운트 + `node_modules` 635개로 **`git status`가 2분 내 완료되지 않음** | Phase 0-2(`.gitignore`)는 위생 문제가 아니라 **작업 가능성 문제**다 |
| 하드웨어 | Apple M4 Pro / RAM 24GB | 4B급 로컬 LLM은 여유 |
| git | **관찰 오류였다.** 커밋은 **5개 존재**했고, `refs/heads/main`이 2026-04-09부터 **stale lock에 막혀** 있어 `git log`가 "no commits yet"으로 답했을 뿐이다. remote도 있다(`github.com/dogdduddy/meeting-note`) | **2026-08-29 복구 완료** — lock 2개 제거, `main`/`origin/main` → `67ca7e0`. `node_modules` 635개 추적 중단 |

> **검증 데이터 부재:** `realtime`과 `precise`가 **동시에** 채워진 세션이 **하나도 없다.**
> (04-09 이전은 realtime만, 04-20 이후는 precise만)
> → 정렬 알고리즘을 검증할 실제 데이터 쌍이 **지금은 존재하지 않는다.** Phase 5에서 새로 만든다.

> **디스크 경고:** 과거 WAV를 내려받아 재처리하는 계획은 현재 디스크로 **불가능하다.**
> 재처리 대상 세션을 골라 하나씩 받고 지우거나, 외장 저장소를 쓴다.

### 2-5. 실시간 STT에는 지금 **시간 정보가 없다** — 계획의 숨은 전제

계획 전체가 `realtime.jsonl`의 `{t0, t1}`에 의존한다.
시간 겹침으로 가설을 교체하고(§4-1), 시간창으로 정렬한다(§4-4).
**그런데 현재 실행 인자에서는 그 값이 생성되지 않는다.**

현재 인자([server.js:110](server.js:110)~)는 `--step 3000`, 즉 **sliding-window 모드**다.
upstream `stream.cpp`는 `use_vad = (n_samples_step <= 0)` 으로 모드를 정하고
`params.no_timestamps = !use_vad` 로 **sliding-window에서는 타임스탬프 출력을 끈다.**
§2-2의 stdout 실측(텍스트만 있고 `[t0 --> t1]` 없음)이 이와 정확히 일치한다.

**이 빌드의 심볼 확인 — `strings build/bin/whisper-stream`:**

| 발견된 문자열 | 의미 |
|---|---|
| `### Transcription %d START \| t0 = %d ms \| t1 = %d ms` | **VAD 모드 윈도우 헤더가 존재한다** |
| `[%s --> %s]  %s` | 세그먼트별 타임스탬프 출력 경로 존재 |
| `using VAD, will transcribe on speech activity` | VAD 모드 진입 로그 |
| `-sa, --save-audio` | §4-0 후보 A (별건) |

→ **재빌드 없이 `--step 0` 하나로 타임스탬프를 얻을 수 있다.**

**선택지와 결정:**

| 안 | 내용 | 비용 | 판정 |
|---|---|---|---|
| A | `whisper-stream`을 수정해 `{window_start_sample, window_end_sample, segments[]}` JSON 출력 | whisper.cpp clone + cmake 빌드. **로컬에 소스 트리 없음**(§2-4), 디스크 ~1GB 추가 | **폴백** |
| **B** | **`--step 0` VAD 모드로 전환** | 인자 1개. 대신 **지연·분절 품질을 실측 검증해야 함** | **채택 — Phase 2-1** |
| C | 문장 타임스탬프 대신 **처리 샘플 카운터 기반 "가설 윈도우 시간"** 기록 | 정밀도 최하. 창 단위까지만 정렬 가능 | B·A 모두 실패 시 최후 수단 |

> **⚠ 아래 판정은 §2-6·§2-7로 뒤집혔고, §2-8에서 경로 2(재빌드)로 재결정됐다.**
> 아래 표는 그 시점의 분석 기록이다. **현재 결론은 §2-9~§2-11과 §10 결정표를 본다.**
> 외부 평가는 A를 1순위로 권했다. 그 판단은 **소스 트리가 있다는 가정** 위에서 옳다.
> 그러나 이 환경에는 **소스 트리도 `CMakeCache.txt`도 없다**(§2-4).
> A를 선행 조건으로 두면 clone·빌드가 끝날 때까지 **Phase 2가 통째로 막힌다.**
> (디스크는 18GiB로 재측정돼 제약이 완화됐다 — B를 먼저 시험하는 근거는 **소스 부재와 "인자 하나"라는 비용 차이**다) B가 같은 정보를 인자 하나로 주므로 B를 먼저 시험한다.
> **어느 쪽이든 "현재 바이너리를 현재 인자 그대로 쓰면서 문장 타임스탬프를 얻는" 경로는 없다.**

**B의 출력 구조는 sliding-window와 다르다 — 이게 이벤트 스키마를 바꾼다:**

VAD 모드는 같은 윈도우를 계속 덮어쓰지 않는다.
**발화가 감지될 때마다 새 transcription iteration**을 만들고, iteration 하나가 **여러 Whisper 세그먼트**를 낸다.

```
### Transcription 17 START | t0 = 120000 ms | t1 = 128000 ms   ← iteration 헤더 (벽시계 기반)
[00:00:00.000 --> 00:00:02.400]  첫 번째 세그먼트
[00:00:02.400 --> 00:00:05.100]  두 번째 세그먼트
### Transcription 17 END
```

- 서로 다른 iteration이 **시간상 겹칠 수는 있다** (직전 `--length` 만큼을 되짚어 가져오므로)
- 그러나 **같은 `part-window-N`이 다시 출력되는 구조가 아니다** →
  3판의 "재출력 시 `revision` +1"은 VAD 모드에서 **거의 항상 revision 1로 끝난다.**
  → **observation / canonical 2계층으로 분리한다** (§3-1)
- **세그먼트 `[t0 --> t1]`는 chunk 상대 좌표일 가능성이 높다** (upstream은 `whisper_full_get_segment_t0`를 그대로 출력).
  그렇다면 절대 시각 = **iteration 헤더 `t0` + 세그먼트 상대 `t0`** 다.
  → **Phase 2-1에서 이것부터 실측 확인한다.** 상대/절대를 잘못 잡으면 정렬이 통째로 어긋난다

**그리고 VAD 모드의 시간축은 오디오 샘플이 아니다:**

- upstream에서 iteration 헤더의 `t1 = (t_last - t_start)` 즉 **stream 시작 이후 벽시계 ms**이고,
  `t0 = t1 - (버퍼 샘플 수 → ms)` 다. **WAV 샘플 카운터와 드리프트한다.**
- `whisper-stream`은 일시정지/재개마다 **재시작**된다([server.js:511](server.js:511)) → `t_start`가 매번 0으로 리셋.
  → 파트 오프셋을 더하는 것만으로는 부족하다. **파트별 affine 보정이 필요하다 — §4-0-1.**
  원본 ms 값은 **가공하지 않고 그대로** 함께 남긴다.
- VAD 모드는 발화 구간만 처리하므로 **무음 구간 출력이 줄어든다** →
  §2-2의 `감사합니다.` 30회 반복이 완화될 수 있다. 부수 효과이며 **측정 대상**이다.
- `--step 0`에서 `--length`는 **최대 대기 윈도우**로 작동한다. 지연이 UI 요구를 넘는지 실측한다.

**Phase 2-1 게이트 — 셋 다 통과해야 B 확정:**

| # | 조건 |
|---|---|
| a | 세그먼트별 `[t0 --> t1]` 가 stdout에 **실제로** 나온다 |
| b | **세그먼트 타임스탬프가 chunk 상대인지 절대인지 확정** — 헤더 `t0`와 세그먼트 `t0`를 대조해 판정 |
| c | 발화 종료 → 텍스트 도착 지연이 **10초 이내** |
| d | 5분 녹음에서 **발화 누락 없음** (VAD 임계값 `-vth` 튜닝 포함) |
| e | iteration 간 시간 겹침 빈도·크기 측정 → 안정화기 파라미터의 근거 (§3-1) |

하나라도 실패하면 A(재빌드)로 간다. **C는 A까지 실패했을 때만.**

### 2-6. 소스 트리를 찾았다 — §2-5의 비용 전제가 뒤집힌다 (2026-08-29)

`~/…/내 드라이브/whisper.cpp` 에 **whisper.cpp 소스 트리 전체가 있다.**

| 항목 | 상태 |
|---|---|
| 버전 | **`v1.8.4-58-g95ea8f9b`** (git 이력 포함) |
| 소스 | `src/` `include/` `ggml/` `examples/stream/stream.cpp`(18.8KB) 전부 존재 |
| 빌드 트리 | `build/CMakeCache.txt` **존재** → **증분 빌드 가능** |
| `build/bin` | whisper-cli(3,133,336B — meeting-app의 것과 **바이트 크기·타임스탬프 일치**) 등 9개. **`whisper-stream`은 없다** (SDL2 옵션 없이 빌드된 상태 → 재빌드 시 `-DWHISPER_SDL2=ON` 필요) |
| 모델 | `ggml-small.bin`(465MB) · `ggml-base.bin`(141MB) · `ggml-large-v3-turbo.bin`(1.5GB) 등 **논리 5.25GB** |
| **실체화 상태** | **전부 Drive placeholder** (`du` = 0KB). 쓰려면 내려받아야 한다 |
| 내려받을 용량 | 소스+빌드 ≈ **58MB** / `ggml-small.bin` ≈ **465MB** |

> **§2-5는 "로컬에 소스 트리도 CMakeCache.txt도 없다"를 근거로 안 A(재빌드)를 폴백으로 내렸다.**
> **그 근거가 틀렸다.** 재빌드 비용은 clone+full build가 아니라 **placeholder 58MB 다운로드 + 증분 빌드**다.

### 2-7. `stream.cpp` 코드 확인 — 추정이 사실로, 그리고 새 문제 하나

소스가 있으므로 §2-5의 upstream 추정을 **직접 확인**했다 (`examples/stream/stream.cpp`, 행 번호는 위 버전 기준).

**확인된 것 (계획대로였다):**

| 행 | 코드 | 의미 |
|---|---|---|
| 137 | `use_vad = n_samples_step <= 0` | **`--step 0` → VAD 모드** ✅ |
| 141 | `params.no_timestamps = !use_vad` | sliding-window는 타임스탬프 **꺼짐**, VAD는 **켜짐** ✅ |
| 324 | `wparams.single_segment = !use_vad` | VAD는 iteration당 **다중 세그먼트** ✅ |
| 356~360 | `t1 = (t_last - t_start)`, `t0 = t1 - pcmf32.size()/16000×1000` | iteration 헤더는 **벽시계 기반** ✅ (→ §4-0-1 affine 보정 필요) |

**Phase 2-1 게이트 b의 답이 나왔다 — 세그먼트 타임스탬프는 `chunk 상대`다:**

376~379행이 `whisper_full_get_segment_t0(ctx, i)` 를 그대로 출력한다. 이 값은 **이번 추론에 넣은 chunk 기준**이다.

```
절대 시각 = iteration 헤더 t0 + 세그먼트 t0
```

→ `observation` 의 `seg_timebase` 는 **`chunk_relative` 로 고정**한다 (§3-1). Phase 2-1에서는 이 값을 **확인만** 한다.

**새로 발견한 것 — `no_context`:**

142행 `params.no_context |= use_vad` — **VAD 모드는 이전 chunk의 컨텍스트를 쓰지 않는다.**
문맥 연속성이 떨어질 수 있고, 반대로 **환각 전파는 줄어든다**(§2-2의 `감사합니다.` 30회와 관련).
Phase 2-1의 측정 항목에 추가한다.

**그리고 치명적인 것 — `--save-audio`는 VAD 모드에서 깨진다:**

WAV 기록은 메인 루프 **최상단**에 있고 인자는 `pcmf32_new` 다 (241~243행).

```cpp
while (is_running) {
    if (params.save_audio) wavWriter.write(pcmf32_new.data(), pcmf32_new.size());   // 241~243
    ...
    } else {                                    // use_vad 분기
        if (t_diff < 2000) { sleep(100); continue; }      // ← pcmf32_new 갱신 없이 루프 top 복귀
        audio.get(2000, pcmf32_new);                       // 2초마다 "최근 2초"를 통째로 다시 채움
        if (!vad_simple(...)) { sleep(100); continue; }    // ← 여기도 갱신 없이 복귀
    }
}
```

루프는 **100ms 간격**으로 도는데 `pcmf32_new`는 **2초에 한 번**만 갱신된다.
→ **같은 2초 오디오가 약 20회 중복 기록된다.** 무음 구간만이 아니라 **항상** 그렇다.

> **결론: 후보 A(`--save-audio`)와 안 B(`--step 0` VAD)는 양립할 수 없다.**
> 3판·4판은 Phase 2에서 안 B를, Phase 3에서 후보 A를 채택하고 있었다 — **두 결정이 서로 모순이었다.**
> Phase 3A 게이트(중복 기록 검사)가 잡아냈겠지만, 코드로 이미 답이 나왔으므로 지금 정리한다.

*(참고: sliding-window 모드에서는 드롭 시 `audio.clear(); continue;` 후 다음 `audio.get()`이 `pcmf32_new`를
덮어쓰므로 드롭분이 WAV에 안 들어간다 — §4-0의 분석이 맞았다. 대신 정상 구간의 중복 기록은 없다.)*

### 2-8. 재결정 — 세 경로 중 하나 (미결)

§2-6·§2-7로 §2-5의 판정(안 B 채택)과 §4-0의 판정(후보 A 시험)이 **동시에 성립할 수 없게 됐다.**

| 경로 | 내용 | 타임스탬프 | 단일 시간축 | 비용 |
|---|---|---|---|---|
| **1** | 안 B(VAD) 채택 + **`--save-audio` 포기** | ✅ VAD | ❌ → 후보 B 필요 = **결국 재빌드** | 인자 1개 + 나중에 재빌드 |
| **2** | **재빌드 한 번에 해결** — 안 A(타임스탬프 JSON) + B-1(PCM 입력/단일 캡처) | ✅ 직접 설계 | ✅ 같은 빌드에서 | 58MB + 증분 빌드 + `-DWHISPER_SDL2=ON` |
| **3** | sliding-window 유지 + `--save-audio` | ❌ → 안 C(샘플 카운터)로 전락 | ⚠ 드롭분 유실 | 코드 변경 최소, **정렬 품질 최하** |

> **권장: 경로 2.**
> 경로 1은 시간축을 위해 어차피 재빌드로 수렴한다(§4-0 후보 B). 그러면 재빌드를 **두 번 미루는 것**일 뿐이다.
> 재빌드 비용이 58MB 다운로드 + 증분 빌드로 떨어진 지금, **한 번의 빌드로 §2-5 안 A와 §4-0 B-1을 동시에** 끝내는 편이 싸다.
> 경로 3은 정렬 시간축을 포기하는 것이라 §4-4 시간창 정렬 자체가 성립하지 않는다.

> **다만 경로 2는 Phase 2~3의 모양을 바꾼다.** 재빌드가 Phase 2의 선행 조건이 되고,
> Phase 3A(후보 A spike)는 **불필요해진다**(코드로 이미 실패가 확정됐으므로).

**결정: 경로 2 채택 (2026-08-30).** 기준 빌드 확보까지 완료 — §2-9.

### 2-9. 기준 재빌드 검증 완료 (2026-08-30)

패치 전에 **"기존 동작을 그대로 재현하는 빌드"** 부터 확보했다. 패치의 효과를 분리해서 보려면 기준선이 필요하다.

| 항목 | 결과 |
|---|---|
| 소스 위치 | Drive → **`~/whisper.cpp`(로컬 디스크)로 복사.** 1,653 파일 / 29MB / 25분 (placeholder 개별 다운로드라 느림) |
| 모델 | `ggml-small.bin` 465MB → **`~/whisper-models/`(로컬).** 프로젝트 `models/`에는 심볼릭 링크 |
| configure | `-DWHISPER_SDL2=ON -DCMAKE_PREFIX_PATH=/opt/homebrew -DBUILD_SHARED_LIBS=OFF` — cmake 4.3.1에서 정책 우회 불필요했다 |
| 링크 | **완전한 정적은 아니다.** ggml·whisper 는 정적으로 들어가지만 **SDL2 는 여전히 dylib 의존**(`/opt/homebrew/opt/sdl2-compat/lib/libSDL2-2.0.0.dylib`). `BUILD_SHARED_LIBS=OFF` 의 효과는 "ggml/whisper dylib 동반 배포가 불필요해진 것"까지다 |
| 백엔드 | Metal + BLAS(Accelerate) 포함, SDL2 = `sdl2-compat 2.32.70` |
| 빌드 시간 | **18초** (증분은 더 짧다) |
| **바이너리 일치** | whisper-cli **3,133,448B** vs 기존 3,133,336B / whisper-stream **3,079,392B** vs 기존 3,079,216B — **차이 112·176B** |
| 옵션 | 새 `--help` 출력이 기존과 **완전히 동일** |
| end-to-end | `whisper-cli + ggml-small.bin + samples/jfk.wav` **정상 전사** (total 586ms) |

> **바이너리 크기가 100~200바이트 차이로 재현됐다.** 이는 강한 정황이지만 **동일 소스의 증명은 아니다**
> (외부 평가 지적). 크기는 컴파일러·플래그·환경에 따라 얼마든지 우연히 근접할 수 있다.
> 더 확실한 근거는 `--help` 출력이 완전히 일치하고 옵션 집합이 같다는 점, 그리고 이 트리가
> 실제로 `v1.8.4-58-g95ea8f9b` 라는 점이다. **"기준선으로 쓸 만하다"까지가 정당한 결론이다.**
> (처음 빌드한 동적 링크 바이너리는 786KB + `@rpath/libggml*.dylib` 의존이라 배포 방식이 달라진다 →
> `BUILD_SHARED_LIBS=OFF` 로 ggml/whisper 를 정적 링크해 기존과 같은 배포 형태로 맞췄다.
> **완전한 정적 바이너리는 아니다** — SDL2 는 여전히 `libSDL2-2.0.0.dylib` 동적 의존이다.)

**덤으로 확인된 것 — `-oj` JSON 스키마 (Phase 4-1의 입력 계약):**

```json
{ "systeminfo": …, "model": …, "params": …, "result": …,
  "transcription": [
    { "timestamps": { "from": "00:00:00,000", "to": "00:00:11,000" },
      "offsets":    { "from": 0, "to": 11000 },
      "text": " And so my fellow Americans, …" } ] }
```

→ `offsets` 가 **밀리초 정수**다. `precise.jsonl` 변환은 이 필드를 쓴다. 문자열 `timestamps` 는 파싱하지 않는다.

### 2-10. 패치 적용 & 실측 (2026-08-30)

경로 2 패치를 적용했다 (`patches/` 에 diff·헤더·재현 절차 보관).

| 옵션 | 내용 |
|---|---|
| `--json` | stdout 을 NDJSON 으로. **시간은 벽시계가 아니라 샘플 카운터** |
| `--pcm-stdin` | SDL 대신 stdin 에서 f32le mono 16kHz PCM. **SDL 을 초기화하지 않는다** |

```json
{"type":"ready","sample_rate":16000,"mode":"vad","input":"sdl"}
{"type":"window","iter":4,"mode":"vad","t_start_sample":6912,"t_end_sample":166912,
 "segments":[{"t0_sample":6912,"t1_sample":94912,"text":" -감사합니다."}]}
```

**§4-0-1 affine 보정은 "단일 캡처가 연결되면" 필요 없어진다.** 벽시계를 거치지 않으므로 드리프트가 안 생긴다.
**다만 지금은 아직 아니다** — 앱이 여전히 SoX 와 whisper-stream 으로 각각 캡처하므로
샘플 카운터와 WAV 는 서로 다른 시간축이다. `WAV 샘플 수 == stream 샘플 카운터` 가 검증된 뒤에
`sample_mapping.scale` 이 상수 1이 된다. 그 전까지 §4-0-1 은 유효하다.

**검증 (마이크 없이):** `ffmpeg -re` 로 `samples/jfk.wav` 를 PCM 파이프 → sliding·VAD 양쪽 정상.
11초 오디오(176,000 샘플)에 대해 마지막 `t_end_sample` = 172,032 — **카운터가 실제 오디오와 일치**한다.

**검증 (마이크, 40초 · 조용한 환경 · 오디오 미저장):**

| 관찰 | 값 | 함의 |
|---|---|---|
| **readiness** | **1초** (`small`) | `large-v3-turbo` 35초+ 대비 극적. **SLA 20초는 너무 느슨하다 → 5초로 내린다** |
| 캡처 디바이스 | `#0 MacBook Pro 마이크`, 16kHz/mono 협상 성공 | SDL 경로가 패치 후에도 정상 |
| iteration 주기 | **2초** | `t_diff >= 2000` 조건 그대로 |
| 윈도우 크기 | **160,000 샘플(10초 = `--length`)** 고정 | **인접 iteration 이 8초씩 겹친다** — 안정화기 겹침 임계값의 실측 근거 |
| iteration 겹침 | iter 0~3 은 `t_start_sample` 이 **0으로 고정**, iter 4부터 이동 | 같은 구간을 반복 처리한다 → **§3-1 observation/canonical 분리가 실제로 필요하다는 직접 증거** |
| **환각** | **19개 윈도우 전부 `-감사합니다.` (100%)** | 아래 |

> **⚠ 정정 (2026-08-30, §2-13):** 아래 "19/19 환각" 은 **digital-zero PCM 에 대한 결과**였다.
> 그 시점의 마이크 캡처는 전 샘플이 0이었다(§2-13). 정확한 표현은:
>
> **digital-zero PCM 에서 19/19 윈도우가 `-감사합니다.` 로 환각했다.**
> **실제 조용한 방의 아날로그 마이크 입력에 대한 VAD 환각률은 아직 미측정이다.**
>
> readiness·콜백 지연·샘플 카운터 측정은 입력 신호와 무관하므로 **여전히 유효하다.**

> **§2-7의 기대는 (적어도 digital-zero 입력에서는) 맞지 않았다.** "VAD 모드는 `no_context` 라
> 환각 전파가 줄어들 것"이라고 적었으나 무음 40초에서 19/19 전부 환각이 나왔다.
>
**`-vth` 의 의미 — 튜닝 방향을 반대로 잡을 뻔했다 (외부 평가 지적, 소스로 확인):**

`vad_simple` 은 "말하고 있는가" 판정기가 **아니다.** "발화가 끝났는가" 판정기다.

```c
if (energy_last > vad_thold*energy_all) return false;  // 아직 말하는 중 → 전사하지 않음
return true;                                            // 조용해졌다 → 전사 트리거
```

마지막 1초(`energy_last`)가 창 전체 평균(`energy_all`)보다 **충분히 조용할 때** true 를 반환한다.
→ **`vad_thold` 를 올리면 우변이 커져 게이트가 느슨해지고 무음 전사가 늘어난다.**

| 방향 | 효과 |
|---|---|
| `-vth` **↑** (0.6 → 2.0) | 게이트 **느슨** — 무음 전사 **증가**. ✗ 하려던 것과 반대 |
| `-vth` **↓** (0.6 → 0.45 → 0.3) | 게이트 **엄격** — 무음 전사 감소. ✓ **이 방향으로 실험한다** |

조용한 방에서는 `energy_last/energy_all` 이 1 근처에서 흔들리므로 0.6(40% 하락)은 우연히도 자주 충족된다.
0.3(70% 하락)은 훨씬 드물다.

> **실험 설계:** 환각률만 보면 안 된다. 임계값을 낮추면 **실제 발화도 놓친다.**
> 각 값에서 (a) 무음 구간 환각률 (b) **실제 발화 누락률** (c) **발화 종료 → 텍스트 도착 지연**
> 셋을 함께 측정한다. (b)(c)를 재려면 대본이 있는 발화 샘플이 필요하다 → Phase 5 평가 클립과 묶는다.

> 튜닝으로도 안 잡히면 **§3-2 환각 소비 정책이 유일한 방어선**이다.
> 그 정책이 없으면 realtime 쪽 정렬 입력이 통째로 오염된다.

**결정 갱신:**

| # | 갱신 |
|---|---|
| 8 | **경로 2 = 바이너리 패치 완료. 앱 통합은 아직이다.** 아래 주의 참조 |
| 14 | **affine 보정은 "단일 캡처 연결 후" 불필요해진다.** 지금은 아직 필요하다 — 아래 주의 참조 |
| — | `small` readiness SLA = 5초 (**실측 1회뿐인 잠정값**, 실측 1초). hard timeout 은 120초 유지 |

> **⚠ "경로 2 완료"는 과장이었다 (외부 평가 지적).**
> `server.js` 는 아직 `--pcm-stdin` 도 `--json` 도 넘기지 않는다. 여전히 **SoX 와 whisper-stream 이
> 각각 마이크를 잡는다.** 즉 새 샘플 카운터는 **SoX WAV 와 같은 시간축이 아니다.**
> 정확한 상태는 **"whisper-stream 기능 패치 완료, 앱 통합 대기"** 다.
>
> **따라서 §4-0-1 affine 보정을 지금 제거하면 안 된다.** 단일 캡처(§4-0 B-1)가 실제로 연결되고
> `WAV 샘플 수 == stream 샘플 카운터` 가 검증된 뒤에야 `scale = 1` 이 성립한다.
> 그 전까지 §4-0-1 · §3-1 `sample_mapping` · Phase 3B-3 · §8 테스트 1d 는 **모두 유효하다.**

> **SLA 근거 부족:** 5초는 readiness 실측 **1회**(1초)에서 나온 값이다.
> §7 Phase 1-5 는 "5회 측정 → p95 × 2" 를 요구한다. **아직 그 조건을 만족하지 않는다.**

### 2-11. 단일 캡처 수단 — `--pcm-out` (2026-08-30)

**먼저 시도한 것:** `ffmpeg -f avfoundation` 으로 단일 캡처 + 팬아웃(WAV 파일 + stdout PCM).
**실패했다.**

| | 내용 |
|---|---|
| 확인됨 | `Failed to create AV capture input device`. ffmpeg 단독으로도 재현. Homebrew ffmpeg 는 ad-hoc 서명, Info.plist 미바인딩 |
| 확인됨 | 같은 셸에서 whisper-stream(SDL/CoreAudio)은 정상 캡처 |
| 추정 | macOS TCC / AVFoundation 권한 경로 문제 |
| 미확인 | `NSMicrophoneUsageDescription` 부재가 **유일한** 원인인지 (단정하려면 TCC 로그·wrapper 앱 비교 필요) |

**채택한 것:** whisper-stream 이 이미 마이크 권한을 갖고 있으므로 **그 안에서 기록한다.**

```
SDL 콜백 ──┬──► 링 버퍼 ──► 추론 (best-effort, 밀리면 덮어씀)
           └──► bounded queue(60초/3.8MB) ──► writer thread ──► part_NNN.f32
```

**콜백에서 파일을 직접 쓰지 않는다.** 초판 구현은 콜백에서 `fwrite` 했는데, 그러면
디스크·Drive 지연이 **콜백을 밀어 캡처 프레임을 유실**시키고, PCM 과 카운터가 **함께** 빠지므로
"샘플 수 일치" 검사로는 잡히지 않는다. (외부 평가 지적 — 타당했다)

| 항목 | 처리 |
|---|---|
| 큐 overflow | `overflow=true` → 녹음 실패로 표시. 조용히 버리지 않는다 |
| short write / 디스크 부족 | `fwrite` 반환값·`ferror` 확인 → `write_error=true` |
| 카운터 원자성 | `m_total_in` 증가를 **링 버퍼 갱신과 같은 잠금 안으로** 이동 (get 스냅샷과 어긋나지 않게) |
| 정상 종료 | SIGTERM/SIGINT 핸들러 → 플래그 → `SDL 정지 → drain → join → fflush/fclose → 통계` |
| 종료 순서 | 소멸자에서 **SDL 장치를 먼저 닫고** writer 를 정리 (콜백이 닫힌 FILE* 를 만지지 않게) |
| 캡처 시작 시점 | **모델 초기화 이후.** 실패한 시도가 PCM 파일을 만들면 재시도가 앞부분을 덮어쓴다 |

**종료 시 통계 (서버의 녹음 채택 판정 입력):**

```json
{"type":"stats","captured_samples":279552,"queued_samples":279552,
 "written_samples":279552,"overflow":false,"write_error":false,"ok":true}
```

불일치·overflow·write error 면 **exit 7**.

**실측 (마이크 17.5초, SIGTERM 정상 종료):**

| # | 조건 | 결과 |
|---|---|---|
| 1 | `file_size == written × 4` | 1,118,208 == 1,118,208 ✅ |
| 2 | `captured == queued == written` | 279,552 세 값 모두 동일 ✅ |
| 3 | 모든 `t_end_sample <= written_samples` | ✅ |
| 4 | `t_end_sample` 단조 증가 | ✅ |
| 5 | 마지막 window → 파일 끝 | 4,096 샘플(0.256초) — 추론 꼬리 ✅ |

> **이것은 "단일 시간축 수단의 spike 성공"이다. 제품 통합 완료가 아니다.**
> 서버는 아직 이 옵션들을 쓰지 않는다. 아래 검증이 남아 있다:
>
> | # | 남은 검증 | 방법 |
> |---|---|---|
> | 6 | 30분 녹음에서 `PCM 길이 / 활성 벽시계` 오차 ≤ 1% | 서버 통합 후 end-to-end |
> | 9~14 | part offset, CPU 폴백, SIGKILL 표시, fixture/replay, 파서 단위 테스트 | 서버 통합과 함께 |

### 2-12. 장애 주입 검증 (2026-08-30) — 검증 7·8 통과

**초판 큐는 lock-free 가 아니었다.** writer 가 16,384개를 원소 단위로(원소마다 `%`) 복사하는 동안
`m_wq_mutex` 를 쥐고 있었고 콜백도 같은 mutex 를 기다렸다. 콜백은 notify 까지 잠금 안에서 했다.
→ **writer 지연이 콜백을 막을 수 있었다.** (외부 평가 지적 — 타당했다)

**PCM writer 큐 경로를 lock-free SPSC 로 교체:** 인덱스를 단조 증가시키고
`head`(콜백만 쓰기)/`tail`(writer만 쓰기)을 atomic 으로 공개한다.
콜백은 `용량 확인 → memcpy 최대 2회 → head release store → 카운터` 만 한다.

> **표현 주의:** 바뀐 것은 **PCM writer 큐 경로에서 mutex 와 파일 I/O 를 제거한 것**이다.
> **STT 오디오 링 버퍼의 mutex(`m_mutex`)는 그대로 유지된다** — upstream 구조이고,
> 콜백과 `get()` 이 링 버퍼를 공유하기 때문이다.
> 따라서 "콜백 전체가 wait-free" 라고 말할 수 없다. 아래 실측은
> **PCM writer 가 콜백을 막지 않는다**는 증거이지 형식적 wait-free 의 증명이 아니다.

**테스트 훅** — **제품 빌드에는 컴파일되지 않는다.** `MEETING_APP_TEST_HOOKS` 아래에만 있다:
`WHISPER_PCM_QUEUE_SEC`(큐 축소) · `WHISPER_PCM_FAIL_AFTER`(short write 주입)

```bash
cd ~/whisper.cpp
cmake -B build-test -DCMAKE_BUILD_TYPE=Release -DWHISPER_SDL2=ON \
  -DCMAKE_PREFIX_PATH=/opt/homebrew -DBUILD_SHARED_LIBS=OFF \
  -DCMAKE_CXX_FLAGS="-DMEETING_APP_TEST_HOOKS"
cmake --build build-test -j8 --target whisper-stream
```

**Phase 3 통합 상태 (2026-08-30):** server.js 배선 완료, `npm test` 23개 통과.
`beginPart()` 가 readiness 를 기다린 뒤에만 녹음 시작을 표시하고, `finishPart()` 가
`stats/exit/파일크기` 를 검사해 통과한 part 만 WAV 로 변환한다. SoX 제거됨.
**남은 것: 마이크 pause/resume 실측과 30분 end-to-end 오차 ≤ 1%.**

제품 바이너리에 훅이 없는지 확인: `strings build/bin/whisper-stream | grep -c WHISPER_PCM_` → **0**

| 케이스 | captured | queued | written | overflow | write_error | exit | **cb_max** | cb_avg |
|---|---|---|---|---|---|---|---|---|
| A 정상 | 214,016 | = | = | false | false | 0 | **29.5µs** | 3.74µs |
| B writer 영구 차단(FIFO) | 215,040 | = | 2,048 | false | true | **7** | **38.0µs** | 3.59µs |
| C 큐 2초 → overflow | 221,184 | **32,768** | 0 | **true** | true | **7** | **329.5µs** | 3.76µs |
| D short write 주입 | 103,424 | = | **80,000** | false | **true** | **7** | **32.3µs** | 4.54µs |

> **검증 7 통과:** writer 가 **영구 차단된 상태(B)에서도 콜백 최대 38µs** 로, 정상(29.5µs)과 같은 자릿수다.
> PCM writer 는 콜백을 막지 않는다.
>
> **검증 8 통과:** 세 장애 모두 `ok=false` + `exit 7`. **어디서 유실됐는지 구분된다** —
> overflow 는 `captured > queued`, short write 는 `queued > written`.
>
> **D 는 한 번 고쳤다.** 초판 훅은 `fwrite` 를 전량 호출한 뒤 반환값만 줄여서
> **파일에는 전량이 기록됐다** — `file_size == written × 4` 를 검증하지 못하는 가짜 테스트였다.
> (외부 평가 지적 — 타당했다) `fwrite` 에 넘기는 길이 자체를 자르도록 고친 뒤:
> `queued 103,424 > written 80,000`, `write_error=true`, **`file_size 320,000 == 80,000 × 4`**, exit 7.

**종료시간 충돌 해소 (실측):** whisper-stream 의 drain 유예는 5초, 서버의 SIGTERM 유예는 3초였다.
→ 서버가 stats·exit 7 을 받기 전에 SIGKILL 했을 것이다. **서버 유예를 8초로 올렸다.**
sink 를 영구 차단하고 SIGTERM 을 보낸 실측: **SIGTERM → 종료 5초, exit 7, `ok=false`** — 8초 안에 들어온다.

**추가로 발견해 고친 것 — drain 무한 대기:**
sink 가 영구 블로킹되면 `stop_pcm_out()` 의 `join()` 이 돌아오지 않아 **프로세스가 종료되지 못했다**
(테스트 B 최초 실행에서 실제로 멈췄다). → **5초 유예 시간**을 두고, 초과 시 `write_error` 로 표시하고
스레드를 detach 한 뒤 통계만 남기고 `_Exit(7)` 한다 (writer 가 아직 쓰는 `FILE*` 를 다시 건드리지 않기 위해).

**함께 고친 것:**

| 항목 | 내용 |
|---|---|
| `resume()` 순서 | SDL unpause 전에 `m_running = true`. 반대면 **첫 콜백들이 버려진다** (captured 에도 안 잡힘) |
| `resume()` 반환값 | 확인하지 않고 있었다 → 실패 시 `ready` 를 내지 않고 pcm-out 정리 후 종료 |
| 모델 로딩 중 SIGTERM | 로딩 후 잠깐 캡처를 시작할 수 있었다 → 초기화 직후 종료 플래그 확인 |
| `fflush`/`fclose` 실패 | `ok=false` 만 되고 `write_error` 는 false 로 남았다 → `m_werror` 도 세운다 |
| 콜백 계측 | `cb_count` / `cb_max_us` / `cb_avg_us` 를 stats 에 포함 (위 표의 근거) |

### 2-13. 마이크 pause/resume 실측 (2026-08-30) — 구조 통과, 신호 실패

2 part × 35초, 사이 5초 일시정지. 회의 폴더 `meetings/20260830_202321`
(**문제 증거이므로 원인 확정 전까지 삭제하지 않는다**).

**통과 — 캡처 시간축·파일 크기·part offset·pause 제외:**

| 항목 | part 0 | part 1 |
|---|---|---|
| status / exit / signal / forcedKill | accepted / 0 / null / false | accepted / 0 / null / false |
| statsCount / parse error | 1 / 0 | 1 / 0 |
| captured = queued = written | **562,176** | **563,200** |
| PCM bytes = written × 4 | 2,248,704 ✅ | 2,252,800 ✅ |
| WAV frames = written | ✅ | ✅ |
| sampleOffset | 0 | **562,176** (= part0.written) ✅ |
| observation `part_sample_offset` | 0 | 562,176 ✅ |
| absolute = offset + relative | 12/12 ✅ | 12/12 ✅ |
| 활성 벽시계 vs 녹음 | 35.00s / 35.14s (+0.4%) | 35.00s / 35.20s (+0.57%) |
| cb_max | 134.0µs | 201.9µs |

`full.wav` 1,125,376 프레임 = 562,176 + 563,200 정확히 일치.
part 1 첫 absolute(562,304) > part 0 마지막(559,104) — **5초 일시정지 공백은 오디오에 포함되지 않았다**.
회의 폴더에 `.f32` 없음(로컬 작업 경로에만), 최종 상태 `idle`, 서버 로그 예외 없음, 잔여 프로세스 0.

**실패 — 실제 마이크 신호:**

```
full.wav : 1,125,376 샘플 / RMS 0.0 / peak 0
part PCM : 0 이 아닌 샘플 0개
```

**전 샘플이 digital zero** 다. 조용한 것이 아니라 값이 0이다.
`precise.txt`·`merged.txt` 가 0바이트인 이유이고, `realtime.txt` 의 `-감사합니다.` 반복은 무음 환각이다.
서버를 거치지 않고 whisper-stream 을 직접 실행해도 같다 — SDL 은 `MacBook Pro 마이크` 를 열고
16kHz/mono 협상까지 성공하는데 샘플이 전부 0이다.

| 항목 | 상태 |
|---|---|
| macOS 마이크 권한 | **유력한 원인이나 아직 미확정** (TCC 가 거부 대신 무음을 주는 동작) |
| 하드웨어 입력 레벨 | 미확인 — 시스템 설정 → 사운드 → 입력에서 확인 필요 |
| 실행 호스트 앱 권한 | 미확인 — CLI 바이너리가 아니라 이를 실행한 호스트 앱에 귀속된다 |
| **30분 end-to-end** | **보류.** digital-zero 로 30분을 돌리면 시간축은 재도 녹음은 검증되지 않는다 |

**이전 마이크 측정들도 같은 상태였을 가능성이 높다.** §2-10·§2-12 의 `-감사합니다.` 결과는
digital-zero 입력에 대한 것으로 다시 읽어야 한다(§2-10 정정 주석 참조).
readiness·콜백 지연·카운터 일치는 입력 신호와 무관하므로 유효하다.

### 2-14. no-signal 게이트 (2026-08-30)

이번 실측에서 **구조 조건이 전부 정상이라 서버가 digital-zero PCM 을 accepted 로 처리했다.**
실제 회의에서 같은 일이 생기면 회의 전체를 잃는다. 제품에 게이트를 넣었다.

**whisper-stream — 신호 지표를 writer thread 에서 계산한다** (오디오 콜백이 아니다):

```json
{"type":"stats", …, "signal_nonzero_samples":0, "signal_nonfinite_samples":0,
 "signal_peak_abs":0.00000000, "signal_rms":0.00000000}
{"type":"level","written_samples":51200,"signal_nonzero_samples":0,"signal_peak_abs":0.0,"signal_rms":0.0}
```

**누적 지표만으로는 녹음 도중 신호 유실을 못 잡는다.** 시작 직후 nonzero 가 하나라도 있으면
누적 nonzero > 0 이 끝까지 유지되므로, 29분이 digital zero 여도 accepted 된다.
→ `level` 에 **1초 구간 지표**(`interval_*`)를 함께 낸다. writer 가 누적과 구간을 같은 잠금 안에서
갱신하고, reporter 가 매초 구간 snapshot 을 가져간 뒤 구간 값만 reset 한다.
서버는 **연속 zero 구간의 샘플 수**를 누적해 3초를 넘으면 `missing`, 이후 nonzero 가 오면 `restored` 다.

`level` 은 **전용 reporter 스레드**가 1초 간격으로 낸다. 추론 루프 안에서 내면
`--step 3000` 기준 3초+추론 지연 간격이 되어 "3초 내 경고" 를 보장할 수 없다.
모든 NDJSON 출력(ready/window/stats/level)은 **하나의 mutex 로 직렬화**한다 — 줄이 섞이면 안 된다.

**신호 지표는 writer thread 가 `fwrite` 로 실제 기록에 성공한 `w` 개만 집계**하고,
로컬 누적 후 `m_metric_mutex` 로 publish 한다. 일반 `double` 을 녹음 중에 읽으면 data race 다.

**서버 채택 규칙:**

| 조건 | 판정 |
|---|---|
| `signal_nonfinite_samples > 0` | **rejected** (NaN/Inf) |
| `written_samples ≥ 3초` 이고 `signal_nonzero_samples === 0` | **rejected** (마이크 입력 없음) |
| 3초 미만의 digital zero | 판정하지 않음 (우연히 0일 수 있다) |
| stats 에 신호 지표가 **없음** | **rejected** — 구형 바이너리면 게이트가 조용히 우회된다 |
| **녹음 중** 연속 3초 digital zero | `mic-signal: missing` 경고 + 유실 구간 기록. hard reject 는 아니다 |
| 유실 후 신호 회복 | `mic-signal: restored` — mic 전용 배너만 해제한다 |
| `nonzero + nonfinite > written` | **rejected** (지표 자체가 모순) |
| `0 < peak < 0.001` | **경고만** (`low-signal`). hard reject 하지 않는다 |

`level` 이벤트로 3초 내에 UI 에 *"마이크 입력 신호가 감지되지 않습니다"* 를 띄우고,
`capture_report.json` 에 `signal` 지표와 `warnings` 를 남긴다.

---

## 3. 목표 아키텍처

```
[마이크]  ── 단일 캡처 (§4-0) ──► PCM 원본
   │                                │
   ├─► 실시간 STT ──► realtime.jsonl │  (녹음 중 즉시 append, append-only)
   │   {segment_id, revision, event, │
   │    audio_start_sample, ...}     │  ← §3-1
   │                                 ▼
   │                            full.wav
   │                                 │
   │                                 ▼
   │                           whisper-cli
   │                        (타임스탬프 유지, -oj → 파일)
   │                                 │
   │                          precise.raw.json  ← 절대 수정 금지
   │                                 │
   │                          precise.jsonl     ← 내부 표준 세그먼트
   └─────────────┐                   │
                 ▼                   ▼
     ┌──────────────────────────────────────┐
     │ lib/align.js   (순수 로컬, LLM 없음)   │
     │  1. NFC 정규화 (원문 span 매핑 유지)   │
     │  2. 시간창 분할 (60초 ± 오버랩)        │
     │  3. 음절 시퀀스 정렬 (Myers diff)      │
     │  4. equal / replace / ins / del       │
     │  5. 인접 불일치 병합 → "섬"            │
     └───────────────┬──────────────────────┘
                     │ 불일치 섬
                     ▼
     ┌──────────────────────────────────────┐
     │ lib/resolver.js  →  로컬 소형 LLM      │
     │  섬 단위 판정 (JSON Schema 강제)       │
     │  실패 시 규칙 기반 폴백 (기준본 채택)   │
     └───────────────┬──────────────────────┘
                     ▼
     ┌──────────────────────────────────────┐
     │ lib/merge.js  재조립 + 불변조건 검증    │
     │  위반 시 merged.txt 전체를 기준본으로   │
     └───────────────┬──────────────────────┘
                     ▼
        merged.txt  +  merge_report.json
                     │
                     ▼
     ┌──────────────────────────────────────┐
     │ lib/summarize.js  (map-reduce)        │
     └───────────────┬──────────────────────┘
                     ▼
                summary.md
```

### 산출물 계약 (데이터 계층 분리)

**병합의 기준본은 `precise.txt`가 아니라 `precise.jsonl`이다.**

| 파일 | 성격 | 규칙 |
|---|---|---|
| `precise.raw.json` | whisper-cli `-oj` 원출력 | **절대 수정·삭제 금지.** 모든 것의 출처 |
| `precise.jsonl` | 내부 표준 세그먼트 `{t0, t1, text, suspected_hallucination}` | raw에서 생성. **삭제 없음, 표시만** |
| `realtime.observations.jsonl` | whisper-stream **원시 관찰** (§3-1) | **절대 수정 금지.** stdout에서 파싱한 그대로. `realtime` 쪽의 raw 계층 |
| `realtime.jsonl` | **canonical 이벤트 로그** (§3-1) | **append-only.** 안정화기가 발행. 읽을 때 `segment_id + revision`으로 접는다 |
| `precise.txt` | 사람이 보는 표시용 | jsonl에서 생성. 필터는 여기서만 적용 |
| `realtime.txt` | 사람이 보는 표시용 | 〃 |
| `merged.jsonl` | 블록별 최종 결과 `{span, source, text, from_hallucination_flagged, invariants}` | **요약의 입력은 이것이다** (§4-9). `merged.txt`는 여기서 생성 |
| `merged.txt` | 최종 병합 결과 (표시·배포용) | `merged.jsonl`의 `text` 연결 |
| `merge_report.json` | 구간별 `(A안, B안, 채택안, source, 불변조건 결과)` | UI 하이라이트용 |

> 환각 필터는 **원문 삭제가 아니라 `suspected_hallucination: true` 플래그**로 내린다.
> `realtime.txt`를 종료 시 한 번만 저장하는 현재 방식은 앱이 죽으면 전부 유실된다(§2-1이 그 사례).

### 3-1. 실시간 기록 — **observation / canonical 2계층**

`{t0, t1, text, committed}` 만으로는 **이전 가설의 교체**를 표현할 수 없다.
그렇다고 3판처럼 `segment_id = part-window-N` 에 `revision`을 붙이는 것도 **틀렸다.**

> **왜 틀렸나:** 그 모델은 sliding-window(같은 윈도우를 계속 덮어씀)를 전제한다.
> 그런데 채택한 `--step 0` VAD 모드는 **발화마다 새 iteration을 만든다**(§2-5).
> 같은 `part-window-N`이 다시 출력되는 일이 없으므로 **revision은 거의 항상 1로 끝난다** —
> 스키마가 표현하려던 "가설 교체"가 실제로는 한 번도 기록되지 않는다.
> **`revision`은 Whisper가 준 윈도우의 revision이 아니라, 안정화기가 만든 canonical 세그먼트의 revision이어야 한다.**

**계층 1 — `realtime.observations.jsonl` (원시 관찰, 절대 수정 금지)**

stdout에서 파싱한 것을 **해석 없이** 그대로 적는다.

```json
{
  "observation_id": "part-000-iter-0017-seg-01",
  "part": 0,
  "transcription_iteration": 17,
  "whisper_segment_index": 1,
  "iter_header_t0_ms": 120000,
  "iter_header_t1_ms": 128000,
  "seg_t0_raw_ms": 2400,
  "seg_t1_raw_ms": 5100,
  "seg_timebase": "chunk_relative",
  "text": "...",
  "wall_clock": "2026-08-29T14:03:11+09:00"
}
```

| 필드 | 규칙 |
|---|---|
| `observation_id` | `part-<파트> + iter-<iteration> + seg-<세그먼트 인덱스>`. **stdout 구조를 그대로 반영** |
| `iter_header_*_ms` | `### Transcription N START` 헤더 값. **벽시계 기반**(§2-5) |
| `seg_*_raw_ms` | `[t0 --> t1]` 원본 값. **가공 금지** |
| `seg_timebase` | **`chunk_relative` 로 확정** (§2-7 코드 확인). `절대 = iter_header_t0_ms + seg_t0_raw_ms`. 필드는 남긴다 — 재빌드로 출력 형식을 바꾸면(경로 2) 값이 달라질 수 있다 |

**계층 2 — `realtime.jsonl` (canonical 이벤트, append-only)**

안정화기(`lib/stt.js`)가 관찰들을 겹침 판정·중복 제거해 **자기가 만든 세그먼트**로 발행한다.

```json
{
  "segment_id": "part-000-seg-0031",
  "revision": 2,
  "event": "commit",
  "based_on": ["part-000-iter-0017-seg-01", "part-000-iter-0018-seg-00"],
  "audio_start_sample": 1920000,
  "audio_end_sample": 2048000,
  "sample_mapping": { "raw_ms": 120000, "pre_correction": 1920000, "scale": 0.99987, "post_correction": 1919750 },
  "text": "...",
  "suspected_hallucination": false,
  "hallucination_evidence": null
}
```

| 필드 | 규칙 |
|---|---|
| `segment_id` | **안정화기가 부여한다.** whisper의 iteration 번호와 무관 |
| `revision` | **canonical 세그먼트**가 갱신될 때 +1 (겹치는 후속 iteration이 더 나은 텍스트를 주었을 때) |
| `event` | `hypothesis` / `commit` / `retract` |
| `based_on` | 이 canonical을 만든 **observation id 목록.** 원시 계층으로 되짚을 수 있어야 한다 |
| `audio_*_sample` | **정렬이 쓰는 유일한 시간축.** 계산은 §4-0-1 affine 보정 |
| `sample_mapping` | 보정 전/후 값과 `scale`을 남긴다 — 드리프트를 사후 검증할 수 있어야 한다 (§4-0-1) |

**읽기 규칙:** `segment_id` 별로 `revision` 최대값만 취하고, 그 이벤트가 `retract`이면 버린다.
`realtime.txt`(표시용)는 접기 결과 중 `commit` 만으로 생성한다.

> **이 분리의 값어치:** 안정화 규칙(겹침 임계값·commit 지연)을 나중에 바꿔도
> **observation을 다시 재생(replay)해서 canonical만 재생성**할 수 있다. 녹음을 다시 하지 않아도 된다.
> Phase 2 이후의 튜닝은 전부 이 replay 위에서 한다.

### 3-2. `suspected_hallucination` 소비 정책

raw를 보존한다는 결정(§2-3)만으로는 부족하다. **누가 이 플래그를 어떻게 읽는지**가 정의돼야 한다.
`감사합니다.` 30회 연속 출력(§2-2)을 그대로 정렬에 넣으면 **거대한 불일치 섬 하나**가 만들어지고,
resolver가 그 섬 전체를 LLM에 던지게 된다 — 정확히 §1 문제 2·3의 재현이다.

| 소비자 | 정책 |
|---|---|
| `precise.raw.json` / `realtime.jsonl` | **무조건 보존.** 삭제·수정 없음 |
| `precise.txt` / `realtime.txt` (표시용) | **숨김 가능** (설정으로 토글) |
| `align.js` — **precise 쪽** | **제외하지 않는다.** precise는 기준본이고, §4-8 커버리지 불변조건상 전 범위가 출력돼야 한다. 플래그는 리포트에만 기록 |
| `align.js` — **realtime 쪽** | **정렬 입력에서 제외한다.** realtime은 보조 증거이므로(§4-3) 제외해도 기준본이 손상되지 않는다. 제외 사실을 `merge_report.json`에 남긴다 |
| `resolver.js` | 섬 안에 플래그가 있으면 프롬프트에 *"A 후보는 무음 구간 반복 출력으로 의심됨"* 을 명시하고 **precise 쪽 판정을 허용** |

**판정은 단일 규칙으로 하지 않는다.** 아래 증거를 함께 기록하고 조합한다.

| 증거 | 필드 | 수집 시점 |
|---|---|---|
| 동일 텍스트 연속 반복 횟수 | `repeat_count` | 실시간(파서) |
| 같은 윈도우에서의 재출현 | `same_window_recurrence` | 실시간(파서) |
| 문자 반복 패턴 적중 | `pattern_hits` | 실시간(파서) |
| 해당 구간 오디오 RMS(무음 여부) | `rms_dbfs` | **후처리** — `full.wav` 확보 후 Phase 6에서 채움 (실시간에는 채우지 않고 `null`) |

→ 이 값들을 `hallucination_evidence`에 담는다. **필터 규칙 하나로 삭제하지 않는다** (§2-3 재발 방지).

### 새로 만들 파일

| 파일 | 책임 |
|---|---|
| `lib/align.js` | 정렬·블록 산출. **LLM과 무관** → 단위 테스트 가능 |
| `lib/llm.js` | 로컬 LLM HTTP 클라이언트 (localhost 강제 / 타임아웃 / 재시도 / 동시성 / 스키마 검증) |
| `lib/resolver.js` | 섬 단위 판정 프롬프트 + 폴백 규칙 |
| `lib/merge.js` | 재조립 + 불변조건 검증 |
| `lib/summarize.js` | map-reduce 요약 |
| `lib/audio.js` | 녹음/concat 추상화 |
| `lib/stt.js` | whisper-stream stdout 파서 → **observation 발행** + **안정화기**(canonical 이벤트) (§3-1) + whisper-cli `-oj` 파서 |
| `lib/timeaxis.js` | 파트별 affine 보정 (`scale` 산출 / 샘플 환산 / 잔여 오차 판정) — §4-0-1 |
| `tools/replay-observations.js` | `observations.jsonl` → canonical 재생성. **안정화 파라미터 튜닝 전용** (§3-1) |
| `tools/merge-offline.js` | 기존 데이터로 병합만 재실행 (검증용 CLI) |
| `tools/eval-cer.js` | 정답 대비 CER 3종(안전성·유효성·기능성) / 오류 유형 / LLM 처리 비율 리포트 (§5-1) |
| `test/` | §8 테스트. `fixtures/sliding-window.raw` · `fixtures/vad.raw` (**둘 다 실측 캡처본, 형식이 다르므로 분리**), span 매핑·커버리지·재조립 property test |

> **개명:** 초판의 `lib/rover.js` → **`lib/align.js`**. 이유는 §4-3.

### 삭제할 것

- `runGeminiMerge()` (server.js:301~)
- `runGeminiSummary()` (server.js:378~)
- `package.json`의 `"whisper.cpp + Gemini CLI"` 설명
- server.js의 `--prompt`([server.js:119](server.js:119)) · `-c 1`([server.js:117](server.js:117)) 인자

---

## 4. 알고리즘 상세

### 4-0. 단일 오디오 시간축 (선행 조건)

**현재는 `whisper-stream`과 `sox`가 마이크를 각각 별도 프로세스로 캡처한다.**
시작 순서마저 다르다:

| 경로 | 순서 | 위치 |
|---|---|---|
| 시작 | whisper-stream **먼저** → sox | [server.js:467](server.js:467) → [480](server.js:480) |
| 재개 | sox **먼저** → whisper-stream | [server.js:511](server.js:511) → [512](server.js:512) |

상대 오프셋을 기록해도 **두 시간축의 시작 오차·드롭·지연은 사라지지 않는다.**
일시정지 구간 오프셋도 벽시계가 아니라 **실제 WAV 샘플 수**로 누적해야 한다.

**후보 A — `whisper-stream --save-audio` 재사용**

이 빌드에 `-sa, --save-audio` 가 존재한다. stream이 실제로 들은 WAV를 저장하고 그것을 정밀 STT에 넣는다.

*그대로 채택하면 안 되는 이유:*

- 바이너리에 `WARNING: cannot process audio fast enough, dropping audio` 문자열이 있다.
  upstream `stream.cpp`에서 `wavWriter.write()`는 **메인 루프 최상단**에 있고 인자는 직전 반복의
  `pcmf32_new`인데, 드롭 분기는 `audio.clear(); continue;` 후 다음 `audio.get()`이 이를 **덮어쓴다.**
  → 드롭된 백로그는 WAV에 도달하지 못할 가능성이 높다. (이 빌드는 4/3자라 master와 일치 보장 없음)
- **의미 구분이 중요하다:**
  - 저장 WAV와 실시간 전사는 **같은 누락을 공유**하므로 → *정렬 시간축은 맞을 수 있다*
  - 그러나 **회의 원본 녹음 자체가 누락**된다 → *기록 프로그램의 기준 파일로는 위험하다*
- 출력 파일명이 `%Y%m%d%H%M%S.wav` 고정이고 **CWD**에 쓴다. 현재 spawn은 `cwd: __dirname`이므로
  프로젝트 루트에 떨어진다.
  → **파일을 나중에 옮기지 않는다.** `spawn(..., { cwd: currentMeetingDir })` 로 **처음부터 회의 디렉토리에 쓴다.**
    (이동 방식은 경합·이름 충돌·부분 기록 상태에서 깨진다. 옮길 대상이 없는 게 가장 안전하다)

**결정:** 코드 독해로 판정하지 않는다. **Phase 3에서 장시간 부하 테스트**로 판정하고,
**드롭 경고가 한 번이라도 발생하면 실패 처리**한다.

**후보 A 시험 조건 — 아래를 전부 만족해야 채택한다:**

| # | 조건 | 이유 |
|---|---|---|
| 1 | **SoX 캡처를 완전히 중단**한 상태에서 시험 | 두 캡처를 병행하면 드롭 여부 판정이 오염된다 |
| 2 | `--save-audio` WAV가 **`full.wav`의 유일한 원천** | 이중 원천은 "어느 쪽이 회의 원본인가"를 흐린다 |
| 3 | 프로세스 **종료 후** timestamp 파일명을 정확히 식별 (시작 시각 기록 + 회의 디렉토리 내 신규 `*.wav` 매칭) | 이름을 미리 계산해 추측하면 1초 차이로 어긋난다 |
| 4 | 드롭 경고 0회 **그리고** `WAV 샘플 수 / 벽시계 활성 녹음 시간` 오차 **≤ 1%** | 경고 없이 조용히 누락될 수 있다. 경고만 믿지 않는다 |
| 5 | 하나라도 실패하면 **그 회차 산출물을 정상 회의 원본으로 채택하지 않는다** | 검증 실패본이 회의록으로 남는 것이 최악이다 |

**후보 A는 VAD 모드와 결합하면 위험한 게 아니라 그냥 깨진다 (§2-7 코드 확인):**

> WAV writer가 루프 최상단에서 `pcmf32_new`를 쓰는데 VAD 분기는 그 버퍼를 2초에 한 번만 갱신하고
> 루프는 100ms마다 돈다 → **같은 2초가 ~20회 중복 기록된다.**
> 아래 서술은 코드 확인 전의 것이며, "가능성"이 아니라 **확정**이다.

**(코드 확인 전 서술) 후보 A는 VAD 모드와 결합할 때 더 위험해진다:**

upstream VAD 분기는 최근 2초 버퍼를 반복 조회하며 speech를 찾고, 감지되면 직전 `--length` 구간을 다시 가져온다.
그런데 WAV writer는 **메인 루프 위쪽에서 직전 버퍼를 쓴다.**
→ 무음 구간에서 **겹친 오디오가 반복 기록**되거나 **WAV 길이가 실제 시간과 어긋날** 수 있다.
§4-0 시험 조건 4의 1% 게이트가 이를 잡겠지만,
**후보 A의 실패 확률을 낮게 잡으면 안 된다.** 일정 산정에 그 전제를 넣지 않는다(Phase 3).

**후보 B — 단일 캡처 + 스트림 구독: 이름이 아니라 설계 과제다**

3판은 후보 B를 "녹음 프로세스가 단일 PCM 원본을 만들고 실시간 STT가 구독한다"고만 적었다.
**그런데 현재 바이너리에는 PCM을 받는 인터페이스가 없다.** `-f`는 텍스트 출력 파일이고, 입력은 SDL 캡처 고정이다.
즉 후보 B는 **셋 중 하나를 실제로 골라 만들어야 한다:**

| 안 | 내용 | 비용 | 비고 |
|---|---|---|---|
| B-1 | `whisper-stream`을 수정해 **stdin PCM 또는 ring buffer 입력**을 받도록 재빌드 | whisper.cpp clone + 패치 + 빌드 | §2-5 안 A와 **같은 재빌드에 묶을 수 있다** — 둘 다 필요하면 한 번에 |
| B-2 | **단일 캡처 + WAV 기록 + Whisper 추론**을 하는 작은 C++ companion 작성 | 가장 크지만 통제권 최대 | whisper.cpp를 라이브러리로 링크 |
| B-3 | 별도의 **persistent streaming Whisper 런타임** 도입 | 의존성 추가·디스크 | 디스크 9.1GiB 제약(§2-4)과 충돌 검토 필요 |

> **B-1이 1순위다.** §2-5의 안 A(타임스탬프 JSON 출력)와 **재빌드를 공유**하기 때문이다.
> 후보 A가 실패하고 VAD 모드도 실패하면 두 문제가 한 번의 재빌드로 같이 풀린다.

**후보 B로 넘어가는 순간 Phase 3은 1일 과제가 아니다.** 설계·빌드·검증을 다시 산정한다 (Phase 3C).

### 4-0-1. 파트별 affine 시간축 보정 (드리프트 실제 해결)

3판은 드리프트를 **지적만 하고 해결하지 않았다.** 3판의 변환은

```
audio_sample = 파트 시작 누적 샘플 + stream_ms × 16
```

인데, 이것은 **벽시계 클럭과 오디오 샘플 클럭이 정확히 같다는 가정**이다.
바로 그 가정이 깨져서 드리프트가 생기는 것이므로, **이 식은 드리프트를 그대로 보존한다.**

**파트가 끝나면 그 파트의 실제 WAV 샘플 수를 알 수 있다.** 그것으로 되돌아가 보정한다:

```
scale        = actual_wav_samples / (active_recording_duration_ms × 16)
audio_sample = part_offset_samples + round(stream_ms × 16 × scale)
```

> `active_recording_duration_ms`는 **일시정지를 제외한** 그 파트의 활성 녹음 시간이다.
> 파트 경계에서만 확정되므로, **`audio_*_sample`은 파트 종료 시점에 확정**된다.
> 녹음 중 append하는 canonical 이벤트는 `scale = 1` 로 우선 기록하고,
> 파트 종료 후 **보정된 이벤트를 새로 append**한다 (append-only 원칙 유지 — 앞 줄을 고치지 않는다).

**함께 기록할 값** (§3-1 `sample_mapping`):

| 값 | 이유 |
|---|---|
| `raw_ms` (`stream_t0/t1`) | 원본 보존 |
| `pre_correction` | 보정 전 예상 샘플 |
| `post_correction` | 보정 후 샘플 |
| `scale` (파트별) | 드리프트 크기 자체가 진단 정보 |
| `max_correction_error_ms` (파트별) | 보정 후 남은 최대 오차 |

**허용치를 넘으면 그 파트는 시간창 정렬을 포기한다** — 창 전체를 precise로 폴백(§4-4의 폴백 경로 재사용).

**두 게이트를 분리한다 — 3판이 섞어 놓은 부분:**

| 게이트 | 값 | 목적 | 실패 시 |
|---|---|---|---|
| **녹음 무결성** | `WAV 샘플 수 / 벽시계 활성 시간` 오차 **≤ 1%** | 회의 원본이 누락 없이 기록됐는가 | 후보 A 폐기 (Phase 3) |
| **정렬 시간축** | affine 보정 후 잔여 오차 **≤ 2초** | 시간창 정렬을 신뢰할 수 있는가 | **그 파트만** 시간창 정렬 포기 |

> **왜 분리해야 하나:** 30분 파트에서 1%는 **최대 18초**다.
> 정렬 창 오버랩은 ±10초(§4-4)이므로, **녹음으로는 합격인데 정렬로는 완전히 어긋나는 구간**이 생긴다.
> 녹음 채택 기준과 정렬 신뢰 기준은 **다른 질문에 답하는 서로 다른 게이트**다.

### 4-1. 실시간 가설 확정 (commit)

`whisper-stream`은 슬라이딩 윈도우마다 이전 문장을 **반복하거나 수정한다.**
현재 파서는 줄이 도착하는 즉시 확정 결과로 추가한다([server.js:144](server.js:144)) — 중복 전사를 막지 못한다.

필요한 것:

0. **타임스탬프 확보** — `--step 0` VAD 모드 전환이 **선행 조건**이다 (§2-5).
   현재 인자에서는 3번(시간 겹침 판정)이 아예 불가능하다
1. **ANSI / CR / LF 파싱** — `ESC[2K`, `\r`, 패딩 공백 제거 (§2-2)
2. **관찰(observation)을 먼저 그대로 적고**, 안정화기가 canonical 세그먼트를 발행한다 (§3-1 2계층).
   상태가 아니라 **이벤트로 기록**한다
3. iteration 간 시간이 겹치면 **canonical 세그먼트를 갱신** — `segment_id`는 안정화기가 붙인 것이고,
   `revision` +1, 버릴 때만 `retract`. **기존 줄은 절대 고치지 않는다**
4. overlap 구간의 **prefix/suffix 중복 제거**
5. **일정 시간(예: 창 길이 이상) 지난 세그먼트만 commit**
6. `realtime.jsonl`에 **즉시 append** — 비정상 종료에도 보존
7. 필터는 **commit 이후 표시 계층에서만** 적용 (§2-3, 소비 정책은 §3-2)

### 4-2. 정규화
- **Unicode NFC 정규화**를 먼저 적용
- 정렬용 **키**만 정규화하고 **원문은 그대로 보존** (공백/문장부호 제거, 영문 소문자화)
- 정렬 단위는 **음절(코드포인트)** — 한국어는 어절 경계가 STT마다 달라서
  어절 단위로 맞추면 불일치가 과도하게 잡힌다
- **공백·문장부호 제거 전후의 span 매핑을 명시적으로 유지한다.**
  정규화 문자열이 같다고 원문이 바이트 단위로 같은 것은 아니다 → §4-4의 "어느 원문을 보존하는가"가 반드시 정의돼야 한다

### 4-3. 이건 ROVER가 아니다

정통 ROVER는 **여러 ASR 출력을 단어 전이 네트워크로 정렬하고 빈도·confidence로 투표**한다.
두 문자열을 Myers diff한 뒤 LLM이 불일치를 판정하는 것은
**"ROVER-inspired alignment + local resolver"** 에 가깝다.

특히 **시스템이 2개면 불일치마다 투표가 1:1**이므로 사실상 대부분이 LLM 판정이다.
오해를 줄이기 위해 모듈명을 `rover.js` → **`align.js`** 로 바꾼다.

### 4-4. 시간창 분할 + 정렬 → 블록

> **초판의 "O(N×M) 셀" 설명은 부정확하다.** 그건 편집거리 DP 행렬 기준이고,
> Myers 알고리즘은 **O((N+M)·D)** (D = 편집 거리)로 동작하며 선형 공간 변형(Hirschberg 분할)도 있다.
> 실제 위험은 셀 수가 아니라 **두 전사본이 많이 다를 때(D가 클 때) 시간·메모리가 함께 튀는 것**이다.
> 창 분할이 필요한 이유도 "셀 폭발"이 아니라 **D 국소화**다.

| 항목 | 결정 |
|---|---|
| 라이브러리 | `fast-myers-diff`(3.2.0, MIT, 제너레이터 기반) **1순위** / `diff`(jsdiff 9.0.0) 대안. **자체 구현하지 않는다.** Phase 6-0에서 실제 설치·벤치 후 확정 |
| 창 크기 | 60초, 창당 음절 상한 **1,500자** (초과 시 추가 분할) |
| **D 상한** | 창 내 편집 거리가 **창 길이의 60% 초과**면 정렬 포기 → **그 창 전체를 precise로 폴백** |
| **메모리 상한** | 창 1개 처리 중 힙 증가 **50MB 초과 금지.** 초과 시 폴백 (Phase 6-4 리포트에 실측 기록) |
| 창 경계 | ±10초 오버랩, 경계는 equal 앵커에서 확정 |

**결정적(deterministic)이어야 할 규칙 — 전부 명시한다:**

| 항목 | 규칙 |
|---|---|
| 기준 원문 | **`precise` 고정.** `equal` 구간은 **precise의 원문 span을 그대로 출력** |
| `replace` 생성 | Myers 자체는 보통 `equal/insert/delete`만 낸다. **인접한 delete+insert를 replace로 병합하는 규칙을 명시** |
| 창 overlap stitching | 겹친 구간에서 **어느 창의 결과를 버릴지** 결정 규칙 명시 |
| 앵커 없음 / 시간축 깨짐 | 해당 창 **전체를 precise로 폴백** |
| "일치율" 정의 | **분모를 명시.** `equal 음절 수 / max(len_A, len_B)` 등 하나로 고정 |

> **일치율은 신뢰도가 아니다.** 두 모델 모두 같은 Whisper 계열이고 같은 음성을 입력받는다.
> `small`이 오류를 *독립적으로* 만들기보다 단순히 *더 많이* 만들 수도 있다.
> **정밀 STT를 기준본, 실시간 결과를 보조 증거로 취급한다.**

### 4-5. 불일치 "섬" 구성
- equal 길이가 4음절 미만이면 양옆 불일치와 병합 (파편화 방지)
- 섬 최대 길이 400자 — 초과 시 분할
- 각 섬에 앞뒤 문맥 1문장(또는 80자)씩 부착

### 4-6. LLM 판정 (섬 1개 = 요청 1개)

입력: `앞문맥` / `A: 실시간STT` / `B: 정밀STT` / `뒷문맥` / `회의 주제·용어집(meta.json)`
출력(JSON Schema 강제): `{"text": "...", "source": "A|B|mix"}`

> **`confidence` 필드는 UI에서 "신뢰도"로 표기하지 않는다.**
> LLM이 출력한 값은 보정된(calibrated) 확률이 아니다. 내부 로깅용으로만 남긴다.

> **참고:** 실시간 STT에는 프롬프트를 넣을 수 없지만(§2-1),
> **이 판정기에는 `meta.json`의 주제·용어집을 그대로 전달할 수 있다.** 여기는 영향받지 않는다.

프롬프트 규칙:
- 앞뒤 문맥과 문법적으로 이어지는 쪽을 고른다
- 둘 다 이상하면 **최소 수정**으로 교정 (창작 금지)
- **문맥은 절대 다시 출력하지 않는다** — 해당 구간만
- 길이는 두 후보의 `min ~ max×1.5` 이내

### 4-7. LLM 실행 예산 (섬이 많을 때의 방어)

"섬 1개 = 요청 1개"(§4-6)는 **불일치가 많으면 그대로 폭주한다.** 상한을 명시한다.

| 항목 | 기본값 | 초과 시 |
|---|---|---|
| 회의당 최대 LLM 요청 수 | **200** | 나머지 섬은 precise 폴백, `merge_report.json`에 `budget_exceeded` 기록 |
| **전체 병합 wall-clock** | **5분** (30분 회의 기준 — 완료 기준 5번) | 그 시점까지의 결과만 채택하고 나머지 폴백 |
| 요청 1건 timeout | `LLM_TIMEOUT_MS=20000` | 해당 섬만 폴백 |
| **LLM 처리 범위 비율** | 전체 음절의 **35%** 초과 | **병합 전체를 포기하고 precise 전문 채택** (부분 병합이 아니다) |
| `temperature` | **0** | — |
| **Qwen thinking 모드** | **비활성화** (`enable_thinking: false` / `/no_think`) | thinking 토큰이 JSON 스키마 응답을 깨고 지연을 배로 늘린다 |
| `LLM_CONCURRENCY` | **1로 시작.** 실측 후에만 상향 | M4 Pro + 4B 모델에서 동시성 3의 실효 이득은 **측정 전까지 가정하지 않는다** |

> **처리 범위 35% 상한의 의미:** 불일치가 그만큼 크다는 것은 두 전사본이 근본적으로 다르다는 뜻이고,
> 그 상황에서 섬 단위 판정은 사실상 **LLM이 전문을 다시 쓰는 것**이 된다 — §1 문제 2·3의 재발이다.

> **완료 기준 5번을 절대 시간으로 잡은 이유:** "병합 시간 < 정밀 STT 시간"만 두면
> 정밀 STT가 느릴수록 병합도 느려도 통과한다. 사용자가 체감하는 것은 비율이 아니라 **분 단위 대기 시간**이다.

### 4-8. 재조립 불변조건 (문제 2·3 재발 방지)

길이 비율은 **안전장치일 뿐 완료 기준이 아니다**(§1). 검증은 **불변조건 중심**으로 한다.

> **개정 — 2판 불변조건 1번("모든 기준 span이 정확히 한 번 등장")은 병합과 모순이다.**
> LLM이 불일치 섬을 교체하면 그 precise span은 **의도적으로 결과에 등장하지 않는다.**
> 원래 규칙대로면 **정상 병합이 전부 위반 처리되어 항상 폴백**한다. 아래로 대체한다.

| # | 불변조건 |
|---|---|
| 1 | **커버리지** — precise 전체 범위가 **겹침·공백 없이** alignment block으로 정확히 한 번 분할된다 (`⋃ block.span == [0, len(precise))`, 교집합 ∅) |
| 2 | **equal 블록** — precise **원문을 바이트 그대로 한 번** 출력한다 (정규화 키가 아니라 원문 span — §4-2) |
| 3 | **conflict 블록** — `기준본(precise span)` **또는** `대체문` 중 **정확히 하나**를 한 번 출력한다 |
| 4 | **위치 고정** — 모든 conflict 출력은 **원래 블록 위치에만** 배치된다 (순서 역전·이동·중복 금지) |
| 5 | **폴백 항등성** — LLM 미사용(또는 전 섬 폴백) 모드에서 최종 결과 해시가 **precise 기준본과 완전히 동일** |
| 6 | **섬 길이 가드** — 반환 길이가 후보 최대의 2배 초과 또는 0.3배 미만 → 폐기, 기준본 채택 |
| 7 | **범위 봉쇄** — LLM 출력이 해당 island 범위 밖으로 삽입되지 않는다 (문맥 재출력 탐지) |

> **하나라도 실패하면 `merged.txt` 전체를 precise로 폴백한다.**

**5번이 실질적인 회귀 테스트다.** 2판 Phase 6-3의 *"`equal` 구간만 이어붙여 기준본과 해시 일치"* 는
**성립할 수 없는 표현**이다 — equal만 이으면 conflict 구간이 빠져 기준본보다 짧다.
올바른 표현은 **"모든 conflict를 precise로 폴백한 결과 == 기준본"** 이며, Phase 6-3이 이 형태로 검증한다.

`merge_report.json`에 구간별 `(A안, B안, 채택안, source, 불변조건 결과)`를 기록해 UI 하이라이트에 쓴다.

### 4-9. 요약 (map-reduce)

**입력은 `merged.txt`가 아니라 `merged.jsonl`이다.**
`merged.txt`는 평문이라 *"이 문장이 어디서 왔고 얼마나 믿을 만한가"* 를 잃는다.
`merged.jsonl`은 블록별 `source`(precise/realtime/mix)와 환각 플래그 유래를 유지하므로:

- 환각 의심 블록을 **요약 입력에서 제외하거나 가중치를 낮출 수 있다**
- 액션아이템이 **LLM이 교체한 구간에서 나왔는지** 추적할 수 있다 (§9-2 하이라이트와 연결)
- 청킹 경계를 **블록 경계에 맞춰** 문장 중간을 자르지 않을 수 있다

> 단기적으로는 `merged.txt`를 넣어도 동작한다. 그래도 **Phase 8-1에서 처음부터 `merged.jsonl`로 배선한다** —
> 나중에 바꾸면 청킹·프롬프트를 다시 튜닝해야 한다.

- **Map:** 2,000자 청크 → 청크별 `(논의 주제, 결정사항, 액션아이템, 미결)` JSON 추출
- **Reduce:** 청크 결과 병합 → 중복 제거 → 마크다운
- 소형 모델은 긴 컨텍스트에서 급격히 나빠지므로 **청킹은 선택이 아니라 필수**

> **현재 요약 프롬프트의 결함:** `"화자별로 정리하고"`를 요구하는데
> STT 출력에 화자 라벨이 없다. 소형 모델은 화자를 **지어낸다.**
> → 해당 지시를 제거한다. 화자 분리(diarization)는 별도 Phase.

---

## 5. 평가 방법 — 정답 전사본이 필요하다

**서로 얼마나 일치하는지로는 품질을 측정할 수 없다.**
90% 일치해도 둘 다 같은 오류를 냈을 수 있고, 60% 일치라고 정밀 STT가 나쁜 것도 아니다.
기존 Gemini `merged.txt`는 이미 축약·팽창 문제가 있어(§1 문제 2·3) **비교 기준으로 쓸 수 없다.**

**필수 준비물: 사람이 교정한 정답 전사본 — 5~10분짜리 한 건으로는 부족하다.**

**최소 3개 클립, 조건을 서로 다르게 만든다:**

| 클립 | 조건 | 왜 필요한가 |
|---|---|---|
| C1 | 조용한 환경의 일반 회의 | 기준선. 여기서 안 되면 어디서도 안 된다 |
| C2 | **전문용어·고유명사가 많은 회의** | 병합이 실제로 이득을 낼 수 있는 거의 유일한 영역. 용어집 주입 효과(§4-6)도 여기서 본다 |
| C3 | **발화 겹침·잡음·짧은 응답(`네`, `아뇨`)** | 환각 필터와 3자 미만 삭제(§2-3)가 가장 크게 망가뜨리는 구간 |

**튜닝용과 최종 판정용을 분리한다 — 유형마다 각각.**

3판은 튜닝을 C1+C2, 홀드아웃을 C3 하나로 두었다. 그러면 **기본 활성화 판정이 클립 1건에 걸린다.**
게다가 그 1건은 가장 어려운 유형(겹침·잡음)이라, 실패해도 *"C3라서 그런가"* 이상을 말할 수 없다.

| 유형 | 튜닝 | 홀드아웃 |
|---|---|---|
| 조용한 일반 | C1-t | **C1-h** |
| 전문용어·고유명사 | C2-t | **C2-h** |
| 겹침·잡음·짧은 응답 | C3-t | **C3-h** |

- **총 6개.** 각 5~10분이면 정답 전사 작업이 60분 분량이다. Phase 5 공수의 대부분이 이것이다
- **대안:** 유형별 2개씩이 부담이면 **클립을 여러 개 만들고 leave-one-out**으로 평가한다
  (매번 1개를 빼고 튜닝 → 뺀 것으로 판정 → 평균). 클립 수가 적을 때 더 안정적이다
- **프로토타입 판정(Phase 6-4 일치율 확인)에는 3개로 충분하다.**
  6개(또는 LOO)가 필요한 시점은 **§1 완료 기준 6~8번 = 병합 기본 활성화 판정**뿐이다
- 홀드아웃을 보고 튜닝했다면 **그 클립은 자격을 잃는다.** 새로 만든다

측정 지표:

| 지표 | 의미 |
|---|---|
| realtime CER | 실시간 STT 문자 오류율 |
| precise CER | 정밀 STT 문자 오류율 (**기준선**) |
| merged CER | 병합 결과 문자 오류율 |
| 누락 / 삽입 / 대치 오류 수 | 오류 유형 분포 |
| **수정 성공 / 새 오류 건수** | 병합의 순이득 (§5-1 정의) |
| **conflict 채택 분포** | `precise` / `realtime` / `mix` 건수 — **기능성 게이트의 근거** |
| LLM 처리 범위 비율 | 전체 중 LLM을 거친 비율 (§4-7 상한 대비) |
| 폴백 사유별 건수 | 예산 초과 / 불변조건 위반 / 스키마 실패 / timeout |
| 불변 구간 변조 건수 | **0이어야 함** |

### 5-1. 통과 기준 — 하나가 아니라 셋

**`merged CER <= precise CER` 단독은 무효한 게이트다.**
불변조건 실패 시 precise 전체로 폴백하는 설계(§4-8)에서는
**아무것도 병합하지 않아도** `merged == precise` 이므로 `merged CER == precise CER` 이 되어 **항상 통과한다.**
즉 이 조건은 *안전성*만 확인하고 *병합의 가치*는 전혀 증명하지 못한다.

| 게이트 | 조건 | 무엇을 증명하나 |
|---|---|---|
| **안전성** | 모든 평가 클립에서 `merged CER <= precise CER` (개별 클립 악화 0건) | 병합이 **해를 끼치지 않는다** |
| **유효성** | `merged CER < precise CER` (전체, 엄격 개선) **또는** `수정 성공 건수 > 새 오류 발생 건수` | 병합에 **이득이 있다** |
| **기능성** | 최종 산출물에서 **precise 이외로 채택된 conflict ≥ 1건** | 병합이 **실제로 동작했다** — 전부 폴백된 상태를 통과로 오인하지 않는다 |

`tools/eval-cer.js`는 세 값을 **각각** 출력한다. 하나라도 실패하면 §1 완료 기준 6~8번 미달이고,
병합은 **옵트인 실험 기능**으로 남는다 (Phase 7-5).

**수정 성공 / 새 오류의 정의:** 정답 대비 — precise가 틀렸는데 merged가 맞춘 구간 = **수정 성공**,
precise가 맞았는데 merged가 틀린 구간 = **새 오류**. 세는 단위는 **정렬 블록**이다.

> **주의 — 유사 쌍 우회책의 한계:** 같은 `full.wav`를 greedy(`-bs 1`) vs beam(`-bs 5`)으로
> 두 번 전사해 만든 쌍은 **같은 모델·같은 오디오**라 realtime↔precise보다 훨씬 더 상관돼 있다.
> **정렬기 배관 점검용으로만 쓰고, 임계값 결정에는 쓰지 않는다.**

### 5-2. CER 전처리 규격 (고정)

**전처리를 정하지 않으면 같은 결과가 계산 방식에 따라 통과·실패로 갈린다.**
게이트가 근거로 쓰이려면 이것부터 못박아야 한다.

| 항목 | strict CER | **normalized CER (게이트용)** |
|---|---|---|
| Unicode | **NFC** | **NFC** |
| 공백 | 원문 그대로 포함 | **전부 제거** |
| 문장부호 | 포함 | **제거** (`. , ! ? … · 「」 " " ' '` 등) |
| 영문 대소문자 | 구분 | **소문자화** |
| 숫자 표기 | 원문 그대로 | **아라비아 숫자로 통일** (`삼십` → `30`) |
| 단위·기호 | 원문 그대로 | 원문 그대로 (변환 규칙이 자의적이라 건드리지 않는다) |

**게이트(§5-1)에 쓰는 값 = `normalized CER`.**

> **이유:** 병합의 목적은 **내용 정확도**이지 띄어쓰기·문장부호 통일이 아니다.
> strict CER를 게이트로 쓰면 두 STT의 **띄어쓰기 습관 차이**가 신호를 덮는다.
> 내용을 제대로 고쳤는데 쉼표 하나 때문에 게이트에 걸리는 것은 **판정 오류**다.

> **그래도 strict CER도 함께 출력한다.** 게이트에는 쓰지 않지만,
> **두 값의 차이가 크게 벌어지면 표시 계층이 망가진 것**(공백·문장부호가 통째로 뭉개짐)이므로 진단에 쓴다.

**계산 정의:** `CER = Levenshtein(정답, 가설) / len(정답)`. **분모는 정답 길이**(가설 길이가 아니다).
→ `merged`가 비정상적으로 짧아지면 CER가 1에 수렴하므로, **§1 문제 2(89% 손실)는 CER만으로도 잡힌다.**

`tools/eval-cer.js`는 **전처리 규격 버전(`cer_spec: "v1"`)을 결과에 함께 기록한다.**
규격을 바꾸면 과거 측정치와 비교할 수 없으므로 **버전이 다르면 비교를 거부한다.**

---

## 6. 로컬 LLM 런타임

> **결정 — 특정 런타임에 묶지 않는다.**
> `lib/llm.js`를 **OpenAI 호환 엔드포인트 추상화**로 만들어 Ollama와 llama.cpp `llama-server`
> 양쪽을 붙일 수 있게 한다.

| | Ollama | llama.cpp `llama-server` |
|---|---|---|
| 설치 | 앱 설치 1줄 | git clone + cmake 빌드 |
| API | OpenAI 호환 | OpenAI 호환 |
| 구조화 출력 | `response_format` JSON Schema | `response_format` JSON Schema (+ GBNF) |
| 헬스체크 | `/v1/models` | `/v1/models` |
| 디스크 | 앱 ~1.5GB + 모델 | 빌드 ~1GB + 모델 |
| 장점 | 즉시 시작 가능 | whisper.cpp와 동일 생태계, cmake 이미 설치됨 |

**모델 후보** (한국어 교정용, q4_K_M):

| 모델 | 크기 | 비고 |
|---|---|---|
| Qwen3 4B | ~2.5GB | 한국어·지시이행 균형. **1순위 추천** |
| EXAONE 3.5 2.4B | ~1.6GB | 한국어 특화, 더 가벼움. 디스크 압박 시 |
| Gemma 3 4B | ~2.6GB | 대안 |

교정용·요약용을 **같은 모델**로 시작하고, 요약 품질이 부족하면 그때만 분리한다.

> **디스크:** 여유 **18GiB**(2026-08-29 재측정 — 이전 9.1GiB에서 늘었다).
> 과거 WAV 재처리(8.58GiB)와 모델 설치를 **동시에 할 수는 있게 됐지만**,
> 여기에 재빌드(~1GB)까지 겹치면 남는 게 5GiB 남짓이다.
> **모델은 여전히 1개만**, 2.5GB 이하로 시작한다.

### `lib/llm.js` 계약

**1. localhost 강제 (완료 기준 2번)**

```
LLM_BASE_URL 의 호스트가 localhost / 127.0.0.1 / ::1 이 아니면 기동 단계에서 거부한다.
```

> 이것만으로 완전한 보증은 아니다(`/etc/hosts`·ssh 터널로 우회 가능).
> **진짜 보증은 `gemini` spawn 0건 + 네트워크 차단 테스트**이며, 그건 완료 기준 1번에 있다.
> localhost 가드는 사고 방지용 저비용 안전장치다.

**2. 구조화 출력 — 공통 경로부터**

Ollama와 llama.cpp 모두 OpenAI 호환 `response_format` 기반 JSON Schema를 지원한다.
**GBNF 변환기를 직접 만들지 않는다.**

```
① response_format(JSON Schema) 공통 경로 구현
② 런타임별 contract test 로 게이트
③ 실패하는 특정 버전이 확인될 때만 그 런타임 분기 추가
```

**3. 응답은 런타임 제약과 무관하게 애플리케이션에서 다시 JSON Schema 검증한다.**

설정 (환경변수, 기본값은 Ollama):

```
LLM_BASE_URL=http://127.0.0.1:11434/v1   # llama-server면 http://127.0.0.1:8080/v1
LLM_MODEL=qwen3:4b
LLM_CONCURRENCY=1                        # 1로 시작. 실측 후에만 상향 (§4-7)
LLM_TIMEOUT_MS=20000                     # 요청 1건
LLM_TOTAL_TIMEOUT_MS=300000              # 병합 전체 5분 (§4-7)
LLM_MAX_REQUESTS_PER_MEETING=200         # §4-7 실행 예산
LLM_MAX_COVERAGE_RATIO=0.35              # 초과 시 precise 전문 채택
LLM_TEMPERATURE=0
LLM_DISABLE_THINKING=1                   # Qwen thinking 모드 차단
```

**둘 중 어느 것도 안 떠 있으면 파이프라인은 폴백 규칙(기준본 채택)으로 계속 동작해야 한다.**

---

## 7. 단계별 계획

> 순서가 다시 바뀌었다. 2판에는 **두 개의 모순**이 있었다.
>
> 1. Phase 1의 검증 조건이 `realtime.txt` 비어있지 않음이었는데, **바로 다음 Phase가 "1만으로는 여전히 0바이트"라고 설명**한다(§2-2). 통과할 수 없는 게이트다.
> 2. **sox가 미설치**이고 녹음 백엔드는 Phase 4에서 결정되는데, Phase 3이 이미 **새 WAV를 입력으로 받는 정밀 STT 계층**을 구현한다. 입력이 없는 상태에서 그 위를 짓는다.
>
> → **캡처 백엔드 결정을 데이터 계층보다 앞으로** 당기고, **Phase 1의 검증을 프로세스 수준으로** 내렸다.
> 실시간 모델 전환(`small`)도 readiness 지연이 Phase 1 검증 대상이므로 Phase 1로 앞당겼다.

| Phase | 내용 | 산출 |
|---|---|---|
| 0 | Gemini 비활성화 · Git · 디스크 | 외부 전송 0 |
| 1 | `--prompt` 제거 + `small` 전환 + **readiness/raw stdout 검증** | 프로세스가 산다 |
| 2 | **타임스탬프 확보(§2-5)** + stdout 파서 + 가설 이벤트 모델 | `realtime.jsonl` |
| 3 | **단일 캡처 백엔드 결정** (3A spike → 3B 제품화 / 3C 후보 B) | `full.wav` 단일 원천 |
| 4 | `precise.raw.json` · `precise.jsonl` 계층 | 기준본 |
| 5 | 평가 세트 (유형별 튜닝·홀드아웃 6개) + **CER 규격 고정** | CER 기준선 |
| 6 | 정렬기 (LLM 없이) | 불변조건 통과 |
| 7 | 로컬 LLM 병합 | 3게이트 판정 |
| 8 | 로컬 요약 + Gemini 완전 제거 | 완료 기준 1~5 |
| 9 | UI · 지속 튜닝 | — |

### Phase 0 — Gemini 즉시 비활성화 & 위생 · *1~2시간* · **완료 (2026-08-29, `8c93780`)**
외부 전송 제거가 목적인데 Phase 8까지 미룰 이유가 없다.

> **실행 중 발견:** 0-2를 "초기 커밋"으로 계획했으나 **저장소에는 이미 커밋 5개가 있었다.**
> `refs/heads/main`이 stale lock에 막혀 `git log`가 "no commits yet"을 반환하고 있었을 뿐이다.
> 계획대로 초기 커밋을 만들었다면 **이력 5개를 버린 root 커밋이 생기고 origin과 갈라졌을 것이다.**
> → lock 제거 후 `67ca7e0` 위에 일반 커밋으로 올렸다. `origin`은 아직 **push하지 않았다.**

- **0-1** `runGeminiMerge` / `runGeminiSummary` **호출 지점 제거** (함수 본체 삭제는 Phase 8)
  - 녹음 종료([server.js:607](server.js:607)) → `merged.txt = precise.txt` 로 폴백
  - 요약 버튼([server.js:664](server.js:664)) → "로컬 요약 미구현" 안내
  - **"기본 비활성화"가 아니라 무조건 우회다.** 환경변수·설정·숨은 플래그 등
    **다시 켤 수 있는 경로를 만들지 않는다.** 외부 전송 제거가 이 프로젝트의 목적이므로
    되살릴 수 있는 스위치는 목적 자체를 훼손한다
- **0-2** `.gitignore`에 `node_modules/` 추가 → 인덱스에서 635개 제거 → **초기 커밋**
- **0-3** `chmod +x build/bin/whisper-cli`
- **0-4** 디스크 정리 계획 수립 (§2-4 경고 — 과거 WAV 재처리와 모델 설치는 동시 불가)

### Phase 1 — 실시간 STT 프로세스 복구 · *2~3시간*
- **1-1** **`--prompt` 인자 제거** (§2-1) — 이 빌드는 지원하지 않는다
- **1-2** **`-c 1` 제거**, 기본값 `-1` 사용. 지금은 폴백되지만 버전이 바뀌면 달라질 수 있다.
  기동 시 캡처 디바이스 목록을 검사해 로그로 남긴다
- **1-3** **실시간 STT 모델 분리** (2판 3-4에서 앞당김): `models/ggml-small-q5_1.bin` (~500MB), whisper-stream만 전환
  - 이유: readiness 지연이 **바로 이 Phase의 검증 대상**이다. 나중에 바꾸면 1-5를 다시 측정해야 한다
  - 실시간성 부족 시 `base`(~150MB)로 한 단계 더 / 모델 경로 상수 2개 분리 (`STREAM_MODEL` / `CLI_MODEL`)
- **1-4** **장애 감지 3종** — 종료 코드만 믿으면 안 된다 (인자 오류에도 **code 0**)
  - stderr에서 `error:` 패턴 감지 → 즉시 UI 브로드캐스트
  - stdout에서 **`[Start speaking]`** readiness 확인 (**stderr 아님 — 스트림이 다르다**)
  - readiness **hard timeout = 2분** — 이건 *진단용 상한*이고, `large-v3-turbo` 실측(35초 초과·90초 내 — §2-4) 근거다.
    **1-3에서 `small`로 바꾸므로 이 값은 더 이상 정상 동작의 기준이 아니다**
  - **`small`의 readiness SLA는 따로 측정해 더 짧게 정한다** (1-5에서 5회 측정 → `p95 × 2`를 SLA로).
    SLA 초과 시 "느림" 경고, hard timeout 초과 시 "실패" 처리 — **두 단계를 구분**한다
- **1-5** **검증 — `realtime.txt`가 아니다.** 이 Phase에서 `realtime.txt`는 **비어 있는 것이 정상**이다(§2-2).
  검증 대상은 셋:

  | # | 조건 |
  |---|---|
  | a | 프로세스가 **5분 이상 생존** (즉시 종료하지 않음) |
  | b | stdout에서 **`[Start speaking]` 수신** |
  | c | **raw stdout 누적 바이트 > 0** — 파서를 거치기 *이전* 단계에서 확인 |

  → 이 셋이 통과하면 "프로세스는 살았다"가 증명된다. 텍스트가 파일까지 도달하는 것은 Phase 2의 책임이다.

### Phase 2 — 타임스탬프 확보 · stdout 파서 · 가설 이벤트 모델 · *1~1.5일*
**Phase 1만으로는 `realtime.txt`가 여전히 0바이트다** (§2-2). 그리고 **시간 정보도 아직 없다** (§2-5).

- **2-1** ~~`--step 0` VAD 전환~~ → **완료·불필요.** 재빌드(경로 2)로 `--json` 이 **두 모드 모두에**
  샘플 단위 윈도우 경계를 주므로, 타임스탬프 때문에 VAD 를 고를 이유가 없다.
  - **기본 모드 = sliding** (`--step 3000 --length 8000 --keep 200`). VAD 는 실험 플래그로만 유지
  - 이유: VAD 는 무음에서 환각률 100%(19/19, §2-10)였고, 타임스탬프 이점은 사라졌다
  - **정확한 계약:** sliding JSON 이 주는 것은 **추론 창(window) 시간**이지 문장 단위 정밀 타임스탬프가 아니다.
    JFK 재생에서 각 segment 의 `t0/t1` 은 해당 창 전체와 같았다. **이 정밀도로 §4-4 시간창 정렬이
    충분한지 fixture 로 검증해야 한다**
  - `meta.json` 에 사용 모드와 `step/length/keep` 을 기록한다
- **2-2** `lib/stt.js`: **NDJSON 파서.** 줄 단위로 나눠 `JSON.parse`, `type` 으로 분기
  (`ready` / `window` / `stats`). **ANSI/CR 스트립은 구현하지 않는다** — 제품은 항상 `--json` 을 켠다.
  잘못된 JSON 한 줄이 스트림 파서 전체를 죽이지 않도록 parse error 는 따로 집계한다
  - **fixture 는 NDJSON 으로 만든다.** `--json` 을 항상 켜므로 ANSI/CR 파싱 경로는 제품에서 쓰지 않는다
  - **같은 PCM 을 `--pcm-stdin` 으로 실시간 속도 재생**해 sliding/VAD fixture 를 만든다.
    모드마다 마이크로 다시 녹음하지 않는다 — 입력이 동일해야 A/B 비교가 성립한다
- **2-3** **`realtime.observations.jsonl` 기록** — stdout 구조 그대로(`part`/`iteration`/`segment_index`),
  **해석 없이.** `seg_timebase`는 2-1에서 확정한 값을 적는다 (§3-1 계층 1)
- **2-4** **안정화기 → `realtime.jsonl` canonical 이벤트** 발행 —
  `segment_id`는 **안정화기가 부여**, 겹침 판정으로 `revision` +1 / `retract`, `based_on`에 observation id 기록.
  이 시점의 `audio_*_sample`은 **`scale = 1` 잠정값**이다 (파트 종료 후 §4-0-1 보정본을 새로 append)
- **2-5** 가설 교체 · prefix/suffix 중복 제거 · 지연 commit (§4-1)
- **2-6** **replay 도구**: `observations.jsonl` → canonical 재생성. 안정화 파라미터 튜닝은 전부 이 위에서 한다
- **2-7** 검증: 5분 테스트 녹음에서 (a) 중복 전사 없음 (b) 접기 결과가 안정적
  (c) **replay가 원 실행과 동일한 canonical을 만든다** (d) **이제 `realtime.txt`가 채워진다**

### Phase 3 — 단일 캡처 통합 · *1~2일*
**데이터 계층(Phase 4)보다 먼저 한다.** 정밀 STT 계층은 *어떤 WAV를 입력으로 받는가*에 의존한다.

> **3판·4판의 3A/3B/3C(= `--save-audio` spike → 제품화 → 후보 B 설계)는 폐기됐다.**
> `--save-audio` 는 VAD 모드에서 20배 중복 기록으로 **코드상 실패가 확정**됐고(§2-7),
> 후보 B 는 `--pcm-out` 으로 **이미 구현·spike 검증됐다**(§2-11). 남은 것은 통합이다.

- **3-1** `server.js` 가 whisper-stream 을 `--json --pcm-out <로컬작업경로>/part_NNN.f32` 로 spawn
  - **PCM 은 Drive 경로에 쓰지 않는다.** Drive 지연이 writer 를 막으면 큐가 찬다.
    로컬 작업 디렉토리에 쓰고 종료 후 회의 디렉토리로 옮긴다
- **3-2** **SoX 제거** — 캡처는 whisper-stream 하나뿐이다 (§10 결정 3 확정)
- **3-3** 종료 시 `{"type":"stats"}` 로 녹음 채택 판정:
  `captured == queued == written` 이고 `file_size == written × 4` 이며 `overflow/write_error` 없음
- **3-4** `f32 → WAV` 변환(ffmpeg, **파일→파일이라 마이크 권한 불필요**) → 파트 concat → `full.wav`
- **3-5** 일시정지/재개: 파트별 `.f32`, **part offset 은 이전 파트의 실제 written_samples 로 누적**
- **3-6** SIGTERM 후 정상 `close` 를 기다린다. SIGKILL 로 끝난 산출물은 **정상 회의 원본으로 채택하지 않는다**
- **3-7** 남은 spike 검증(§2-11): writer 지연 시 콜백 논블로킹, overflow/디스크 부족 주입, 30분 오차 ≤ 1%

**통합이 끝나면** `WAV 샘플 수 == stream 샘플 카운터` 가 구조적으로 보장되므로
**§4-0-1 affine 보정이 비로소 불필요해진다** (`scale = 1`). 그 전까지는 유효하다.

### Phase 4 — 데이터 계층 분리 · *반나절*
- **4-1** whisper-cli `--no-timestamps` 제거, **`-oj -of <임시경로>` → 생성된 JSON 파일 파싱**
  → `precise.raw.json` → `precise.jsonl` 변환 (**`-oj`만 붙여선 동작하지 않는다** — §0 #3)
- **4-2** 환각 필터를 **삭제 → `suspected_hallucination` 플래그**로 강등 (§2-3)
  + **§3-2 소비 정책 구현** (precise는 제외 안 함 / realtime만 정렬 입력에서 제외 / 증거 필드 기록)
- **4-3** `precise.txt` / `realtime.txt`는 표시용으로만 생성

### Phase 5 — 평가 세트 구축 · *2~3일 (정답 전사가 공수의 대부분)*
**정렬기보다 먼저 한다.** 이게 없으면 이후 모든 튜닝이 근거 없는 추측이 된다.

- **5-1** **CER 전처리 규격 확정 및 구현** (§5-2) — `cer_spec: "v1"`.
  **이걸 먼저 한다.** 규격 없이 측정한 값은 나중에 비교할 수 없다
- **5-2** **1차 클립 3개** 녹음 + 정답 전사 — C1-t / C2-t / C3-t.
  **여기까지로 Phase 6-4 프로토타입 판정은 가능하다**
- **5-3** `tools/eval-cer.js`: realtime / precise CER 기준선 측정 (strict + normalized 둘 다 출력, §5-1 3게이트 형식)
- **5-4** **홀드아웃 3개** 녹음 + 정답 전사 — C1-h / C2-h / C3-h. **봉인한다.**
  Phase 7-5 최종 판정 전까지 열지 않는다 (열어본 클립은 자격 상실)
  - 유형별 2개씩이 부담이면 **leave-one-out**으로 대체 (§5)
  - **Phase 7-4 완료 전까지는 5-4를 미뤄도 된다.** 다만 **7-5 이전에는 반드시 있어야 한다**
- **5-5** 이 시점에 **realtime↔precise 실측 쌍**이 처음으로 생긴다

### Phase 6 — 정렬기 (LLM 없이) · *1~1.5일*
- **6-0** diff 라이브러리 선정 — `fast-myers-diff` vs `diff`(jsdiff) 실제 설치·벤치 후 확정 (§4-4)
- **6-1** `lib/align.js` 구현 (NFC → span 매핑 → 창 분할 → diff → 블록 → 섬)
- **6-2** §4-4의 결정적 규칙 전부 구현 (replace 생성 / stitching / D·메모리 상한 폴백 / 일치율 분모)
- **6-3** **LLM 없이 불변조건 검증** (§4-8) —
  **"모든 conflict를 precise로 폴백한 결과 == precise 기준본"** 해시 일치 (불변조건 5).
  *"equal 구간만 이어붙여 해시 일치"는 성립하지 않는 표현이므로 쓰지 않는다*
- **6-4** 일치율 / 섬 개수 / 섬 길이 분포 / 창 폴백 건수 / 힙 사용량 리포트 → §10 게이트 표로 판단

### Phase 7 — 로컬 LLM 판정 & 병합 · *1~2일*
- **7-1** Ollama 기동 + 모델 1개 (디스크 확인 후)
- **7-2** `lib/llm.js` — localhost 강제 / `response_format` 공통 경로 / contract test / 스키마 재검증
  / **§4-7 실행 예산 전부 구현** (요청 상한 · 전체 timeout · 처리 비율 상한 · `temperature 0` · thinking 차단 · 동시성 1)
- **7-3** `lib/resolver.js` — 판정 프롬프트 + **폴백 규칙 (LLM 없어도 동작, 기본 기준본 채택)**
- **7-4** `lib/merge.js` — 재조립 + §4-8 불변조건 7개 + `merge_report.json`
- **7-5** **3게이트 판정 (§5-1) — 봉인 해제한 홀드아웃 3종(C1-h/C2-h/C3-h)에서.**
  안전성 · 유효성 · 기능성을 **모두** 만족할 때만 병합을 기본 활성화.
  `normalized CER`로 판정하고 `strict CER`는 진단용으로 함께 기록 (§5-2)
  - 하나라도 미달이면 병합은 **옵트인 실험 기능**으로 두고 다음 Phase로 넘어간다 — **중단하지 않는다**
- **7-6** 성능 측정: 30분 회의 기준 **병합 wall-clock ≤ 5분** (완료 기준 5번) + 섬 개수 × 평균 응답시간

### Phase 8 — 로컬 요약 & Gemini 완전 제거 · *1일*
**병합 성능과 무관하게 진행한다.** 여기까지만 해도 완료 기준 1~5번은 달성된다.

- **8-1** map-reduce 요약 (§4-9) — **입력은 `merged.jsonl`** (`merged.txt` 아님).
  블록 경계에 맞춘 청킹, 환각 플래그 블록 가중치 하향, 청크 크기·오버랩 튜닝
- **8-2** **"화자별 정리" 지시 제거** (화자 라벨 없음)
- **8-3** 출력 스키마 고정: 개요 / 핵심 논의 / 결정사항 / 액션아이템(담당·기한 미상은 미상으로) / 미결 질문
- **8-4** `runGeminiMerge`·`runGeminiSummary` **함수 삭제**, `package.json` 설명 수정
- **8-5** **네트워크 차단 상태 전체 파이프라인 테스트** (§8 테스트 7) — 완료 기준 1번의 유일한 증거

### Phase 9 — UI & 지속 튜닝 · *지속*
- **9-1** 진행 상황 브로드캐스트: `aligning` → `resolving (i/N)` → `merged`
- **9-2** 불일치 구간 하이라이트 뷰 (`merge_report.json` 기반).
  **LLM `confidence`를 "신뢰도"로 표기하지 않는다** (§4-6)
- **9-3** `/api/status`에 로컬 LLM 헬스체크 추가
- **9-4** `GET /api/meetings/:id` 가 전역 `currentMeetingDir`을 변경하는 부작용 정리
  ([server.js:737](server.js:737)) — 조회가 쓰기 대상을 바꾼다
- **9-5** 실패 사례 수집 → 프롬프트·규칙 개선
- **9-6** (선택) 화자 분리 도입, 고유명사 용어집 주입

---

## 8. 테스트 계획 (Phase별 자동 테스트)

각 Phase의 "검증"을 수동 눈확인으로 두면 회귀를 잡을 수 없다. **코드로 남기는** 테스트를 명시한다.

| # | 테스트 | Phase | 내용 |
|---|---|---|---|
| 1a | **NDJSON 파서 테스트 (sliding)** | 2 | `test/fixtures/sliding.ndjson` — `ready`/`window`/`stats` 파싱, 샘플 경계, **잘못된 JSON 한 줄이 전체 스트림 파서를 죽이지 않을 것** |
| 1b | **NDJSON 파서 테스트 (VAD)** | 2 | `test/fixtures/vad.ndjson` — iteration 겹침 처리. **1a 와 같은 PCM 을 `--pcm-stdin` 으로 재생해 만든다** (입력이 같아야 A/B 비교가 성립) |
| 1e | **stats 검증 테스트** | 3 | `captured==queued==written`, `file_size == written×4`, `t_end <= written`, `t_end` 단조 증가 |
| 1c | **replay 결정성 테스트** | 2 | 같은 `observations.jsonl`을 두 번 replay하면 **동일한 canonical**이 나온다 (§3-1). 안정화 파라미터 튜닝의 전제 |
| 1d | **affine 보정 테스트** | 3 | 알려진 `scale`을 주입했을 때 `pre_correction`/`post_correction`이 기대대로. `scale=1`이면 항등 (§4-0-1) |
| 2 | **span 매핑 테스트** | 6 | NFC 정규화·공백·문장부호 제거 전후로 정규화 인덱스 ↔ 원문 인덱스 왕복이 무손실인지. 한글 자모 결합·전각 문장부호·이모지 포함 |
| 3 | **커버리지 테스트** | 6 | alignment block span의 합집합이 `[0, len(precise))` 와 정확히 일치하고 겹침이 없음 (§4-8 #1) |
| 4 | **재조립 property test** | 6 | 임의 문자열 쌍 1,000개 생성 → 정렬 → 전 섬 precise 폴백 → **결과 == precise** (§4-8 #5). 반례는 최소화해서 fixture로 승격 |
| 5 | **LLM contract test** | 7 | Ollama / llama.cpp 각각에서 `response_format` JSON Schema가 **실제로** 스키마를 강제하는지. 런타임 버전을 올릴 때마다 재실행 |
| 6 | **폴백 테스트** | 7 | (a) LLM 미기동 (b) 요청 timeout (c) 잘못된 JSON (d) 스키마는 맞지만 문맥 재출력 (e) 예산 초과 — **5가지 모두에서 파이프라인이 완주하고 결과가 precise와 동일**해야 한다 |
| 7 | **네트워크 차단 통합 테스트** | 8 | 아웃바운드 차단 상태에서 녹음→전사→병합→요약 전 구간 통과. **완료 기준 1번의 유일한 증거** |
| 8 | **회귀 CER 스냅샷** | 7~9 | 평가 클립의 CER 3종 값을 저장하고, 이후 변경에서 악화되면 실패 처리 |

> **1번대(fixture)와 4번이 가장 중요하다.** 이 계획이 두 판에 걸쳐 놓쳤던 두 종류의 실패
> — 파서가 조용히 아무것도 못 건지는 것(§2-2), 불변조건이 병합과 모순되는 것(§4-8) —
> 이 **정확히 그 두 테스트로 잡힌다.**

---

## 9. 리스크 & 대응

| # | 리스크 | 대응 |
|---|---|---|
| 1 | 실시간 STT 품질이 낮아 일치율 저조 | Phase 6-4 게이트에서 조기 확인, 전략 축소 경로(§10) 준비 |
| 2 | 소형 LLM이 문맥을 다시 출력하거나 창작 | JSON Schema 강제 + 불변조건 + 폐기 폴백 (§4-8), 범위 봉쇄 테스트 (§8 테스트 6-d) |
| 3 | **디스크 18GiB** (2026-08-29 재측정) | 과거 WAV(논리 8.58GiB, 전부 placeholder) + 모델 + 재빌드를 다 합치면 ~12.6GiB. **동시 진행은 가능하나 여유가 얇다.** 재처리는 여전히 대상을 골라 하나씩 받고 지운다 |
| 4 | 두 STT가 같은 모델이라 같은 오류를 공유 | 실시간을 `small`로 분리(Phase 1-3). **단, 이것이 오류 독립성을 보장하지는 않는다** (아래) |
| 5 | Google Drive 위에서 실행 → 실행권한·동기화 이슈 | 실행 바이너리를 로컬 경로(`~/whisper-bin`)로 이동 검토 |
| 6 | **오디오 드롭으로 회의 원본이 누락** | Phase 3A-2 부하 테스트. 경고 1회 발생 시 후보 A 폐기. 경고가 없어도 샘플 수 오차 1% 초과면 폐기(3A-3), 무음 구간 중복 기록도 검사(3A-4) |
| 7 | **장애가 조용히 숨겨짐** | 종료 코드 불신 + stderr `error:` 감지 + stdout readiness (Phase 1-4), 검증을 프로세스 수준으로 분리 (Phase 1-5) |
| 8 | **불일치가 많아 LLM 호출이 폭주** | §4-7 실행 예산 — 요청 200건 / 전체 5분 / 처리 비율 35% 상한. 초과 시 precise 전문 폴백 |
| 9 | **평가 세트에 과적합** | 유형별 튜닝/홀드아웃 분리(6개) 또는 LOO, 홀드아웃 봉인 (Phase 5-4) |
| 10 | **후보 A 실패로 일정이 늘어남** | 확률을 낮게 잡지 않는다. Phase 3을 3A(spike)/3B/3C로 분리하고, **3C 진입 시 전체 일정 재산정**. B-1은 §2-5 안 A와 재빌드를 공유해 비용을 합칠 수 있다 |
| 11 | **벽시계↔오디오 클럭 드리프트** | 파트별 affine 보정(§4-0-1). 보정 후 잔여 오차 2초 초과 시 **그 파트만 시간창 정렬 포기** — 회의 기록 자체는 유지 |
| 12 | **CER 계산 방식에 따라 판정이 뒤집힘** | §5-2 전처리 규격 고정, `cer_spec` 버전 기록, 버전 불일치 시 비교 거부 |

### 리스크 4 보충 — 초판의 결론을 철회한다

초판은 *"모델이 다르면 일치율이 곧 신뢰도가 된다"* 고 썼다. **이 결론은 과하다.**

- 두 모델은 **같은 Whisper 계열**이고 **같은 음성**을 입력받는다
- `small`이 오류를 *독립적으로* 만들기보다 단순히 **더 많이** 만들 수도 있다
- ROVER의 전제(서로 다른 시스템의 오류 독립성)를 만족한다고 볼 근거가 없다

**대신 채택하는 입장:**

> **정밀 STT를 기준본으로 삼고, 실시간 결과는 보조 증거로 취급한다.**
> 일치/불일치는 *어디를 볼지 알려주는 신호*이지 *정답의 증거*가 아니다.
> 품질은 오직 **정답 전사본 대비 CER**로만 판단한다(§5).

모델 분리 자체는 유지한다. 이유는 **오류 독립성이 아니라 실시간성**이다
— `large-v3-turbo`는 readiness까지 35초 이상 걸린다(§2-4).

---

## 10. 확정된 결정

| # | 사항 | 결정 | 반영 위치 |
|---|---|---|---|
| 1 | 로컬 LLM 런타임 | **둘 다 지원.** OpenAI 호환 추상화 + `response_format` 공통 경로. GBNF 변환기 만들지 않음 | §6, Phase 7-2 |
| 2 | 실시간 STT 모델 | **정밀과 분리.** 실시간 `small`(q5_1) / 정밀 `large-v3-turbo-q5_0`. **근거는 실시간성** (오류 독립성 아님) | Phase 1-3, 리스크 4 |
| 3 | 녹음 백엔드 | **결정됨 — whisper-stream `--pcm-out`.** SoX 제거. ffmpeg 캡처는 마이크를 못 열어 탈락(§2-11), `--save-audio` 는 VAD 에서 중복 기록으로 탈락(§2-7) | §2-11, Phase 3 |
| 4 | 모듈명 | `rover.js` → **`align.js`**. 이 알고리즘은 ROVER가 아니다 | §4-3 |
| 5 | 기준본 | **`precise.jsonl`** (`precise.txt` 아님). raw 계층 절대 보존 | §3 산출물 계약 |
| 6 | 완료 기준 | 길이 비율은 **안전장치**. 품질 기준은 **CER** | §1 |
| 7 | Gemini 제거 시점 | **Phase 0에서 즉시 우회.** 되살릴 수 있는 설정·플래그를 두지 않는다 (함수 본체 삭제만 Phase 8) | Phase 0-1 |
| 8 | **실시간 타임스탬프** | **해결됨 — 경로 2(재빌드).** `--json` 이 sliding·VAD 양쪽에 샘플 단위 윈도우 경계를 준다. 모드 선택은 #20 | §2-9~§2-11 |
| 8b | **세그먼트 타임스탬프 기준** | **`chunk_relative` 확정** — 코드 확인. `절대 = 헤더 t0 + 세그먼트 t0` | §2-7, §3-1 |
| 9 | **재조립 불변조건** | **커버리지 + 배타적 선택 + 폴백 항등성**으로 재정의. 2판 1번("기준 span 정확히 한 번 등장")은 **폐기** | §4-8 |
| 10 | **품질 게이트** | **안전성 / 유효성 / 기능성 3분할.** `merged CER <= precise CER` 단독 게이트는 **폐기** | §5-1 |
| 11 | **LLM 실행 예산** | 요청 200건 / 전체 5분 / 처리 비율 35% / `temperature 0` / thinking 차단 / **동시성 1로 시작** | §4-7 |
| 12 | **Phase 순서** | 캡처 백엔드(3)를 데이터 계층(4)보다 앞으로. Phase 1 검증은 **프로세스 생존·readiness·raw stdout** | §7 |
| 13 | **실시간 기록 계층** | **observation(원시) / canonical(안정화) 2계층.** `revision`은 **안정화기가 만든 canonical**의 revision이다. VAD 모드에는 "같은 윈도우 재출력"이 없다 | §3-1, Phase 2-3·2-4 |
| 14 | **시간축 변환** | **`--pcm-out` 통합 후 affine 불필요** (`scale = 1`) — 기록 PCM 과 샘플 카운터가 같은 콜백에서 나온다. **통합 전까지만** §4-0-1 유효 | §2-11, Phase 3 |
| 15 | **두 게이트 분리** | 녹음 무결성과 정렬 시간축은 다른 질문이다. **단일 캡처 후 녹음 무결성 판정은 `captured==queued==written` + `file_size==written×4`** 로 대체된다 (1% 벽시계 비교보다 정밀) | §2-11 |
| 16 | **후보 B** | **구현 완료(spike).** `--pcm-out`(캡처 콜백 → 큐 → writer thread) + `--pcm-stdin`. 3A/3B/3C 분할은 폐기 | §2-11, Phase 3 |
| 20 | **실시간 STT 모드** | **기본 sliding**(`--step 3000 --length 8000 --keep 200`), VAD 는 실험 플래그. `--json` 이 두 모드 모두에 샘플 경계를 주므로 타임스탬프 때문에 VAD 를 고를 이유가 없어졌고, VAD 는 무음 환각률 100% | §2-10, Phase 2-1 |
| 21 | **PCM 기록 위치** | **Drive 아닌 로컬 작업 디렉토리.** Drive 지연이 writer 를 막으면 큐가 찬다. 종료 후 회의 디렉토리로 이동 | Phase 3-1 |
| 22 | **녹음 채택 조건** | `captured == queued == written` **그리고** `file_size == written × 4` **그리고** overflow/write_error 없음. SIGKILL 종료본은 채택하지 않음 | §2-11, Phase 3-3 |
| 17 | **평가 세트 규모** | 프로토타입 판정 3개 / **기본 활성화 판정은 유형별 튜닝·홀드아웃 6개 또는 LOO** | §5, Phase 5 |
| 18 | **CER 규격** | 게이트는 **normalized CER**(NFC·공백/문장부호 제거·소문자·숫자 통일). strict는 진단용 병기. `cer_spec` 버전 기록 | §5-2 |
| 19 | **요약 입력** | **`merged.jsonl`** (`merged.txt` 아님). source·환각 플래그 유지 | §4-9, Phase 8-1 |

> **결정 3이 초판에서 뒤집혔다.** 초판은 "sox 재설치, 코드 변경 0"이었으나,
> 단일 시간축 요구(§4-0)와 충돌한다. 캡처 프로세스를 2개 유지하는 한 시간축 문제는 남는다.

### 아직 열려 있는 것

| # | 미결 | 언제 결정되나 |
|---|---|---|
| 1 | **실측 CER 기준선** (realtime / precise) | Phase 5-4 |
| 2 | **실측 일치율** | Phase 6-4 |
| 3 | ~~`--save-audio` 드롭 여부~~ | **해소** — VAD 중복 기록으로 폐기 (§2-7) |
| 4 | ~~녹음 백엔드~~ | **해소** — `--pcm-out` (§2-11) |
| 12 | **writer 지연 시 콜백 논블로킹 / overflow·디스크부족 주입** | Phase 3-7 |
| 13 | **sliding 창 정밀도로 §4-4 정렬이 충분한가** | Phase 2 fixture |
| 5 | **VAD 모드 지연·누락 실측** (안 B 채택 여부) | Phase 2-1 |
| 8 | ~~세그먼트 타임스탬프 기준~~ | **해소** — `chunk_relative` 확정 (§2-7) |
| 9 | ~~파트별 `scale` 실측~~ | **해소** — 단일 캡처로 `scale = 1` (§2-11) |
| 10 | **`small` 모델 readiness SLA** | Phase 1-5 |
| 11 | 홀드아웃 6개 vs leave-one-out | Phase 5-4 |
| 6 | **diff 라이브러리 확정** | Phase 6-0 |
| 7 | **LLM 동시성 상향 여부** | Phase 7-6 |

**Phase 6-4 게이트 — 일치율에 따른 분기:**
(일치율 분모는 §4-4에서 하나로 고정한 정의를 쓴다)

| 일치율 | 해석 | 다음 행동 |
|---|---|---|
| 80~90% | 원안대로 성립 | 계획 그대로 Phase 7 진행 |
| 60~80% | 섬이 많아 LLM 호출이 늘어남 | 섬 병합 임계값 상향, 동시성 조정 |
| 60% 미만 | 실시간 STT가 참고 자료 수준 | 전략 축소 — 정밀STT 기준, 실시간은 힌트로만 |

> **각주 — 이 수치를 해석할 때 반드시 감안할 것:**
> 이 빌드의 `whisper-stream`은 **초기 프롬프트를 넣을 수 없다**(§2-1).
> 즉 실시간 전사는 주제·용어집 없이 생성되므로 고유명사·전문용어 정확도가 낮고,
> **일치율은 그만큼 비관적으로 나온다.** 재빌드로 프롬프트를 넣으면 수치가 개선될 수 있다.
> 낮은 일치율을 곧바로 "실시간 STT가 쓸모없다"로 읽지 말 것.

> **그리고 어떤 경우에도:** 일치율이 나빠 병합을 포기하더라도
> `정밀 STT + 로컬 요약`으로 **완료 기준 1~5번(외부 전송 제거)은 달성된다.** Phase 8은 그대로 진행한다.
