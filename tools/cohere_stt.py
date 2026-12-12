"""Cohere Transcribe 2.0 Nano 실행기 (mlx-audio).

서버(server.js)가 자식 프로세스로 띄운다. 설치는 tools/setup-cohere.sh.

  python -I tools/cohere_stt.py stream <모델 폴더>
      stdin 으로 f32le 16kHz 모노 PCM 을 받아 실시간 자막을 낸다.
      출력 규약은 whisper-stream --json 과 같다 (lib/ndjson.js): ready → window …
      stdin 이 닫히면 남은 소리를 마저 전사하고 끝난다.

  python -I tools/cohere_stt.py file <모델 폴더> <16kHz 16bit 모노 WAV>
      녹음 전체를 전사한다. segment / progress 를 한 줄에 하나씩 낸다.

이 모델은 스트리밍을 지원하지 않는다. 그래서 자막은 말이 잠깐 멈춘 곳에서 소리를 잘라
조각마다 한 번씩 전사한다. 같은 구간을 두 번 전사하지 않으므로 자막이 겹치지 않는다.
"""

import json
import os
import re
import signal
import sys
import time

import numpy as np

RATE = 16000
FRAME = RATE // 10              # 100ms — 음량을 재는 단위

# 실시간 자막
STREAM_MIN = 2 * RATE           # 이보다 짧으면 멈춤이 있어도 더 모은다
STREAM_MAX = 10 * RATE          # 멈춤이 없어도 여기서 자른다
STREAM_SEARCH = 4 * RATE        # 그때 가장 조용한 곳을 찾는 뒤쪽 범위
PAUSE_FRAMES = 6                # 0.6초 조용하면 말이 멈춘 것으로 본다
PAUSE_RATIO = 0.1               # 그 조각의 큰 소리 대비 이 비율보다 작으면 조용한 것

# 녹음 전체 전사 — 모델이 한 번에 받는 길이(35초)에 맞춘다
FILE_MAX = 35 * RATE
FILE_SEARCH = 5 * RATE

SENTENCE_END = re.compile(r"[.?!。？！…][\"'”’)\]]*$")
SENTENCE_GAP_S = 2.0            # 문장부호가 없어도 이만큼 쉬면 줄을 나눈다


def frame_rms(samples):
    n = len(samples) // FRAME
    frames = samples[: n * FRAME].reshape(n, FRAME)
    return np.sqrt(np.mean(frames * frames, axis=1))


def quietest_cut(samples, search):
    """뒤쪽 search 샘플 안에서 가장 조용한 100ms 의 가운데 위치."""
    start = len(samples) - search
    rms = frame_rms(samples[start:])
    return start + int(np.argmin(rms)) * FRAME + FRAME // 2


class Segmenter:
    """들어오는 소리를 말이 멈춘 곳에서 자른다.

    음량은 **자를 위치를 정하는 데만** 쓴다. 조용하다고 버리지 않는다 —
    먼 마이크의 작은 목소리를 잃지 않게, 말이 있는지는 모델이 판단한다.
    """

    def __init__(self):
        self.base = 0           # 버퍼 첫 샘플의 절대 위치
        self.buf = np.zeros(0, np.float32)
        self.rms = []
        self.rest = np.zeros(0, np.float32)

    def push(self, samples):
        data = np.concatenate([self.rest, samples])
        whole = len(data) - len(data) % FRAME
        self.rest = data[whole:]
        for i in range(0, whole, FRAME):
            frame = data[i : i + FRAME]
            self.buf = np.concatenate([self.buf, frame])
            self.rms.append(float(np.sqrt(np.mean(frame * frame))))
            cut = self._cut()
            if cut:
                yield self._take(cut)

    def flush(self):
        self.buf = np.concatenate([self.buf, self.rest])
        self.rest = np.zeros(0, np.float32)
        if len(self.buf):
            yield self._take(len(self.buf))

    def _cut(self):
        if len(self.buf) < STREAM_MIN:
            return 0
        quiet = PAUSE_RATIO * float(np.percentile(self.rms, 90))
        if max(self.rms[-PAUSE_FRAMES:]) < quiet:
            # 멈춤의 절반은 이 조각의 꼬리로, 절반은 다음 조각의 앞머리로 둔다
            return len(self.buf) - PAUSE_FRAMES // 2 * FRAME
        if len(self.buf) >= STREAM_MAX:
            return quietest_cut(self.buf, STREAM_SEARCH)
        return 0

    def _take(self, cut):
        piece, start = self.buf[:cut], self.base
        self.buf = self.buf[cut:]
        self.base += cut
        self.rms = frame_rms(self.buf).tolist()
        return start, piece


def split_sentences(text, words, duration):
    """전사 결과를 [(시작초, 끝초, 문장)] 으로 나눈다.

    단어 시간이 본문과 맞지 않으면(정렬 실패) 글자 수 비율로 시간을 어림한다.
    """
    text = " ".join(text.split())
    if not text:
        return []
    if words and " ".join(w["text"].strip() for w in words).split() == text.split():
        out, cur = [], []
        for w in words:
            if cur and (SENTENCE_END.search(cur[-1]["text"].strip())
                        or w["start"] - cur[-1]["end"] >= SENTENCE_GAP_S):
                out.append(cur)
                cur = []
            cur.append(w)
        out.append(cur)
        return [(s[0]["start"], s[-1]["end"], " ".join(w["text"].strip() for w in s)) for s in out]

    out, pos = [], 0
    for s in re.split(r"(?<=[.?!。？！…])\s+", text):
        t0 = duration * pos / len(text)
        pos = min(len(text), pos + len(s) + 1)
        out.append((t0, duration * pos / len(text), s))
    return out


