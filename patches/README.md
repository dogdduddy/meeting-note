# whisper.cpp 패치

PLAN.md §2-8 **경로 2** — 한 번의 재빌드로 두 문제를 같이 해결한다.

| 문제 | 해결 |
|---|---|
| 실시간 STT에 문장 타임스탬프가 없다 (§2-5) | `--json` — NDJSON 출력, 시간은 **샘플 단위** |
| 캡처 프로세스가 2개라 시간축이 갈린다 (§4-0) | `--pcm-out` — **캡처 콜백에서 직접** PCM 원본 기록 |
| (대안 경로) 외부 캡처를 쓰고 싶을 때 | `--pcm-stdin` — stdin에서 PCM 입력 |

## `--pcm-out` 이 핵심이다

whisper-stream 이 이미 SDL 로 마이크를 잡고 있다. 여기서 캡처 경로가 직접 PCM 을 남기면
캡처가 하나이면서 녹음이 **추론 지연**과 무관해진다.

| | 쓰는 위치 | 추론이 밀리면 |
|---|---|---|
| `--save-audio` (upstream) | 메인 루프 | **드롭분이 WAV 에 안 들어간다**. VAD 모드에서는 20배 중복 기록 |
| **`--pcm-out` (이 패치)** | 캡처 콜백 → **큐** → writer thread | 링 버퍼와 무관하게 기록된다 |

**콜백에서 파일을 직접 쓰지 않는다.** 콜백은 bounded queue(60초, 약 3.8MB)에 복사만 하고
writer thread 가 파일에 쓴다. 콜백에서 `fwrite` 를 하면 디스크·Drive 가 느려질 때
**콜백 자체가 밀려 캡처 프레임이 유실**되는데, 그러면 PCM 과 카운터가 함께 빠지므로
"샘플 수가 같다"는 검사로는 유실을 잡을 수 없다.

`--json` 의 샘플 카운터는 링 버퍼 갱신과 **같은 잠금 안에서** 증가하므로
`get()` 이 "이전 링 버퍼 + 새 end_sample" 을 보는 어긋남이 없다.

**카운터 3종 — 녹음 채택 판정에 쓴다:**

| 카운터 | 의미 |
|---|---|
| `captured_samples` | SDL 이 콜백으로 전달한 양 |
| `queued_samples` | writer 큐에 수용된 양 (overflow 시 여기서 벌어진다) |
| `written_samples` | 파일에 실제 기록된 양 (short write 시 여기서 벌어진다) |

종료 시 `{"type":"stats", ...}` 로 출력하고, **셋이 같고 `file_size == written × 4`** 일 때만 정상 녹음이다.
불일치·overflow·write error 면 **exit code 7** 로 끝난다.

**PCM writer 큐는 lock-free SPSC 다.** 콜백은 `용량 확인 → memcpy 최대 2회 → head release store → 카운터` 만 한다.
writer 는 2ms backoff 로 poll 한다.

> 바뀐 것은 **PCM writer 큐 경로**다. STT 오디오 링 버퍼의 mutex 는 upstream 구조 그대로 유지된다.
> "콜백 전체가 wait-free" 가 아니라 "PCM writer 가 콜백을 막지 않는다" 가 정확한 표현이다.

**정상 종료:** SIGTERM/SIGINT 핸들러가 플래그만 세우고, 메인 루프를 빠져나온 뒤
`SDL 정지 → 큐 drain → writer join → fflush/fclose → 통계 출력` 순서로 정리한다.
**drain 은 5초까지만 기다린다** — sink 가 영구 블로킹되면 join 이 돌아오지 않아 프로세스가 끝나지 못한다.
초과하면 `write_error` 로 표시하고 스레드를 detach 한 뒤 통계만 남기고 `_Exit(7)`.
SIGKILL 로 끝난 산출물은 정상 회의 원본으로 채택하지 않는다.

## 장애 주입 테스트

파일시스템 장애에 의존하지 않도록 테스트 훅을 둔다.

