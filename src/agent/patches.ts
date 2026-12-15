import * as google from '@livekit/agents-plugin-google';
import { calllog } from '../calllog.ts';

const { FunctionResponseScheduling } = google.realtime;

export const INTERRUPT_TOOL_NAMES = new Set([
  'add_to_bag',
  'show_on_me',
  'swap_piece',
  'pick_outfit',
  'build_outfits',
  'show_product',
]);

export const SILENT_TOOL_NAMES = new Set([
  'set_department',
  'remember',
]);

export const DEFAULT_REPEAT_WINDOW_MS = 20_000;
export const REPEAT_PREFIX_CHARS = 60;

export const REQUIRED_PATCH_METHODS = [
  'startNewGeneration',
  'handleInputSpeechStarted',
  'getToolResultsForRealtime',
] as const;

const PATCHED_SYMBOL = Symbol.for('alice.realtimeSessionPatched');

export interface FunctionResponseLike {
  id?: string;
  name?: string;
  response?: Record<string, unknown>;
  willContinue?: boolean;
  scheduling?: string;
}

export interface ToolResultsLike {
  functionResponses?: FunctionResponseLike[];
}

export interface PatchableRealtimeSession {
  startNewGeneration?: (...args: unknown[]) => unknown;
  handleInputSpeechStarted?: (...args: unknown[]) => unknown;
  getToolResultsForRealtime?: (ctx: unknown, vertexai: boolean) => ToolResultsLike | undefined;
  sendClientEvent?: (event: unknown) => void;
  activeSession?: {
    sendToolResponse?: (params: { functionResponses: FunctionResponseLike[] }) => Promise<void> | void;
    sendClientContent?: (params: {
      turns?: Array<{ role?: string; parts?: Array<{ text?: string }> }>;
      turnComplete?: boolean;
    }) => Promise<void> | void;
  };
  [PATCHED_SYMBOL]?: boolean;
}

export type PatchLogFn = (room: string, ev: string, data?: Record<string, unknown>) => void;

export interface PatchResult {
  ok: boolean;
  missing: string[];
  patched: string[];
  alreadyPatched: boolean;
}

/** Compact, secret-free description of one outbound Gemini Live event. Audio and video return null. */
export function summarizeWireEvent(event: unknown): Record<string, unknown> | null {
  if (!event || typeof event !== 'object') return null;
  const ev = event as { type?: string; value?: Record<string, unknown> };
  const value = (ev.value ?? {}) as Record<string, unknown>;
  const clip = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').slice(0, 160);
  if (ev.type === 'realtime_input') {
    const out: Record<string, unknown> = { type: ev.type };
    if (typeof value.text === 'string') out.text = clip(value.text);
    if (value.activityStart) out.activity = 'start';
    if (value.activityEnd) out.activity = 'end';
    return Object.keys(out).length > 1 ? out : null;
  }
  if (ev.type === 'content') {
    const turns = Array.isArray(value.turns) ? (value.turns as Array<Record<string, unknown>>) : [];
    return {
      type: ev.type,
      turn_complete: value.turnComplete,
      turns: turns.map((turn) => {
        const parts = Array.isArray(turn.parts) ? (turn.parts as Array<Record<string, unknown>>) : [];
        const text = parts.map((p) => (typeof p.text === 'string' ? p.text : p.inlineData ? '[media]' : '')).join(' ');
        return { role: turn.role, text: clip(text) };
      }),
    };
  }
  if (ev.type === 'tool_response') {
    const frs = Array.isArray(value.functionResponses)
      ? (value.functionResponses as Array<Record<string, unknown>>)
      : [];
    return {
      type: ev.type,
      responses: frs.map((fr) => ({
        name: fr.name,
        scheduling: fr.scheduling,
        will_continue: fr.willContinue === true,
        // The plugin's automatic "still working" ack carries an empty response.
        ...(fr.response && typeof fr.response === 'object' && Object.keys(fr.response).length === 0
          ? { empty: true }
          : {}),
      })),
    };
  }
  return { type: ev.type ?? 'unknown' };
}

/**
 * Speech that is clearly not Alice talking to a shopper: tool names, code, schema or error talk,
 * or her instructions. Gemini 4 Live sometimes says its private reasoning out loud.
 */
