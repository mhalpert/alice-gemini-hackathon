// Follow-ups for Gemini 4 Live, which does not reliably come back to things on its own:
//  - a tool that was held while the shopper still owed an answer: once they answer, make sure the
//    call is really made (otherwise she believes it is running and says "still loading");
//  - the rack line and question, when her outfit read ended without them.
import { calllog } from '../calllog.ts';

type Timer = unknown;
interface Common {
  room: string;
  generateReply: (opts: { instructions: string }) => unknown;
  /** Not a good moment (a line is being held back, a tool is running): wait another round. */
  isBusy?: () => boolean;
  log?: typeof calllog;
  setTimeoutFn?: (fn: () => void, ms: number) => Timer;
  clearTimeoutFn?: (t: Timer) => void;
}

function timers(o: Common) {
  return {
    set: o.setTimeoutFn ?? ((fn: () => void, ms: number) => setTimeout(fn, ms)),
    clear: o.clearTimeoutFn ?? ((t: Timer) => clearTimeout(t as ReturnType<typeof setTimeout>)),
  };
}

/** How long after the shopper's answer (with Alice quiet) before the held call is asked for. */
export const HELD_FOLLOWUP_MS = 1_200;

export function createHeldFollowUp(o: Common) {
  const log = o.log ?? calllog;
  const { set, clear } = timers(o);
  let held: string | null = null;
  let answer: string | null = null;
  let speaking = false;
  let timer: Timer | null = null;

  const stop = () => {
    if (timer !== null) clear(timer);
    timer = null;
  };
  const arm = () => {
    stop();
    if (!held || !answer || speaking) return;
    timer = set(() => {
      timer = null;
      if (!held || !answer || speaking) return;
      if (o.isBusy?.()) return arm();
      const name = held;
      const said = answer;
      held = null;
      answer = null;
      log(o.room, 'held_followup', { tool: name, shopper: said });
      o.generateReply({
        instructions:
          `${name} has NOT run: it was held until the shopper answered, so nothing is loading. They just said: "${said}". ` +
          `If that answers you, call ${name} now with what they told you. Do not say it is loading and do not repeat a line you already said.`,
      });
    }, HELD_FOLLOWUP_MS);
  };

  return {
    onHeld(name: string) {
      held = name;
      answer = null;
      stop();
    },
    /** Any tool that really starts shows she has acted on the answer. */
    onToolStart(name: string) {
      if (name === 'set_department' || name === 'remember') return;
      held = null;
      answer = null;
      stop();
    },
    onShopperTurn(text: string) {
      if (!held || !text.trim()) return;
      answer = text.trim();
      arm();
    },
    onAgentSpeaking(isSpeaking: boolean) {
      speaking = isSpeaking;
      if (speaking) stop();
      else arm();
    },
    dispose() {
      held = null;
      stop();
    },
  };
}

/** Quiet time after her outfit read before the app asks for the rack line. */
export const RACK_FOLLOWUP_MS = 900;

export function createRackFollowUp(o: Common & { isRackLine: (text: string) => boolean }) {
  const log = o.log ?? calllog;
  const { set, clear } = timers(o);
  let waiting = false; // rack is on screen and she has not said the rack line
  let spoken = '';
  let speaking = false;
  let timer: Timer | null = null;
  const stop = () => {
    if (timer !== null) clear(timer);
    timer = null;
  };
  const arm = () => {
    stop();
    if (!waiting || speaking) return;
    timer = set(() => {
      timer = null;
      if (!waiting || speaking) return;
      if (o.isBusy?.()) return arm();
      waiting = false;
      log(o.room, 'rack_followup', {});
      o.generateReply({
        instructions:
          'The rack is on screen. Say ONE short line that you pulled a few things off the racks that go with what they have on, then ask: dressing for an occasion, or looking for one specific item? Nothing else: do not greet them again and do not repeat your comment on their outfit.',
      });
    }, RACK_FOLLOWUP_MS);
  };
  return {
    onRackStart() {
      waiting = false;
      spoken = '';
      stop();
    },
    onRackReady() {
      waiting = !o.isRackLine(spoken);
      arm();
    },
    onSpeechText(piece: string) {
      spoken += piece;
      if (waiting && o.isRackLine(spoken)) {
        waiting = false;
        stop();
      }
    },
    onAgentSpeaking(isSpeaking: boolean) {
      speaking = isSpeaking;
      if (speaking) stop();
      else arm();
    },
    onShopperActivity() {
      waiting = false;
      stop();
    },
    dispose: stop,
  };
}

/** How long the app waits for her budget question before asking for it again. */
export const BUDGET_ASK_RETRY_MS = 4_500;
const BUDGET_ASK_MAX = 2;
const BUDGET_QUESTION_RE = /\b(?:budget|spend(?:ing)?|price range|how much)\b[^.!?]*\?/i;

/**
 * Gemini 4 calls build_outfits with a made-up budget and says "I'm searching the racks" before the
 * budget gate can answer. While the gate is closed only her budget question may be heard.
 */
