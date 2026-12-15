// Trial guard for Gemini 4 Live: it sometimes starts a new turn on its own about a second after
// finishing one, with nothing new from the shopper or the app, and most often repeats its last
// line word for word. This decides, at the start of each Alice turn, whether anything prompted it.
//
// A turn is prompted when, since Alice's previous turn started:
//   - the shopper spoke (any transcript, even partial, or the room heard them speaking), or
//   - the app sent Gemini something that asks for a reply (a tool result that is not SILENT, a
//     working note, an instruction with turnComplete, or typed text) that no turn has answered yet.
// Anything else is a self-started turn and is cut off.

export type TurnDecision = 'allow' | 'block';

export interface SpontaneousTurnGuard {
  /** The app sent Gemini something that asks for a reply. */
  onPromptSent(): void;
  /**
   * Returns false when the transcript belongs to the sentence she is already answering.
   * The shopper is talking (partial or final transcript, or the room's speaking signal). Pass the
   * utterance id for transcripts: the final transcript of the sentence Alice is already answering
   * arrives after her turn starts and must not count as new speech.
   */
  onShopperActivity(utteranceId?: string): boolean;
  /** Alice is starting a turn (her state left "listening"). */
  onTurnStart(): TurnDecision;
  /** Whether anything has prompted the next turn, without using the prompt up. */
  isPrompted(): boolean;
}

export function createSpontaneousTurnGuard(): SpontaneousTurnGuard {
  let unansweredPrompt = false;
  let shopperSpokeSinceTurnStart = false;
  let firstTurn = true;
  let latestUtterance: string | undefined;
  let answeredUtterance: string | undefined;

  return {
    onPromptSent() {
      unansweredPrompt = true;
    },
    onShopperActivity(utteranceId?: string) {
      if (utteranceId) {
        if (utteranceId === answeredUtterance) return false;
        latestUtterance = utteranceId;
      }
      shopperSpokeSinceTurnStart = true;
      return true;
    },
    isPrompted() {
      return firstTurn || unansweredPrompt || shopperSpokeSinceTurnStart;
    },
    onTurnStart() {
      const prompted = firstTurn || unansweredPrompt || shopperSpokeSinceTurnStart;
      firstTurn = false;
      unansweredPrompt = false;
      shopperSpokeSinceTurnStart = false;
      answeredUtterance = latestUtterance;
      return prompted ? 'allow' : 'block';
    },
  };
}

/** True when an outbound Gemini event (as summarised by summarizeWireEvent) asks for a reply. */
export function isPromptingWireEvent(summary: Record<string, unknown>): boolean {
  if (summary.type === 'content') return summary.turn_complete === true;
  if (summary.type === 'realtime_input') return typeof summary.text === 'string' && summary.text.length > 0;
  if (summary.type === 'tool_response') {
    const responses = Array.isArray(summary.responses) ? (summary.responses as Array<Record<string, unknown>>) : [];
    return responses.some((r) => r.scheduling !== 'SILENT' && r.empty !== true);
  }
  return false;
}

function normalizeSpeech(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

/** Enough of a turn to tell a replay from a new line that merely shares a short phrase. */
export const REPLAY_MIN_CHARS = 24;
/** A turn something asked for may well name the same product again, so it needs a longer match. */
export const REPLAY_MIN_CHARS_PROMPTED = 45;
const REPLAY_WINDOW_MS = 60_000;

/** Tells whether a turn's words so far are a replay of something Alice said in the last minute. */
export function createReplayDetector(now: () => number = Date.now) {
  let lines: Array<{ at: number; text: string }> = [];
  const match = (liveText: string): 'none' | 'same' | 'new' => {
    const live = normalizeSpeech(liveText);
    if (!live) return 'none';
    const recent = lines.filter((l) => now() - l.at <= REPLAY_WINDOW_MS).map((l) => l.text).join(' ');
    return recent.includes(live) ? 'same' : 'new';
  };
  return {
    onFinishedLine(text: string): void {
      const norm = normalizeSpeech(text);
      if (norm) lines.push({ at: now(), text: norm });
      lines = lines.filter((l) => now() - l.at <= REPLAY_WINDOW_MS);
    },
    isReplay(liveText: string, minChars = REPLAY_MIN_CHARS): boolean {
      return match(liveText) === 'same' && normalizeSpeech(liveText).length >= minChars;
    },
    /** 'none' before any words, 'same' while every word so far was said in the last minute, else 'new'. */
    match,
  };
}

/** Silent stretch before the first words arrive that a turn may be held for. */
const HOLD_WITHOUT_WORDS_MS = 600;
const HOLD_SAME_WORDS_MS = 3_500;

/** Whether a turn's first words may be played, so a replay is dropped instead of cut mid-word. */
export function judgeForReplay(
  text: string,
  info: { complete: boolean; waitedMs: number },
  opts: { prompted: boolean; detector: ReturnType<typeof createReplayDetector> },
): 'play' | 'drop' | 'wait' {
  const match = opts.detector.match(text);
  if (match === 'new') return 'play';
  if (match === 'none') return info.complete || info.waitedMs >= HOLD_WITHOUT_WORDS_MS ? 'play' : 'wait';
  if (opts.detector.isReplay(text, opts.prompted ? REPLAY_MIN_CHARS_PROMPTED : REPLAY_MIN_CHARS)) return 'drop';
  // A short line said again word for word: fine if something asked for it ("Want to see it on you?").
  if (info.complete) return opts.prompted ? 'play' : 'drop';
  return info.waitedMs >= HOLD_SAME_WORDS_MS ? 'play' : 'wait';
}
