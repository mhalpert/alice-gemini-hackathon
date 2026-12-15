import { calllog } from '../calllog.ts';
import { isPreResultAddingLine } from './nudge.ts';

type TimerHandle = unknown;

/** "Adding large and size eleven", "tossing it in the bag" — not "putting the boots on you". */
const BAG_PROMISE_RE = /\badding\b|\bbag(?:ging)?\b/i;

/** "I'll get those pieces bagged up", "let me toss that in your bag", "I'll bag it for you". */
const BAG_FUTURE_RE =
  /\b(?:i['\u2019]?ll|i['\u2019]?m|let me|let['\u2019]?s|gonna|going to)\s+(?:\w+\s+){0,2}?(?:get|getting|add|put|putting|toss|tossing|throw|throwing|drop|dropping|pop|popping|load|loading)\b[^.?!]*\bbag(?:ged|ging)?\b|\b(?:i['\u2019]?ll|let me|gonna|going to)\s+(?:\w+\s+){0,2}?bag\s+(?:it|that|this|those|these|them|the|your)\b/i;
/** She is asking for sizes or offering, not promising. */
const BAG_NOT_YET_RE =
  /\?|\b(?:need|want me|what(?:'s| are| is)|tell me|give me|hit me|drop (?:me )?your|once you|as soon as|so i can|if you)\b/i;

/** True when Alice says she is putting something in the bag now (so a tool call must follow). */
export function isBagPromise(text: string): boolean {
  const clean = text.trim().replace(/\s+/g, ' ');
  if (isPreResultAddingLine(clean) && BAG_PROMISE_RE.test(clean)) return true;
  return clean.length <= 240 && BAG_FUTURE_RE.test(clean) && !BAG_NOT_YET_RE.test(clean) && !/\$\d/.test(clean);
}

export interface BagClaimGuardOptions {
  room: string;
  generateReply: (opts: { instructions: string }) => unknown;
  /** Sizes the shopper has given so far, e.g. "top:large, shoes:11". */
  getKnownSizes?: () => string;
  log?: typeof calllog;
  /** How long to wait for the add_to_bag call after Alice says she is adding. */
  delayMs?: number;
  /** An add_to_bag call this recently before the line counts as backing it. */
  lookbackMs?: number;
  /** Most times the guard may step in during one call. */
  maxFires?: number;
  now?: () => number;
  setTimeoutFn?: (fn: () => void, ms: number) => TimerHandle;
  clearTimeoutFn?: (handle: TimerHandle) => void;
}

export interface BagClaimGuard {
  onToolStart(name: string): void;
  onAssistantMessage(text: string): void;
  onUserStateChanged(state: string): void;
  dispose(): void;
}

/**
 * Catches the case where the model says "Adding large and size eleven" but never
 * actually calls add_to_bag: when no call follows the line, tells it to make the call.
 */
export function createBagClaimGuard(options: BagClaimGuardOptions): BagClaimGuard {
  const logFn = options.log ?? calllog;
  const nowFn = options.now ?? (() => Date.now());
  const delayMs = options.delayMs ?? 1500;
  const lookbackMs = options.lookbackMs ?? 10_000;
  const maxFires = options.maxFires ?? 3;
  const setTimeoutFn = options.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimeoutFn =
    options.clearTimeoutFn ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  let lastBagCallAt = Number.NEGATIVE_INFINITY;
  let timer: TimerHandle | null = null;
  let pendingLine: string | null = null;
  let fires = 0;
  let disposed = false;

  function cancel(): void {
    if (timer !== null) {
      clearTimeoutFn(timer);
      timer = null;
    }
    pendingLine = null;
  }

  return {
    onToolStart(name: string): void {
      if (name !== 'add_to_bag') return;
      lastBagCallAt = nowFn();
      cancel();
    },

    onAssistantMessage(text: string): void {
      if (disposed || fires >= maxFires) return;
      if (!isBagPromise(text)) return;
      if (nowFn() - lastBagCallAt < lookbackMs) return;
      cancel();
      pendingLine = text;
      timer = setTimeoutFn(() => {
        timer = null;
        const line = pendingLine;
        pendingLine = null;
        if (disposed || !line) return;
        fires += 1;
        const sizes = options.getKnownSizes?.().trim();
        logFn(options.room, 'bag_claim_guard', { line, sizes: sizes || undefined, count: fires });
        options.generateReply({
          instructions:
            `You just said "${line}" but add_to_bag was never called, so nothing is in the bag. ` +
            `Call add_to_bag right now${sizes ? ` with these sizes: ${sizes}` : ' with every size the shopper has given'}. ` +
            'Do not speak before the call; say nothing until its result arrives.',
        });
      }, delayMs);
      (timer as { unref?: () => void } | null)?.unref?.();
    },

    onUserStateChanged(state: string): void {
      // The shopper is talking again: their new words decide what happens next.
      if (state === 'speaking') cancel();
    },

    dispose(): void {
      disposed = true;
      cancel();
    },
  };
}
