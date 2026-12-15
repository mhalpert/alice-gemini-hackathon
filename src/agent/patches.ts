import * as google from '@livekit/agents-plugin-google';
import { calllog } from '../calllog.ts';

const { FunctionResponseScheduling } = google.realtime;

export const INTERRUPT_TOOL_NAMES = new Set([
  'add_to_bag',
  'show_on_me',
  'swap_piece',
  'pick_outfit',
  'show_product',
]);
// build_outfits is delivered WHEN_IDLE: library looks land in under a second, and interrupting cut
// her off after one word ("Scanning"). She finishes her line, then presents.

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

export type SpeechVerdict = 'play' | 'drop' | 'wait';

export interface SpeechInfo {
  /** No more words are coming. */
  complete: boolean;
  waitedMs: number;
  /** This speech comes right after a tool call in the same turn, so possibly before its result. */
  afterTool: boolean;
}

/** Direct line to Gemini for one session, for when the framework would wait for a muted line to end. */
export interface SpeechControl {
  /** She is generating words that will not be heard. */
  isMuted(): boolean;
  /** Her next words are being held back, not yet heard. */
  isHolding(): boolean;
  /** Nothing has been heard since the last tool call. */
  isSilentSinceToolCall(): boolean;
  /** Stops whatever is being generated and asks for this instead. */
  askNow(instructions: string): void;
  /** Hands over a finished tool result at once; the framework's own copy is then left out. */
  deliverResult(params: {
    callId: string;
    name: string;
    output: string;
    /** She was heard saying something since the shopper spoke (default: nothing was). */
    heard?: boolean;
    /** False: pass it on without asking for a line about it. */
    ask?: boolean;
  }): void;
  /** The app will hand this result over itself, later: leave out the framework's copy. */
  reserveResult(callId: string): void;
}

/** The same result text again this soon comes from a call Gemini made twice. */
const REPEAT_RESULT_MS = 15_000;

const CONTROL_SYMBOL = Symbol('aliceSpeechControl');

export function getSpeechControl(rtSession: unknown): SpeechControl | null {
  if (!rtSession || typeof rtSession !== 'object') return null;
  return (rtSession as { [CONTROL_SYMBOL]?: SpeechControl })[CONTROL_SYMBOL] ?? null;
}

/** Speech starting this soon after a result was handed over was already on its way. */
const ALREADY_COMING_MS = 350;
/** Gemini streams a line without pauses, so speech after a gap this long is a new line. */
const NEW_LINE_GAP_MS = 350;
/** Gemini's report that it stopped a line for us arrives within this time. */
const OWN_INTERRUPT_MS = 1_500;
/** Longest wait for Gemini to confirm it stopped a line. */
const STOPPING_MAX_MS = 3_000;

/** How often held speech is judged again when no new words arrive. */
export const SPEECH_HOLD_TICK_MS = 60;
/** Held speech is always let through after this long. */
export const SPEECH_HOLD_MAX_MS = 4_000;

/** Tool output reaches Gemini JSON-quoted; gives back the plain text. */
function unquote(raw: string): string {
  if (!raw.startsWith('"')) return raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'string' ? parsed : raw;
  } catch {
    return raw;
  }
}

interface ServerContentLike {
  modelTurn?: unknown;
  outputTranscription?: { text?: string };
  turnComplete?: boolean;
  generationComplete?: boolean;
  interrupted?: boolean;
}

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

