// Console voice: listen to a channel and push to talk, through the hub (/api/voice WebSocket).
// Team voice is raw Opus (16 kHz mono, 20 ms frames); the browser decodes and encodes it with
// WebCodecs, which (like the microphone) only works on a secure page: https or localhost.
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const MSG_TX = 1;
  const MSG_RX = 2;
  const RATE = 48000;
  const FRAME_SAMPLES = 960; // 20 ms at 48 kHz
  const PREBUFFER_S = 0.1; // jitter cushion when a burst starts
  const MAX_LAG_S = 0.5; // drop accumulated delay beyond this
  const NEW_BURST_GAP_MS = 400;
  const MIC_IDLE_CLOSE_MS = 30000;

  const state = {
    started: false,
    ws: null,
    retry: null,
    rooms: [],
    room: null,
    talkers: [],
    listening: false,
    ctx: null,
    decoder: null,
    playHead: 0,
    lastOutUs: null,
    lastSeq: -1,
    lastHolder: '',
    lastRxMs: 0,
    rxHolder: '',
    pressing: false,
    waiting: false,
    talking: false,
    talkRoom: 0,
    mic: null,
    micNode: null,
    micTimer: null,
    workletLoaded: false,
    encoder: null,
    pcm: new Float32Array(FRAME_SAMPLES),
    pcmLen: 0,
    encUs: 0,
    noticeUntil: 0,
    // Counters for troubleshooting (HubVoice.stats() in the browser console).
    stats: { rxFrames: 0, decoded: 0, played: 0, txFrames: 0, gapsFilled: 0 },
  };

  function supported() {
    return (
      window.isSecureContext &&
      'AudioDecoder' in window &&
      'AudioEncoder' in window &&
      'AudioContext' in window &&
      !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)
    );
  }

  function status(text, holdMs) {
    $('voice-status').textContent = text;
    // Busy / lost notices stay up a moment instead of being replaced by the next refresh.
    state.noticeUntil = holdMs ? performance.now() + holdMs : 0;
  }

  function nameOn(roomId) {
    const t = state.talkers.find((x) => x.roomId === roomId);
    return t ? t.name : null;
  }

  // ---------- socket ----------

  function connect() {
    if (state.ws || !state.started) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(proto + '://' + location.host + '/api/voice');
    ws.binaryType = 'arraybuffer';
    state.ws = ws;
    ws.onopen = function () {
      if (state.listening) send({ t: 'listen', room: state.room });
    };
    ws.onmessage = function (e) {
      if (typeof e.data === 'string') onFloor(JSON.parse(e.data));
      else onRx(new Uint8Array(e.data));
    };
    ws.onclose = function () {
      state.ws = null;
      if (state.talking || state.waiting) endTalk('Connection to the hub was lost.');
      if (state.started) state.retry = setTimeout(connect, 2000);
    };
  }

  function send(msg) {
    if (state.ws && state.ws.readyState === 1) state.ws.send(JSON.stringify(msg));
  }

  // ---------- listen ----------

  async function ensureCtx() {
    if (!state.ctx) {
      state.ctx = new AudioContext({ sampleRate: RATE, latencyHint: 'interactive' });
    }
    if (state.ctx.state !== 'running') await state.ctx.resume();
    return state.ctx;
  }

  function makeDecoder() {
    if (state.decoder && state.decoder.state !== 'closed') state.decoder.close();
    state.decoder = new window.AudioDecoder({
      output: onDecoded,
      error: function () {
        state.decoder = null;
      },
    });
    state.decoder.configure({ codec: 'opus', sampleRate: RATE, numberOfChannels: 1 });
    state.lastOutUs = null;
  }

  async function toggleListen() {
    if (state.listening) {
      state.listening = false;
      send({ t: 'listen', room: 0 });
      renderVoice();
      return;
    }
    try {
      await ensureCtx();
      makeDecoder();
    } catch {
      status('This browser could not start audio.');
      return;
    }
    state.listening = true;
    connect();
    send({ t: 'listen', room: state.room });
    renderVoice();
  }

  function onRx(msg) {
    if (msg.length < 15 || msg[0] !== MSG_RX) return;
    if (!state.listening || state.talking || msg[1] !== state.room) return;
    const seq = new DataView(msg.buffer, msg.byteOffset).getUint32(2);
    let holder = '';
    for (let i = 6; i < 14; i += 1) holder += msg[i].toString(16).padStart(2, '0');
    const now = performance.now();
    const newBurst = holder !== state.lastHolder || now - state.lastRxMs > NEW_BURST_GAP_MS;
    if (newBurst) {
      if (!state.decoder || state.decoder.state === 'closed') makeDecoder();
      state.playHead = 0;
      state.lastOutUs = null;
    } else if (((seq - state.lastSeq) | 0) <= 0) {
      return; // late or duplicate
    }
    state.lastSeq = seq;
    state.lastHolder = holder;
    state.lastRxMs = now;
    if (state.rxHolder !== holder) {
      state.rxHolder = holder;
      renderVoice();
    }
    if (!state.decoder) makeDecoder();
    try {
      state.stats.rxFrames += 1;
      state.decoder.decode(
        new window.EncodedAudioChunk({
          type: 'key',
          timestamp: seq * 20000,
          data: msg.subarray(14),
        })
      );
    } catch {
      makeDecoder();
    }
  }

  function onDecoded(data) {
    const ctx = state.ctx;
    if (!ctx || !state.listening) {
      data.close();
      return;
    }
    state.stats.decoded += 1;
    const n = data.numberOfFrames;
    const buf = ctx.createBuffer(1, n, data.sampleRate);
    data.copyTo(buf.getChannelData(0), { planeIndex: 0, format: 'f32-planar' });
    const ts = data.timestamp;
    data.close();
    const now = ctx.currentTime;
    if (state.playHead < now + 0.01 || state.playHead - now > MAX_LAG_S) {
      state.playHead = now + PREBUFFER_S;
    } else if (state.lastOutUs !== null) {
      // Lost frames: leave their 20 ms as silence so the rest keeps its timing.
      const gapS = (ts - state.lastOutUs) / 1e6 - buf.duration;
      if (gapS > 0.001 && gapS < 0.3) {
        state.playHead += gapS;
        state.stats.gapsFilled += 1;
      }
    }
    state.lastOutUs = ts;
    state.stats.played += 1;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.start(state.playHead);
    state.playHead += buf.duration;
  }

  // ---------- talk ----------

  async function ensureMic(ctx) {
    clearTimeout(state.micTimer);
    if (state.mic) return;
    if (!state.workletLoaded) {
      await ctx.audioWorklet.addModule('pcm-worklet.js');
      state.workletLoaded = true;
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    const source = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, 'pcm-tap');
    const mute = ctx.createGain();
    mute.gain.value = 0;
    source.connect(node);
    node.connect(mute);
    mute.connect(ctx.destination);
    node.port.onmessage = function (e) {
      if (state.talking) feed(e.data);
    };
    state.mic = { stream: stream, source: source, node: node, mute: mute };
  }

  function closeMicSoon() {
    clearTimeout(state.micTimer);
    state.micTimer = setTimeout(closeMic, MIC_IDLE_CLOSE_MS);
  }

  function closeMic() {
    const m = state.mic;
    state.mic = null;
    if (!m) return;
    m.stream.getTracks().forEach((t) => t.stop());
    m.source.disconnect();
    m.node.disconnect();
    m.mute.disconnect();
  }

  function makeEncoder(room, rate) {
    state.encoder = new window.AudioEncoder({
      output: function (chunk) {
        const out = new Uint8Array(chunk.byteLength + 2);
        chunk.copyTo(out.subarray(2));
        out[0] = MSG_TX;
        out[1] = room;
        if (state.ws && state.ws.readyState === 1) {
          state.ws.send(out);
          state.stats.txFrames += 1;
        }
      },
      error: function () {
        endTalk('The voice encoder stopped.');
      },
    });
    state.encoder.configure({
      codec: 'opus',
      sampleRate: rate,
      numberOfChannels: 1,
      bitrate: 24000,
      opus: { frameDuration: 20000, application: 'voip' },
    });
    state.pcmLen = 0;
    state.encUs = 0;
  }

  function feed(block) {
    let i = 0;
    while (i < block.length) {
      const take = Math.min(block.length - i, FRAME_SAMPLES - state.pcmLen);
      state.pcm.set(block.subarray(i, i + take), state.pcmLen);
      state.pcmLen += take;
      i += take;
      if (state.pcmLen === FRAME_SAMPLES) {
        const frame = new window.AudioData({
          format: 'f32-planar',
          sampleRate: state.ctx.sampleRate,
          numberOfFrames: FRAME_SAMPLES,
          numberOfChannels: 1,
          timestamp: state.encUs,
          data: state.pcm.slice(0),
        });
        state.encUs += 20000;
        state.pcmLen = 0;
        try {
          state.encoder.encode(frame);
        } finally {
          frame.close();
        }
      }
    }
  }

  async function press() {
    if (state.pressing || state.room === null) return;
    state.pressing = true;
    state.noticeUntil = 0;
    let ctx;
    try {
      ctx = await ensureCtx();
      if (ctx.sampleRate !== RATE) throw new Error('rate');
      await ensureMic(ctx);
    } catch {
      state.pressing = false;
      status('Microphone not available. Allow it for this page and try again.');
      return;
    }
    if (!state.pressing) {
      closeMicSoon();
      return; // released while the permission prompt was up
    }
    connect();
    state.waiting = true;
    state.talkRoom = state.room;
    send({ t: 'ptt', room: state.talkRoom, down: true });
    renderVoice();
  }

  async function release() {
    if (!state.pressing) return;
    state.pressing = false;
    if (state.talking) {
      state.talking = false;
      const enc = state.encoder;
      state.encoder = null;
      try {
        await enc.flush(); // the last frames go out before STOP
        enc.close();
      } catch {
        // already closed
      }
    }
    if (state.waiting || state.talkRoom) send({ t: 'ptt', room: state.talkRoom, down: false });
    state.waiting = false;
    state.talkRoom = 0;
    closeMicSoon();
    renderVoice();
  }

  function endTalk(message) {
    state.talking = false;
    state.waiting = false;
    if (state.encoder) {
      try {
        state.encoder.close();
      } catch {
        // closed
      }
    }
    state.encoder = null;
    if (message) status(message, 4000);
    closeMicSoon();
    renderVoice();
  }

  function onFloor(msg) {
    if (msg.t !== 'floor' || msg.room !== state.talkRoom) return;
    if (msg.ev === 'talking') {
      if (!state.pressing) {
        send({ t: 'ptt', room: msg.room, down: false });
        return;
      }
      state.waiting = false;
      state.talking = true;
      try {
        makeEncoder(msg.room, state.ctx.sampleRate);
      } catch {
        send({ t: 'ptt', room: msg.room, down: false });
        endTalk('This browser cannot encode Opus voice.');
        return;
      }
      renderVoice();
    } else if (msg.ev === 'busy') {
      endTalk('Busy: ' + (msg.who || 'someone') + ' is talking on Ch ' + msg.room + '.');
    } else if (msg.ev === 'lost') {
      endTalk((msg.who || 'Someone') + ' took the channel.');
    } else if (msg.ev === 'stopped' && (state.talking || state.waiting)) {
      endTalk(state.pressing ? 'Talk ended by the hub.' : '');
    }
  }

  // ---------- UI ----------

  function renderVoice() {
    const chips = $('voice-rooms');
    while (chips.firstChild) chips.removeChild(chips.firstChild);
    state.rooms.forEach(function (r) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = r.label;
      b.className = r.roomId === state.room ? 'active' : '';
      b.addEventListener('click', function () {
        if (state.talking || state.waiting || r.roomId === state.room) return;
        state.room = r.roomId;
        state.rxHolder = '';
        state.lastHolder = '';
        if (state.listening) send({ t: 'listen', room: state.room });
        renderVoice();
      });
      chips.appendChild(b);
    });
    if (!supported()) return;
    const listen = $('voice-listen');
    listen.textContent = state.listening ? 'Listening' : 'Listen';
    listen.classList.toggle('on', state.listening);
    const ptt = $('voice-ptt');
    ptt.classList.toggle('talking', state.talking);
    ptt.classList.toggle('waiting', state.waiting);
    ptt.textContent = state.talking ? 'Talking on Ch ' + state.room : 'Hold to talk';
    ptt.disabled = state.room === null;
    if (performance.now() < state.noticeUntil) return;
    const talker = nameOn(state.room);
    if (state.talking) status('Release to stop. Space bar works too.');
    else if (state.waiting) status('Asking for the channel...');
    else if (talker && state.listening) status(talker + ' is talking on Ch ' + state.room + '.');
    else if (talker) status(talker + ' is talking on Ch ' + state.room + ' (tap Listen to hear).');
    else if (state.listening) status('Listening on Ch ' + state.room + '.');
    else status('Not listening.');
  }

  function bindPtt() {
    const ptt = $('voice-ptt');
    ptt.addEventListener('pointerdown', function (e) {
      e.preventDefault();
      ptt.setPointerCapture(e.pointerId);
      press();
    });
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(function (ev) {
      ptt.addEventListener(ev, function () {
        release();
      });
    });
    ptt.addEventListener('contextmenu', function (e) {
      e.preventDefault();
    });
    document.addEventListener('keydown', function (e) {
      if (e.code !== 'Space' || e.repeat || !state.started) return;
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'BUTTON') return;
      e.preventDefault();
      press();
    });
    document.addEventListener('keyup', function (e) {
      if (e.code === 'Space') release();
    });
    window.addEventListener('blur', function () {
      release();
    });
    $('voice-listen').addEventListener('click', toggleListen);
  }

  window.HubVoice = {
    /** Called once logged in, with /api/session's answer. */
    start: function (session) {
      const secure = supported();
      $('voice-ready').classList.toggle('hidden', !secure);
      $('voice-insecure').classList.toggle('hidden', secure);
      if (!secure) {
        const link = $('voice-https');
        if (!window.isSecureContext && session && session.httpsPort) {
          const url = 'https://' + location.hostname + ':' + session.httpsPort + '/';
          link.href = url;
          link.textContent = url;
        } else {
          link.removeAttribute('href');
          link.textContent = 'a browser with WebCodecs (Chrome, Edge, Firefox 130+, Safari 26+)';
        }
        renderVoice();
        return;
      }
      if (state.started) return;
      state.started = true;
      connect();
      renderVoice();
    },
    stats: function () {
      return Object.assign({ listening: state.listening, room: state.room }, state.stats);
    },
    stop: function () {
      state.started = false;
      clearTimeout(state.retry);
      release();
      state.listening = false;
      if (state.ws) state.ws.close();
      state.ws = null;
      closeMic();
    },
    /** Console state: channels and who is talking. */
    update: function (rooms, talkers) {
      state.rooms = rooms;
      state.talkers = talkers;
      if (state.room === null && rooms.length) state.room = rooms[0].roomId;
      if (!state.talking && !state.waiting) renderVoice();
    },
  };

  bindPtt();
})();
