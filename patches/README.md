# whisper.cpp 패치

PLAN.md §2-8 **경로 2** — 한 번의 재빌드로 두 문제를 같이 해결한다.

| 문제 | 해결 |
|---|---|
| 실시간 STT에 문장 타임스탬프가 없다 (§2-5) | `--json` — NDJSON 출력, 시간은 **샘플 단위** |
| 캡처 프로세스가 2개라 시간축이 갈린다 (§4-0) | `--pcm-out` — **캡처 콜백에서 직접** PCM 원본 기록 |
| (대안 경로) 외부 캡처를 쓰고 싶을 때 | `--pcm-stdin` — stdin에서 PCM 입력 |

## `--pcm-out` 이 핵심이다

whisper-stream 이 이미 SDL 로 마이크를 잡고 있다. 여기서 **캡처 콜백이 직접 PCM 을 파일로 쓰면**
캡처가 하나이면서 녹음이 추론 속도와 무관해진다.

| | 쓰는 위치 | 추론이 밀리면 |
|---|---|---|
| `--save-audio` (upstream) | 메인 루프 | **드롭분이 WAV 에 안 들어간다** (§4-0). VAD 모드에서는 20배 중복 기록 (§2-7) |
| **`--pcm-out` (이 패치)** | **SDL 콜백** | **전량 기록된다.** 추론은 링 버퍼에서 best-effort 로 가져갈 뿐이다 |

`--json` 의 샘플 카운터도 같은 콜백에서 증가하므로 **기록된 PCM 과 정확히 같은 시간축**이다.

**실측 (마이크 21.6초):**

```
PCM 샘플수        : 346,112  (21.63초)
마지막 t_end      : 343,040  (21.44초)
차이              :   3,072  (0.192초)  ← 마지막 추론 이후 캡처된 꼬리. 예상된 값
```

f32le 원본은 마이크 없이 WAV 로 변환된다 (샘플 수 보존 확인):

```bash
ffmpeg -f f32le -ar 16000 -ac 1 -i part_000.f32 part_000.wav
```

### 왜 ffmpeg 로 캡처하지 않았나

`ffmpeg -f avfoundation -i ":0"` 로 단일 캡처 + 팬아웃을 하려 했으나
**ffmpeg 가 마이크를 열지 못한다** (`Failed to create AV capture input device`).
Homebrew 의 ad-hoc 서명 CLI 바이너리에는 `NSMicrophoneUsageDescription` 이 없어
AVFoundation 캡처가 거부된다. SDL 은 CoreAudio 경로라 영향을 받지 않는다.
→ 이미 권한이 동작하는 whisper-stream 안에서 기록하는 편이 낫다.

## 왜 ms가 아니라 샘플인가

upstream의 VAD 헤더 `t0/t1`은 **벽시계 기반**(`t_last - t_start`)이라 오디오 클럭과 드리프트한다.
샘플 카운터로 내면 드리프트가 **애초에 생기지 않는다.** → PLAN.md §4-0-1의 affine 보정이 불필요해진다.

## 출력 형식

```
{"type":"ready","sample_rate":16000,"mode":"vad","input":"stdin"}
{"type":"window","iter":0,"mode":"vad","t_start_sample":0,"t_end_sample":45056,
 "segments":[{"t0_sample":0,"t1_sample":32000,"text":" And so, my fellow Americans."}]}
```

- 한 줄 = JSON 하나. **ANSI/CR/패딩 파싱이 필요 없다** (§2-2가 실패했던 지점)
- `t_*_sample`은 스트림 시작 이후 누적 샘플 (16kHz)
- 세그먼트 `t0/t1`은 whisper가 chunk 상대(10ms 단위)로 주는 값을 **절대 샘플로 변환**한 것
- whisper는 입력을 30초로 패딩하므로 t1이 실제 오디오 끝을 넘을 수 있다 → **윈도우 범위로 clamp**

## 적용

```bash
# 1) 소스 (Drive 원본 = v1.8.4-58-g95ea8f9b)
rsync -a --exclude '.git/' --exclude 'build/' --exclude 'models/*.bin' \
  "$HOME/Library/CloudStorage/GoogleDrive-dogdduddy@gmail.com/내 드라이브/whisper.cpp/" ~/whisper.cpp/

# 2) 패치
cd ~/whisper.cpp
cp <이 디렉토리>/audio-stdin.h examples/stream/audio-stdin.h
patch -p1 < <이 디렉토리>/whisper-stream-json-pcmstdin.patch

# 3) 빌드 (기존과 같은 단일 정적 바이너리)
cmake -B build -DCMAKE_BUILD_TYPE=Release -DWHISPER_SDL2=ON \
  -DCMAKE_PREFIX_PATH=/opt/homebrew -DBUILD_SHARED_LIBS=OFF
cmake --build build -j8 --target whisper-stream whisper-cli
cp build/bin/whisper-stream build/bin/whisper-cli <프로젝트>/build/bin/
```

## 마이크 없이 검증

```bash
ffmpeg -loglevel error -re -i ~/whisper.cpp/samples/jfk.wav -f f32le -ac 1 -ar 16000 - \
  | ~/whisper.cpp/build/bin/whisper-stream --pcm-stdin --json --step 0 \
      -m ~/whisper-models/ggml-small.bin -l en
```

`--pcm-stdin`은 SDL을 아예 초기화하지 않는다 — 마이크 권한도 캡처 디바이스도 필요 없다.

## 알려진 제약

- `--pcm-stdin`에서 stdin이 닫히면 **버퍼 잔량을 버리고 종료**한다.
  회의 마지막 1~2초의 실시간 전사가 빠질 수 있다. 실시간은 보조 증거이고
  회의 전체는 정밀 STT가 WAV를 다시 훑으므로 허용한다 (§4-3).
- `--save-audio`는 **VAD 모드에서 쓰면 안 된다** (§2-7). 같은 2초가 ~20회 중복 기록된다.
  `--pcm-stdin`을 쓰면 애초에 필요 없다 — 녹음은 캡처 프로세스가 담당한다.