export const SPEECH_LEAK_RE =
  /`|\bschema\b|\bargument\b|\bdeclaration\b|\berror message\b|\btool (?:call|result|output|response)s?\b|\bfunction call\b|\bsystem prompt\b|\bCALL STATE\b|\bpersona\b|\b(?:add_to_bag|build_outfits|pick_outfit|show_on_me|swap_piece|search_products|remove_from_bag|show_rack|set_department)\b|<\/?[a-z_]+>|\{\s*"|\bI should (?:just )?(?:call|pass|use)\b|\bthe (?:shopper|user) (?:said|asked|wants)\b/i;

export function applyRealtimeSessionPatches(
  rtSession: unknown,
  options: {
    room: string;
    log?: PatchLogFn;
    errorLog?: (...args: unknown[]) => void;
    shouldSilenceToolResult?: (fr: FunctionResponseLike) => boolean;
    /** Called with a summary of every non-audio event sent to Gemini (see summarizeWireEvent). */
    onWireEvent?: (summary: Record<string, unknown>) => void;
    /** Called once per turn when Alice's live speech turns into tool or prompt talk (see SPEECH_LEAK_RE). */
    onSpeechLeak?: (spokenSoFar: string) => void;
  },
): PatchResult {
  const logFn = options.log ?? calllog;
  const errorLog = options.errorLog ?? console.error;

  if (!rtSession || typeof rtSession !== 'object') {
    const missing = [...REQUIRED_PATCH_METHODS];
    const message = `CRITICAL PATCH CHECK FAILED: RealtimeSession is missing or not an object (missing: ${missing.join(', ')})`;
    errorLog(message);
    logFn(options.room, 'session_error', {
      source: 'patch_check',
      error: message,
      missing,
    });
    return { ok: false, missing, patched: [], alreadyPatched: false };
  }

  const target = rtSession as PatchableRealtimeSession;
  if (target[PATCHED_SYMBOL]) {
    return { ok: true, missing: [], patched: [], alreadyPatched: true };
  }

  const missing: string[] = [];
  for (const method of REQUIRED_PATCH_METHODS) {
    if (typeof target[method] !== 'function') {
      missing.push(method);
    }
  }

  if (missing.length > 0) {
    const message = `CRITICAL PATCH CHECK FAILED: RealtimeSession is missing expected method(s): ${missing.join(', ')}`;
    errorLog(message);
    logFn(options.room, 'session_error', {
      source: 'patch_check',
      error: message,
      missing,
    });
  }

  const patched: string[] = [];

  // Patch (a): suppress synthetic handleInputSpeechStarted while startNewGeneration runs.
  if (
    typeof target.startNewGeneration === 'function' &&
    typeof target.handleInputSpeechStarted === 'function'
  ) {
    const origStartNewGeneration = target.startNewGeneration;
    target.startNewGeneration = function (this: PatchableRealtimeSession, ...args: unknown[]) {
      const savedHandleInputSpeechStarted = this.handleInputSpeechStarted;
      this.handleInputSpeechStarted = () => {};
      try {
        return origStartNewGeneration.apply(this, args);
      } finally {
        this.handleInputSpeechStarted = savedHandleInputSpeechStarted;
      }
    };
    patched.push('startNewGeneration');
  }

  // Patch (b): schedule SILENT tools as SILENT, final results of priority tools as INTERRUPT, everything else WHEN_IDLE.
  if (typeof target.getToolResultsForRealtime === 'function') {
    const origGetToolResultsForRealtime = target.getToolResultsForRealtime;
    target.getToolResultsForRealtime = function (
      this: PatchableRealtimeSession,
      ctx: unknown,
      vertexai: boolean,
    ): ToolResultsLike | undefined {
      const result = origGetToolResultsForRealtime.call(this, ctx, vertexai);
      if (vertexai || !result?.functionResponses || process.env.ALICE_LIVE_NO_SCHEDULING === '1') {
        return result;
      }

      for (const fr of result.functionResponses) {
        if (fr.willContinue === true) {
          continue;
        }
        const rawOutput =
          typeof fr.response?.output === 'string'
            ? fr.response.output
            : typeof fr.response?.result === 'string'
              ? fr.response.result
              : '';
        const isDuplicateRack =
          fr.name === 'show_rack' && /^Rack already shown\b/i.test(rawOutput.trim());
        // A gate refused the call (e.g. pick gate): add it to context without cutting Alice off.
        const isHeld = /^Held:/.test(rawOutput.trim());
        if (
          (typeof fr.name === 'string' && SILENT_TOOL_NAMES.has(fr.name)) ||
          isDuplicateRack ||
          isHeld ||
          options.shouldSilenceToolResult?.(fr) === true
        ) {
          fr.scheduling = FunctionResponseScheduling.SILENT;
        } else if (typeof fr.name === 'string' && INTERRUPT_TOOL_NAMES.has(fr.name)) {
          fr.scheduling = FunctionResponseScheduling.INTERRUPT;
        } else if (fr.scheduling !== FunctionResponseScheduling.SILENT) {
          fr.scheduling = FunctionResponseScheduling.WHEN_IDLE;
        }
      }

      return result;
    };
    patched.push('getToolResultsForRealtime');
  }

  // Leak guard: watch Alice's live speech text and stop her turn the moment it becomes tool,
  // code or instruction talk, instead of letting her read it all out.
  const anyTarget = target as unknown as {
    handleServerContent?: (sc: unknown) => unknown;
    startNewGeneration?: (...args: unknown[]) => unknown;
  };
  if (options.onSpeechLeak && typeof anyTarget.handleServerContent === 'function') {
    const origHandle = anyTarget.handleServerContent;
    let spoken = '';
    let fired = false;
    anyTarget.handleServerContent = function (this: unknown, sc: unknown) {
      try {
        const content = sc as { outputTranscription?: { text?: string }; turnComplete?: boolean; generationComplete?: boolean } | null;
        const piece = content?.outputTranscription?.text;
        if (typeof piece === 'string' && piece) {
          spoken += piece;
          if (!fired && SPEECH_LEAK_RE.test(spoken)) {
            fired = true;
            options.onSpeechLeak?.(spoken.slice(-300));
          }
        }
        if (content?.turnComplete || content?.generationComplete) {
          spoken = '';
          fired = false;
        }
      } catch {
        // The guard must never break the call.
      }
      return origHandle.call(this, sc);
    };
    patched.push('handleServerContent');
  }

  // Trial only: ALICE_DEBUG_WIRE=1 logs every non-audio event the agent sends to Gemini Live
  // (`wire_out`), so an unexpected Alice turn can be traced back to what was sent just before it.
  const debugWire = process.env.ALICE_DEBUG_WIRE === '1';
  if ((debugWire || options.onWireEvent) && typeof target.sendClientEvent === 'function') {
    const origSendClientEvent = target.sendClientEvent;
    target.sendClientEvent = function (this: PatchableRealtimeSession, event: unknown) {
      try {
        const summary = summarizeWireEvent(event);
        if (summary) {
          if (debugWire) logFn(options.room, 'wire_out', summary);
          options.onWireEvent?.(summary);
        }
      } catch {
        // logging must never break the call
      }
      return (origSendClientEvent as (e: unknown) => unknown).call(this, event);
    } as typeof target.sendClientEvent;
  }

  if (missing.length === 0) {
    target[PATCHED_SYMBOL] = true;
  }

  return {
    ok: missing.length === 0,
    missing,
    patched,
    alreadyPatched: false,
  };
}

/**
 * Send an interim `willContinue: true` function response note to Gemini Live
 * through the plugin's RealtimeSession. Uses `sendClientEvent` (serialized
 * through the plugin's messageChannel + sessionLock) with fallback to
 * `activeSession.sendToolResponse`.
 */
export function sendInterimToolNote(
  rtSession: unknown,
  params: { callId: string; name: string; note: string },
): boolean {
  if (!rtSession || typeof rtSession !== 'object') return false;
  const target = rtSession as PatchableRealtimeSession;
  const functionResponse: FunctionResponseLike = {
    id: params.callId || undefined,
    name: params.name,
    response: { output: params.note },
    willContinue: true,
    ...(process.env.ALICE_LIVE_NO_SCHEDULING === '1' ? {} : { scheduling: FunctionResponseScheduling.WHEN_IDLE }),
  };

  try {
    if (typeof target.sendClientEvent === 'function') {
      target.sendClientEvent({
        type: 'tool_response',
        value: {
          functionResponses: [functionResponse],
        },
      });
      return true;
    }
    if (typeof target.activeSession?.sendToolResponse === 'function') {
      void Promise.resolve(
        target.activeSession.sendToolResponse({
          functionResponses: [functionResponse],
        }),
      ).catch(() => {});
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Normalises a spoken line for near-duplicate comparison (lowercase, strip punctuation,
 * collapse whitespace).
 */
export function normalizeSpokenText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Returns true when two normalised spoken lines are equal or share the same
 * first 60 characters.
 */
export function isNearDuplicateLine(prevNorm: string, nextNorm: string): boolean {
  if (!prevNorm || !nextNorm) return false;
  if (prevNorm === nextNorm) return true;
  if (prevNorm.length >= REPEAT_PREFIX_CHARS && nextNorm.length >= REPEAT_PREFIX_CHARS) {
    return prevNorm.slice(0, REPEAT_PREFIX_CHARS) === nextNorm.slice(0, REPEAT_PREFIX_CHARS);
  }
  return false;
}

export interface RepeatDetectorOptions {
  room: string;
  windowMs?: number;
  log?: PatchLogFn;
  now?: () => number;
}

export interface RepeatDetector {
  onAssistantMessage(text: string): boolean;
  reset(): void;
}

/**
 * Logs `repeat_detected` (logging only) whenever a finished Alice line is
 * near-identical to her previous finished line within 20 s.
 */
export function createRepeatDetector(options: RepeatDetectorOptions): RepeatDetector {
  const logFn = options.log ?? calllog;
  const nowFn = options.now ?? (() => Date.now());
  const windowMs = Math.max(0, options.windowMs ?? DEFAULT_REPEAT_WINDOW_MS);

  let previous: { text: string; norm: string; at: number } | null = null;

  return {
    onAssistantMessage(text: string): boolean {
      const clean = typeof text === 'string' ? text.trim() : '';
      const norm = normalizeSpokenText(clean);
      if (!norm) return false;

      const now = nowFn();
      let repeated = false;

      if (previous && now - previous.at <= windowMs && isNearDuplicateLine(previous.norm, norm)) {
        repeated = true;
        logFn(options.room, 'repeat_detected', {
          text: clean,
          previous: previous.text,
          delta_ms: Math.max(0, Math.round(now - previous.at)),
        });
      }

      previous = { text: clean, norm, at: now };
      return repeated;
    },

    reset(): void {
      previous = null;
    },
  };
}
