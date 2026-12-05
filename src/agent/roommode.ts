// The call page's Quiet / Noisy room switch.
//
// The shopper picks a room before the call (it rides in the call token as the room_mode
// attribute) and can flip it mid-call (the page updates the attribute).
//   quiet: Gemini starts listening at lower volume, and the plain noise filter (nc) is used,
//          so a soft or far-away voice, or a mic shared with a Zoom / Meet call, still gets through.
//   noisy: Gemini needs a clearer voice to start listening, and the background-voice filter
//          (bvc) removes other people talking nearby.
// With no choice from the page, the server's ALICE_ROOM / ALICE_NOISE_CANCEL settings apply.
//
// Mid-call, only Gemini's listening sensitivity can change: it is fixed per Gemini connection,
// so the connection is restarted at the next quiet moment (the conversation carries over through
// Gemini's session resumption, as on a routine reconnect). The noise filter is fixed for the call.

import type { AgentConfig, NoiseCancelMode, RoomMode, VadConfig } from './config.ts';
import { ROOM_VAD_PRESETS } from './config.ts';

export const ROOM_MODE_ATTRIBUTE = 'room_mode';

export const ROOM_NOISE_CANCEL: Record<RoomMode, NoiseCancelMode> = {
  quiet: 'nc',
  noisy: 'bvc',
};

export function parseShopperRoomMode(raw: unknown): RoomMode | undefined {
  return raw === 'quiet' || raw === 'noisy' ? raw : undefined;
}

export interface RoomVoiceSettings {
  vad: VadConfig;
  noiseCancel: NoiseCancelMode;
  chosenBy: 'shopper' | 'server';
}

export function voiceSettingsForRoom(
  config: Pick<AgentConfig, 'vad' | 'noiseCancel'>,
  mode: RoomMode | undefined,
): RoomVoiceSettings {
  if (!mode) return { vad: config.vad, noiseCancel: config.noiseCancel, chosenBy: 'server' };
  return {
    vad: { room: mode, ...ROOM_VAD_PRESETS[mode] },
    noiseCancel: ROOM_NOISE_CANCEL[mode],
    chosenBy: 'shopper',
  };
}

/** The parts of the Gemini realtime session this module touches (plugin internals). */
export interface RealtimeSessionLike {
  options?: { realtimeInputConfig?: Record<string, unknown> };
  currentGeneration?: { _done?: boolean } | null;
  pendingGenerationFut?: { done?: boolean } | null;
  awaitingToolReply?: boolean;
  inUserActivity?: boolean;
  markRestartNeeded?: () => void;
}

export function realtimeSessionIsIdle(rt: RealtimeSessionLike): boolean {
  const generating = Boolean(rt.currentGeneration && !rt.currentGeneration._done);
  const pending = Boolean(rt.pendingGenerationFut && !rt.pendingGenerationFut.done);
  return !generating && !pending && !rt.awaitingToolReply && !rt.inUserActivity;
}

export interface RoomModeSwitcher {
  /** Switch Gemini's listening sensitivity for the rest of the call. */
  apply(mode: RoomMode): void;
  current(): RoomMode | undefined;
  dispose(): void;
}

export function createRoomModeSwitcher(opts: {
  roomName: string;
  initial: RoomMode | undefined;
  getRealtimeSession: () => RealtimeSessionLike | undefined;
  buildDetection: (vad: VadConfig) => unknown;
  log: (room: string, ev: string, data?: Record<string, unknown>) => void;
  pollMs?: number;
  /** Restart anyway after this long, even if Alice or the shopper is still mid-turn. */
  maxWaitMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}): RoomModeSwitcher {
  const pollMs = opts.pollMs ?? 300;
  const maxWaitMs = opts.maxWaitMs ?? 20_000;
  const now = opts.now ?? Date.now;
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  let mode = opts.initial;
  let timer: unknown = null;
  let disposed = false;

  const cancel = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };

  return {
    apply(next) {
      if (disposed || next === mode) return;
      const rt = opts.getRealtimeSession();
      if (!rt?.options || typeof rt.markRestartNeeded !== 'function') {
        opts.log(opts.roomName, 'room_mode', { mode: next, applied: false, reason: 'no_realtime_session' });
        return;
      }
      mode = next;
      const vad: VadConfig = { room: next, ...ROOM_VAD_PRESETS[next] };
      rt.options.realtimeInputConfig = {
        ...(rt.options.realtimeInputConfig ?? {}),
        automaticActivityDetection: opts.buildDetection(vad),
      };
      cancel();
      const startedAt = now();
      const tryRestart = () => {
        timer = null;
        if (disposed || mode !== next) return;
        const waited = now() - startedAt;
        if (realtimeSessionIsIdle(rt) || waited >= maxWaitMs) {
          rt.markRestartNeeded?.();
          opts.log(opts.roomName, 'room_mode', {
            mode: next,
            applied: true,
            start: vad.startOfSpeechSensitivity,
            waited_ms: waited,
            ...(waited >= maxWaitMs ? { forced: true } : {}),
          });
          return;
        }
        timer = setTimer(tryRestart, pollMs);
      };
      tryRestart();
    },
    current: () => mode,
    dispose() {
      disposed = true;
      cancel();
    },
  };
}