**훅은 `MEETING_APP_TEST_HOOKS` 아래에만 컴파일된다.** 제품 바이너리에는 들어가지 않는다
(환경변수가 사용자 셸에 남아 실제 녹음을 실패시키는 것을 막기 위해).
`server.js` 도 child env 에서 두 변수를 지운다 — 이중 방어.

```bash
cd ~/whisper.cpp
cmake -B build-test -DCMAKE_BUILD_TYPE=Release -DWHISPER_SDL2=ON \
  -DCMAKE_PREFIX_PATH=/opt/homebrew -DBUILD_SHARED_LIBS=OFF \
  -DCMAKE_CXX_FLAGS="-DMEETING_APP_TEST_HOOKS"
cmake --build build-test -j8 --target whisper-stream

# 제품 빌드에는 훅이 없어야 한다 → 0
strings build/bin/whisper-stream | grep -c WHISPER_PCM_
```

| 환경변수 | 용도 |
|---|---|
| `WHISPER_PCM_QUEUE_SEC` | 큐를 줄여 overflow 강제 |
| `WHISPER_PCM_FAIL_AFTER` | N 샘플까지만 실제로 기록 (진짜 short write) |

```bash
# writer 영구 차단 — 콜백이 밀리지 않는지 확인
mkfifo /tmp/slow.fifo; ( exec 7< /tmp/slow.fifo; sleep 40 ) &
whisper-stream --json --pcm-out /tmp/slow.fifo -m <model> -l ko

# overflow 강제
WHISPER_PCM_QUEUE_SEC=2 whisper-stream --json --pcm-out /tmp/slow.fifo ...

# short write 주입
WHISPER_PCM_FAIL_AFTER=80000 whisper-stream --json --pcm-out /tmp/t.f32 ...
```

**실측 (각 14초):**

| 케이스 | captured | queued | written | overflow | write_error | exit | cb_max |
|---|---|---|---|---|---|---|---|
| 정상 | 214,016 | = | = | false | false | 0 | 29.5µs |
| writer 영구 차단 | 215,040 | = | 2,048 | false | true | 7 | **38.0µs** |
| 큐 2초 | 221,184 | **32,768** | 0 | **true** | true | 7 | 329.5µs |
| short write | 103,424 | = | **80,000** | false | **true** | 7 | 32.3µs |

short write 는 `file_size 320,000 == written 80,000 × 4` 까지 확인했다.

**종료시간:** sink 차단 + SIGTERM → **5초에 exit 7**. 서버의 graceful 유예는 **8초** 이상이어야 한다
(3초면 stats 를 받기 전에 SIGKILL 된다).

writer 가 영구 차단돼도 콜백 최대 38µs — **콜백은 writer 를 기다리지 않는다.**
overflow 는 `captured > queued`, short write 는 `queued > written` 으로 구분된다.

**캡처 시작 시점:** 모델 초기화가 **끝난 뒤에** 기록을 열고 캡처를 시작한다.
초기화 실패한 시도가 PCM 파일을 만들면, 재시도가 그것을 덮어써 앞부분이 유실된다.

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
**ffmpeg 가 마이크를 열지 못한다.**

| | 내용 |
|---|---|
| **확인됨** | `Failed to create AV capture input device: Cannot use MacBook Pro 마이크`. ffmpeg 단독 실행에서도 재현. Homebrew ffmpeg 는 ad-hoc 서명이고 Info.plist 가 바인딩돼 있지 않다 |
| **확인됨** | 같은 셸에서 whisper-stream(SDL/CoreAudio)은 정상 캡처된다 |
| **추정** | macOS TCC / AVFoundation 권한 경로 문제 |
| **미확인** | `NSMicrophoneUsageDescription` 부재가 **유일한** 원인인지. 단정하려면 TCC 로그나 wrapper 앱 비교가 필요하다 |

→ 원인을 더 파기보다, 이미 권한이 동작하는 whisper-stream 안에서 기록하는 편이 낫다.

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

# 3) 빌드 (ggml/whisper 정적 링크. SDL2 는 dylib 의존이 남는다 — 완전 정적 아님)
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
