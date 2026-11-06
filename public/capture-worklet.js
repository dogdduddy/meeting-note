// 마이크 → 16kHz mono Float32 조각(기본 100ms)을 메인 스레드로 보낸다.
// AudioContext 를 16kHz 로 만들면 브라우저가 마이크 신호를 직접 리샘플한다.
// 노드를 channelCount 1 / explicit 로 만들어 스테레오 마이크도 모노로 섞여 들어온다.
class CaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.chunk = opts.chunkSamples || 1600;
    this.buf = new Float32Array(this.chunk);
    this.len = 0;
    // 일시정지·종료 직전: 모자란 조각도 보내고 "flushed" 로 알린다
    this.port.onmessage = (e) => {
      if (e.data !== "flush") return;
      if (this.len) {
        this.port.postMessage(this.buf.slice(0, this.len));
        this.len = 0;
      }
      this.port.postMessage("flushed");
    };
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      let i = 0;
      while (i < ch.length) {
        const n = Math.min(ch.length - i, this.chunk - this.len);
        this.buf.set(ch.subarray(i, i + n), this.len);
        this.len += n;
        i += n;
        if (this.len === this.chunk) {
          this.port.postMessage(this.buf.slice(0));
          this.len = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor("capture-processor", CaptureProcessor);
