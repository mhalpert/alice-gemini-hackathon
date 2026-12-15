// Gemini 4 Live starts talking while its own tool call is still running and fills the gap with
// guesses: a made-up price, looks that do not exist, a question the result is about to ask. Then
// the real result arrives and she says it all again. This keeps her quiet for the short time a fast
// tool needs, so she speaks once, from the result; a slow tool still gets her "on it" line.

/** How long her words may wait for each tool. Tools not listed are never waited for. */
export const PRETALK_HOLD_MS: Record<string, number> = {
  build_outfits: 2_500,
  search_products: 1_500,
  add_to_bag: 500,
  swap_piece: 500,
  show_on_me: 500,
};

/** "I'm pulling looks together" after the looks are already on screen. */
const STALE_WORK_RE =
  /\b(?:pulling|scouring|scoured|searched|scanning|searching|hunting|digging|filtering|putting|building|lining)\b[^.!?]*\b(?:looks?|pieces?|options?|outfits?|racks?|layers?|something|together)\b/i;
const PRESENTING_RE = /\blooks? (?:one|two|three|1|2|3)\b|\bwhich (?:one|look)\b|\bfavou?rite\b/i;
const STALE_MIN_CHARS = 28;
const STALE_WINDOW_MS = 25_000;

const isHeldText = (text: string) => /^"?(?:Held|Not run yet):/.test(text.trim());

export function createPreTalk(now: () => number = Date.now) {
  const running = new Map<string, { name: string; startedAt: number }>();
  let looksReadyAt: number | null = null;
  return {
    onToolStart(name: string, callId: string) {
      running.set(callId, { name, startedAt: now() });
      if (name === 'build_outfits') looksReadyAt = null;
    },
    /** Returns true when the result should go to Gemini at once if nothing has been heard yet. */
    onToolResult(name: string, callId: string, text: string): boolean {
      running.delete(callId);
      if (!(name in PRETALK_HOLD_MS) || isHeldText(text)) return false;
      if (name === 'build_outfits' && /on screen/i.test(text)) looksReadyAt = now();
      return true;
    },
    onToolEnd(callId: string) {
      running.delete(callId);
    },
    onAliceLine(text: string) {
      if (PRESENTING_RE.test(text)) looksReadyAt = null;
    },
    onShopperSpoke() {
      looksReadyAt = null;
    },
    /** null when this has no say. 'stale' means: muted, and she must be asked to present the looks. */
    judge(text: string, info: { complete: boolean; afterTool: boolean }): 'wait' | 'stale' | null {
      if (info.afterTool) {
        for (const { name, startedAt } of running.values()) {
          if (now() - startedAt < (PRETALK_HOLD_MS[name] ?? 0)) return 'wait';
        }
        return null;
      }
      if (looksReadyAt === null || now() - looksReadyAt > STALE_WINDOW_MS) return null;
      if (PRESENTING_RE.test(text)) return null;
      if (STALE_WORK_RE.test(text)) return 'stale';
      return !info.complete && text.trim().length < STALE_MIN_CHARS ? 'wait' : null;
    },
  };
}
