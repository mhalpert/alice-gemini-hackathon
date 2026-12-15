import { calllog } from '../calllog.ts';
import type { AgentStateValue, TimerHandle } from './context.ts';

export type TryOnExtraKind = 'scene' | 'video';
export type RevealBeatKind = 'studio' | 'scene' | 'video';
export type ExtraAssetStatus = 'pending' | 'ready' | 'failed' | 'absent';

export const DEFAULT_STUDIO_HOLD_MS = 5_000;
export const DEFAULT_SCENE_HOLD_MS = 6_000;
export const DEFAULT_EXTRA_WAIT_TIMEOUT_MS = 20_000;
/** The video renders from the first image, so it is the last to arrive. */
export const DEFAULT_VIDEO_WAIT_TIMEOUT_MS = 40_000;
export const DEFAULT_SIZES_FALLBACK_MS = 3_000;

export type RevealSequencerLogFn = (
  room: string,
  ev: string,
  data?: Record<string, unknown>,
) => void;

export interface StartRevealSequenceParams {
  outfit: number;
  version?: number;
  setting: string;
  scene: ExtraAssetStatus;
  video: ExtraAssetStatus;
  sceneUrl?: string;
  videoUrl?: string;
  sizesAlreadyPrompted?: boolean;
  getSizesInstruction: () => string;
}

export interface RevealSequencerOptions {
  room: string;
  sendReveal: (payload: {
    outfit: number;
    url?: string;
    kind: TryOnExtraKind;
  }) => Promise<unknown> | unknown;
  sendTryOnReady?: (payload: {
    outfit: number;
    url: string;
    kind: TryOnExtraKind;
  }) => Promise<unknown> | unknown;
  generateReply: (opts: { instructions: string }) => unknown;
  studioHoldMs?: number;
  sceneHoldMs?: number;
  extraWaitTimeoutMs?: number;
  sizesFallbackMs?: number;
  initialAgentState?: AgentStateValue;
  initialUserState?: string;
  log?: RevealSequencerLogFn;
  now?: () => number;
  setTimeoutFn?: (fn: () => void, ms: number) => TimerHandle;
  clearTimeoutFn?: (handle: TimerHandle) => void;
}

export interface SwapStudioRevealParams {
  outfit: number;
  pieceTitle?: string;
  slot?: string;
}

export interface RevealSequencer {
  startStudio(params: StartRevealSequenceParams): string;
  announceSwapStudioReady?(params: SwapStudioRevealParams): void;
  onExtraReady(
    outfit: number,
    kind: TryOnExtraKind,
    opts?: { version?: number; setting?: string; url?: string },
  ): void;
  onExtraFailed(
    outfit: number,
    kind: TryOnExtraKind,
    opts?: { version?: number },
  ): void;
  onAgentStateChanged(nextState: AgentStateValue): void;
  onUserStateChanged(nextState: string): void;
  onShopperSpoke(): void;
  onAssistantMessage(text?: string): void;
  onToolStart(callId: string, toolName?: string): void;
  onToolEnd(callId: string): void;
  cancel(outfit?: number): void;
  dispose(): void;
  readonly isActive: boolean;
}

interface ActiveSequence {
  outfit: number;
  version?: number;
  setting: string;
  scene: ExtraAssetStatus;
  video: ExtraAssetStatus;
  sceneUrl?: string;
  videoUrl?: string;
  sceneRevealed: boolean;
  videoRevealed: boolean;
  lastBeatKind: RevealBeatKind;
  lastBeatAt: number;
  beatSpeechStarted: boolean;
  beatSpeechDone: boolean;
  sizesReadySince: number | null;
  sizesSent: boolean;
  shopperSpoke: boolean;
  getSizesInstruction: () => string;
}

const SIZES_QUESTION_RE = /\bsizes?\b[^.!?]*\?|\b(?:give|drop|send|tell|hit)\b[^.!?]*\bsizes?\b/i;

const TRAILING_STOPWORDS = new Set([
  'in',
  'at',
  'of',
  'on',
  'for',
  'with',
  'to',
  'by',
  'and',
  'or',
  'the',
  'a',
  'an',
]);

