// 브라우저 마이크 → 서버 스트리밍 (원격 녹음)
//
// 프레임: [u32 part][u32 seq][f32le 16kHz mono 샘플…] (little-endian)
// 서버가 ack 한 조각만 버린다. 소켓이 끊기면 버퍼에 쌓아 두었다가, 다시 붙으면
// 서버가 capture-resume 으로 알려준 nextSeq 부터 다시 보낸다 → 녹음이 끊기지 않는다.
//
// 브라우저의 에코 제거·잡음 억제·자동 볼륨은 끈다. 화상통화용 처리라 회의실의 먼 목소리를
// 뭉개거나 작은 목소리를 지울 수 있다. 예전 맥 마이크 직접 녹음(원음)과 같은 조건으로 맞춘다.
(function () {
  const SAMPLE_RATE = 16000;
  const CHUNK_SAMPLES = 1600;                          // 100ms
  const MAX_BUFFER_SAMPLES = SAMPLE_RATE * 60 * 10;    // 연결이 끊긴 동안 최대 10분 보관
  const SOCKET_HIGH_WATER = 2 * 1024 * 1024;

  let stream = null, ctx = null, node = null, source = null, sink = null;
  let part = null, seq = 0, sending = false;
  let queue = [];          // { part, seq, buf, n } — 서버 ack 전의 조각 (이미 보낸 것 포함)
  let cursor = 0;          // queue[0..cursor) 는 지금 소켓으로 이미 보냈다
  let queuedSamples = 0;
  let socketReady = false; // 지금 소켓으로 보내도 되는가 (시작 직후 또는 capture-resume 이후)
  let flushResolve = null;
  let getSocket = () => null;
  const listeners = {};

  function on(name, fn) { (listeners[name] = listeners[name] || []).push(fn); }
  function emit(name, arg) { (listeners[name] || []).forEach((fn) => { try { fn(arg); } catch (_) {} }); }

  async function open() {
    if (stream) return;
    if (!window.isSecureContext) {
      throw new Error("이 주소에서는 브라우저가 마이크를 막습니다. https 주소나 이 맥의 localhost 로 열어 주세요.");
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error("이 브라우저는 마이크 녹음을 지원하지 않습니다 (Chrome 또는 Safari 를 쓰세요)");
    }
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    try {
      ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
      if (ctx.sampleRate !== SAMPLE_RATE) {
        throw new Error(`브라우저가 ${SAMPLE_RATE}Hz 녹음을 지원하지 않습니다 (${ctx.sampleRate}Hz)`);
      }
      await ctx.audioWorklet.addModule("/capture-worklet.js");
      source = ctx.createMediaStreamSource(stream);
      node = new AudioWorkletNode(ctx, "capture-processor", {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
        channelCount: 1, channelCountMode: "explicit", channelInterpretation: "speakers",
        processorOptions: { chunkSamples: CHUNK_SAMPLES },
      });
      // 일부 브라우저는 출력이 destination 에 닿지 않은 노드를 돌리지 않는다. 소리는 0 으로 막는다.
      sink = ctx.createGain();
      sink.gain.value = 0;
      source.connect(node);
      node.connect(sink);
      sink.connect(ctx.destination);
      node.port.onmessage = onWorkletMessage;
      if (ctx.state === "suspended") await ctx.resume();
    } catch (err) {
      close();
      throw err;
    }
    const track = stream.getAudioTracks()[0];
    if (track) {
      track.addEventListener("ended", () => emit("trackended"));
      emit("device", track.label || "마이크");
    }
  }

  function close() {
    sending = false;
    try { if (stream) stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
    try { if (ctx) ctx.close(); } catch (_) {}
    stream = ctx = node = source = sink = null;
    queue = [];
    cursor = 0;
    queuedSamples = 0;
  }

  // 서버가 정해 준 part 로 보내기 시작한다 (재개·재접속 이어가기는 startSeq 부터)
  function begin(p, startSeq = 0) {
    part = p;
    seq = startSeq;
    sending = true;
    socketReady = true;
    if (ctx && ctx.state === "suspended") ctx.resume();
  }

  // 남은 조각까지 보내고 멈춘다. { part, lastSeq } 를 돌려준다 — 서버는 lastSeq 까지 기다린다.
  async function end() {
    if (!sending) return { part, lastSeq: seq - 1 };
    if (node) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1000);
        flushResolve = () => { clearTimeout(timer); resolve(); };
        node.port.postMessage("flush");
      });
      flushResolve = null;
    }
    sending = false;
    pump();
    return { part, lastSeq: seq - 1 };
  }

  // 서버 쪽에서 녹음이 멈췄다 (다른 사람이 멈춤, 자동 일시정지 등). 남은 조각은 버린다.
  function stopSending() {
    sending = false;
    queue = [];
    cursor = 0;
    queuedSamples = 0;
  }

  // 그 part 의 조각은 서버가 더 받지 않는다
  function dropPart(p) {
    const keep = queue.filter((x) => x.part > p);
    cursor = Math.max(0, cursor - (queue.length - keep.length));
    queue = keep;
    queuedSamples = queue.reduce((a, x) => a + x.n, 0);
  }

  function onWorkletMessage(e) {
    if (e.data === "flushed") { if (flushResolve) flushResolve(); return; }
    const f32 = e.data;
    let peak = 0;
    for (let i = 0; i < f32.length; i++) { const a = Math.abs(f32[i]); if (a > peak) peak = a; }
    emit("level", peak);
    if (!sending) return;

    const buf = new ArrayBuffer(8 + f32.byteLength);
    const dv = new DataView(buf);
    dv.setUint32(0, part, true);
    dv.setUint32(4, seq, true);
    new Float32Array(buf, 8).set(f32);
    queue.push({ part, seq, buf, n: f32.length });
    queuedSamples += f32.length;
    seq++;

    // 연결이 오래 끊기면 가장 오래된 조각부터 버린다 (서버는 누락 구간으로 기록한다)
    while (queuedSamples > MAX_BUFFER_SAMPLES && queue.length) {
      const x = queue.shift();
      queuedSamples -= x.n;
      if (cursor > 0) cursor--;
      emit("dropped", x.n);
    }
    pump();
  }

  function pump() {
    const ws = getSocket();
    if (!socketReady || !ws || ws.readyState !== 1) return;
    while (cursor < queue.length && ws.bufferedAmount < SOCKET_HIGH_WATER) {
      ws.send(queue[cursor].buf);
      cursor++;
    }
  }
  setInterval(pump, 250);

  function onAck(msg) {
    let k = 0;
    while (k < queue.length && (queue[k].part < msg.part || (queue[k].part === msg.part && queue[k].seq <= msg.seq))) {
      queuedSamples -= queue[k].n;
      k++;
    }
    if (k) {
      queue.splice(0, k);
      cursor = Math.max(0, cursor - k);
    }
    pump();
  }

  // 새 소켓이 열렸다. 서버가 어디까지 받았는지 알려줄 때까지 보내지 않는다.
  function onSocketOpen() {
    socketReady = false;
    cursor = 0;
  }

  // 서버: "너는 녹음 기기다. 이 part 의 nextSeq 부터 보내라"
  // 돌려주는 값: "resumed"(이어 보냄) | "need-gesture"(새로고침 등으로 마이크가 닫힘) | "idle"
  function onResume(msg) {
    if (msg.state !== "recording" || msg.part === null || msg.part === undefined) {
      if (sending) stopSending();
      return "idle";
    }
    if (sending && msg.part === part) {
      queue = queue.filter((x) => x.part === part && x.seq >= msg.nextSeq);
      queuedSamples = queue.reduce((a, x) => a + x.n, 0);
      cursor = 0;
      socketReady = true;
      pump();
      return "resumed";
    }
    if (sending) stopSending();
    return "need-gesture";
  }

  window.Capture = {
    open, close, begin, end, stopSending, dropPart, on,
    onAck, onResume, onSocketOpen,
    setSocketGetter: (fn) => { getSocket = fn; },
    isOpen: () => !!stream,
    isSending: () => sending,
    pending: () => queue.length,
    currentPart: () => part,
  };
})();