export function createBudgetAsk(o: Common) {
  const log = o.log ?? calllog;
  const { set, clear } = timers(o);
  let status: 'off' | 'checking' | 'asking' = 'off';
  let asks = 0;
  let timer: Timer | null = null;
  const off = () => {
    status = 'off';
    if (timer !== null) clear(timer);
    timer = null;
  };
  const ask = () => {
    if (asks >= BUDGET_ASK_MAX) return off();
    asks += 1;
    log(o.room, 'budget_ask', { count: asks });
    o.generateReply({
      instructions:
        'No search has started, because the shopper has not given a budget. Ask for it now in ONE short line that ends with the word budget and a question mark, such as "Love it. What\'s your budget?" Say nothing about searching, pulling or building, and do not call a tool.',
    });
    timer = set(ask, BUDGET_ASK_RETRY_MS);
  };
  return {
    onGate(next: 'checking' | 'ok' | 'missing') {
      if (next === 'ok') return off();
      if (status === 'asking') return;
      if (next === 'checking') {
        status = 'checking';
        return;
      }
      status = 'asking';
      asks = 0;
      // Let the held tool call return first.
      timer = set(ask, 50);
    },
    /** null when the gate has no say over this turn. */
    judge(text: string, info: { complete: boolean; waitedMs: number }): 'play' | 'drop' | 'wait' | null {
      if (status === 'off') return null;
      if (BUDGET_QUESTION_RE.test(text)) {
        off();
        return 'play';
      }
      if (status === 'checking') return info.complete ? 'drop' : 'wait';
      return info.complete || info.waitedMs >= 3_000 ? 'drop' : 'wait';
    },
    onShopperTurn: off,
    dispose: off,
  };
}

/** A swapped piece is only on screen until add_to_bag runs again. */
export const REBAG_FOLLOWUP_MS = 2_500;

export function createRebagFollowUp(o: Common) {
  const log = o.log ?? calllog;
  const { set, clear } = timers(o);
  let waiting = false;
  let baggedSinceSwap = false;
  let speaking = false;
  let timer: Timer | null = null;
  const stop = () => {
    if (timer !== null) clear(timer);
    timer = null;
  };
  const arm = () => {
    stop();
    if (!waiting || speaking) return;
    timer = set(() => {
      timer = null;
      if (!waiting || speaking) return;
      if (o.isBusy?.()) return arm();
      waiting = false;
      log(o.room, 'rebag_followup', {});
      o.generateReply({
        instructions:
          'The bag still holds the OLD piece: the swap is only on screen. Call add_to_bag now with the sizes you already know. Say nothing about the bag until it returns.',
      });
    }, REBAG_FOLLOWUP_MS);
  };
  return {
    onToolResult(name: string, text: string) {
      if (name !== 'swap_piece') return;
      waiting = !baggedSinceSwap && /^"?NOT IN THE BAG YET\b/.test(text.trim());
      arm();
    },
    onToolStart(name: string) {
      if (!['add_to_bag', 'build_outfits', 'pick_outfit', 'remove_from_bag', 'swap_piece'].includes(name)) return;
      // She often calls swap_piece and add_to_bag together.
      if (name === 'swap_piece') baggedSinceSwap = false;
      if (name === 'add_to_bag') baggedSinceSwap = true;
      waiting = false;
      stop();
    },
    onAgentSpeaking(isSpeaking: boolean) {
      speaking = isSpeaking;
      if (speaking) stop();
      else arm();
    },
    dispose() {
      waiting = false;
      stop();
    },
  };
}

/** Silence after the shopper's words before Gemini counts as stalled. */
export const STALL_MS = 7_000;

/** Gemini 4 sometimes hears the shopper and then sends nothing at all: ask for the answer again. */
export function createStallRecovery(
  o: Common & { isShopperTalking?: () => boolean },
) {
  const log = o.log ?? calllog;
  const { set, clear } = timers(o);
  let heard: string | null = null;
  let speaking = false;
  let timer: Timer | null = null;
  const stop = () => {
    if (timer !== null) clear(timer);
    timer = null;
  };
  const arm = () => {
    stop();
    if (!heard || speaking) return;
    timer = set(() => {
      timer = null;
      if (!heard || speaking) return;
      if (o.isBusy?.() || o.isShopperTalking?.()) return arm();
      const said = heard;
      heard = null;
      log(o.room, 'stall_recovery', { shopper: said });
      o.generateReply({
        instructions: `The shopper spoke and got no answer. They said: "${said}". Answer that now, calling the tool it needs. Do not mention the delay.`,
      });
    }, STALL_MS);
  };
  return {
    /** Partial or final words; partials of one sentence replace each other. */
    onShopperText(text: string) {
      if (!text.trim() || speaking) return;
      heard = text.trim();
      arm();
    },
    onResponse() {
      heard = null;
      stop();
    },
    onAgentSpeaking(isSpeaking: boolean) {
      speaking = isSpeaking;
      if (speaking) {
        heard = null;
        stop();
      }
    },
    dispose() {
      heard = null;
      stop();
    },
  };
}
