import assert from 'node:assert/strict';
import test from 'node:test';
import { ROOM_VAD_PRESETS, type AgentConfig } from '../src/agent/config.ts';
import {
  createRoomModeSwitcher,
  parseShopperRoomMode,
  realtimeSessionIsIdle,
  voiceSettingsForRoom,
  type RealtimeSessionLike,
} from '../src/agent/roommode.ts';

const serverConfig: Pick<AgentConfig, 'vad' | 'noiseCancel'> = {
  vad: { room: 'noisy', ...ROOM_VAD_PRESETS.noisy },
  noiseCancel: 'bvc',
};

test('parseShopperRoomMode accepts only quiet and noisy', () => {
  assert.equal(parseShopperRoomMode('quiet'), 'quiet');
  assert.equal(parseShopperRoomMode('noisy'), 'noisy');
  assert.equal(parseShopperRoomMode('loud'), undefined);
  assert.equal(parseShopperRoomMode(undefined), undefined);
});

test('voiceSettingsForRoom: the shopper choice sets sensitivity and noise filter, else the server default', () => {
  const quiet = voiceSettingsForRoom(serverConfig, 'quiet');
  assert.equal(quiet.chosenBy, 'shopper');
  assert.equal(quiet.noiseCancel, 'nc');
  assert.equal(quiet.vad.startOfSpeechSensitivity, 'START_SENSITIVITY_HIGH');

  const noisy = voiceSettingsForRoom({ ...serverConfig, noiseCancel: 'nc' }, 'noisy');
  assert.equal(noisy.noiseCancel, 'bvc');
  assert.equal(noisy.vad.startOfSpeechSensitivity, 'START_SENSITIVITY_LOW');

  const none = voiceSettingsForRoom(serverConfig, undefined);
  assert.equal(none.chosenBy, 'server');
  assert.equal(none.vad, serverConfig.vad);
  assert.equal(none.noiseCancel, 'bvc');
});

test('realtimeSessionIsIdle is false while Alice talks, a reply is pending, or the shopper is speaking', () => {
  assert.equal(realtimeSessionIsIdle({}), true);
  assert.equal(realtimeSessionIsIdle({ currentGeneration: { _done: false } }), false);
  assert.equal(realtimeSessionIsIdle({ currentGeneration: { _done: true } }), true);
  assert.equal(realtimeSessionIsIdle({ pendingGenerationFut: { done: false } }), false);
  assert.equal(realtimeSessionIsIdle({ awaitingToolReply: true }), false);
  assert.equal(realtimeSessionIsIdle({ inUserActivity: true }), false);
});

function harness(rt: RealtimeSessionLike | undefined) {
  let clock = 0;
  const timers: Array<{ fn: () => void; at: number }> = [];
  const logs: Array<Record<string, unknown> | undefined> = [];
  const switcher = createRoomModeSwitcher({
    roomName: 'r',
    initial: 'noisy',
    getRealtimeSession: () => rt,
    buildDetection: (vad) => ({ start: vad.startOfSpeechSensitivity }),
    log: (_room, _ev, data) => logs.push(data),
    pollMs: 300,
    maxWaitMs: 1000,
    now: () => clock,
    setTimer: (fn, ms) => {
      const t = { fn, at: clock + ms };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => {
      const i = timers.indexOf(h as never);
      if (i >= 0) timers.splice(i, 1);
    },
  });
  const advance = (ms: number) => {
    clock += ms;
    for (const t of [...timers]) {
      if (t.at <= clock) {
        timers.splice(timers.indexOf(t), 1);
        t.fn();
      }
    }
  };
  return { switcher, logs, advance, pending: () => timers.length };
}

test('switching mid-call updates the detection settings and restarts Gemini right away when idle', () => {
  let restarts = 0;
  const rt: RealtimeSessionLike = {
    options: { realtimeInputConfig: { activityHandling: 'x' } },
    markRestartNeeded: () => restarts++,
  };
  const { switcher, logs } = harness(rt);
  switcher.apply('quiet');
  assert.deepEqual(rt.options?.realtimeInputConfig, {
    activityHandling: 'x',
    automaticActivityDetection: { start: 'START_SENSITIVITY_HIGH' },
  });
  assert.equal(restarts, 1);
  assert.equal(switcher.current(), 'quiet');
  assert.equal(logs[0]?.applied, true);
  switcher.apply('quiet');
  assert.equal(restarts, 1, 'the same mode again does nothing');
});

test('switching mid-call waits for a quiet moment, and forces the restart after the max wait', () => {
  let restarts = 0;
  const rt: RealtimeSessionLike = {
    options: {},
    currentGeneration: { _done: false },
    markRestartNeeded: () => restarts++,
  };
  const { switcher, advance, logs } = harness(rt);
  switcher.apply('quiet');
  assert.equal(restarts, 0);
  advance(300);
  assert.equal(restarts, 0);
  rt.currentGeneration = { _done: true };
  advance(300);
  assert.equal(restarts, 1);
  assert.equal(logs.at(-1)?.forced, undefined);

  rt.currentGeneration = { _done: false };
  switcher.apply('noisy');
  for (let i = 0; i < 4; i++) advance(300);
  assert.equal(restarts, 2);
  assert.equal(logs.at(-1)?.forced, true);
});

test('dispose cancels a waiting switch; no realtime session is logged and skipped', () => {
  let restarts = 0;
  const rt: RealtimeSessionLike = { options: {}, inUserActivity: true, markRestartNeeded: () => restarts++ };
  const { switcher, advance, pending } = harness(rt);
  switcher.apply('quiet');
  switcher.dispose();
  assert.equal(pending(), 0);
  advance(5000);
  assert.equal(restarts, 0);

  const missing = harness(undefined);
  missing.switcher.apply('quiet');
  assert.equal(missing.logs[0]?.applied, false);
  assert.equal(missing.switcher.current(), 'noisy');
});