class Transcriber:
    def __init__(self, model_dir):
        from mlx_audio.stt import load

        self.model = load(model_dir)
        self.run(np.zeros(RATE, np.float32))   # 첫 실행의 컴파일 지연을 미리 치른다

    def run(self, samples):
        """[(시작샘플, 끝샘플, 문장)] — 위치는 samples 안에서의 상대값."""
        import mlx.core as mx

        n = len(samples)
        audio = samples
        if n < RATE:
            audio = np.concatenate([samples, np.zeros(RATE - n, np.float32)])
        seconds = len(audio) / RATE
        opts = {
            "language": "ko",
            # 같은 말을 되풀이하는 루프에 빠져도 이 길이에서 멈춘다 (빠른 한국어의 두 배쯤)
            "max_tokens": int(64 + 16 * seconds),
        }
        try:
            result = self.model.generate(audio, word_timestamps=True, **opts)
        except ValueError as err:
            # 단어 시간 정렬에 실패하면 mlx-audio 는 전사까지 예외로 버린다. 시간 없이 다시 받는다.
            print(f"단어 시간 정렬 실패 — 시간은 어림값을 씁니다: {err}", file=sys.stderr)
            result = self.model.generate(audio, word_timestamps=False, **opts)
        words = [w for seg in result.segments for w in seg.get("words", [])]
        mx.clear_cache()

        out, prev = [], 0
        for t0, t1, text in split_sentences(result.text, words, seconds):
            a = min(n, max(prev, round(t0 * RATE)))
            b = min(n, max(a, round(t1 * RATE)))
            prev = a
            out.append((a, b, text))
        return out


def run_stream(stt, emit):
    emit({"type": "ready", "sample_rate": RATE, "mode": "utterance", "input": "stdin"})
    seg = Segmenter()
    count = 0

    def handle(start, piece):
        nonlocal count
        emit({
            "type": "window", "iter": count, "mode": "utterance",
            "t_start_sample": start, "t_end_sample": start + len(piece),
            "segments": [
                {"t0_sample": start + a, "t1_sample": start + b, "text": text}
                for a, b, text in stt.run(piece)
            ],
        })
        count += 1

    pending = b""
    while True:
        data = os.read(0, 1 << 16)
        if not data:
            break
        pending += data
        whole = len(pending) - len(pending) % 4
        samples = np.nan_to_num(np.frombuffer(pending[:whole], "<f4").astype(np.float32))
        pending = pending[whole:]
        for start, piece in seg.push(samples):
            handle(start, piece)
    for start, piece in seg.flush():
        handle(start, piece)


def run_file(stt, emit, wav_path):
    import wave

    with wave.open(wav_path) as w:
        if (w.getframerate(), w.getnchannels(), w.getsampwidth()) != (RATE, 1, 2):
            raise ValueError("16kHz 16bit 모노 WAV 가 아닙니다")
        total, pos, reported = w.getnframes(), 0, 0.0
        while pos < total:
            w.setpos(pos)
            raw = w.readframes(min(FILE_MAX, total - pos))
            samples = np.frombuffer(raw, "<i2").astype(np.float32) / 32768
            if not len(samples):
                raise ValueError(f"WAV 가 {pos / RATE:.1f}초에서 끊겼습니다 (전체 {total / RATE:.1f}초)")
            if pos + len(samples) < total:
                samples = samples[: quietest_cut(samples, FILE_SEARCH)]
            for a, b, text in stt.run(samples):
                emit({"type": "segment", "start": round((pos + a) / RATE, 2),
                      "end": round((pos + b) / RATE, 2), "text": text})
            pos += len(samples)
            if time.monotonic() - reported >= 1 or pos >= total:
                reported = time.monotonic()
                emit({"type": "progress", "done": round(pos / RATE, 1), "total": round(total / RATE, 1)})


def main(argv):
    if len(argv) < 2 or (argv[0], len(argv)) not in (("stream", 2), ("file", 3)):
        print("사용법: cohere_stt.py stream <모델> | file <모델> <wav>", file=sys.stderr)
        return 2
    signal.signal(signal.SIGINT, signal.SIG_DFL)
    # 음성·전사 내용은 물론 모델 조회도 밖으로 나가지 않게 한다. 모델은 이미 받아 둔 폴더에서 읽는다.
    os.environ["HF_HUB_OFFLINE"] = "1"

    # stdout 은 JSON 전용이다. 라이브러리가 print 하는 것은 stderr 로 돌린다.
    out = os.fdopen(os.dup(1), "w", encoding="utf-8")
    os.dup2(2, 1)

    def emit(obj):
        out.write(json.dumps(obj, ensure_ascii=False) + "\n")
        out.flush()

    try:
        stt = Transcriber(argv[1])
        if argv[0] == "stream":
            run_stream(stt, emit)
        else:
            run_file(stt, emit, argv[2])
    except BrokenPipeError:
        return 1   # 서버가 먼저 끝났다
    except Exception as err:
        print(f"error: {type(err).__name__}: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
