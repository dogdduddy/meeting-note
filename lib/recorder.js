"use strict";

// 브라우저가 보낸 PCM 을 part 파일로 기록한다 (원격 녹음).
//
// 녹음기는 **서버**다. whisper-stream 은 같은 샘플을 stdin 으로 받아 실시간 자막만 만든다.
// 그래서 자막 프로세스가 죽거나 밀려도 이 파일은 영향을 받지 않는다.
//
// stats 는 예전 whisper-stream --pcm-out 의 stats 이벤트와 같은 모양이다.
// lib/capture.js 의 evaluatePart 가 그대로 판정한다 (카운터·파일 크기·신호 게이트).

const fs = require("fs");

const SAMPLE_RATE = 16000;
const BYTES_PER_SAMPLE = 4;   // f32le
// 연속 digital zero 가 이만큼이면 "마이크 신호 없음" 으로 알린다
const ZERO_RUN_ALERT_SAMPLES = SAMPLE_RATE * 3;
// 끝까지 이어진 zero 구간은 이보다 길 때만 유실 구간으로 기록한다
const ZERO_RUN_RECORD_SAMPLES = SAMPLE_RATE;

class PcmRecorder {
  constructor(pcmPath, handlers = {}) {
    this.pcmPath = pcmPath;
    this.onSignalMissing = handlers.onSignalMissing || (() => {});
    this.onSignalRestored = handlers.onSignalRestored || (() => {});
    this.fd = null;
    this.closed = false;
    this.writeError = null;

    this.captured = 0;      // 받은 샘플
    this.written = 0;       // 파일에 실제로 쓴 샘플
    this.nonzero = 0;
    this.nonfinite = 0;
    this.peak = 0;
    this.sumsq = 0;

    this.zeroRun = 0;       // 지금 이어지고 있는 digital zero 길이
    this.zeroAlerted = false;
    this.signalLoss = [];   // { atSample, samples, openEnded? }
    this.lastWriteAt = 0;
  }

  open() {
    this.fd = fs.openSync(this.pcmPath, "w");
    return this;
  }

  // buf: f32le 샘플만 담긴 Buffer (길이는 4의 배수 — 호출자가 검사한다)
  write(buf) {
    if (this.closed || this.fd === null) return { ok: false, error: "녹음 파일이 닫혀 있습니다" };
    if (this.writeError) return { ok: false, error: this.writeError };

    const n = buf.length / BYTES_PER_SAMPLE;
    this.captured += n;

    // short write 를 끝까지 이어 쓴다. 실패하면 이 part 는 무결성 실패다.
    try {
      let off = 0;
      while (off < buf.length) {
        off += fs.writeSync(this.fd, buf, off, buf.length - off);
      }
    } catch (err) {
      this.writeError = err.message;
      return { ok: false, error: err.message };
    }

    const base = this.written;
    for (let i = 0; i < n; i++) {
      const v = buf.readFloatLE(i * BYTES_PER_SAMPLE);
      if (!Number.isFinite(v)) {
        this.nonfinite++;
        this.endZeroRun(base + i);
        continue;
      }
      if (v === 0) {
        this.zeroRun++;
        continue;
      }
      this.nonzero++;
      const a = Math.abs(v);
      if (a > this.peak) this.peak = a;
      this.sumsq += v * v;
      this.endZeroRun(base + i);
    }
    this.written += n;
    this.lastWriteAt = Date.now();

    if (!this.zeroAlerted && this.zeroRun >= ZERO_RUN_ALERT_SAMPLES) {
      this.zeroAlerted = true;
      this.onSignalMissing({ samples: this.zeroRun });
    }
    return { ok: true, samples: n };
  }

  // zero 가 아닌 샘플이 나와 zero 구간이 끝났다
  endZeroRun(sampleIndex) {
    if (this.zeroAlerted) {
      const lost = { atSample: sampleIndex - this.zeroRun, samples: this.zeroRun };
      this.signalLoss.push(lost);
      this.zeroAlerted = false;
      this.onSignalRestored(lost);
    }
    this.zeroRun = 0;
  }

  close() {
    if (!this.closed) {
      this.closed = true;
      if (this.fd !== null) {
        try {
          fs.fsyncSync(this.fd);
        } catch (err) {
          this.writeError = this.writeError || `fsync 실패: ${err.message}`;
        }
        try {
          fs.closeSync(this.fd);
        } catch (err) {
          this.writeError = this.writeError || `close 실패: ${err.message}`;
        }
      }
      // 끝까지 신호가 없던 구간도 기록한다
      if (this.zeroRun >= ZERO_RUN_RECORD_SAMPLES || this.zeroAlerted) {
        this.signalLoss.push({ atSample: this.written - this.zeroRun, samples: this.zeroRun, openEnded: true });
      }
    }
    return this.stats();
  }

  stats() {
    return {
      captured_samples: this.captured,
      queued_samples: this.captured,
      written_samples: this.written,
      overflow: false,
      write_error: !!this.writeError,
      ok: !this.writeError,
      signal_nonzero_samples: this.nonzero,
      signal_nonfinite_samples: this.nonfinite,
      signal_peak_abs: this.peak,
      signal_rms: this.nonzero ? Math.sqrt(this.sumsq / this.written) : 0,
    };
  }
}

module.exports = { PcmRecorder, SAMPLE_RATE, ZERO_RUN_ALERT_SAMPLES, ZERO_RUN_RECORD_SAMPLES };
