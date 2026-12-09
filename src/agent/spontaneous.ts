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
  /** The shopper is talking (partial or final transcript, or the room's speaking signal). */
  onShopperActivity(): void;
  /** Alice is starting a turn (her state left "listening"). */
  onTurnStart(): TurnDecision;
}

export function createSpontaneousTurnGuard(): SpontaneousTurnGuard {
  let unansweredPrompt = false;
  let shopperSpokeSinceTurnStart = false;
  let firstTurn = true;

  return {
    onPromptSent() {
      unansweredPrompt = true;
    },
    onShopperActivity() {
      shopperSpokeSinceTurnStart = true;
    },
    onTurnStart() {
      const prompted = firstTurn || unansweredPrompt || shopperSpokeSinceTurnStart;
      firstTurn = false;
      unansweredPrompt = false;
      shopperSpokeSinceTurnStart = false;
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
