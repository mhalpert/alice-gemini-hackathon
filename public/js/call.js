// The video-call layer: start screen, Alice's face (or a voice orb), the shopper's
// self-view, captions and the call controls. It also registers every page action
// as a LiveKit RPC method so the agent can drive the shop.
//
// Body classes this file sets:  call-idle | call-connecting | call-live,
//   no-face (no video of Alice yet, show the orb), face-hidden (shopper hid her face),
//   camera-off (shopper's camera is off), controls-open (phone controls row expanded),
//   alice-joining | alice-listening | alice-thinking | alice-speaking (agent state),
//   call-reconnecting (connection interrupted), mic-muted (shopper's mic is muted),
//   typing-open (text reply row open).
// Body classes it reads (set by store.js):  has-products, panel-open.

import { Room, RoomEvent, Track } from '../vendor/livekit-client.esm.mjs';

const CAPTION_LINGER_MS = 6000;
const ALICE_STATE_LABELS = {
  joining: 'Alice is joining…',
  listening: 'Listening',
  thinking: 'Thinking…',
  speaking: '',
};

export function mountCall(root, { handlers = {} } = {}) {
  root.innerHTML = `
    <section class="call-start" aria-label="Start a call">
      <div class="call-start__card">
        <p class="call-start__eyebrow">Live styling · real stores</p>
        <h1 class="call-start__title">Talk to Alice</h1>
        <p class="call-start__lede">She sees your outfit, shops real stores while you chat, and shows the look on you.</p>
        <input class="call-start__passcode" type="password" placeholder="Passcode" autocomplete="off" aria-label="Passcode" hidden>
        <button class="call-start__talk" type="button">Talk to Alice</button>
        <div class="roommode" role="radiogroup" aria-label="Your room">
          <button type="button" role="radio" data-room-mode="quiet" aria-checked="false">Quiet room</button>
          <button type="button" role="radio" data-room-mode="noisy" aria-checked="false">Noisy room</button>
        </div>
        <p class="roommode__hint"></p>
        <label class="internaltest" hidden>
          <input type="checkbox" class="internaltest__box" aria-label="Internal testing: no avatar, fake try-on images, scenes and video">
          <span>Internal testing</span>
          <span class="internaltest__hint">No avatar · fake try-on images, scenes and video</span>
        </label>
        <p class="call-start__status" role="status" aria-live="polite"></p>
      </div>
    </section>

    <section class="call-stage" aria-label="Your call with Alice" hidden>
      <div class="alice">
        <video class="alice__video" autoplay playsinline></video>
        <div class="alice__orb" aria-hidden="true"><span></span></div>
        <p class="alice__badge"><span class="alice__dot"></span>Alice <em>live stylist</em></p>
        <span class="alice__state" role="status" aria-live="polite"></span>
        <video class="selfview" autoplay playsinline muted aria-label="Your camera"></video>
        <span class="selfview__muted" aria-hidden="true">Muted<span class="selfview__muted-hint"> · press M</span></span>
        <span class="selfview__meter" aria-hidden="true"><i></i><i></i><i></i></span>
      </div>
      <div class="captions" aria-live="polite"></div>
      <form class="typebox" aria-label="Type to Alice">
        <input class="typebox__input" type="text" placeholder="Type to Alice…" maxlength="300" autocomplete="off" aria-label="Type to Alice">
        <button class="typebox__send" type="submit">Send</button>
      </form>
      <button type="button" class="mute-quick" aria-label="Mute" aria-pressed="false"><span class="mute-quick__mic" aria-hidden="true"></span></button>
      <button type="button" class="controls-toggle" aria-label="Call controls" aria-expanded="false"><span aria-hidden="true"></span></button>
      <div class="controls" role="toolbar" aria-label="Call controls">
        <button type="button" data-act="mute" aria-pressed="false">Mute</button>
        <button type="button" data-act="mic" aria-expanded="false">Mic</button>
        <button type="button" data-act="video" aria-pressed="false">Stop video</button>
        <button type="button" data-act="face" aria-pressed="false">Hide face</button>
        <button type="button" data-act="type" aria-expanded="false">Type instead</button>
        <button type="button" data-act="end" class="controls__end">End</button>
      </div>
      <div class="micpanel" role="dialog" aria-label="Microphone" hidden>
        <p class="micpanel__msg" role="status" aria-live="polite"></p>
        <label class="micpanel__pick">Microphone
          <select class="micpanel__select"></select>
        </label>
        <span class="micpanel__meter" aria-hidden="true"><span></span></span>
        <div class="roommode" role="radiogroup" aria-label="Your room">
          <button type="button" role="radio" data-room-mode="quiet" aria-checked="false">Quiet room</button>
          <button type="button" role="radio" data-room-mode="noisy" aria-checked="false">Noisy room</button>
        </div>
        <p class="roommode__hint"></p>
        <button type="button" class="micpanel__close">Done</button>
      </div>
      <audio class="alice__audio" autoplay></audio>
    </section>`;

  const $ = (sel) => root.querySelector(sel);
  const el = {
    start: $('.call-start'), stage: $('.call-stage'), talk: $('.call-start__talk'),
    passcode: $('.call-start__passcode'), status: $('.call-start__status'),
    aliceVideo: $('.alice__video'), aliceAudio: $('.alice__audio'), orb: $('.alice__orb'),
    aliceState: $('.alice__state'), selfview: $('.selfview'), captions: $('.captions'),
    controls: $('.controls'), controlsToggle: $('.controls-toggle'),
    muteBtn: $('[data-act="mute"]'), muteQuick: $('.mute-quick'),
    typeBtn: $('[data-act="type"]'), typebox: $('.typebox'),
    typeInput: $('.typebox__input'), typeSend: $('.typebox__send'),
    micBtn: $('[data-act="mic"]'), micPanel: $('.micpanel'), micMsg: $('.micpanel__msg'),
    micSelect: $('.micpanel__select'), micClose: $('.micpanel__close'),
  };

  let room = null;
  let orbStop = null;
  let aliceState = null;
  let muteBusy = false;
  let sendingText = false;
  let unsentTimer = 0;
  let micMeterStop = null;
  let roomMode = 'quiet'; // read from storage once the page is set up (see below)

  // "Internal testing" switch: turns off the avatar and fakes try-on images, scenes and video for
  // the next call, so test calls do not spend credits on them. Shown on this machine (localhost)
  // or with ?internal=1 in the address; remembered between visits.
  const INTERNAL_TEST_KEY = 'alice.internalTest';
  const internalTestBox = root.querySelector('.internaltest__box');
  const internalTestLabel = root.querySelector('.internaltest');
  const internalTestAllowed =
    /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname) ||
    new URLSearchParams(location.search).get('internal') === '1';
  if (internalTestLabel && internalTestBox && internalTestAllowed) {
    internalTestLabel.hidden = false;
    try { internalTestBox.checked = localStorage.getItem(INTERNAL_TEST_KEY) === '1'; } catch { /* storage blocked */ }
    internalTestBox.addEventListener('change', () => {
      try { localStorage.setItem(INTERNAL_TEST_KEY, internalTestBox.checked ? '1' : '0'); } catch { /* storage blocked */ }
    });
  }
  const internalTestOn = () => Boolean(internalTestAllowed && internalTestBox?.checked);
  const body = document.body;

  function setState(state) {
    body.classList.remove('call-idle', 'call-connecting', 'call-live');
    body.classList.add(`call-${state}`);
    el.start.hidden = state === 'live';
    el.stage.hidden = state !== 'live';
    el.talk.disabled = state === 'connecting';
    el.talk.textContent = state === 'connecting' ? 'Connecting…' : 'Talk to Alice';
  }

  // Reflect what Alice is doing; reconnecting text overrides the agent state until restored.
  function setAliceState(state) {
    const next = state === 'listening' || state === 'thinking' || state === 'speaking' ? state : 'joining';
    aliceState = next;
    body.classList.remove('alice-joining', 'alice-listening', 'alice-thinking', 'alice-speaking');
    body.classList.add(`alice-${next}`);
    if (!body.classList.contains('call-reconnecting')) {
      el.aliceState.textContent = ALICE_STATE_LABELS[next];
    }
  }

  function setReconnecting(reconnecting) {
    body.classList.toggle('call-reconnecting', reconnecting);
    el.aliceState.textContent = reconnecting
      ? 'Reconnecting…'
      : (aliceState ? ALICE_STATE_LABELS[aliceState] : '');
  }

  // Only the participant that publishes an agent state drives the line. A video-avatar worker
  // joins as a second agent participant with no state of its own, so it is ignored here.
  function syncAgentState(participant) {
    const value = participant?.attributes?.['lk.agent.state'];
    if (!participant?.isAgent || !value) return;
    setAliceState(value);
  }

  // ---- Quiet / Noisy room switch --------------------------------------------
  //
  // Quiet: Alice hears softer voices (best on a Zoom or Meet call, or with headphones).
  // Noisy: she ignores other people talking nearby, but needs a clearer voice.
  // The choice is sent with the token request and kept for next time. Mid-call it changes how
  // readily Alice starts listening; her noise filter changes on the next call.

  const ROOM_MODE_KEY = 'alice.roomMode';
  const ROOM_MODE_HINTS = {
    quiet: 'Hears softer voices. Best for Zoom or Meet calls and headphones.',
    noisy: 'Ignores people talking nearby. Speak up a little.',
  };

  function readRoomMode() {
    try {
      const saved = localStorage.getItem(ROOM_MODE_KEY);
      if (saved === 'quiet' || saved === 'noisy') return saved;
    } catch {
      // storage unavailable: use the default
    }
    return 'quiet';
  }

  function syncRoomModeUi() {
    for (const button of root.querySelectorAll('[data-room-mode]')) {
      button.setAttribute('aria-checked', String(button.dataset.roomMode === roomMode));
    }
    for (const hint of root.querySelectorAll('.roommode__hint')) hint.textContent = ROOM_MODE_HINTS[roomMode];
  }

  async function setRoomMode(next) {
    if ((next !== 'quiet' && next !== 'noisy') || next === roomMode) return;
    roomMode = next;
    try { localStorage.setItem(ROOM_MODE_KEY, next); } catch { /* not kept for next time */ }
    syncRoomModeUi();
    if (room) {
      await reportMic({ room_mode: next });
      if (!el.micPanel.hidden) {
        el.micMsg.textContent = next === 'quiet'
          ? 'Switched to quiet room: Alice will pick up softer voices in a moment.'
          : 'Switched to noisy room: Alice will ignore more background talk in a moment.';
      }
    }
  }

  root.addEventListener('click', (event) => {
    const button = event.target.closest?.('[data-room-mode]');
    if (button) setRoomMode(button.dataset.roomMode);
  });

  // ---- the shopper's mic check ---------------------------------------------
  //
  // Demos often run inside a Zoom or Google Meet call that is using the same mic.
  // The meter by the self-view shows whether the mic reaches Alice, and if no speech
  // is heard for a while the mic panel opens on its own so another input can be picked.

  const MIC_SPEECH_RMS = 0.015; // a speaking voice is well above this after auto gain
  const MIC_HEARD_MS = 400; // this much speech-level sound counts as heard
  const MIC_SILENT_WARN_MS = 15000; // open the panel if nothing is heard this long

  function micTrack() {
    return room?.localParticipant.getTrackPublication(Track.Source.Microphone)?.track ?? null;
  }

  function setMicPanelOpen(open, message = '') {
    el.micPanel.hidden = !open;
    el.micBtn.setAttribute('aria-expanded', String(open));
    if (open) {
      el.micMsg.textContent = message || 'Talk and watch the bar move. If it stays still, pick another microphone.';
      refreshMicList();
    }
  }

  async function refreshMicList() {
    if (!room) return;
    try {
      const devices = await Room.getLocalDevices('audioinput', false);
      const active = room.getActiveDevice('audioinput') || micTrack()?.mediaStreamTrack?.getSettings().deviceId || 'default';
      el.micSelect.replaceChildren(...devices.map((d) => {
        const option = document.createElement('option');
        option.value = d.deviceId;
        option.textContent = d.label || 'Microphone';
        option.selected = d.deviceId === active;
        return option;
      }));
    } catch (err) {
      console.warn('[call] could not list microphones', err);
    }
  }

  // Tell the agent which mic is in use and whether it is heard, so call logs show it.
  async function reportMic(fields) {
    try { await room?.localParticipant.setAttributes(fields); } catch (err) { console.warn('[call] mic attribute not set', err); }
  }

  function stopMicMeter() {
    if (micMeterStop) micMeterStop();
    micMeterStop = null;
    body.style.removeProperty('--mic-level');
  }

  function startMicMeter() {
    stopMicMeter();
    const track = micTrack();
    const mediaTrack = track?.mediaStreamTrack;
    if (!mediaTrack) return;
    const settings = mediaTrack.getSettings?.() ?? {};
    reportMic({
      mic: String(mediaTrack.label || 'unknown').slice(0, 80),
      mic_processing: ['echoCancellation', 'noiseSuppression', 'autoGainControl']
        .map((k) => `${k}=${settings[k] ?? '?'}`).join(' '),
    });
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx();
      ctx.resume().catch(() => {});
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      ctx.createMediaStreamSource(new MediaStream([mediaTrack])).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      const startedAt = performance.now();
      let last = startedAt;
      let speechMs = 0;
      let heard = false;
      let warned = false;
      let frame = 0;
      const tick = () => {
        const now = performance.now();
        const dt = now - last;
        last = now;
        analyser.getFloatTimeDomainData(samples);
        let sum = 0;
        for (const v of samples) sum += v * v;
        const rms = Math.sqrt(sum / samples.length);
        const muted = body.classList.contains('mic-muted');
        body.style.setProperty('--mic-level', muted ? '0' : Math.min(1, rms * 12).toFixed(3));
        if (!muted && !heard) {
          if (rms > MIC_SPEECH_RMS) speechMs += dt;
          if (speechMs >= MIC_HEARD_MS) {
            heard = true;
            body.classList.remove('mic-unheard');
            reportMic({ mic_heard: 'yes' });
            if (warned && !el.micPanel.hidden) el.micMsg.textContent = 'Got it, Alice can hear you now.';
          } else if (!warned && now - startedAt > MIC_SILENT_WARN_MS) {
            warned = true;
            body.classList.add('mic-unheard');
            reportMic({ mic_heard: 'no' });
            setMicPanelOpen(true, 'Alice can’t hear your mic. If you’re on a Zoom or Meet call, pick the same microphone it uses, then say something.');
          }
        }
        frame = requestAnimationFrame(tick);
      };
      tick();
      micMeterStop = () => { cancelAnimationFrame(frame); ctx.close().catch(() => {}); };
    } catch (err) {
      console.warn('[call] mic meter unavailable', err);
    }
  }

  el.micSelect.addEventListener('change', async () => {
    if (!room) return;
    try {
      await room.switchActiveDevice('audioinput', el.micSelect.value);
      el.micMsg.textContent = 'Say something and watch the bar move.';
      startMicMeter();
    } catch (err) {
      console.warn('[call] could not switch microphone', err);
      el.micMsg.textContent = 'That microphone would not start. Try another one.';
    }
  });

  el.micClose.addEventListener('click', () => setMicPanelOpen(false));

  // ---- captions -----------------------------------------------------------

  const captionTimers = new Map();

  // One pill per speaker. A new line from the same speaker replaces the old one.
  function showCaption(who, text) {
    const clean = String(text ?? '').trim();
    if (!clean) return;
    let pill = el.captions.querySelector(`[data-who="${who}"]`);
    if (!pill) {
      pill = document.createElement('p');
      pill.className = `caption caption--${who}`;
      pill.dataset.who = who;
      el.captions.append(pill);
    }
    pill.textContent = clean;
    for (const other of el.captions.querySelectorAll('.caption.is-latest')) {
      if (other !== pill) other.classList.remove('is-latest');
    }
    pill.classList.add('is-on', 'is-latest');
    clearTimeout(captionTimers.get(who));
    captionTimers.set(who, setTimeout(() => pill.classList.remove('is-on'), CAPTION_LINGER_MS));
  }

  // Page action: the agent can put a caption up directly.
  function say(payload) {
    try {
      showCaption('alice', payload?.caption);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  // Live transcripts of both sides arrive on the lk.transcription text stream.
  async function onTranscription(reader, participantInfo) {
    try {
      const mine = room && participantInfo?.identity === room.localParticipant.identity;
      const who = mine ? 'you' : 'alice';
      let text = '';
      for await (const chunk of reader) {
        text += chunk;
        showCaption(who, text);
      }
    } catch (err) {
      console.warn('[call] transcription stream failed', err);
    }
  }

  // ---- Alice's face and voice --------------------------------------------

  // Pulse the orb with the loudness of Alice's voice.
  function startOrb(mediaStreamTrack) {
    stopOrb();
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      ctx.createMediaStreamSource(new MediaStream([mediaStreamTrack])).connect(analyser);
      const bins = new Uint8Array(analyser.frequencyBinCount);
      let frame = 0;
      const tick = () => {
        analyser.getByteFrequencyData(bins);
        let sum = 0;
        for (const b of bins) sum += b;
        const level = Math.min(1, sum / bins.length / 90);
        el.orb.style.setProperty('--level', level.toFixed(3));
        frame = requestAnimationFrame(tick);
      };
      tick();
      orbStop = () => { cancelAnimationFrame(frame); ctx.close().catch(() => {}); };
    } catch (err) {
      console.warn('[call] orb unavailable', err);
    }
  }

  function stopOrb() {
    if (orbStop) orbStop();
    orbStop = null;
    el.orb.style.removeProperty('--level');
  }

  function onTrackSubscribed(track) {
    if (track.kind === Track.Kind.Video) {
      track.attach(el.aliceVideo);
      body.classList.remove('no-face');
    } else if (track.kind === Track.Kind.Audio) {
      track.attach(el.aliceAudio);
      startOrb(track.mediaStreamTrack);
    }
  }

  function onTrackUnsubscribed(track) {
    track.detach();
    if (track.kind === Track.Kind.Video) body.classList.add('no-face');
    if (track.kind === Track.Kind.Audio) stopOrb();
  }

  // ---- the shopper's camera and mic --------------------------------------

  async function setCamera(on) {
    let ok = on;
    try {
      const pub = await room.localParticipant.setCameraEnabled(on);
      if (on && pub?.track) pub.track.attach(el.selfview);
    } catch (err) {
      console.warn('[call] camera unavailable', err);
      ok = false;
    }
    body.classList.toggle('camera-off', !ok);
    // The agent reads this attribute to know whether it can see the shopper.
    try { await room.localParticipant.setAttributes({ camera: ok ? 'on' : 'off' }); } catch (err) { console.warn('[call] attribute not set', err); }
    return ok;
  }

  function press(button, pressed, labelOn, labelOff) {
    button.setAttribute('aria-pressed', String(pressed));
    button.textContent = pressed ? labelOn : labelOff;
  }

  function setMutedUi(muted) {
    body.classList.toggle('mic-muted', muted);
    press(el.muteBtn, muted, 'Unmute', 'Mute');
    el.muteQuick.setAttribute('aria-pressed', String(muted));
    el.muteQuick.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
  }

  async function toggleMute() {
    if (!room || muteBusy) return;
    const activeRoom = room;
    const nextMuted = !body.classList.contains('mic-muted');
    muteBusy = true;
    try {
      await activeRoom.localParticipant.setMicrophoneEnabled(!nextMuted);
      if (room === activeRoom) setMutedUi(nextMuted);
    } catch (err) {
      console.warn('[call] mute failed', err);
    } finally {
      muteBusy = false;
    }
  }

  function isEditableTarget(target) {
    if (!(target instanceof Element)) return false;
    return target.isContentEditable || Boolean(target.closest('input, textarea, select'));
  }

  // Toggle the collapsed call controls on phones; tapping outside or pressing Escape closes them.
  function setControlsOpen(open) {
    body.classList.toggle('controls-open', open);
    el.controlsToggle.setAttribute('aria-expanded', String(open));
  }

  function setTypingOpen(open, { returnFocus = false } = {}) {
    body.classList.toggle('typing-open', open);
    el.typeBtn.setAttribute('aria-expanded', String(open));
    if (open) {
      if (body.classList.contains('controls-open')) setControlsOpen(false);
      el.typeInput.focus();
    } else if (returnFocus) {
      if (el.typeBtn.offsetParent) el.typeBtn.focus();
      else if (el.controlsToggle.offsetParent) el.controlsToggle.focus();
    }
  }

  async function sendChatText(rawText, { fromTypebox = false } = {}) {
    if (!room) return false;
    if (fromTypebox && sendingText) return false;
    const text = String(rawText ?? '').trim();
    if (!text) return false;
    const activeRoom = room;
    if (fromTypebox) {
      sendingText = true;
      el.typeSend.disabled = true;
    }
    try {
      await activeRoom.localParticipant.sendText(text, { topic: 'lk.chat' });
      if (room !== activeRoom) return false;
      showCaption('you', text);
      if (fromTypebox) {
        el.typeInput.value = '';
        el.typeInput.focus();
      }
      return true;
    } catch (err) {
      console.warn('[call] sendText failed', err);
      if (fromTypebox) {
        el.typebox.classList.remove('is-unsent');
        void el.typebox.offsetWidth;
        el.typebox.classList.add('is-unsent');
        clearTimeout(unsentTimer);
        unsentTimer = setTimeout(() => el.typebox.classList.remove('is-unsent'), 600);
      }
      return false;
    } finally {
      if (fromTypebox) {
        sendingText = false;
        el.typeSend.disabled = false;
      }
    }
  }

  async function sendTypedText() {
    return sendChatText(el.typeInput.value, { fromTypebox: true });
  }

  function sendText(text) {
    return sendChatText(text, { fromTypebox: false });
  }

  function isLive() {
    return Boolean(room) && body.classList.contains('call-live');
  }

  el.controlsToggle.addEventListener('click', () => {
    setControlsOpen(!body.classList.contains('controls-open'));
  });

  el.muteQuick.addEventListener('click', toggleMute);

  el.typebox.addEventListener('submit', (event) => {
    event.preventDefault();
    sendTypedText();
  });

  document.addEventListener('pointerdown', (event) => {
    if (!body.classList.contains('controls-open')) return;
    if (el.controls.contains(event.target) || el.controlsToggle.contains(event.target)) return;
    setControlsOpen(false);
  }, true);

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (!el.micPanel.hidden) {
        setMicPanelOpen(false);
        return;
      }
      if (body.classList.contains('typing-open')) {
        setTypingOpen(false, { returnFocus: true });
        return;
      }
      if (body.classList.contains('controls-open')) setControlsOpen(false);
      return;
    }
    if (
      (event.key === 'm' || event.key === 'M') &&
      !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey &&
      !event.repeat &&
      room &&
      body.classList.contains('call-live') &&
      !isEditableTarget(event.target)
    ) {
      toggleMute();
    }
  });

  el.controls.addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-act]');
    if (!button) return;
    if (button.dataset.act === 'type') {
      setTypingOpen(!body.classList.contains('typing-open'), { returnFocus: true });
      return;
    }
    if (button.dataset.act === 'mic') {
      setMicPanelOpen(el.micPanel.hidden);
      return;
    }
    if (!room) return;
    const pressed = button.getAttribute('aria-pressed') === 'true';
    try {
      if (button.dataset.act === 'mute') {
        await toggleMute();
      } else if (button.dataset.act === 'video') {
        const on = await setCamera(pressed);
        press(button, !on, 'Start video', 'Stop video');
      } else if (button.dataset.act === 'face') {
        body.classList.toggle('face-hidden', !pressed);
        press(button, !pressed, 'Show face', 'Hide face');
      } else if (button.dataset.act === 'end') {
        await end();
      }
    } catch (err) {
      console.warn('[call] control failed', button.dataset.act, err);
    }
  });

  // ---- page actions over RPC ---------------------------------------------

  // Each page action becomes an RPC method of the same name. A handler never throws to the agent.
  function registerPageActions(allHandlers) {
    for (const [name, handler] of Object.entries(allHandlers)) {
      room.registerRpcMethod(name, async (data) => {
        const started = performance.now();
        let reply;
        try {
          const payload = data.payload ? JSON.parse(data.payload) : {};
          reply = handler(payload) ?? { ok: true };
        } catch (err) {
          reply = { ok: false, error: String(err?.message ?? err) };
        }
        const ms = Math.round(performance.now() - started);
        if (!reply.ok) console.error(`[page] ${name} failed in ${ms} ms:`, reply.error);
        else if (ms > 300) console.warn(`[page] ${name} was slow: ${ms} ms`);
        return JSON.stringify(reply);
      });
    }
  }

  // ---- connecting ----------------------------------------------------------

  // A link can carry the passcode after the # (for example in a QR code): #k=... .
  // It is read once, kept for this tab, and taken out of the address bar.
  // A passcode typed into the field always wins over it.
  const LINK_CODE_KEY = 'alice.linkCode';
  function readLinkCode() {
    let code = '';
    try {
      const match = /(?:^#|&)k=([^&]+)/.exec(location.hash);
      if (match) {
        code = decodeURIComponent(match[1]).slice(0, 80);
        sessionStorage.setItem(LINK_CODE_KEY, code);
        history.replaceState(null, '', location.pathname + location.search);
      } else {
        code = sessionStorage.getItem(LINK_CODE_KEY) || '';
      }
    } catch {
      // Storage or history unavailable: the passcode field still works
    }
    return code;
  }
  const linkCode = readLinkCode();

  // A dev link can carry ?token=...&url=... ; otherwise the server hands out a token.
  async function getToken(passcode) {
    const query = new URLSearchParams(location.search);
    if (query.get('token') && query.get('url')) return { token: query.get('token'), url: query.get('url') };
    const res = await fetch('/api/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(passcode ? { passcode } : {}),
        room_mode: roomMode,
        ...(internalTestOn() ? { internal_test: true } : {}),
      }),
    });
    if (res.status === 401 || res.status === 403) return { needsPasscode: true };
    // 429: the hourly call limit is reached, or this visitor tried too many passcodes
    if (res.status === 429) {
      let reason = '';
      try {
        reason = String((await res.json()).error || '');
      } catch {
        // no readable body: treat it as busy
      }
      return { busy: true, reason };
    }
    if (!res.ok) throw new Error(`token endpoint answered ${res.status}`);
    const json = await res.json();
    return { token: json.token ?? json.participantToken, url: json.url ?? json.serverUrl ?? json.livekit_url };
  }

  async function start() {
    if (room) return;
    setState('connecting');
    el.status.textContent = '';
    try {
      const grant = await getToken(el.passcode.value.trim() || linkCode);
      if (grant.needsPasscode) {
        el.passcode.hidden = false;
        el.passcode.focus();
        el.status.textContent = el.passcode.value ? 'That passcode did not work.' : 'Enter the passcode to start.';
        setState('idle');
        return;
      }
      if (grant.busy) {
        el.status.textContent =
          grant.reason === 'passcode_locked'
            ? 'Too many tries. Give it a minute, then try again.'
            : 'Alice is with another shopper. Try again in a minute.';
        setState('idle');
        return;
      }
      if (!grant.token || !grant.url) throw new Error('the token reply had no token or url');

      const currentRoom = new Room({
        adaptiveStream: true,
        dynacast: true,
        // No voiceIsolation: stacked on noise suppression and the agent's own voice filter
        // it can strip a quieter or farther voice, which is common when a Zoom or Meet
        // call shares the mic during a demo.
        audioCaptureDefaults: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      room = currentRoom;
      registerPageActions({ ...handlers, say });
      room.registerTextStreamHandler('lk.transcription', onTranscription);
      room.on(RoomEvent.TrackSubscribed, onTrackSubscribed);
      room.on(RoomEvent.TrackUnsubscribed, onTrackUnsubscribed);
      room.on(RoomEvent.ParticipantConnected, (participant) => {
        if (room !== currentRoom) return;
        syncAgentState(participant);
      });
      room.on(RoomEvent.ParticipantAttributesChanged, (changed, participant) => {
        if (room !== currentRoom || !participant?.isAgent) return;
        if (changed && 'lk.agent.state' in changed) setAliceState(changed['lk.agent.state']);
      });
      room.on(RoomEvent.ParticipantDisconnected, (participant) => {
        if (room !== currentRoom) return;
        if (participant?.isAgent && participant.attributes?.['lk.agent.state']) setAliceState('joining');
      });
      room.on(RoomEvent.Reconnecting, () => {
        if (room === currentRoom) setReconnecting(true);
      });
      if (RoomEvent.SignalReconnecting) {
        room.on(RoomEvent.SignalReconnecting, () => {
          if (room === currentRoom) setReconnecting(true);
        });
      }
      room.on(RoomEvent.Reconnected, () => {
        if (room !== currentRoom) return;
        setReconnecting(false);
        for (const participant of room.remoteParticipants.values()) syncAgentState(participant);
      });
      room.on(RoomEvent.Disconnected, () => reset('Call ended. Talk to Alice again whenever you like.'));
      room.on(RoomEvent.MediaDevicesChanged, () => {
        if (room === currentRoom && !el.micPanel.hidden) refreshMicList();
      });
      room.on(RoomEvent.LocalTrackPublished, (pub) => {
        if (room === currentRoom && pub?.source === Track.Source.Microphone) startMicMeter();
      });

      body.classList.add('no-face');
      setAliceState('joining');
      await room.connect(grant.url, grant.token);
      for (const participant of room.remoteParticipants.values()) syncAgentState(participant);
      await room.startAudio().catch(() => {});
      await room.localParticipant.setMicrophoneEnabled(true);
      await setCamera(true);
      setState('live');
    } catch (err) {
      console.error('[call] could not start', err);
      await end();
      el.status.textContent = 'Alice could not pick up. Give it another try.';
    }
  }

  function reset(message = '') {
    stopOrb();
    stopMicMeter();
    setMicPanelOpen(false);
    body.classList.remove('mic-unheard');
    room = null;
    aliceState = null;
    muteBusy = false;
    sendingText = false;
    clearTimeout(unsentTimer);
    unsentTimer = 0;
    body.classList.remove(
      'no-face', 'face-hidden', 'camera-off',
      'alice-joining', 'alice-listening', 'alice-thinking', 'alice-speaking',
      'call-reconnecting',
    );
    el.aliceState.textContent = '';
    setControlsOpen(false);
    setMutedUi(false);
    setTypingOpen(false);
    el.typeInput.value = '';
    el.typeSend.disabled = false;
    el.typebox.classList.remove('is-unsent');
    for (const button of el.controls.querySelectorAll('button[aria-pressed]')) button.setAttribute('aria-pressed', 'false');
    el.controls.querySelector('[data-act="mute"]').textContent = 'Mute';
    el.controls.querySelector('[data-act="video"]').textContent = 'Stop video';
    el.controls.querySelector('[data-act="face"]').textContent = 'Hide face';
    el.captions.replaceChildren();
    el.status.textContent = message;
    setState('idle');
  }

  async function end() {
    const current = room;
    room = null;
    try { await current?.disconnect(); } catch (err) { console.warn('[call] disconnect failed', err); }
    reset();
  }

  // Shows the live layout with no connection, so the page can be checked without a call.
  function preview() {
    body.classList.add('no-face');
    setAliceState('listening');
    setState('live');
    showCaption('alice', 'Preview mode: this is where Alice talks.');
  }

  roomMode = readRoomMode();
  syncRoomModeUi();
  el.talk.addEventListener('click', start);
  el.passcode.addEventListener('keydown', (event) => { if (event.key === 'Enter') start(); });
  setState('idle');

  return { start, end, say, preview, isLive, sendText };
}