/** A stage direction read out loud: "(Quietly waiting for the video to finish.)" */
export const STAGE_DIRECTION_RE = /^\s*[([*]|^\W*(?:quietly |silently |patiently )?(?:waiting|pausing|holding) (?:for|until|on)\b/i;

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
    /** Called with each piece of Alice's live speech text as it streams in (ahead of playback). */
    onSpeechText?: (piece: string) => void;
    /**
     * Asked once per generation, when its first audio or text arrives and before any of it is
     * played. Return true to drop the generation's speech entirely. `previousText` is what the
     * previous generation said; generations that follow a tool call in the same turn never ask.
     */
    shouldDropTurn?: (previousText: string) => boolean;
    /**
     * Judges a generation's first words before any of them are played: 'play' lets the generation
     * through, 'drop' silences all of it, 'wait' keeps holding for more words. `complete` is true
     * when no more words are coming (then 'wait' counts as 'play').
     */
    judgeSpeech?: (text: string, info: SpeechInfo) => SpeechVerdict;
    now?: () => number;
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
  const deliveredEarly = new Set<string>();
  const resultNow = options.now ?? Date.now;
  /** Results already handed to Gemini, and when: it often makes the same call several times. */
  const sentOutputs = new Map<string, number>();
  const debugIn = process.env.ALICE_DEBUG_WIRE === '1';

  // When the app stops a line itself (askNow), Gemini reports it like the shopper talking over her.
  // Taken at face value that silenced the rest of the reveal, so our own one is ignored.
  let ownInterruptUntil = Number.NEGATIVE_INFINITY;
  if (typeof target.handleInputSpeechStarted === 'function') {
    const origSpeechStarted = target.handleInputSpeechStarted;
    target.handleInputSpeechStarted = function (this: PatchableRealtimeSession, ...args: unknown[]) {
      if (resultNow() < ownInterruptUntil) {
        ownInterruptUntil = Number.NEGATIVE_INFINITY;
        return undefined;
      }
      return (origSpeechStarted as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof target.handleInputSpeechStarted;
  }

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

      result.functionResponses = result.functionResponses.filter((fr) => !(fr.id && deliveredEarly.has(fr.id) && fr.willContinue !== true));
      if (result.functionResponses.length === 0) return undefined;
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
        // Tool output strings reach this point JSON-quoted.
        const outputText = rawOutput.trim().replace(/^"/, '');
        const isDuplicateRack = fr.name === 'show_rack' && /^Rack already shown\b/i.test(outputText);
        // A gate refused the call (e.g. pick gate): add it to context without cutting Alice off.
        const isHeld = /^Held:/.test(outputText);
        // Gemini often makes the same call twice; the second copy of a result needs no second answer.
        const plain = unquote(rawOutput).trim();
        const isRepeat = plain !== '' && resultNow() - (sentOutputs.get(plain) ?? Number.NEGATIVE_INFINITY) < REPEAT_RESULT_MS;
        if (plain) sentOutputs.set(plain, resultNow());
        if (
          (typeof fr.name === 'string' && SILENT_TOOL_NAMES.has(fr.name)) ||
          isDuplicateRack ||
          isHeld ||
          isRepeat ||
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
    handleToolCall?: (toolCall: unknown) => unknown;
  };
  let verdict: 'ask' | 'hold' | 'play' | 'drop' = 'ask';
  let previousText = '';
  let toolCalledSinceSpeech = false;
  const nowFn = options.now ?? Date.now;
  // Speech held back before playback, and how to let it through (set by the content handler below).
  let held: Array<Record<string, unknown>> = [];
  let heldText = '';
  let heldSince = 0;
  let holdTimer: ReturnType<typeof setInterval> | null = null;
  let deliver: ((sc: unknown) => unknown) | null = null;
  // Words from a line that was stopped keep arriving until Gemini confirms: 'stopping' mutes them.
  let stoppingSince: number | null = null;
  let deliveredAt = Number.NEGATIVE_INFINITY;
  let turnOpen = false;
  let lastSpeechAt = Number.NEGATIVE_INFINITY;
  let heardSinceToolCall = false;
  const stopping = () => {
    if (stoppingSince !== null && nowFn() - stoppingSince > STOPPING_MAX_MS) stoppingSince = null;
    return stoppingSince !== null;
  };
  const endHold = (next: 'play' | 'drop') => {
    if (holdTimer) clearInterval(holdTimer);
    holdTimer = null;
    const pieces = held;
    held = [];
    heldText = '';
    verdict = next;
    if (next !== 'play') return;
    previousText = '';
    toolCalledSinceSpeech = false;
    for (const piece of pieces) deliver?.(piece);
  };
  const judgeHeld = (complete: boolean) => {
    if (verdict !== 'hold') return;
    const waitedMs = nowFn() - heldSince;
    const info = { complete, waitedMs, afterTool: toolCalledSinceSpeech };
    const answer = waitedMs >= SPEECH_HOLD_MAX_MS ? 'play' : (options.judgeSpeech?.(heldText, info) ?? 'play');
    // The judge may have stopped the line itself (askNow).
    if (verdict !== 'hold') return;
    if (answer === 'wait' && !complete) return;
    endHold(answer === 'drop' ? 'drop' : 'play');
  };
  if ((options.shouldDropTurn || options.judgeSpeech) && typeof anyTarget.startNewGeneration === 'function') {
    const origStart = anyTarget.startNewGeneration;
    anyTarget.startNewGeneration = function (this: unknown, ...args: unknown[]) {
      // Words held over a tool call carry on into the generation that follows it.
      if (!(verdict === 'hold' && toolCalledSinceSpeech)) {
        judgeHeld(true);
        verdict = 'ask';
      }
      return origStart.apply(this, args);
    };
    if (typeof anyTarget.handleToolCall === 'function') {
      const origToolCall = anyTarget.handleToolCall;
      anyTarget.handleToolCall = function (this: unknown, toolCall: unknown) {
        toolCalledSinceSpeech = true;
        // Words of this same breath may already be playing: let her finish them.
        heardSinceToolCall = verdict === 'play' && turnOpen && nowFn() - lastSpeechAt < NEW_LINE_GAP_MS;
        return origToolCall.call(this, toolCall);
      };
    }
  }
  if ((options.onSpeechLeak || options.onSpeechText || options.shouldDropTurn || options.judgeSpeech) && typeof anyTarget.handleServerContent === 'function') {
    const origHandle = anyTarget.handleServerContent;
    let spoken = '';
    let fired = false;
    // Speech that is really going to be played.
    const play = function (self: unknown, sc: unknown) {
      const content = sc as ServerContentLike | null;
      const piece = content?.outputTranscription?.text;
      if (content?.modelTurn || piece) heardSinceToolCall = true;
      if (typeof piece === 'string' && piece) {
        spoken += piece;
        previousText += piece;
        options.onSpeechText?.(piece);
        if (!fired && SPEECH_LEAK_RE.test(spoken)) {
          fired = true;
          options.onSpeechLeak?.(spoken.slice(-300));
        }
      }
      if (content?.turnComplete || content?.generationComplete) {
        spoken = '';
        fired = false;
      }
      return origHandle.call(self, sc);
    };
    anyTarget.handleServerContent = function (this: unknown, sc: unknown) {
      const content = sc as ServerContentLike | null;
      let toPlay: unknown = sc;
      try {
        const hasSpeech = Boolean(content?.modelTurn || content?.outputTranscription);
        const ended = Boolean(content?.interrupted || content?.turnComplete || content?.generationComplete);
        const gapMs = nowFn() - lastSpeechAt;
        if (debugIn && (ended || (hasSpeech && gapMs > 250))) {
          logFn(options.room, 'wire_in', {
            ...(content?.interrupted ? { interrupted: true } : {}),
            ...(content?.turnComplete ? { turn_complete: true } : {}),
            ...(content?.generationComplete ? { generation_complete: true } : {}),
            ...(hasSpeech ? { speech_after_ms: Number.isFinite(gapMs) ? Math.round(gapMs) : null } : {}),
            verdict,
            stopping: stoppingSince !== null,
          });
        }
        if (hasSpeech && stoppingSince !== null && gapMs > NEW_LINE_GAP_MS && nowFn() - deliveredAt >= ALREADY_COMING_MS) {
          // The stopped line dried up without an end marker: this is the answer.
          stoppingSince = null;
          verdict = 'ask';
        }
        if (hasSpeech && nowFn() - deliveredAt < ALREADY_COMING_MS && verdict !== 'play') stoppingSince ??= nowFn();
        if (hasSpeech) {
          turnOpen = true;
          lastSpeechAt = nowFn();
        }
        if (ended) turnOpen = false;
        // Keep everything but the audio and text (end-of-turn markers, the shopper's transcript).
        const silent = () => ({ ...(sc as object), modelTurn: undefined, outputTranscription: undefined });
        if (stopping()) {
          if (ended) {
            stoppingSince = null;
            deliveredAt = Number.NEGATIVE_INFINITY;
            verdict = 'ask';
          }
          return play(this, hasSpeech ? silent() : sc);
        }
        if (hasSpeech && verdict === 'ask') {
          if (!toolCalledSinceSpeech && options.shouldDropTurn?.(previousText)) {
            verdict = 'drop';
          } else if (options.judgeSpeech) {
            verdict = 'hold';
            heldSince = nowFn();
            deliver = (piece) => play(this, piece);
            holdTimer = setInterval(() => {
              try {
                judgeHeld(false);
              } catch {
                endHold('play');
              }
            }, SPEECH_HOLD_TICK_MS);
            (holdTimer as { unref?: () => void }).unref?.();
          } else {
            verdict = 'play';
            previousText = '';
            toolCalledSinceSpeech = false;
          }
        }
        if (verdict === 'hold') {
          if (hasSpeech) held.push({ modelTurn: content?.modelTurn, outputTranscription: content?.outputTranscription });
          heldText += content?.outputTranscription?.text ?? '';
          // The shopper spoke over words she has not said yet: they are simply never said.
          if (content?.interrupted) endHold('drop');
          else judgeHeld(Boolean(content?.turnComplete || content?.generationComplete));
          toPlay = silent();
        } else if (verdict === 'drop' && hasSpeech) {
          toPlay = silent();
        }
      } catch {
        // The guard must never break the call.
        if (verdict === 'hold') endHold('play');
      }
      return play(this, toPlay);
    };
    patched.push('handleServerContent');
  }

  const stopCurrentLine = () => {
    if (verdict === 'hold') endHold('drop');
    if (turnOpen && nowFn() - lastSpeechAt < NEW_LINE_GAP_MS) stoppingSince = nowFn();
    else {
      stoppingSince = null;
      verdict = 'ask';
    }
  };
  (target as unknown as { [CONTROL_SYMBOL]?: SpeechControl })[CONTROL_SYMBOL] = {
    isMuted: () => stopping() || (verdict === 'drop' && turnOpen),
    isHolding: () => verdict === 'hold',
    isSilentSinceToolCall: () => !heardSinceToolCall,
    askNow(instructions) {
      stopCurrentLine();
      ownInterruptUntil = nowFn() + OWN_INTERRUPT_MS;
      target.sendClientEvent?.({
        type: 'content',
        value: { turns: [{ role: 'user', parts: [{ text: `<instructions>\n${instructions}\n</instructions>` }] }], turnComplete: true },
      });
    },
    reserveResult(callId) {
      deliveredEarly.add(callId);
    },
    deliverResult({ callId, name, output, heard = false, ask = true }) {
      deliveredEarly.add(callId);
      sentOutputs.set(output.trim(), nowFn());
      // What follows answers the result: it is a new line, not talk from before it.
      toolCalledSinceSpeech = false;
      // Silent plus an instruction: with INTERRUPT she went on from the middle of a sentence that
      // nobody had heard ("...real store racks for pieces in budget").
      target.sendClientEvent?.({
        type: 'tool_response',
        value: {
          functionResponses: [
            { id: callId, name, response: { output }, willContinue: false, scheduling: FunctionResponseScheduling.SILENT },
          ],
        },
      });
      if (!ask) return;
      const before = heard
        ? 'Start a new sentence and do not say again what you just said.'
        : "Nothing you said since the shopper's last words was heard, so start a new sentence.";
      this.askNow(
        `The ${name} result just arrived. ${before} Do what the result says and tell the shopper the outcome now. If it needs another tool call, make it.`,
      );
      deliveredAt = nowFn();
    },
  };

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