/**
 * Condenses a setting description to three or four clean words suitable for a
 * brief spoken reaction.
 */
export function shortenSettingPhrase(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/[\r\n]+/g, ' ')
    .replace(/["'`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:a|an|the)\s+/i, '')
    .replace(/[.!?,;:]+$/, '');
  if (!cleaned) return '';

  const words = cleaned.split(' ').filter(Boolean);
  const clipped = words.slice(0, 4);
  while (
    clipped.length > 2 &&
    TRAILING_STOPWORDS.has(clipped[clipped.length - 1]!.toLowerCase())
  ) {
    clipped.pop();
  }
  return clipped.join(' ').replace(/[,;:]+$/, '');
}

export const STUDIO_REVEAL_VARIANT_COUNT = 3;
export const SCENE_REVEAL_VARIANT_COUNT = 3;
export const VIDEO_REVEAL_VARIANT_COUNT = 3;

/**
 * Returns one of three short (<16 words), varied studio-beat lines in Alice's voice.
 */
export function buildStudioRevealLine(variantIndex = 0): string {
  const idx =
    ((Math.trunc(variantIndex) % STUDIO_REVEAL_VARIANT_COUNT) + STUDIO_REVEAL_VARIANT_COUNT) %
    STUDIO_REVEAL_VARIANT_COUNT;
  const lines = [
    "Here's what the outfit looks like on you.",
    "Okay, take a look—here's the outfit on you.",
    "Alright, moment of truth—here's the look on you.",
  ];
  return lines[idx]!;
}

/**
 * Builds the one-line spoken instruction for Beat 1 (studio still).
 */
export function buildStudioRevealInstruction(variantIndex = 0): string {
  const line = buildStudioRevealLine(variantIndex);
  return `The studio try-on shot of them in this look just came up on screen. Say in your voice as Alice: "${line}" You may follow with one short reaction line. Do not invent any visual details and do not ask a question.`;
}

/**
 * Returns one of three short (<16 words), varied scene-beat lines in Alice's
 * voice, naming the occasion/place when known and dropping the clause when unknown.
 */
export function buildSceneRevealLine(setting: string, variantIndex = 0): string {
  const shortSetting = shortenSettingPhrase(setting);
  const idx =
    ((Math.trunc(variantIndex) % SCENE_REVEAL_VARIANT_COUNT) + SCENE_REVEAL_VARIANT_COUNT) %
    SCENE_REVEAL_VARIANT_COUNT;
  if (shortSetting) {
    const lines = [
      `And for a better feel at the ${shortSetting}, here's you there.`,
      `Now, the real test: here's you at the ${shortSetting}.`,
      `Okay, picture the room—here's you at the ${shortSetting}.`,
    ];
    return lines[idx]!;
  }
  const fallbackLines = [
    "And if you want a better feel for it, here's you there.",
    "Now, the real test: here's you in the real setting.",
    "Okay, picture the room—here's you stepping right in.",
  ];
  return fallbackLines[idx]!;
}

/**
 * Returns one of three short (<16 words), varied video-beat lines in Alice's voice.
 */
export function buildVideoRevealLine(_setting?: string, variantIndex = 0): string {
  const idx =
    ((Math.trunc(variantIndex) % VIDEO_REVEAL_VARIANT_COUNT) + VIDEO_REVEAL_VARIANT_COUNT) %
    VIDEO_REVEAL_VARIANT_COUNT;
  const lines = [
    "And here's a video of you in the look.",
    'And here it is in motion.',
    'Now watch the whole look move on you.',
  ];
  return lines[idx]!;
}

/**
 * Builds the one-line spoken instruction for Beat 2 (on-location scene still).
 */
export function buildSceneRevealInstruction(setting: string, variantIndex = 0): string {
  const shortSetting = shortenSettingPhrase(setting);
  const line = buildSceneRevealLine(setting, variantIndex);
  const settingPart = shortSetting ? ` (${shortSetting})` : '';
  return `The on-location shot of them in this look just came up on screen${settingPart}. Say ONE short line in your voice as Alice: "${line}" Do not invent any visual details and do not ask a question.`;
}

/**
 * Builds the one-line spoken instruction for Beat 3 (short motion video).
 */
export function buildVideoRevealInstruction(setting?: string, variantIndex = 0): string {
  const line = buildVideoRevealLine(setting, variantIndex);
  return `The short video of them in this look just came up on screen. Say ONE short line in your voice as Alice for them in motion: "${line}" Do not invent any visual details and do not ask a question.`;
}

/**
 * Builds the one-line spoken instruction when a post-swap studio try-on
 * finishes and is revealed automatically on screen.
 */
export function buildSwapStudioRevealInstruction(pieceTitle?: string, slot?: string): string {
  const cleanTitle = typeof pieceTitle === 'string' ? pieceTitle.trim() : '';
  const cleanSlot = typeof slot === 'string' ? slot.trim() : '';
  const pieceRef = cleanTitle || (cleanSlot ? `new ${cleanSlot}` : 'new piece');
  return `The refreshed try-on with the ${pieceRef} just came up on screen. Give ONE short line in your voice as Alice saying the new piece is on them now. Do not replay any other view, do not invent visual details, and do not ask a question.`;
}

/**
 * Orchestrates the three-beat try-on reveal (studio -> scene -> video) plus the
 * single end-of-sequence sizes/bag prompt:
 * - Holds studio at least 5 s and waits for Alice to finish her studio line
 *   before bringing up the scene still.
 * - Holds scene at least 6 s and waits for Alice to finish her scene line
 *   before bringing up the video.
 * - While the video is still rendering, asks for sizes once the scene line is done and its hold is
 *   over, and shows the video when it lands.
 * - Waits up to 20 s (video: 40 s) after the previous beat for a pending render, then skips
 *   it silently; failed or missing renders are never mentioned.
 * - If the shopper speaks during the sequence, keeps sending page reveals on
 *   schedule but skips all remaining spoken lines.
 * - Logs `reveal_beat { outfit, kind, spoken, waited_ms }`.
 */
export function createRevealSequencer(options: RevealSequencerOptions): RevealSequencer {
  const logFn = options.log ?? calllog;
  const nowFn = options.now ?? (() => Date.now());
  const studioHoldMs = Math.max(0, options.studioHoldMs ?? DEFAULT_STUDIO_HOLD_MS);
  const sceneHoldMs = Math.max(0, options.sceneHoldMs ?? DEFAULT_SCENE_HOLD_MS);
  const extraWaitTimeoutMs = Math.max(
    0,
    options.extraWaitTimeoutMs ?? DEFAULT_EXTRA_WAIT_TIMEOUT_MS,
  );
  const videoWaitTimeoutMs = Math.max(
    0,
    options.extraWaitTimeoutMs ?? DEFAULT_VIDEO_WAIT_TIMEOUT_MS,
  );
  const sizesFallbackMs = Math.max(0, options.sizesFallbackMs ?? DEFAULT_SIZES_FALLBACK_MS);
  const setTimeoutFn = options.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimeoutFn =
    options.clearTimeoutFn ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  let agentState: AgentStateValue = options.initialAgentState ?? 'initializing';
  let userState: string = options.initialUserState ?? 'listening';
  let disposed = false;
  let timer: TimerHandle | null = null;
  let active: ActiveSequence | null = null;
  let pendingSwapAnnouncement: SwapStudioRevealParams | null = null;
  let syntheticToolCounter = 0;
  let studioVariantCursor = 0;
  let sceneVariantCursor = 0;
  let videoVariantCursor = 0;

  const activeTools = new Set<string>();

  function cancelTimer(): void {
    if (timer !== null) {
      clearTimeoutFn(timer);
      timer = null;
    }
  }

  function armTimer(delayMs: number): void {
    cancelTimer();
    if (disposed || !active) return;
    const ms = Math.max(0, Math.ceil(delayMs));
    timer = setTimeoutFn(() => {
      timer = null;
      evaluate();
    }, ms);
    timer.unref?.();
  }

  function isSpeechBlocked(): boolean {
    return agentState === 'speaking' || userState === 'speaking' || activeTools.size > 0;
  }

  function flushPendingSwapAnnouncement(): void {
    if (disposed || !pendingSwapAnnouncement) return;
    if (isSpeechBlocked()) return;

    const announcement = pendingSwapAnnouncement;
    pendingSwapAnnouncement = null;

    let spoken = false;
    try {
      const instructions = buildSwapStudioRevealInstruction(
        announcement.pieceTitle,
        announcement.slot,
      );
      options.generateReply({ instructions });
      spoken = true;
    } catch (err) {
      logFn(options.room, 'session_error', {
        source: 'swap_reveal_beat',
        outfit: announcement.outfit,
        error: err instanceof Error ? err : new Error(String(err)),
      });
    }

    logFn(options.room, 'reveal_beat', {
      outfit: announcement.outfit,
      kind: 'studio',
      spoken,
      waited_ms: 0,
      swap: true,
    });
  }

  function nextTargetBeat(seq: ActiveSequence): TryOnExtraKind | 'sizes' | null {
    if (!seq.sceneRevealed && (seq.scene === 'ready' || seq.scene === 'pending')) {
      return 'scene';
    }
    if (!seq.videoRevealed && (seq.video === 'ready' || seq.video === 'pending')) {
      return 'video';
    }
    if (!seq.sizesSent && !seq.shopperSpoke) {
      return 'sizes';
    }
    return null;
  }

  function askForSizes(seq: ActiveSequence): void {
    try {
      const instructions = seq.getSizesInstruction();
      if (instructions && instructions.trim().length > 0) options.generateReply({ instructions });
    } catch (err) {
      logFn(options.room, 'session_error', {
        source: 'reveal_sizes',
        outfit: seq.outfit,
        error: err instanceof Error ? err : new Error(String(err)),
      });
    }
  }

  function evaluate(): void {
    cancelTimer();
    if (disposed || !active) return;

    while (active && !disposed) {
      const seq = active;
      const target = nextTargetBeat(seq);

      if (target === null) {
        active = null;
        return;
      }

      const now = nowFn();

      if (target === 'scene' || target === 'video') {
        const elapsed = now - seq.lastBeatAt;
        const minHoldMs = seq.lastBeatKind === 'scene' ? sceneHoldMs : studioHoldMs;
        const status = target === 'scene' ? seq.scene : seq.video;

        if (status === 'pending') {
          const waitLimitMs = target === 'video' ? videoWaitTimeoutMs : extraWaitTimeoutMs;
          if (elapsed >= waitLimitMs) {
            if (target === 'scene') {
              seq.scene = 'failed';
            } else {
              seq.video = 'failed';
            }
            continue;
          }
          if (target === 'video' && !seq.sizesSent && !seq.shopperSpoke && seq.beatSpeechDone) {
            if (elapsed < minHoldMs) {
              armTimer(minHoldMs - elapsed);
              return;
            }
            if (isSpeechBlocked()) return;
            seq.sizesSent = true;
            logFn(options.room, 'sizes_before_video', { outfit: seq.outfit, waited_ms: Math.round(elapsed) });
            askForSizes(seq);
          }
          armTimer(waitLimitMs - elapsed);
          return;
        }

        // Asset is ready: always respect minimum on-screen hold for the previous beat.
        if (elapsed < minHoldMs) {
          armTimer(minHoldMs - elapsed);
          return;
        }

        // Wait until Alice finishes her current beat line (unless shopper already spoke and speech is skipped).
        if (!seq.shopperSpoke && isSpeechBlocked()) {
          return;
        }

        const waitedMs = Math.max(0, Math.round(elapsed));
        if (target === 'scene') {
          seq.sceneRevealed = true;
        } else {
          seq.videoRevealed = true;
        }
        seq.lastBeatKind = target;
        seq.lastBeatAt = now;
        seq.sizesReadySince = null;

        const beatUrl = target === 'scene' ? seq.sceneUrl : seq.videoUrl;
        const revealPayload: { outfit: number; url?: string; kind: TryOnExtraKind } = {
          outfit: seq.outfit,
          ...(beatUrl ? { url: beatUrl } : {}),
          kind: target,
        };

        if (beatUrl && options.sendTryOnReady) {
          try {
            void Promise.resolve(
              options.sendTryOnReady({ outfit: seq.outfit, url: beatUrl, kind: target }),
            )
              .catch(() => {})
              .then(() => {
                if (disposed) return;
                return Promise.resolve(options.sendReveal(revealPayload)).catch(() => {});
              });
          } catch {
            try {
              void Promise.resolve(options.sendReveal(revealPayload)).catch(() => {});
            } catch {
              // Ignore synchronous send errors so sequencing does not stall.
            }
          }
        } else {
          try {
            void Promise.resolve(options.sendReveal(revealPayload)).catch(() => {});
          } catch {
            // Ignore synchronous send errors so sequencing does not stall.
          }
        }

        let spoken = false;
        if (!seq.shopperSpoke) {
          const instructions =
            target === 'scene'
              ? buildSceneRevealInstruction(seq.setting, sceneVariantCursor++)
              : buildVideoRevealInstruction(seq.setting, videoVariantCursor++);
          try {
            options.generateReply({ instructions });
            spoken = true;
          } catch (err) {
            logFn(options.room, 'session_error', {
              source: 'reveal_beat',
              outfit: seq.outfit,
              kind: target,
              error: err instanceof Error ? err : new Error(String(err)),
            });
          }
        }

        seq.beatSpeechStarted = false;
        seq.beatSpeechDone = !spoken;

        logFn(options.room, 'reveal_beat', {
          outfit: seq.outfit,
          kind: target,
          spoken,
          waited_ms: waitedMs,
        });

        continue;
      }

      // target === 'sizes'
      if (isSpeechBlocked()) {
        return;
      }

      if (seq.beatSpeechDone) {
        seq.sizesSent = true;
        active = null;
        askForSizes(seq);
        return;
      }

      // Waiting for Alice to start and finish the last beat's spoken line; fall back if silent.
      if (seq.sizesReadySince === null) {
        seq.sizesReadySince = now;
      }
      const waitElapsed = now - seq.sizesReadySince;
      if (waitElapsed >= sizesFallbackMs) {
        seq.beatSpeechDone = true;
        continue;
      }

      armTimer(sizesFallbackMs - waitElapsed);
      return;
    }
  }

  return {
    get isActive(): boolean {
      return active !== null;
    },

    startStudio(params: StartRevealSequenceParams): string {
      const studioLine = buildStudioRevealLine(studioVariantCursor++);
      if (disposed) return studioLine;
      cancelTimer();
      pendingSwapAnnouncement = null;

      const now = nowFn();
      const sizesAlreadyPrompted = Boolean(params.sizesAlreadyPrompted);

      active = {
        outfit: params.outfit,
        version: params.version,
        setting: params.setting,
        scene: params.scene,
        video: params.video,
        ...(params.sceneUrl ? { sceneUrl: params.sceneUrl } : {}),
        ...(params.videoUrl ? { videoUrl: params.videoUrl } : {}),
        sceneRevealed: false,
        videoRevealed: false,
        lastBeatKind: 'studio',
        lastBeatAt: now,
        beatSpeechStarted: false,
        beatSpeechDone: false,
        sizesReadySince: null,
        sizesSent: sizesAlreadyPrompted,
        shopperSpoke: false,
        getSizesInstruction: params.getSizesInstruction,
      };

      logFn(options.room, 'reveal_beat', {
        outfit: params.outfit,
        kind: 'studio',
        spoken: true,
        waited_ms: 0,
      });

      evaluate();
      return studioLine;
    },

    onExtraReady(
      outfit: number,
      kind: TryOnExtraKind,
      opts?: { version?: number; setting?: string; url?: string },
    ): void {
      if (disposed || !active) return;
      if (active.outfit !== outfit) return;
      if (
        active.version !== undefined &&
        opts?.version !== undefined &&
        active.version !== opts.version
      ) {
        return;
      }

      if (opts?.setting && opts.setting.trim().length > 0) {
        active.setting = opts.setting.trim();
      }

      if (kind === 'scene' && !active.sceneRevealed) {
        active.scene = 'ready';
        if (opts?.url && opts.url.trim().length > 0) {
          active.sceneUrl = opts.url.trim();
        }
      } else if (kind === 'video' && !active.videoRevealed) {
        active.video = 'ready';
        if (opts?.url && opts.url.trim().length > 0) {
          active.videoUrl = opts.url.trim();
        }
      }

      evaluate();
    },

    onExtraFailed(
      outfit: number,
      kind: TryOnExtraKind,
      opts?: { version?: number },
    ): void {
      if (disposed || !active) return;
      if (active.outfit !== outfit) return;
      if (
        active.version !== undefined &&
        opts?.version !== undefined &&
        active.version !== opts.version
      ) {
        return;
      }

      if (kind === 'scene' && !active.sceneRevealed) {
        active.scene = 'failed';
      } else if (kind === 'video' && !active.videoRevealed) {
        active.video = 'failed';
      }

      evaluate();
    },

    announceSwapStudioReady(params: SwapStudioRevealParams): void {
      if (disposed) return;
      pendingSwapAnnouncement = {
        outfit: params.outfit,
        ...(params.pieceTitle ? { pieceTitle: params.pieceTitle } : {}),
        ...(params.slot ? { slot: params.slot } : {}),
      };
      flushPendingSwapAnnouncement();
    },

    onAgentStateChanged(nextState: AgentStateValue): void {
      if (disposed) return;
      const prevState = agentState;
      agentState = nextState;

      if (active) {
        if (nextState === 'speaking') {
          active.beatSpeechStarted = true;
          active.sizesReadySince = null;
          return;
        }

        if (prevState === 'speaking' && active.beatSpeechStarted) {
          active.beatSpeechDone = true;
        }

        evaluate();
      }

      if (nextState !== 'speaking') {
        flushPendingSwapAnnouncement();
      }
    },

    onUserStateChanged(nextState: string): void {
      if (disposed) return;
      userState = nextState;

      if (active) {
        if (nextState === 'speaking') {
          active.shopperSpoke = true;
        }

        evaluate();
      }

      if (nextState !== 'speaking') {
        flushPendingSwapAnnouncement();
      }
    },

    onShopperSpoke(): void {
      if (disposed || !active) return;
      active.shopperSpoke = true;
      evaluate();
    },

    onAssistantMessage(text?: string): void {
      if (disposed || !active) return;
      // She already asked in the same breath as the scene or video line: do not ask again.
      if (text && SIZES_QUESTION_RE.test(text)) active.sizesSent = true;
      if (active.beatSpeechStarted && agentState !== 'speaking') {
        active.beatSpeechDone = true;
        evaluate();
      }
    },

    onToolStart(callId: string, toolName?: string): void {
      if (disposed) return;
      const key = callId || `__tool_${++syntheticToolCounter}`;
      activeTools.add(key);
      if (active && toolName === 'add_to_bag') {
        active.shopperSpoke = true;
      }
    },

    onToolEnd(callId: string): void {
      if (disposed) return;
      if (callId) {
        activeTools.delete(callId);
      } else {
        activeTools.clear();
      }
      if (active) {
        evaluate();
      }
      flushPendingSwapAnnouncement();
    },

    cancel(outfit?: number): void {
      if (pendingSwapAnnouncement && (outfit === undefined || pendingSwapAnnouncement.outfit === outfit)) {
        pendingSwapAnnouncement = null;
      }
      if (!active) return;
      if (outfit !== undefined && active.outfit !== outfit) return;
      cancelTimer();
      active = null;
    },

    dispose(): void {
      disposed = true;
      cancelTimer();
      active = null;
      pendingSwapAnnouncement = null;
      activeTools.clear();
    },
  };
}
