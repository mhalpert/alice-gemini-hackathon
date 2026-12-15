// Gemini Live can drop a call ("This model is currently experiencing high demand"). The plugin then
// reconnects with the old session's handle, which Google has already thrown away ("session not
// found or expired"), so every retry failed and Alice stayed silent for the rest of the call.
// This makes the retry start a fresh session (the plugin replays the conversation into it) and has
// Alice pick up the thread if nobody says anything once the line is back.
import { calllog } from '../calllog.ts';

/** Passed to the Gemini plugin: about half a minute of retries instead of six seconds. */
export const LIVE_CONN_OPTIONS = { maxRetry: 12, retryIntervalMs: 1_500, timeoutMs: 10_000 };

const POLL_MS = 250;
/** Connected for this long without another error counts as back. */
const STABLE_MS = 750;
/** How long she gets to carry on by herself after the line is back. */
const QUIET_MS = 2_500;

interface LiveSessionLike {
  freshSessionNeeded?: boolean;
  activeSession?: unknown;
}

export interface ReconnectGuardOptions {
  room: string;
  getSession: () => unknown;
  /** Conversation state the new session does not know about. */
  resendState: () => void;
  generateReply: (opts: { instructions: string }) => unknown;
  log?: typeof calllog;
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (t: unknown) => void;
}

export function createReconnectGuard(o: ReconnectGuardOptions) {
  const log = o.log ?? calllog;
  const set = o.setTimeoutFn ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clear = o.clearTimeoutFn ?? ((t: unknown) => clearTimeout(t as ReturnType<typeof setTimeout>));
  let timer: unknown = null;
  let connectedMs = 0;
  let down = false;
  let waitingToSpeak = false;
  const later = (fn: () => void, ms: number) => {
    if (timer !== null) clear(timer);
    timer = set(() => {
      timer = null;
      fn();
    }, ms);
  };
  const poll = () => {
    const live = o.getSession() as LiveSessionLike | null | undefined;
    connectedMs = live?.activeSession ? connectedMs + POLL_MS : 0;
    if (connectedMs < STABLE_MS) return later(poll, POLL_MS);
    down = false;
    waitingToSpeak = true;
    log(o.room, 'live_reconnected', {});
    o.resendState();
    later(() => {
      if (!waitingToSpeak) return;
      waitingToSpeak = false;
      log(o.room, 'reconnect_followup', {});
      o.generateReply({
        instructions:
          'The line dropped for a few seconds and is back. Say one short line such as "Sorry, I lost you for a second." Then carry on from where you were: answer what the shopper said last, or ask your last question again in a few words. Do not introduce yourself again.',
      });
    }, QUIET_MS);
  };
  return {
    /** Call from the session's error event, which fires before the plugin waits and retries. */
    onError(recoverable: boolean | undefined) {
      const live = o.getSession() as LiveSessionLike | null | undefined;
      if (recoverable === false || !live || typeof live !== 'object') return;
      live.freshSessionNeeded = true;
      waitingToSpeak = false;
      connectedMs = 0;
      if (!down) log(o.room, 'live_dropped', {});
      down = true;
      later(poll, POLL_MS);
    },
    onAgentSpeaking(isSpeaking: boolean) {
      if (isSpeaking) waitingToSpeak = false;
    },
    dispose() {
      if (timer !== null) clear(timer);
      timer = null;
      waitingToSpeak = false;
    },
  };
}
