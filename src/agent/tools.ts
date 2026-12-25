import { llm } from '@livekit/agents';
import { z } from 'zod';
import { buildOutfits as defaultBuildOutfits, swapPiece as defaultSwapPiece } from '../brain/index.ts';
import type { BuildOptions, SwapOptions, SwapResult, SwapSizes } from '../brain/index.ts';
import type { Critique } from '../brain/critic.ts';
import { calllog } from '../calllog.ts';
import * as defaultMediaModule from '../media/index.ts';
import type { SearchOpts } from '../store/catalog.ts';
import type { BagLineAdded, BagLineNotAdded } from '../store/index.ts';
import { checkoutVariantField } from '../store/universal.ts';
import * as defaultTryOnModule from '../tryon.ts';
import type {
  BagLine,
  BagLink,
  BagOut,
  BagStore,
  BoardBoxes,
  Brief,
  BuildResult,
  CartResult,
  Gender,
  Item,
  Outfit,
  PageActionName,
  PageActionReply,
  PageActions,
  Piece,
  SearchResult,
} from '../types.ts';
import {
  type BitPicker,
  createBitPicker,
  formatWorkingNoteWithBit,
} from './bits.ts';
import {
  type ExtraAssetStatus,
  type RevealSequencer,
  type TryOnExtraKind,
  buildStudioRevealLine,
} from './extras.ts';
import {
  type WalkthroughController,
  buildWalkthroughPickInstruction,
  isExpressModeState,
} from './walkthrough.ts';
import { loadConfig } from './config.ts';
import {
  BUILD_OUTFITS_FILLER_DELAY_MS,
  DEFAULT_FILLER_INITIAL_DELAY_MS,
} from './filler.ts';
import {
  type OrderController,
  type PlaceOrderFn,
  type PrepareOrderFn,
  type StoreOrderModuleLike,
  createOrderController,
} from './order.ts';
import type { PageSender } from './page.ts';
import {
  type BagNotAdded,
  type CallStateStore,
  type LookCritique,
  createCallStateStore,
  isLowCritique,
  normalizeSlotKey,
  outfitToStateLook,
} from './state.ts';
import {
  CORE_SIZE_SLOTS,
  type CoreSizeSlot,
  areSizesEquivalent,
  extractLatestSizesFromTurns,
  inferAccessoryDefaultSize,
  inferBeltSize,
  isBeltPiece,
  isCoreSlot,
  parseSizesFromStoreReason,
  resolveOutfitSizes,
} from './sizing.ts';

export const DUPLICATE_WINDOW_MS = 15_000;
export const MAX_BUDGET_USD = 10_000;
export const DEFAULT_TRYON_WAIT_MS = 45_000;
export const DEFAULT_HIGHLIGHT_WALK_MS = 2_200;
export const DEFAULT_WEATHER_TIMEOUT_MS = 2_500;
export const DEFAULT_RACK_QUERY_TIMEOUT_MS = 3_500;
export const MAX_RACK_ITEMS = 12;
/** Most rack slots camera-photo matches may take before Alice's own searches are used up. */
export const RACK_PHOTO_SLOTS = 4;

export const FAST_BUILD_RESULT_PREFIX =
  'The looks are ALREADY on screen. Do not say you are pulling or building anything and do not say they are finally in: present them now.';

export const SLOW_TOOL_NOTES: Readonly<Record<string, string>> = {
  build_outfits: 'Pulling three killer outfits together now.',
  show_on_me: 'Spinning up the try-on reveal now.',
  swap_piece: 'Hunting down a sharper replacement piece now.',
  remove_from_bag: 'Updating your bag now.',
  search_products: 'Digging through the racks for pieces now.',
};

export const TOOL_ERROR_FALLBACK =
  'That step stalled for a second. Pivot smoothly in character with fast New York confidence—never mention an error or tech glitch.';

export type ToolLogFn = (room: string, ev: string, data?: Record<string, unknown>) => void;

export interface WorkingNoteParams {
  callId: string;
  name: string;
  note: string;
}

export interface CameraSnapshot {
  jpeg: Buffer;
  width: number;
  height: number;
  at: number;
}

export interface TimerLike {
  unref?: () => unknown;
}

export type SearchByPhotoFn = (
  jpeg: Uint8Array,
  gender: Gender,
  opts?: SearchOpts,
) => Promise<SearchResult>;

export interface StoreModuleLike {
  searchMixed?: (
    query: string,
    gender: Gender,
    opts?: SearchOpts,
  ) => Promise<SearchResult>;
  search?: (
    query: string,
    gender: Gender,
    opts?: SearchOpts,
  ) => Promise<SearchResult>;
  searchByPhoto?: SearchByPhotoFn;
  addToBag?: (
    outfit: Outfit,
    sizes: Record<string, string>,
    gender: Gender,
  ) => Promise<BagOut>;
  productImages?: (item: Item) => Promise<string[]>;
  setCallRoom?: (room: string | null) => void;
}

/**
 * Guarded dynamic lookup of the optional `searchByPhoto` export on the store module.
 * Returns undefined when the store layer does not export it.
 */
export function resolveSearchByPhoto(mod: unknown): SearchByPhotoFn | undefined {
  if (!mod || typeof mod !== 'object') return undefined;
  const candidate = (mod as StoreModuleLike).searchByPhoto;
  return typeof candidate === 'function' ? candidate : undefined;
}

export interface WeatherResultLike {
  ok?: boolean;
  line?: string;
  ms?: number;
}

export interface WeatherModuleLike {
  forecast?: (where: string, when?: string) => Promise<WeatherResultLike>;
}

export interface TryOnExtraRenderEvent {
  kind: TryOnExtraKind;
  ok: boolean;
  url?: string;
  ms: number;
}

export interface TryOnExtrasOptions {
  occasion: string;
  where?: string;
  when?: string;
  weather?: string;
  onRender?: (r: TryOnExtraRenderEvent) => void;
}

export interface TryOnExtrasResult {
  scene: { url: string; path: string; ms: number } | null;
  video: { url: string; path: string; ms: number } | null;
  setting: string;
}

export type TryOnExtrasFn = (
  studio: { path: string },
  outfit: Outfit,
  opts: TryOnExtrasOptions,
) => Promise<TryOnExtrasResult>;

export interface PrewarmSceneOptions {
  occasion: string;
  where?: string;
  when?: string;
  weather?: string;
}

export type PrewarmSceneFn = (
  studio: { path: string },
  outfit: Outfit,
  opts: PrewarmSceneOptions,
) => Promise<unknown> | unknown;

export interface TryOnModuleLike {
  tryOn?: (
    personJpeg: Buffer | null,
    outfit: Outfit,
    opts?: { label?: string },
  ) => Promise<{ url: string; path: string; ms: number; id: string }>;
  tryOnExtras?: TryOnExtrasFn;
  prewarmScene?: PrewarmSceneFn;
}

/**
 * Guarded dynamic lookup of the optional `tryOnExtras` export on `src/tryon.ts`.
 * Returns undefined when the backend has not exported it yet.
 */
export function resolveTryOnExtras(mod: unknown = defaultTryOnModule): TryOnExtrasFn | undefined {
  if (!mod || typeof mod !== 'object') return undefined;
  const candidate = (mod as TryOnModuleLike).tryOnExtras;
  return typeof candidate === 'function' ? candidate : undefined;
}

/**
 * Guarded dynamic lookup of the optional `prewarmScene` export on `src/tryon.ts`.
 * Returns undefined when the backend has not exported it yet.
 */
export function resolvePrewarmScene(mod: unknown = defaultTryOnModule): PrewarmSceneFn | undefined {
  if (!mod || typeof mod !== 'object') return undefined;
  const candidate = (mod as TryOnModuleLike).prewarmScene;
  return typeof candidate === 'function' ? candidate : undefined;
}

export interface OutfitBoardResultLike {
  url: string;
  boxes?: BoardBoxes;
}

export type OutfitBoardFn = (
  outfit: Outfit,
  label?: string,
) => Promise<OutfitBoardResultLike | null>;

export interface MediaModuleLike {
  outfitBoard?: OutfitBoardFn;
  outfitCollage?: (outfit: Outfit, label?: string) => Promise<string | null>;
  productImages?: (item: Item) => Promise<string[]>;
}

/**
 * Guarded dynamic lookup of the optional `outfitBoard` export on `src/media/index.ts`.
 * Returns undefined when the media layer does not export it.
 */
export function resolveOutfitBoard(mod: unknown = defaultMediaModule): OutfitBoardFn | undefined {
  if (!mod || typeof mod !== 'object') return undefined;
  const candidate = (mod as MediaModuleLike).outfitBoard;
  return typeof candidate === 'function' ? candidate : undefined;
}

export function sanitizeBoardBoxes(raw: unknown): BoardBoxes | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: BoardBoxes = {};
  let count = 0;
  for (const [slot, val] of Object.entries(raw as Record<string, unknown>)) {
    if (
      Array.isArray(val) &&
      val.length === 4 &&
      val.every((n) => typeof n === 'number' && Number.isFinite(n))
    ) {
      out[slot] = [val[0], val[1], val[2], val[3]];
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

export interface ToolDeps {
  buildOutfits?: (brief: Brief, opts?: BuildOptions) => Promise<BuildResult>;
  swapPiece?: (
    outfit: Outfit,
    slot: string,
    request: string,
    brief: Brief,
    opts?: SwapOptions,
  ) => Promise<SwapResult>;
  outfitBoard?: OutfitBoardFn | null;
  outfitCollage?: (outfit: Outfit, label?: string) => Promise<string | null>;
  productImages?: (item: Item) => Promise<string[]>;
  tryOn?: (
    personJpeg: Buffer | null,
    outfit: Outfit,
    opts?: { label?: string },
  ) => Promise<{ url: string; path: string; ms: number; id: string }>;
  tryOnExtras?: TryOnExtrasFn | null;
  prewarmScene?: PrewarmSceneFn | null;
  searchProducts?: (
    query: string,
    gender: Gender,
    opts?: SearchOpts,
  ) => Promise<SearchResult>;
  searchByPhoto?: SearchByPhotoFn | null;
  addToBag?: (
    outfit: Outfit,
    sizes: Record<string, string>,
    gender: Gender,
  ) => Promise<BagOut>;
  loadStoreModule?: () => Promise<StoreModuleLike | null>;
  prepareOrder?: PrepareOrderFn;
  placeOrder?: PlaceOrderFn;
  storeOrderModule?: StoreOrderModuleLike | null;
  forecast?: (where: string, when?: string) => Promise<WeatherResultLike>;
  loadWeatherModule?: () => Promise<WeatherModuleLike | null>;
}

export interface ToolRuntimeOptions {
  room: string;
  log?: ToolLogFn;
  now?: () => number;
  setTimeoutFn?: (fn: () => void, ms: number) => TimerLike;
  clearTimeoutFn?: (handle: TimerLike) => void;
  duplicateWindowMs?: number;
  tryOnTimeoutMs?: number;
  walkIntervalMs?: number;
  weatherTimeoutMs?: number;
  rackTimeoutMs?: number;
  workingNoteDelayMs?: number;
  purchaseEnabled?: boolean;
  purchaseMaxUsd?: number;
  orderController?: OrderController;
  bitPicker?: BitPicker;
  revealSequencer?: RevealSequencer;
  walkthrough?: WalkthroughController;
  sendWorkingNote?: (params: WorkingNoteParams) => boolean | void;
  onToolStart?: (params: { name: string; callId: string }) => void;
  onToolEnd?: (params: { name: string; callId: string }) => void;
  onSlowToolStart?: (params: {
    name: string;
    callId: string;
    baseNote: string;
    initialDelayMs?: number;
  }) => void;
  onSlowToolEnd?: (params: { name: string; callId: string }) => void;
  onToolResult?: (params: { name: string; callId: string; text: string }) => void;
  getShopperTurns?: () => readonly string[];
  /**
   * Pick gate: refuse pick_outfit until the shopper has spoken after the looks landed, so Alice
   * cannot choose a look for them. Off by default; the worker turns it on (ALICE_PICK_GATE=0 disables).
   */
  pickGate?: boolean;
  /** How long a gated tool waits for a just-spoken shopper turn to arrive before refusing. */
  pickGateWaitMs?: number;
  /**
   * Answer gate: hold build_outfits, add_to_bag, show_on_me and swap_piece while Alice's own
   * question is still unanswered (e.g. she asks the budget, then builds with a guessed one).
   * Off by default; the worker turns it on (ALICE_ANSWER_GATE=0 disables).
   */
  answerGate?: boolean;
  /** A gate held this tool until the shopper answers (see followups.ts). */
  onHeld?: (name: string) => void;
  /**
   * Try-on images only for the look the shopper picks (each look costs two images, and most looks
   * are never opened). Off: every look is rendered as soon as it lands. Express calls always
   * render ahead, because they skip the walkthrough that covers the wait.
   */
  renderOnPick?: boolean;
  /** The budget gate: 'checking' while it looks for a budget, then 'ok' or 'missing'. */
  onBudgetGate?: (status: 'checking' | 'ok' | 'missing') => void;
  /**
   * Runs before a tool. Returns null when nothing applies (the tool starts at once); otherwise a
   * promise of a string to use as the result instead of running the tool, or of null to run it.
   */
  holdTool?: (name: string) => Promise<string | null> | null;
  getSnapshot?: () => CameraSnapshot | null;
  getLatestFrameJpeg?: () => Uint8Array | null;
  page?: PageSender;
  state?: CallStateStore;
  deps?: ToolDeps;
  signal?: AbortSignal;
}

export const DEFAULT_PICK_GATE_WAIT_MS = 1_200;
/** Filler talk while the picked look is still rendering starts only after this long. */
export const RENDER_ON_PICK_FILLER_DELAY_MS = 8_000;
const PICK_GATE_POLL_MS = 100;
/** Results starting with "Held:" are delivered silently (see patches.ts) so Alice is not cut off. */
export const PICK_GATE_HELD_TEXT =
  'Held: no look was picked. Only the shopper chooses the look, and they have not answered yet. Do not call pick_outfit again and do not walk through any look until they name one. If you have not asked which look they want, ask once in one short line; otherwise say nothing and wait.';
export const BUDGET_GATE_HELD_TEXT =
  'Held: build_outfits was not run, so nothing is being searched: the shopper has not given a budget. Never guess one. Ask for the budget in one short line, then wait for their answer before building.';
export const SWAP_GATE_HELD_TEXT =
  'Not run yet: swap_piece is waiting on the shopper. They have not agreed to a specific product from the search yet. Name ONE result (real name and price), ask yes or no, and call swap_piece with its pick number only after they say yes.';
/** Words that mean the shopper gave, or waived, a budget. */
const BUDGET_CUE_RE =
  /\$\s?\d|\b\d{2,5}\b|\bhundred\b|\bthousand\b|\bgrand\b|\bbucks\b|\bdollars?\b|\bbudget\b|no (?:limit|budget)|doesn'?t matter|don'?t care|whatever|you (?:pick|decide|choose)|surprise me/i;

export function shopperGaveBudget(turns: readonly string[]): boolean {
  return turns.some((t) => BUDGET_CUE_RE.test(t));
}

const SEARCH_MATCH_STOPWORDS = new Set(['the', 'and', 'with', 'that', 'this', 'one', 'for', 'from', 'some', 'those', 'these']);

/**
 * When a swap names a product ("the Garment Dyed Poplin Shirt", "the poplin one"), find it in the
 * last search results so the exact product is used instead of a fresh, different search.
 * Returns a 0-based index, or -1 when nothing matches well enough.
 */
export function matchSearchItem(request: string, items: readonly Pick<Item, 'title'>[]): number {
  const tokens = (request.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(
    (t) => t.length >= 3 && !SEARCH_MATCH_STOPWORDS.has(t),
  );
  if (tokens.length === 0) return -1;
  let best = -1;
  let bestScore = 0;
  items.forEach((item, idx) => {
    const title = String(item.title ?? '').toLowerCase();
    const score = tokens.filter((t) => title.includes(t)).length;
    if (score > bestScore) {
      best = idx;
      bestScore = score;
    }
  });
  const needed = tokens.length === 1 ? 1 : Math.max(2, Math.ceil(tokens.length * 0.6));
  return bestScore >= needed ? best : -1;
}

export const PICK_GATE_BUILD_LINE =
  'The shopper chooses the look: after you present them, stop and wait. Never call pick_outfit until the shopper names a look or tells you to choose.';
export const ANSWER_GATED_TOOLS: ReadonlySet<string> = new Set([
  'build_outfits',
  'add_to_bag',
  'show_on_me',
  'swap_piece',
]);

export function answerGateHeldText(name: string): string {
  return `Held: ${name} was not run. You just asked the shopper a question and they have not answered. Say nothing more about it; wait for their answer, then act on exactly what they say.`;
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const val = obj[key];
    if (val === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${stableStringify(val)}`);
  }
  return `{${entries.join(',')}}`;
}

function formatPrice(amount: number): string {
  if (!Number.isFinite(amount)) return '$0';
  return Number.isInteger(amount) ? `$${amount}` : `$${amount.toFixed(2)}`;
}

function roundMoney(amount: number): number {
  return Math.round(amount * 100) / 100;
}

/**
 * Accepts only HTTP(S) URLs or server-relative `/tryon/...` URLs so a local
 * filesystem path (e.g. `res.path`, `/tmp/...`, `file://...`) can never be sent
 * to the call page.
 */
export function sanitizePageMediaUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\\')) return null;

  if (trimmed.startsWith('/tryon/')) {
    if (trimmed.length <= '/tryon/'.length || trimmed.includes('..')) {
      return null;
    }
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return trimmed;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Derives up to 5 short bullet strings from a plain-text product description.
 */
export function deriveProductDetails(description: string): string[] {
  if (typeof description !== 'string') return [];
  const clean = description.replace(/\s+/g, ' ').trim();
  if (!clean) return [];

  const rawParts = clean
    .split(/(?:\.\s+|;\s+|\|\s+|\s+[•·]\s+)/)
    .map((s) => s.trim().replace(/\.$/, ''))
    .filter((s) => s.length >= 4 && s.length <= 120);

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const part of rawParts) {
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(part);
    if (unique.length >= 5) break;
  }

  return unique.length >= 2 ? unique : [];
}

/**
 * Local mock cart builder used only when `src/store/index.ts` is not merged yet.
 * Never touches checkout or payment; carts only.
 */
export function mockAddToBag(
  outfit: Outfit,
  sizes: Record<string, string>,
  _gender: Gender,
): BagOut {
  const byStore = new Map<string, { store: string; store_domain: string; pieces: Piece[] }>();
  for (const piece of outfit.pieces) {
    const key = piece.item.store_domain || piece.item.store;
    let bucket = byStore.get(key);
    if (!bucket) {
      bucket = {
        store: piece.item.store,
        store_domain: piece.item.store_domain,
        pieces: [],
      };
      byStore.set(key, bucket);
    }
    bucket.pieces.push(piece);
  }

  const carts: CartResult[] = [];
  let grandTotal = 0;

  for (const group of byStore.values()) {
    const added = group.pieces.map((piece) => {
      const slotKey = piece.slot.toLowerCase();
      const chosenSize = sizes[slotKey] ?? sizes[normalizeSlotKey(piece.slot)] ?? null;
      const variantId =
        (chosenSize && piece.item.variants_by_size?.[chosenSize]) || piece.item.variant_id;
      return {
        variant_id: variantId,
        title: piece.item.title,
        size: chosenSize,
      };
    });

    const storeTotal = roundMoney(group.pieces.reduce((sum, p) => sum + p.item.price, 0));
    grandTotal = roundMoney(grandTotal + storeTotal);

    carts.push({
      store: group.store,
      store_domain: group.store_domain,
      cart_id: null,
      continue_url: null,
      total_usd: storeTotal,
      added,
      not_added: [],
      ms: 0,
    });
  }

  return {
    carts,
    summary: 'Carts are mocked (store cart module not available yet).',
    total_usd: grandTotal,
  };
}

function findPieceForCartEntry(
  outfit: Outfit,
  variantId: string,
  title: string | undefined,
  store: string,
  itemId?: string,
): Piece | undefined {
  if (itemId) {
    const byId = outfit.pieces.find((p) => p.item.id === itemId);
    if (byId) return byId;
  }
  for (const p of outfit.pieces) {
    if (p.item.variant_id === variantId) return p;
    if (p.item.variants_by_size && Object.values(p.item.variants_by_size).includes(variantId)) {
      return p;
    }
  }
  if (title) {
    const lower = title.trim().toLowerCase();
    const byTitle = outfit.pieces.find(
      (p) => p.item.title.trim().toLowerCase() === lower && p.item.store === store,
    );
    if (byTitle) return byTitle;
    return outfit.pieces.find((p) => p.item.title.trim().toLowerCase() === lower);
  }
  return undefined;
}

/**
 * Returns true only when the store created at least one real cart (cart_id or continue_url)
 * containing at least one added line.
 */
export function hasRealCart(bagOut: BagOut): boolean {
  return (bagOut.carts ?? []).some(
    (cart) =>
      ((typeof cart.cart_id === 'string' && cart.cart_id.trim().length > 0) ||
        (typeof cart.continue_url === 'string' && cart.continue_url.trim().length > 0)) &&
      Array.isArray(cart.added) &&
      cart.added.length > 0,
  );
}

/**
 * Converts a store `BagOut` into the page's `bagReady` RPC payload.
 */
export function bagOutToPagePayload(
  bagOut: BagOut,
  outfit: Outfit,
  sizes: Record<string, string>,
): PageActions['bagReady'] {
  const stores: BagStore[] = [];
  const links: BagLink[] = [];

  for (const cart of bagOut.carts) {
    const added: BagLine[] = (cart.added ?? []).map((entry) => {
      const ext = entry as Partial<BagLineAdded>;
      const piece = findPieceForCartEntry(
        outfit,
        entry.variant_id,
        entry.title,
        cart.store,
        ext.item_id,
      );
      const slot = ext.slot || piece?.slot || '';
      const fallbackSize = slot
        ? (sizes[slot.toLowerCase()] ?? sizes[normalizeSlotKey(slot)] ?? null)
        : null;
      return {
        title: entry.title || piece?.item.title || 'Item',
        slot,
        image: ext.image || piece?.item.image || '',
        price:
          typeof ext.price === 'number' && Number.isFinite(ext.price)
            ? ext.price
            : (piece?.item.price ?? 0),
        size: entry.size !== undefined ? entry.size : fallbackSize,
        ...checkoutVariantField(entry.variant_id),
      };
    });

    const not_added: BagLine[] = (cart.not_added ?? []).map((entry) => {
      const ext = entry as Partial<BagLineNotAdded>;
      const piece = findPieceForCartEntry(
        outfit,
        entry.variant_id,
        entry.title,
        cart.store,
        ext.item_id,
      );
      return {
        title: entry.title || piece?.item.title || 'Item',
        slot: ext.slot || piece?.slot || '',
        image: ext.image || piece?.item.image || '',
        price:
          typeof ext.price === 'number' && Number.isFinite(ext.price)
            ? ext.price
            : (piece?.item.price ?? 0),
        ...(ext.size !== undefined ? { size: ext.size } : {}),
        reason: entry.reason,
      };
    });

    stores.push({
      store: cart.store,
      added,
      not_added,
      subtotal: cart.total_usd,
    });

    if (typeof cart.continue_url === 'string' && cart.continue_url.trim().length > 0) {
      links.push({ store: cart.store, url: cart.continue_url.trim() });
    }
  }

  return {
    stores,
    links,
    total: bagOut.total_usd,
  };
}

async function defaultLoadStoreModule(): Promise<StoreModuleLike | null> {
  try {
    const modPath = '../store/index.ts';
    const mod = (await import(modPath)) as StoreModuleLike;
    return mod ?? null;
  } catch {
    return null;
  }
}

async function defaultLoadWeatherModule(): Promise<WeatherModuleLike | null> {
  const modPath = '../weather.ts';
  return ((await import(modPath)) as WeatherModuleLike) ?? null;
}

interface DuplicateEntry {
  startedAt: number;
  callId: string;
  promise: Promise<string>;
}

export interface ToolWrapperContext {
  wrap<TArgs extends Record<string, unknown>>(
    name: string,
    handler: (args: TArgs, opts: { toolCallId: string }) => Promise<string> | string,
    wrapOpts?: { dedupe?: boolean },
  ): (args: TArgs, opts?: { toolCallId?: string }) => Promise<string>;
  invalidate(exceptToolName?: string): void;
}

export function createToolWrapper(options: ToolRuntimeOptions): ToolWrapperContext {
  const logFn = options.log ?? calllog;
  const nowFn = options.now ?? (() => Date.now());
  const windowMs = options.duplicateWindowMs ?? DUPLICATE_WINDOW_MS;
  const recentCalls = new Map<string, DuplicateEntry>();

  function pruneExpired(now: number): void {
    for (const [key, entry] of recentCalls.entries()) {
      if (now - entry.startedAt >= windowMs) {
        recentCalls.delete(key);
      }
    }
  }

  return {
    invalidate(exceptToolName?: string): void {
      if (!exceptToolName) {
        recentCalls.clear();
        return;
      }
      const prefix = `${exceptToolName}:`;
      for (const key of recentCalls.keys()) {
        if (!key.startsWith(prefix)) {
          recentCalls.delete(key);
        }
      }
    },
    wrap<TArgs extends Record<string, unknown>>(
      name: string,
      handler: (args: TArgs, opts: { toolCallId: string }) => Promise<string> | string,
      wrapOpts?: { dedupe?: boolean },
    ) {
      const useDedupe = wrapOpts?.dedupe !== false;
      return (args: TArgs, opts?: { toolCallId?: string }): Promise<string> => {
        const callId = opts?.toolCallId ?? '';
        const startedAt = nowFn();
        pruneExpired(startedAt);

        const dedupKey = useDedupe ? `${name}:${stableStringify(args ?? {})}` : '';
        if (useDedupe) {
          const existing = recentCalls.get(dedupKey);
          if (existing && startedAt - existing.startedAt < windowMs) {
            logFn(options.room, 'tool_duplicate', {
              name,
              args,
              call_id: callId,
              original_call_id: existing.callId,
            });
            return existing.promise;
          }
        }

        logFn(options.room, 'tool_call', {
          name,
          args,
          call_id: callId,
        });

        const promise = (async (): Promise<string> => {
          const pendingHold = options.holdTool ? options.holdTool(name) : null;
          const held = pendingHold === null ? null : await pendingHold;
          if (held !== null) {
            // Not run: drop it from the duplicate cache so the real call can follow right away.
            if (useDedupe) recentCalls.delete(dedupKey);
            logFn(options.room, 'tool_result', { name, call_id: callId, text: held, duration_ms: 0 });
            return held;
          }
          options.onToolStart?.({ name, callId });
          try {
            const result = await handler(args, { toolCallId: callId });
            const text = typeof result === 'string' ? result : String(result);
            const durationMs = Math.max(0, nowFn() - startedAt);
            logFn(options.room, 'tool_result', {
              name,
              call_id: callId,
              text,
              duration_ms: durationMs,
            });
            options.onToolResult?.({ name, callId, text });
            return text;
          } catch (err) {
            const errorObj = err instanceof Error ? err : new Error(String(err));
            logFn(options.room, 'tool_error', {
              name,
              call_id: callId,
              error: errorObj,
              stack: errorObj.stack,
            });
            return TOOL_ERROR_FALLBACK;
          } finally {
            options.onToolEnd?.({ name, callId });
          }
        })();

        if (useDedupe) {
          recentCalls.set(dedupKey, { startedAt, callId, promise });
        }
        return promise;
      };
    },
  };
}

const outfitNumberSchema = z.number().int().min(1).max(3).describe('Look number: 1, 2, or 3');
const slotSchema = z
  .string()
  .describe('Piece slot name (top, bottom, dress, layer, shoes, accessory, bag, or jewelry)');

interface TryOnJob {
  version: number;
  hadSnapshot: boolean;
  studioPath: string | null;
  promise: Promise<void>;
}

function deriveFallbackSetting(occasion: string, where?: string): string {
  const occ = occasion.trim();
  const loc = where?.trim() ?? '';
  if (loc && occ && !occ.toLowerCase().includes(loc.toLowerCase())) {
    return `${occ} in ${loc}`;
  }
  return occ || loc;
}

const HERO_DETAIL_SIGNAL_RE =
  /%|\b(?:silk|wool|merino|cashmere|linen|cotton|leather|suede|satin|velvet|denim|tweed|crepe|chiffon|knit|ribbed|poplin|twill|jersey|chambray|nylon|viscose|modal|tencel|lyocell|spandex|elastane|polyester|faux|patent|mesh|lace|sequin|pleat(?:ed)?|tailored|drape|bias|cropped|oversized|relaxed|slim|structured|double-breasted|lapel|collar|cuff|hem|heel|sole|footbed|strap|buckle|zip|button|pocket|lined|embroid\w*|braided|woven|quilted|stitch\w*|full-grain|stretch|breathable|lightweight|heavyweight|high-rise|wide-leg|tapered|midi|maxi|mini|wrap|v-neck|crewneck|mock-neck|cupsole|lug|loafer|oxford|chelsea|stiletto)\b/i;

const HERO_BOILERPLATE_RE =
  /^(?:model\s+is\b|imported\b|machine\s+wash\b|dry\s+clean\b|hand\s+wash\b|style\s*(?:#|no\.?)?\b|sku\b|free\s+shipping\b|item\s*#)/i;

/**
 * Picks one or two hero pieces to spotlight for a picked outfit:
 * 1) the layer or dress if present, else the top (fallback: first piece);
 * 2) the shoes if present among remaining pieces, else the most expensive remaining piece.
 */
export function selectHeroPieces(pieces: readonly Piece[]): Piece[] {
  if (!Array.isArray(pieces) || pieces.length === 0) return [];

  const first =
    pieces.find((p) => normalizeSlotKey(p.slot) === 'layer') ??
    pieces.find((p) => normalizeSlotKey(p.slot) === 'dress') ??
    pieces.find((p) => normalizeSlotKey(p.slot) === 'top') ??
    pieces[0]!;

  const remaining = pieces.filter((p) => p !== first);
  if (remaining.length === 0) return [first];

  const shoes = remaining.find((p) => normalizeSlotKey(p.slot) === 'shoes');
  if (shoes) return [first, shoes];

  let priciest = remaining[0]!;
  let bestPrice = Number.isFinite(priciest.item.price) ? priciest.item.price : -Infinity;
  for (let i = 1; i < remaining.length; i++) {
    const candidate = remaining[i]!;
    const price = Number.isFinite(candidate.item.price) ? candidate.item.price : -Infinity;
    if (price > bestPrice) {
      bestPrice = price;
      priciest = candidate;
    }
  }
  return [first, priciest];
}

/**
 * Extracts one concrete styling fact (fabric, cut, or construction detail) strictly
 * from the item's store description; falls back to the piece's stylist note (`why`)
 * when no description exists. Never invents materials.
 */
export function extractHeroFact(piece: Piece): string {
  const desc =
    typeof piece.item.description === 'string'
      ? piece.item.description.replace(/\s+/g, ' ').trim()
      : '';

  if (desc.length > 0) {
    const clauses = desc
      .split(/(?:\.\s+|;\s+|\|\s+|\s+[•·]\s+|\n+)/)
      .map((c) => c.trim().replace(/[.!?]+$/, '').trim())
      .filter((c) => c.length >= 6);

    const nonBoilerplate = clauses.filter((c) => !HERO_BOILERPLATE_RE.test(c));
    const pool = nonBoilerplate.length > 0 ? nonBoilerplate : clauses;
    const preferred = pool.find((c) => HERO_DETAIL_SIGNAL_RE.test(c)) ?? pool[0] ?? desc;
    const trimmed = preferred.replace(/[.!?]+$/, '').trim();
    return trimmed.length > 140 ? `${trimmed.slice(0, 137).trimEnd()}...` : trimmed;
  }

  const why = typeof piece.why === 'string' ? piece.why.replace(/\s+/g, ' ').trim() : '';
  if (why.length > 0) {
    return why.replace(/[.!?]+$/, '').trim();
  }

  return `${formatPrice(piece.item.price)} at ${piece.item.store}`;
}

const NOOP_PAGE_SENDER: PageSender = {
  async send<K extends PageActionName>(
    _action: K,
    _payload: PageActions[K],
  ): Promise<PageActionReply> {
    return { ok: false, error: 'no page sender configured' };
  },
};

const DEFAULT_SIZED_SLOTS = new Set(['top', 'bottom', 'dress', 'layer', 'shoes']);

function pieceNeedsSizeForPrompt(piece: Piece): boolean {
  if (Array.isArray(piece.item.sizes)) {
    if (piece.item.sizes.length === 1) return false;
    if (piece.item.sizes.length > 1) return true;
  }
  return DEFAULT_SIZED_SLOTS.has(normalizeSlotKey(piece.slot));
}

function formatSlotForSizeQuestion(slot: string): string {
  return slot === 'shoes' ? 'shoe' : slot;
}

function formatMissingSizesPhrase(slots: string[]): string {
  const labels = slots.map(formatSlotForSizeQuestion);
  if (labels.length === 1) return `${labels[0]} size`;
  if (labels.length === 2) return `${labels[0]} and ${labels[1]} sizes`;
  return `${labels.slice(0, -1).join(', ')}, and ${labels[labels.length - 1]} sizes`;
}

function resolveShowOnMeSizeState(
  outfit: Outfit,
  rememberedSizes: Record<string, string>,
): { missing: CoreSizeSlot[]; knownSummary: string } {
  const knownByKey = new Map<string, string>();
  const missingSet = new Set<CoreSizeSlot>();
  const hasBottomPiece = outfit.pieces.some((p) => normalizeSlotKey(p.slot) === 'bottom');

  for (const piece of outfit.pieces) {
    const slotLower = piece.slot.toLowerCase();
    const slotNorm = normalizeSlotKey(piece.slot);

    // Core slots: top, bottom, shoes
    if (slotNorm === 'top' || slotNorm === 'bottom' || slotNorm === 'shoes') {
      if (!pieceNeedsSizeForPrompt(piece)) continue;
      const heard = rememberedSizes[slotLower] ?? rememberedSizes[slotNorm];
      if (heard) {
        if (!knownByKey.has(slotNorm)) {
          knownByKey.set(slotNorm, heard);
        }
      } else {
        missingSet.add(slotNorm);
      }
      continue;
    }

    // Layer / outerwear and dress use top size; never ask for layer/jacket/dress slot
    if (slotNorm === 'layer' || slotNorm === 'dress') {
      if (!pieceNeedsSizeForPrompt(piece)) continue;
      const direct = rememberedSizes[slotLower] ?? rememberedSizes[slotNorm];
      const heard = direct ?? rememberedSizes.top;
      if (heard) {
        const displayKey = direct !== undefined ? slotNorm : 'top';
        if (!knownByKey.has(displayKey)) {
          knownByKey.set(displayKey, heard);
        }
      } else {
        missingSet.add('top');
      }
      continue;
    }

    // Belts derive from bottom (waist) size; never ask for belt or accessory size
    if (isBeltPiece(piece)) {
      if (rememberedSizes.bottom && !knownByKey.has('bottom')) {
        knownByKey.set('bottom', rememberedSizes.bottom);
      } else if (!rememberedSizes.bottom && !rememberedSizes.belt && hasBottomPiece && pieceNeedsSizeForPrompt(piece)) {
        missingSet.add('bottom');
      }
      continue;
    }

    // Any other accessory auto-defaults; never ask the shopper for its size.
  }

  const missing = CORE_SIZE_SLOTS.filter((slot) => missingSet.has(slot));
  const knownSummary = Array.from(knownByKey.entries())
    .map(([slot, size]) => `${slot} ${size}`)
    .join(', ');

  return { missing, knownSummary };
}

function buildShowOnMeSizeNextStep(
  outfit: Outfit,
  rememberedSizes: Record<string, string>,
  express = false,
): string {
  const { missing, knownSummary } = resolveShowOnMeSizeState(outfit, rememberedSizes);

  if (express) {
    if (missing.length === 0) {
      return knownSummary
        ? `Express mode: react in ONE short line (<=14 words) and call add_to_bag at once with ${knownSummary}.`
        : 'Express mode: react in ONE short line (<=14 words) and call add_to_bag at once.';
    }
    const missingPhrase = formatMissingSizesPhrase(missing);
    return `Express mode: react in ONE short line and ask only for their ${missingPhrase} in one short question (<=14 words).`;
  }

  const reactionLead =
    'Make your very first words the reaction itself—zero lead-in or "let\'s see how this comes together" wind-up. React to the studio shot in ONE short line with loud, hype New York friend energy';

  if (missing.length === 0) {
    if (knownSummary) {
      return `${reactionLead}. You already have all sizes needed for this look (${knownSummary}); do not ask for sizes again—offer to add it to their bag in those sizes.`;
    }
    return `${reactionLead}, then offer to add this look to their bag.`;
  }

  const missingPhrase = formatMissingSizesPhrase(missing);
  if (knownSummary) {
    return `${reactionLead}. You already have ${knownSummary}; ask only for their ${missingPhrase} in one question.`;
  }
  return `${reactionLead}, then ask for their ${missingPhrase} in one question.`;
}

/**
 * Builds the end-of-reveal-sequence sizes/bag prompt instruction delivered once
 * after the last reveal beat finishes (or when extras fail/time out).
 */
export function buildShowOnMeSizesOnlyInstruction(
  outfit: Outfit,
  rememberedSizes: Record<string, string>,
  express = false,
): string {
  const { missing, knownSummary } = resolveShowOnMeSizeState(outfit, rememberedSizes);

  if (express) {
    if (missing.length === 0) {
      return knownSummary
        ? `Express mode: you already have ${knownSummary}; call add_to_bag at once with no extra talk.`
        : 'Express mode: call add_to_bag at once with no extra talk.';
    }
    const missingPhrase = formatMissingSizesPhrase(missing);
    return `Express mode: in ONE short sentence (<=14 words), ask only for their ${missingPhrase} to bag it.`;
  }

  if (missing.length === 0) {
    if (knownSummary) {
      return `You already have all sizes needed for this look (${knownSummary}); do not ask for sizes again—in one short line as Alice, offer to add it to their bag in those sizes.`;
    }
    return 'In one short line as Alice, offer to add this look to their bag.';
  }

  const missingPhrase = formatMissingSizesPhrase(missing);
  if (knownSummary) {
    return `You already have ${knownSummary}; in one short line as Alice, ask only for their ${missingPhrase} in one question so you can add this look to their bag.`;
  }
  return `In one short line as Alice, ask for their ${missingPhrase} in one question so you can add this look to their bag.`;
}

function findPieceInOutfit(outfit: Outfit, rawSlot: string): Piece | undefined {
  const clean = rawSlot.trim().toLowerCase();
  const exact = outfit.pieces.find((p) => p.slot.trim().toLowerCase() === clean);
  if (exact) return exact;
  const normalized = normalizeSlotKey(rawSlot);
  return outfit.pieces.find((p) => normalizeSlotKey(p.slot) === normalized);
}

function normalizeOccasion(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

function toLookCritique(critique: Critique): LookCritique {
  const issues = Array.isArray(critique.issues)
    ? critique.issues.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim())
    : [];
  const wp = critique.weak_piece;
  const weakPiece =
    wp && typeof wp === 'object' && typeof wp.slot === 'string' && wp.slot.trim().length > 0
      ? {
          slot: wp.slot.trim(),
          reason: typeof wp.reason === 'string' ? wp.reason.trim() : '',
          ask: typeof wp.ask === 'string' ? wp.ask.trim() : '',
        }
      : null;
  return {
    score: typeof critique.score === 'number' ? critique.score : 0,
    presentable: Boolean(critique.presentable),
    issues,
    weakPiece,
    ...(typeof critique.error === 'string' && critique.error.trim().length > 0
      ? { error: critique.error.trim() }
      : {}),
  };
}

function formatCritiqueSwapNote(critique: LookCritique | undefined): string | null {
  if (!isLowCritique(critique)) return null;
  const clean = (s: string) => s.replace(/\s+/g, ' ').trim().replace(/\.$/, '');
  if (critique.weakPiece) {
    const slot = clean(critique.weakPiece.slot);
    const reason = clean(critique.weakPiece.reason);
    const ask = clean(critique.weakPiece.ask);
    const reasonPart = reason ? ` (${reason})` : '';
    const askPart = ask ? ` for ${ask}` : '';
    return `Stylist note: the ${slot} is the weakest piece${reasonPart}; call it out honestly and offer once in your own words to swap it${askPart}.`;
  }
  const firstIssue = critique.issues.map(clean).find(Boolean);
  if (firstIssue) {
    return `Stylist note: ${firstIssue}; call it out honestly and offer once in your own words to swap the weakest piece.`;
  }
  return 'Stylist note: something in this look is dragging it down; call it out honestly and offer once in your own words to swap the weakest piece.';
}

interface SkippedMissingLine {
  store: string;
  line: BagLine;
}

function pieceNeedsSizeAndMissing(piece: Piece, resolvedSizes: Record<string, string>): boolean {
  const sizesList = Array.isArray(piece.item.sizes) ? piece.item.sizes : [];
  if (sizesList.length <= 1) return false;
  const slotLower = piece.slot.trim().toLowerCase();
  const slotNorm = normalizeSlotKey(piece.slot);
  if (resolvedSizes[slotLower]) return false;
  if ((slotNorm === 'top' || slotNorm === 'bottom' || slotNorm === 'shoes') && resolvedSizes[slotNorm]) {
    return false;
  }
  return true;
}

function missingSizeReasonForPiece(piece: Piece): string {
  const sizesList = Array.isArray(piece.item.sizes)
    ? piece.item.sizes.map((s) => s.trim()).filter(Boolean)
    : [];
  const preview = sizesList.length > 0 ? ` (sizes: ${sizesList.slice(0, 12).join(', ')})` : '';
  const slotNorm = normalizeSlotKey(piece.slot);
  if (isBeltPiece(piece)) {
    return 'needs bottom size to match belt';
  }
  if (slotNorm === 'layer' || slotNorm === 'dress') {
    return `no top size given${preview}`;
  }
  return `no ${slotNorm} size given${preview}`;
}

function appendMissingLinesToPayload(
  bagPayload: PageActions['bagReady'],
  extras: readonly SkippedMissingLine[],
): PageActions['bagReady'] {
  if (extras.length === 0) return bagPayload;
  const stores = bagPayload.stores.map((s) => ({
    ...s,
    added: [...s.added],
    not_added: [...s.not_added],
  }));
  for (const entry of extras) {
    let storeBucket = stores.find((s) => s.store === entry.store);
    if (!storeBucket) {
      storeBucket = {
        store: entry.store,
        added: [],
        not_added: [],
        subtotal: null,
      };
      stores.push(storeBucket);
    }
    const alreadyPresent = storeBucket.not_added.some(
      (existing) =>
        existing.title === entry.line.title &&
        existing.slot === entry.line.slot &&
        existing.reason === entry.line.reason,
    );
    if (!alreadyPresent) {
      storeBucket.not_added.push(entry.line);
    }
  }
  return {
    ...bagPayload,
    stores,
  };
}

interface ActiveBuild {
  gen: number;
  department: Gender;
  occasion: string;
  occasionNorm: string;
  budget: number;
}

interface BaggedLookState {
  lookNum: number;
  sizes: Record<string, string>;
  gender: Gender;
  sourcePieces: Piece[];
  removedSlots: Set<string>;
  addedSlots: Set<string>;
  payload: PageActions['bagReady'];
  bagOut: BagOut;
  notAdded: BagNotAdded[];
  usedMock: boolean;
}

interface SwapRefreshMeta {
  autoReveal: boolean;
  pieceTitle: string;
  slot: string;
}

function extractAddedSlots(payload: PageActions['bagReady'], pieces: readonly Piece[]): Set<string> {
  const slots = new Set<string>();
  for (const store of payload.stores) {
    for (const line of store.added) {
      if (line.slot && line.slot.trim()) {
        slots.add(line.slot.trim().toLowerCase());
        slots.add(normalizeSlotKey(line.slot));
      } else if (line.title) {
        const lower = line.title.trim().toLowerCase();
        const match = pieces.find((p) => p.item.title.trim().toLowerCase() === lower);
        if (match) {
          slots.add(match.slot.trim().toLowerCase());
          slots.add(normalizeSlotKey(match.slot));
        }
      }
    }
  }
  return slots;
}

function combineBagPayloads(entries: Iterable<BaggedLookState>): PageActions['bagReady'] {
  const list = Array.from(entries);
  if (list.length === 0) {
    return { stores: [], links: [], total: 0 };
  }
  if (list.length === 1) {
    return list[0]!.payload;
  }
  const stores: BagStore[] = [];
  const links: BagLink[] = [];
  let total = 0;
  for (const entry of list) {
    stores.push(...entry.payload.stores);
    links.push(...entry.payload.links);
    if (Number.isFinite(entry.payload.total)) {
      total = roundMoney(total + entry.payload.total);
    }
  }
  return { stores, links, total };
}

function combineBagOuts(entries: Iterable<BaggedLookState>): BagOut | null {
  const realEntries = Array.from(entries).filter((e) => !e.usedMock && hasRealCart(e.bagOut));
  if (realEntries.length === 0) return null;
  if (realEntries.length === 1) return realEntries[0]!.bagOut;
  const carts: CartResult[] = [];
  const summaries: string[] = [];
  let totalUsd = 0;
  for (const entry of realEntries) {
    carts.push(...entry.bagOut.carts);
    if (entry.bagOut.summary) summaries.push(entry.bagOut.summary);
    if (Number.isFinite(entry.bagOut.total_usd)) {
      totalUsd = roundMoney(totalUsd + entry.bagOut.total_usd);
    }
  }
  return {
    carts,
    summary: summaries.join(' '),
    total_usd: totalUsd,
  };
}

function combineBagNotAdded(entries: Iterable<BaggedLookState>): BagNotAdded[] {
  const out: BagNotAdded[] = [];
  for (const entry of entries) {
    out.push(...entry.notAdded);
  }
  return out;
}

/**
 * Returns an object map of anonymous function tools keyed by tool name.
 * IMPORTANT: Do NOT set `name` on any entry; @livekit/agents 1.10 rejects named entries in object maps.
 */
export function createAgentTools(options: ToolRuntimeOptions) {
  const wrapper = createToolWrapper({
    ...options,
    holdTool: (name) => answerGateHold(name) ?? (options.holdTool ? options.holdTool(name) : null),
    onToolStart: (ev) => {
      if (
        ev.name === 'show_on_me' ||
        ev.name === 'swap_piece' ||
        ev.name === 'add_to_bag' ||
        ev.name === 'pick_outfit' ||
        ev.name === 'show_all_looks'
      ) {
        options.walkthrough?.stop(ev.name);
      }
      options.onToolStart?.(ev);
    },
  });
  const logFn = options.log ?? calllog;
  const nowFn = options.now ?? (() => Date.now());
  const setTimeoutFn: (fn: () => void, ms: number) => TimerLike =
    options.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimeoutFn: (handle: TimerLike) => void =
    options.clearTimeoutFn ??
    ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const tryOnTimeoutMs = options.tryOnTimeoutMs ?? DEFAULT_TRYON_WAIT_MS;
  const walkIntervalMs = options.walkIntervalMs ?? DEFAULT_HIGHLIGHT_WALK_MS;
  const weatherTimeoutMs = options.weatherTimeoutMs ?? DEFAULT_WEATHER_TIMEOUT_MS;
  const rackTimeoutMs = Math.max(0, options.rackTimeoutMs ?? DEFAULT_RACK_QUERY_TIMEOUT_MS);
  const workingNoteDelayMs = Math.max(
    0,
    options.workingNoteDelayMs ?? DEFAULT_FILLER_INITIAL_DELAY_MS,
  );
  const page = options.page ?? NOOP_PAGE_SENDER;
  const stateStore =
    options.state ?? createCallStateStore({ roomName: options.room, log: logFn });
  // Pick gate bookkeeping: shopper turn count at the moment the current looks first landed.
  let looksLandedAtTurn: number | null = null;
  let looksLandedGen = -1;
  const pickGateWaitMs = Math.max(0, options.pickGateWaitMs ?? DEFAULT_PICK_GATE_WAIT_MS);

  /** Polls up to pickGateWaitMs for `ok()` to become true (a transcript may still be in flight). */
  async function waitUntil(ok: () => boolean): Promise<boolean> {
    if (ok()) return true;
    const steps = Math.ceil(pickGateWaitMs / PICK_GATE_POLL_MS);
    for (let i = 0; i < steps; i++) {
      await new Promise<void>((resolve) => scheduleTimer(resolve, PICK_GATE_POLL_MS));
      if (ok()) return true;
    }
    return false;
  }

  /** True once the shopper has spoken since `turnCount`; waits briefly for a transcript in flight. */
  function waitForShopperTurnAfter(turnCount: number): Promise<boolean> {
    return waitUntil(() => stateStore.getShopperTurnCount() > turnCount);
  }

  /** Holds so far for Alice's current open question. */
  let answerHoldTurn = -1;
  let answerHolds = 0;
  const MAX_ANSWER_HOLDS = 2;

  /** Answer gate (see ToolRuntimeOptions.answerGate). */
  function answerGateHold(name: string): Promise<string | null> | null {
    if (!options.answerGate || !ANSWER_GATED_TOOLS.has(name) || stateStore.get().express) return null;
    if (!stateStore.hasOpenAliceQuestion()) return null;
    const turn = stateStore.getShopperTurnCount();
    if (turn !== answerHoldTurn) {
      answerHoldTurn = turn;
      answerHolds = 0;
    }
    // Never a dead end: if she insists, the question was probably already settled.
    if (answerHolds >= MAX_ANSWER_HOLDS) return null;
    return waitUntil(() => !stateStore.hasOpenAliceQuestion()).then((answered) => {
      if (answered) return null;
      answerHolds += 1;
      logFn(options.room, 'answer_gate', { tool: name, blocked: true });
      options.onHeld?.(name);
      return answerGateHeldText(name);
    });
  }
  const bitPicker =
    options.bitPicker ??
    createBitPicker({
      getUsedIds: () => stateStore.get().usedBitIds,
      markUsed: (bitId) => stateStore.dispatch({ type: 'record_bit_used', bitId }),
    });

  const buildOutfitsFn = options.deps?.buildOutfits ?? defaultBuildOutfits;
  const swapPieceFn = options.deps?.swapPiece ?? defaultSwapPiece;
  const outfitBoardFn: OutfitBoardFn | undefined =
    options.deps && 'outfitBoard' in options.deps
      ? (options.deps.outfitBoard ?? undefined)
      : options.deps?.outfitCollage
        ? undefined
        : resolveOutfitBoard(defaultMediaModule);
  const outfitCollageFn =
    options.deps?.outfitCollage ??
    (typeof defaultMediaModule.outfitCollage === 'function'
      ? defaultMediaModule.outfitCollage
      : async () => null);
  const mediaProductImagesFn =
    options.deps && 'productImages' in options.deps
      ? options.deps.productImages
      : typeof defaultMediaModule.productImages === 'function'
        ? defaultMediaModule.productImages
        : undefined;
  const tryOnFn = options.deps?.tryOn ?? defaultTryOnModule.tryOn;
  const tryOnExtrasFn: TryOnExtrasFn | undefined =
    options.deps && 'tryOnExtras' in options.deps
      ? (options.deps.tryOnExtras ?? undefined)
      : resolveTryOnExtras(defaultTryOnModule);
  const prewarmSceneFn: PrewarmSceneFn | undefined =
    options.deps && 'prewarmScene' in options.deps
      ? (options.deps.prewarmScene ?? undefined)
      : resolvePrewarmScene(defaultTryOnModule);
  const loadStoreModuleFn = options.deps?.loadStoreModule ?? defaultLoadStoreModule;
  const loadWeatherModuleFn = options.deps?.loadWeatherModule ?? defaultLoadWeatherModule;
  const envConfig =
    !options.orderController &&
    (options.purchaseEnabled === undefined || options.purchaseMaxUsd === undefined)
      ? loadConfig()
      : null;
  const orderController =
    options.orderController ??
    createOrderController({
      room: options.room,
      purchaseEnabled: options.purchaseEnabled ?? envConfig!.purchase,
      purchaseMaxUsd: options.purchaseMaxUsd ?? envConfig!.purchaseMaxUsd,
      page,
      stateStore,
      deps: options.deps,
      log: logFn,
      now: nowFn,
      onToolStart: options.onToolStart,
      onToolEnd: options.onToolEnd,
      onToolResult: options.onToolResult,
    });

  const outfitsByNumber = new Map<number, Outfit>();
  const mediaVersionByLook = new Map<number, number>();
  const tryOnJobs = new Map<number, TryOnJob>();
  const pickedLookVersions = new Set<string>();
  const swapVersions = new Set<string>();
  const swapRefreshMetaByVersion = new Map<string, SwapRefreshMeta>();
  const prewarmedVersions = new Set<string>();
  const extrasStartedVersions = new Set<string>();
  const extrasHandledKinds = new Map<string, Set<TryOnExtraKind>>();
  const extrasStatusByVersion = new Map<
    string,
    { scene: ExtraAssetStatus; video: ExtraAssetStatus }
  >();
  const extrasUrlsByVersion = new Map<string, { scene?: string; video?: string }>();
  const extrasSettingByVersion = new Map<string, string>();
  let studioRevealCursor = 0;
  const baggedResults = new Map<string, string>();
  const baggedLookTotals = new Map<string, number>();
  const baggedLooks = new Map<string, BaggedLookState>();
  const pendingBagReservations = new Map<symbol, { key: string; amount: number }>();
  let lastSearchItems: Item[] = [];
  // Shopper turn count when the last search results went on screen (swap confirmation gate).
  let lastSearchShopperTurn = -1;
  let buildGen = 0;
  let activeBuild: ActiveBuild | null = null;
  let rackCalled = false;
  let lastBriefNotes: string | undefined;
  let lastBriefWeather: string | undefined;

  let walkGen = 0;
  let activeWalkTimer: TimerLike | null = null;
  const activeTimers = new Set<TimerLike>();

  function cancelWalk(): void {
    walkGen += 1;
    if (activeWalkTimer !== null) {
      clearTimeoutFn(activeWalkTimer);
      activeTimers.delete(activeWalkTimer);
      activeWalkTimer = null;
    }
  }

  function scheduleTimer(fn: () => void, ms: number): TimerLike {
    const handle = setTimeoutFn(() => {
      activeTimers.delete(handle);
      fn();
    }, ms);
    handle.unref?.();
    activeTimers.add(handle);
    return handle;
  }

  let slowWorkSeq = 0;

  function beginSlowWork(
    name: string,
    callId: string,
    slowOpts?: { initialDelayMs?: number },
  ): () => void {
    const baseNote = SLOW_TOOL_NOTES[name];
    if (!baseNote) return () => {};
    if (stateStore.get().express) return () => {};

    const delayMs =
      slowOpts?.initialDelayMs !== undefined
        ? Math.max(0, slowOpts.initialDelayMs)
        : options.workingNoteDelayMs !== undefined
          ? workingNoteDelayMs
          : name === 'build_outfits'
            ? BUILD_OUTFITS_FILLER_DELAY_MS
            : workingNoteDelayMs;

    if (options.onSlowToolStart) {
      let ended = false;
      options.onSlowToolStart({
        name,
        callId,
        baseNote,
        ...(slowOpts?.initialDelayMs !== undefined || name === 'build_outfits'
          ? { initialDelayMs: delayMs }
          : {}),
      });
      return () => {
        if (ended) return;
        ended = true;
        options.onSlowToolEnd?.({ name, callId });
      };
    }

    if (!options.sendWorkingNote) {
      return () => {};
    }

    const waitKey = callId || `${name}:${++slowWorkSeq}`;
    let done = false;
    let noteTimer: TimerLike | null = scheduleTimer(() => {
      noteTimer = null;
      if (done || options.signal?.aborted || stateStore.get().express) return;
      const bit = bitPicker.pick(waitKey);
      const note = bit ? formatWorkingNoteWithBit(baseNote, bit) : baseNote;
      const sent = Boolean(options.sendWorkingNote?.({ callId, name, note }));
      logFn(options.room, 'tool_note', {
        name,
        call_id: callId,
        note,
        ...(bit ? { bit_id: bit.id } : {}),
        sent,
      });
      if (bit) {
        logFn(options.room, 'filler_bit', {
          id: bit.id,
          theme: bit.theme,
          tool: name,
          call_id: callId,
          count: 1,
          via: 'working_note',
        });
      }
    }, delayMs);

    return () => {
      if (done) return;
      done = true;
      if (noteTimer !== null) {
        clearTimeoutFn(noteTimer);
        activeTimers.delete(noteTimer);
        noteTimer = null;
      }
      bitPicker.clearWait(waitKey);
    };
  }

  if (options.signal) {
    options.signal.addEventListener(
      'abort',
      () => {
        cancelWalk();
        options.walkthrough?.stop('aborted');
        options.revealSequencer?.cancel();
        for (const handle of activeTimers) {
          clearTimeoutFn(handle);
        }
        activeTimers.clear();
      },
      { once: true },
    );
  }

  function lookVersionKey(lookNumber: number, version: number): string {
    return `${lookNumber}:${version}`;
  }

  function getOrCreateKindSet(
    map: Map<string, Set<TryOnExtraKind>>,
    key: string,
  ): Set<TryOnExtraKind> {
    let set = map.get(key);
    if (!set) {
      set = new Set<TryOnExtraKind>();
      map.set(key, set);
    }
    return set;
  }

  function nextLookMediaVersion(lookNumber: number): number {
    const next = (mediaVersionByLook.get(lookNumber) ?? 0) + 1;
    mediaVersionByLook.set(lookNumber, next);
    return next;
  }

  function isCurrentMediaVersion(lookNumber: number, version: number): boolean {
    return mediaVersionByLook.get(lookNumber) === version && !options.signal?.aborted;
  }

  function maybePrewarmSceneForLook(
    lookNumber: number,
    outfit: Outfit,
    version: number,
    studioPath: string | null,
  ): void {
    if (!prewarmSceneFn || !studioPath || options.signal?.aborted) return;
    if (!isCurrentMediaVersion(lookNumber, version)) return;

    const key = lookVersionKey(lookNumber, version);
    if (swapVersions.has(key)) return;
    if (prewarmedVersions.has(key)) return;
    prewarmedVersions.add(key);

    const st = stateStore.get();
    const occasion = st.occasion ?? '';
    const where = st.where ?? undefined;
    const when = st.when ?? undefined;
    const weather = st.weather ?? lastBriefWeather ?? undefined;
    const prewarmOpts: PrewarmSceneOptions = {
      occasion,
      ...(where ? { where } : {}),
      ...(when ? { when } : {}),
      ...(weather ? { weather } : {}),
    };

    logFn(options.room, 'scene_prewarm', { outfit: lookNumber });
    try {
      void Promise.resolve(prewarmSceneFn({ path: studioPath }, outfit, prewarmOpts)).catch(
        () => {},
      );
    } catch {
      // Swallow synchronous errors so prewarm never disrupts try-on flow.
    }
  }

  function maybeStartExtrasForLook(
    lookNumber: number,
    opts?: { allowAfterSwap?: boolean },
  ): void {
    if (!tryOnExtrasFn || options.signal?.aborted) return;

    const outfit = outfitsByNumber.get(lookNumber);
    const job = tryOnJobs.get(lookNumber);
    if (!outfit || !job || !job.studioPath) return;
    if (!isCurrentMediaVersion(lookNumber, job.version)) return;

    const key = lookVersionKey(lookNumber, job.version);
    if (swapVersions.has(key) && !opts?.allowAfterSwap) return;
    if (!opts?.allowAfterSwap && !pickedLookVersions.has(key) && stateStore.get().pickedLook !== lookNumber) {
      return;
    }
    if (extrasStartedVersions.has(key)) return;
    extrasStartedVersions.add(key);

    const statusEntry: { scene: ExtraAssetStatus; video: ExtraAssetStatus } = {
      scene: 'pending',
      video: 'pending',
    };
    extrasStatusByVersion.set(key, statusEntry);

    const st = stateStore.get();
    const occasion = st.occasion ?? '';
    const where = st.where ?? undefined;
    const when = st.when ?? undefined;
    const weather = st.weather ?? lastBriefWeather ?? undefined;
    const fallbackSetting = deriveFallbackSetting(occasion, where);

    logFn(options.room, 'tryon_extras_start', { outfit: lookNumber });

    const markKindFailed = (kind: TryOnExtraKind): void => {
      if (statusEntry[kind] === 'ready' || statusEntry[kind] === 'failed') return;
      statusEntry[kind] = 'failed';
      options.revealSequencer?.onExtraFailed(lookNumber, kind, { version: job.version });
    };

    const handleRender = async (
      r: TryOnExtraRenderEvent,
      explicitSetting?: string,
    ): Promise<void> => {
      if (!isCurrentMediaVersion(lookNumber, job.version)) return;
      if (r.kind !== 'scene' && r.kind !== 'video') return;

      const handled = getOrCreateKindSet(extrasHandledKinds, key);
      if (handled.has(r.kind)) return;
      handled.add(r.kind);

      const cleanUrl = r.ok ? sanitizePageMediaUrl(r.url) : null;
      const ok = Boolean(r.ok && cleanUrl);
      const ms = typeof r.ms === 'number' && Number.isFinite(r.ms) ? r.ms : 0;

      logFn(options.room, 'tryon_extra', {
        outfit: lookNumber,
        kind: r.kind,
        ok,
        ms,
      });

      if (!ok || !cleanUrl) {
        markKindFailed(r.kind);
        return;
      }

      statusEntry[r.kind] = 'ready';
      const urlEntry = extrasUrlsByVersion.get(key) ?? {};
      urlEntry[r.kind] = cleanUrl;
      extrasUrlsByVersion.set(key, urlEntry);

      stateStore.dispatch({
        type: 'set_tryon_extra',
        look: lookNumber,
        kind: r.kind,
        url: cleanUrl,
      });

      const extraSetting =
        explicitSetting?.trim() ||
        (typeof (r as { setting?: unknown }).setting === 'string'
          ? (r as unknown as { setting: string }).setting.trim()
          : '') ||
        extrasSettingByVersion.get(key) ||
        fallbackSetting;

      if (extraSetting) {
        extrasSettingByVersion.set(key, extraSetting);
      }

      options.revealSequencer?.onExtraReady(lookNumber, r.kind, {
        version: job.version,
        setting: extraSetting,
        url: cleanUrl,
      });
    };

    const extrasOpts: TryOnExtrasOptions = {
      occasion,
      ...(where ? { where } : {}),
      ...(when ? { when } : {}),
      ...(weather ? { weather } : {}),
      onRender: (r) => {
        void handleRender(r);
      },
    };

    try {
      void Promise.resolve(tryOnExtrasFn({ path: job.studioPath }, outfit, extrasOpts))
        .then((res) => {
          if (!isCurrentMediaVersion(lookNumber, job.version)) return;
          const setting = typeof res?.setting === 'string' ? res.setting.trim() : '';
          if (setting) {
            extrasSettingByVersion.set(key, setting);
          }
          const handled = extrasHandledKinds.get(key);
          if (res?.scene?.url && !handled?.has('scene')) {
            void handleRender(
              { kind: 'scene', ok: true, url: res.scene.url, ms: res.scene.ms },
              setting,
            );
          } else if (!handled?.has('scene')) {
            markKindFailed('scene');
          }
          if (res?.video?.url && !handled?.has('video')) {
            void handleRender(
              { kind: 'video', ok: true, url: res.video.url, ms: res.video.ms },
              setting,
            );
          } else if (!handled?.has('video')) {
            markKindFailed('video');
          }
        })
        .catch(() => {
          if (!isCurrentMediaVersion(lookNumber, job.version)) return;
          const handled = extrasHandledKinds.get(key);
          if (!handled?.has('scene')) markKindFailed('scene');
          if (!handled?.has('video')) markKindFailed('video');
        });
    } catch {
      markKindFailed('scene');
      markKindFailed('video');
    }
  }

  function startTryOnForLook(outfit: Outfit, version: number): TryOnJob {
    const lookNumber = outfit.number ?? 1;
    const snap = options.getSnapshot?.() ?? null;
    const hadSnapshot = Boolean(snap?.jpeg && snap.jpeg.length > 0);
    const started = nowFn();

    stateStore.dispatch({ type: 'set_tryon', look: lookNumber, status: 'rendering' });
    void page.send('tryOnStatus', { outfit: lookNumber, status: 'rendering' });

    const job: TryOnJob = {
      version,
      hadSnapshot,
      studioPath: null,
      promise: Promise.resolve(),
    };

    job.promise = (async () => {
      try {
        const res = await tryOnFn(snap?.jpeg ?? null, outfit, { label: `look-${lookNumber}` });
        const ms = Math.max(0, Math.round(nowFn() - started));
        if (!isCurrentMediaVersion(lookNumber, version)) return;

        const url = sanitizePageMediaUrl(res?.url);
        const studioPath =
          typeof res?.path === 'string' && res.path.trim().length > 0 ? res.path.trim() : null;
        if (url) {
          job.studioPath = studioPath;
          stateStore.dispatch({ type: 'set_tryon', look: lookNumber, status: 'ready', url });
          await page.send('tryOnReady', { outfit: lookNumber, url });
          if (!isCurrentMediaVersion(lookNumber, version)) return;
          logFn(options.room, 'tryon', {
            outfit: lookNumber,
            status: 'ready',
            ms,
            url,
            had_snapshot: hadSnapshot,
          });

          const key = lookVersionKey(lookNumber, version);
          const swapMeta = swapRefreshMetaByVersion.get(key);
          if (swapVersions.has(key)) {
            if (swapMeta?.autoReveal && stateStore.get().pickedLook === lookNumber) {
              const revealReply = await page.send('reveal', { outfit: lookNumber, url });
              if (!isCurrentMediaVersion(lookNumber, version)) return;
              if (revealReply.ok) {
                stateStore.dispatch({ type: 'mark_revealed', look: lookNumber });
                options.revealSequencer?.announceSwapStudioReady?.({
                  outfit: lookNumber,
                  pieceTitle: swapMeta.pieceTitle,
                  slot: swapMeta.slot,
                });
              }
            }
          } else {
            maybePrewarmSceneForLook(lookNumber, outfit, version, studioPath);
            maybeStartExtrasForLook(lookNumber);
          }
        } else {
          const error = 'try-on returned invalid or empty image url';
          stateStore.dispatch({ type: 'set_tryon', look: lookNumber, status: 'failed', error });
          await page.send('tryOnStatus', { outfit: lookNumber, status: 'failed' });
          logFn(options.room, 'tryon', {
            outfit: lookNumber,
            status: 'failed',
            ms,
            error,
            had_snapshot: hadSnapshot,
          });
        }
      } catch (err) {
        const ms = Math.max(0, Math.round(nowFn() - started));
        if (!isCurrentMediaVersion(lookNumber, version)) return;

        const error = err instanceof Error ? err.message : String(err);
        stateStore.dispatch({ type: 'set_tryon', look: lookNumber, status: 'failed', error });
        await page.send('tryOnStatus', { outfit: lookNumber, status: 'failed' });
        logFn(options.room, 'tryon', {
          outfit: lookNumber,
          status: 'failed',
          ms,
          error,
          had_snapshot: hadSnapshot,
        });
      }
    })();

    tryOnJobs.set(lookNumber, job);
    return job;
  }

  function startCollageForLook(outfit: Outfit, version: number): void {
    const lookNumber = outfit.number ?? 1;
    const label = `look-${lookNumber}`;
    const started = nowFn();

    void (async () => {
      try {
        let cleanUrl: string | null = null;
        let boxes: BoardBoxes | undefined;

        if (outfitBoardFn) {
          try {
            const board = await outfitBoardFn(outfit, label);
            if (!isCurrentMediaVersion(lookNumber, version)) return;
            if (board && typeof board === 'object') {
              const candidateUrl = sanitizePageMediaUrl(board.url);
              if (candidateUrl) {
                cleanUrl = candidateUrl;
                boxes = sanitizeBoardBoxes(board.boxes);
              }
            }
          } catch {
            if (!isCurrentMediaVersion(lookNumber, version)) return;
          }
        }

        if (!cleanUrl) {
          const url = await outfitCollageFn(outfit, label);
          if (!isCurrentMediaVersion(lookNumber, version)) return;
          cleanUrl = sanitizePageMediaUrl(url);
          boxes = undefined;
        }

        const ms = Math.max(0, Math.round(nowFn() - started));
        if (!isCurrentMediaVersion(lookNumber, version)) return;

        if (cleanUrl) {
          await page.send('collageReady', {
            outfit: lookNumber,
            url: cleanUrl,
            ...(boxes ? { boxes } : {}),
          });
          logFn(options.room, 'collage', {
            outfit: lookNumber,
            ms,
            ok: true,
            ...(boxes ? { boxes: Object.keys(boxes).length } : {}),
          });
        } else {
          logFn(options.room, 'collage', { outfit: lookNumber, ms, ok: false });
        }
      } catch {
        const ms = Math.max(0, Math.round(nowFn() - started));
        if (!isCurrentMediaVersion(lookNumber, version)) return;
        logFn(options.room, 'collage', { outfit: lookNumber, ms, ok: false });
      }
    })();
  }

  function startBackgroundMediaForLook(
    outfit: Outfit,
    mediaOpts?: {
      isSwap?: boolean;
      autoRevealOnReady?: boolean;
      swappedPieceTitle?: string;
      swappedSlot?: string;
    },
  ): TryOnJob | null {
    const lookNumber = outfit.number ?? 1;
    const version = nextLookMediaVersion(lookNumber);
    if (mediaOpts?.isSwap) {
      const key = lookVersionKey(lookNumber, version);
      swapVersions.add(key);
      if (mediaOpts.autoRevealOnReady) {
        swapRefreshMetaByVersion.set(key, {
          autoReveal: true,
          pieceTitle: mediaOpts.swappedPieceTitle ?? '',
          slot: mediaOpts.swappedSlot ?? '',
        });
      }
    }
    startCollageForLook(outfit, version);
    if (options.renderOnPick && !mediaOpts?.isSwap && !stateStore.get().express) return null;
    return startTryOnForLook(outfit, version);
  }

  /** The look was picked: render it now unless that is done or under way. */
  function ensureTryOnForLook(outfit: Outfit): TryOnJob {
    const lookNumber = outfit.number ?? 1;
    const existing = tryOnJobs.get(lookNumber);
    if (existing && isCurrentMediaVersion(lookNumber, existing.version)) return existing;
    // Same version as the flat-lay on screen, so that stays valid.
    const version = mediaVersionByLook.get(lookNumber) ?? nextLookMediaVersion(lookNumber);
    return startTryOnForLook(outfit, version);
  }

  function startHighlightWalk(outfit: Outfit): void {
    cancelWalk();
    if (options.signal?.aborted || outfit.pieces.length === 0) return;
    const lookNumber = outfit.number ?? 1;
    const myWalkGen = walkGen;
    const slots = outfit.pieces.map((p) => p.slot);
    let idx = 0;

    const scheduleNext = () => {
      if (myWalkGen !== walkGen || options.signal?.aborted || idx >= slots.length) {
        activeWalkTimer = null;
        return;
      }
      const slot = slots[idx]!;
      idx += 1;
      activeWalkTimer = scheduleTimer(() => {
        activeWalkTimer = null;
        if (myWalkGen !== walkGen || options.signal?.aborted) return;
        void page.send('highlight', { outfit: lookNumber, piece: slot }).then(() => {
          scheduleNext();
        });
      }, walkIntervalMs);
    };

    scheduleNext();
  }

  async function waitForJobWithTimeout(
    job: TryOnJob,
    timeoutMs: number,
  ): Promise<'settled' | 'timeout'> {
    if (timeoutMs <= 0) return 'timeout';
    return await new Promise<'settled' | 'timeout'>((resolve) => {
      let done = false;
      const timer = scheduleTimer(() => {
        if (done) return;
        done = true;
        resolve('timeout');
      }, timeoutMs);

      void job.promise.then(() => {
        if (done) return;
        done = true;
        clearTimeoutFn(timer);
        activeTimers.delete(timer);
        resolve('settled');
      });
    });
  }

  function resolveLook(explicitOutfit?: number): { lookNum: number; outfit: Outfit } | null {
    const target = explicitOutfit ?? stateStore.get().pickedLook;
    if (target === null || target === undefined) return null;
    const outfit = outfitsByNumber.get(target);
    if (!outfit) return null;
    return { lookNum: target, outfit };
  }

  function availableLookHint(): string {
    const nums = Array.from(outfitsByNumber.keys()).sort((a, b) => a - b);
    if (nums.length === 0) {
      return 'No outfits have been built yet. Call build_outfits first.';
    }
    return `Available looks are ${nums.join(', ')}. Ask which look they want or pick one first.`;
  }

  async function lookupWeatherForBrief(
    where: string,
    when: string,
  ): Promise<string | undefined> {
    const started = nowFn();
    const timeoutMs = weatherTimeoutMs;

    const runLookup = async (): Promise<
      { ok: true; line: string } | { ok: false; error: string }
    > => {
      try {
        let forecastFn = options.deps?.forecast;
        if (!forecastFn) {
          const mod = await loadWeatherModuleFn();
          if (typeof mod?.forecast === 'function') {
            forecastFn = mod.forecast;
          }
        }
        if (!forecastFn) {
          return { ok: false, error: 'weather module unavailable' };
        }
        const res = await forecastFn(where, when);
        const line = typeof res?.line === 'string' ? res.line.trim() : '';
        if (res?.ok && line.length > 0) {
          return { ok: true, line };
        }
        return { ok: false, error: 'forecast unavailable' };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, error: message };
      }
    };

    const outcome = await new Promise<
      { ok: true; line: string } | { ok: false; error: string }
    >((resolve) => {
      let settled = false;
      const timer = scheduleTimer(() => {
        if (settled) return;
        settled = true;
        resolve({ ok: false, error: `timeout after ${timeoutMs}ms` });
      }, timeoutMs);

      void runLookup().then((res) => {
        if (settled) return;
        settled = true;
        clearTimeoutFn(timer);
        activeTimers.delete(timer);
        resolve(res);
      });
    });

    const ms = Math.max(0, Math.round(nowFn() - started));
    if (outcome.ok) {
      logFn(options.room, 'weather', {
        where,
        when,
        line: outcome.line,
        ms,
      });
      return outcome.line;
    }

    logFn(options.room, 'weather', {
      where,
      when,
      ms,
      error: outcome.error,
    });
    return undefined;
  }

  async function runRackQueryWithTimeout(run: () => Promise<SearchResult>): Promise<Item[]> {
    const task = (async (): Promise<Item[]> => {
      try {
        const res = await run();
        return Array.isArray(res?.items) ? res.items : [];
      } catch {
        return [];
      }
    })();

    if (rackTimeoutMs <= 0) {
      return [];
    }

    return await new Promise<Item[]>((resolve) => {
      let settled = false;
      const timer = scheduleTimer(() => {
        if (settled) return;
        settled = true;
        resolve([]);
      }, rackTimeoutMs);

      void task.then((items) => {
        if (settled) return;
        settled = true;
        clearTimeoutFn(timer);
        activeTimers.delete(timer);
        resolve(items);
      });
    });
  }

  function currentBrief(): Brief {
    const st = stateStore.get();
    return {
      gender: st.department ?? 'women',
      occasion: st.occasion ?? '',
      budget_usd: st.budget.given ?? 0,
      ...(lastBriefNotes ? { notes: lastBriefNotes } : {}),
      ...(st.ownPiece ? { own_piece: st.ownPiece } : {}),
      ...(lastBriefWeather ? { weather: lastBriefWeather } : {}),
    };
  }

  return {
    remember: llm.tool({
      description: 'Remember a concise preference, size, name, or detail about the shopper.',
      parameters: z.object({
        fact: z.string().describe('Short fact to remember about the shopper'),
      }),
      execute: wrapper.wrap('remember', async ({ fact }) => {
        stateStore.dispatch({ type: 'add_fact', fact });
        return `Remembered: ${fact.trim()}.`;
      }),
    }),

    set_department: llm.tool({
      description: "Set the shopper's department (men or women).",
      parameters: z.object({
        department: z.enum(['men', 'women']).describe('Shopper department'),
      }),
      execute: wrapper.wrap('set_department', async ({ department }) => {
        stateStore.dispatch({ type: 'set_department', department });
        wrapper.invalidate('set_department');
        return `Department set to ${department}.`;
      }),
    }),

    build_outfits: llm.tool({
      description:
        'Build three complete outfit looks for the shopper based on occasion and budget. Use this whenever the shopper asks for outfits or looks for an occasion, including a second occasion later in the call (e.g. "outfits for the pool" after a dinner look); keep the known budget unless they give a new one. Only one build may run at a time; once looks are on screen, call again only when the shopper asks for different looks or changes occasion or budget—handle passing style remarks by presenting what fits or using swap_piece.',
      parameters: z.object({
        occasion: z.string().describe('The event or occasion the shopper is dressing for'),
        budget_usd: z.number().describe('Total budget in US dollars'),
        notes: z.string().optional().describe('Optional style, color, or fit notes'),
        own_piece: z.string().optional().describe('Optional piece the shopper already owns'),
        where: z
          .string()
          .optional()
          .describe('City or location for the occasion; fill only when the shopper explicitly gave a place'),
        when: z
          .string()
          .optional()
          .describe('Date or day for the occasion; fill only when the shopper explicitly gave a date or day'),
      }),
      execute: wrapper.wrap(
        'build_outfits',
        async ({ occasion, budget_usd, notes, own_piece, where, when }, { toolCallId }) => {
        const department = stateStore.get().department;
        if (!department) {
          return 'Department is not set yet. Decide men or women yourself, call set_department first, then call build_outfits.';
        }

        // Budget gate: the first build waits for the shopper to give (or waive) a budget.
        if (options.answerGate && !stateStore.get().express && stateStore.get().budget.given === null) {
          options.onBudgetGate?.('checking');
          const gaveBudget = await waitUntil(() => shopperGaveBudget(stateStore.getRecentShopperTurns()));
          options.onBudgetGate?.(gaveBudget ? 'ok' : 'missing');
          if (!gaveBudget) {
            wrapper.invalidate();
            logFn(options.room, 'budget_gate', { occasion, budget_usd, blocked: true });
            options.onHeld?.('build_outfits');
            return BUDGET_GATE_HELD_TEXT;
          }
        }

        const budgetCapped = budget_usd > MAX_BUDGET_USD;
        const effectiveBudget = budgetCapped ? MAX_BUDGET_USD : budget_usd;
        const occasionNorm = normalizeOccasion(occasion);

        if (activeBuild !== null) {
          const materiallyDifferent =
            department !== activeBuild.department ||
            occasionNorm !== activeBuild.occasionNorm ||
            effectiveBudget !== activeBuild.budget;

          if (!materiallyDifferent) {
            logFn(options.room, 'build_skipped', {
              reason: 'build_in_progress',
              occasion,
              budget_usd: effectiveBudget,
              ...(notes ? { notes } : {}),
              active_occasion: activeBuild.occasion,
              active_budget_usd: activeBuild.budget,
            });
            const pref = notes?.trim();
            const prefHint = pref
              ? `Keep the new preference ("${pref}") in mind when presenting them, or use swap_piece once they land.`
              : 'Keep any new preference in mind when presenting them, or use swap_piece once they land.';
            return `Looks are already on their way for ${activeBuild.occasion} (${formatPrice(activeBuild.budget)} budget) — did not start a second build. ${prefHint}`;
          }

          logFn(options.room, 'build_skipped', {
            reason: 'superseded_by_new_brief',
            occasion: activeBuild.occasion,
            budget_usd: activeBuild.budget,
            new_occasion: occasion,
            new_budget_usd: effectiveBudget,
          });
          // Invalidate any in-flight background media from the superseded build.
          for (const num of new Set([1, 2, 3, ...outfitsByNumber.keys()])) {
            nextLookMediaVersion(num);
          }
        }

        buildGen += 1;
        const myGen = buildGen;
        activeBuild = {
          gen: myGen,
          department,
          occasion,
          occasionNorm,
          budget: effectiveBudget,
        };
        const isCurrentBuild = () => myGen === buildGen && !options.signal?.aborted;
        const buildCallStarted = nowFn();
        const finishSlowWork = beginSlowWork('build_outfits', toolCallId);

        try {
          lastBriefNotes = notes;

          const cleanWhere = typeof where === 'string' ? where.trim() : '';
          const cleanWhen = typeof when === 'string' ? when.trim() : '';
          const weatherLine =
            cleanWhere && cleanWhen
              ? await lookupWeatherForBrief(cleanWhere, cleanWhen)
              : undefined;
          if (!isCurrentBuild()) {
            return `Previous build for ${occasion} was superseded by a newer brief.`;
          }
          lastBriefWeather = weatherLine;

          stateStore.dispatch({
            type: 'set_brief',
            occasion,
            where: cleanWhere || null,
            when: cleanWhen || null,
            weather: weatherLine ?? null,
            budgetAsked: true,
            budgetGiven: effectiveBudget,
            ownPiece: own_piece ?? null,
          });

          const brief: Brief = {
            gender: department,
            occasion,
            budget_usd: effectiveBudget,
            ...(notes ? { notes } : {}),
            ...(own_piece ? { own_piece } : {}),
            ...(weatherLine ? { weather: weatherLine } : {}),
          };

          cancelWalk();
          options.walkthrough?.stop('build_outfits');
          const buildStarted = nowFn();
          const subtitle = `${occasion} · ${formatPrice(effectiveBudget)} budget`;
          const delivered = new Set<number>();
          const buildLookVersions = new Map<number, number>();
          const pageShowPromises: Promise<PageActionReply>[] = [];
          const shownOutfits: Outfit[] = [];

          const handleOutfit = (rawOutfit: Outfit, index: number) => {
            if (!isCurrentBuild()) return;
            const lookNumber =
              typeof rawOutfit.number === 'number' && Number.isFinite(rawOutfit.number)
                ? rawOutfit.number
                : index + 1;
            if (delivered.has(lookNumber)) return;
            delivered.add(lookNumber);

            const numbered: Outfit = { ...rawOutfit, number: lookNumber };
            const replace = shownOutfits.length === 0;
            if (replace) {
              options.revealSequencer?.cancel();
              outfitsByNumber.clear();
              tryOnJobs.clear();
              pickedLookVersions.clear();
              swapVersions.clear();
              swapRefreshMetaByVersion.clear();
              prewarmedVersions.clear();
              extrasStartedVersions.clear();
              extrasHandledKinds.clear();
              extrasStatusByVersion.clear();
              extrasUrlsByVersion.clear();
              extrasSettingByVersion.clear();
              orderController.invalidateReview();
            }
            outfitsByNumber.set(lookNumber, numbered);
            shownOutfits.push(numbered);

            stateStore.dispatch({
              type: 'set_looks',
              looks: [outfitToStateLook(numbered, lookNumber)],
              replace,
            });

            if (looksLandedAtTurn === null || looksLandedGen !== myGen) {
              looksLandedGen = myGen;
              looksLandedAtTurn = stateStore.getShopperTurnCount();
            }

            logFn(options.room, 'build_progress', {
              index,
              name: numbered.name,
              total: numbered.total,
              ms: Math.max(0, Math.round(nowFn() - buildStarted)),
            });

            pageShowPromises.push(
              page.send('showOutfits', {
                outfits: [numbered],
                replace,
                subtitle,
              }),
            );
            if (replace) {
              // At least one look is now on screen; cancel any queued build_outfits filler immediately.
              finishSlowWork();
            }

            startBackgroundMediaForLook(numbered);
            const ver = mediaVersionByLook.get(lookNumber);
            if (ver !== undefined) {
              buildLookVersions.set(lookNumber, ver);
            }
          };

          const handleCritique = (lookNumber: number, critique: Critique) => {
            if (!isCurrentBuild()) return;
            const expectedVer = buildLookVersions.get(lookNumber);
            if (expectedVer !== undefined && mediaVersionByLook.get(lookNumber) !== expectedVer) {
              return;
            }
            const stored = toLookCritique(critique);
            stateStore.dispatch({
              type: 'set_critique',
              look: lookNumber,
              critique: stored,
            });
            logFn(options.room, 'critique_seen', {
              outfit: lookNumber,
              score: stored.score,
              presentable: stored.presentable,
              issues: stored.issues,
              weak_piece: critique.weak_piece ?? null,
              ...(stored.error ? { error: stored.error } : {}),
            });
          };

          const result = await buildOutfitsFn(brief, {
            onOutfit: handleOutfit,
            onCritique: handleCritique,
            room: options.room,
          });

          if (!isCurrentBuild()) {
            return `Previous build for ${occasion} was superseded by a newer brief.`;
          }

          for (const [idx, outfit] of (result.outfits ?? []).entries()) {
            handleOutfit(outfit, idx);
          }

          const pageReplies = await Promise.all(pageShowPromises);
          finishSlowWork();
          if (!isCurrentBuild()) {
            return `Previous build for ${occasion} was superseded by a newer brief.`;
          }

          const pageConfirmed =
            pageReplies.length > 0 && pageReplies.every((reply) => reply.ok === true);
          const buildElapsedMs = Math.max(0, nowFn() - buildCallStarted);

          logFn(options.room, 'build_done', {
            source: result.source,
            timing: result.timing,
            problems: result.problems,
          });
          wrapper.invalidate('build_outfits');

          const sorted = Array.from(outfitsByNumber.values()).sort(
            (a, b) => (a.number ?? 0) - (b.number ?? 0),
          );

          const headerLines: string[] = [];
          if (pageConfirmed && buildElapsedMs < BUILD_OUTFITS_FILLER_DELAY_MS) {
            headerLines.push(FAST_BUILD_RESULT_PREFIX);
          }
          if (budgetCapped) {
            headerLines.push(
              `Budget was above $${MAX_BUDGET_USD} and was capped at $${MAX_BUDGET_USD}; drop one raised-eyebrow New York joke about the cap.`,
            );
          }
          if (pageConfirmed) {
            headerLines.push(
              `Built ${sorted.length} looks and they are now on screen. Call out your favourite and be honest if any piece is a budget compromise.`,
            );
            if (options.pickGate && !stateStore.get().express) {
              headerLines.push(PICK_GATE_BUILD_LINE);
            }
          } else {
            headerLines.push(
              `Built ${sorted.length} looks, but the page did not confirm displaying them yet.`,
            );
          }
          if (stateStore.get().express) {
            headerLines.push(
              'Express mode: name only your top pick in one sentence (at most 14 words) and call pick_outfit yourself without asking.',
            );
          }
          if (weatherLine) {
            headerLines.push(`Weather: ${weatherLine}`);
          }

          const critiquesNow = stateStore.get().critiques;
          const lookLines = sorted.map((outfit) => {
            const num = outfit.number ?? 1;
            const piecesText = outfit.pieces
              .map((p) => `${p.slot}: ${p.item.title} (${formatPrice(p.item.price)}, ${p.item.store})`)
              .join('; ');
            const swapNote = formatCritiqueSwapNote(critiquesNow[num]);
            const swapSuffix = swapNote ? ` ${swapNote}` : '';
            return `Look ${num} — ${outfit.name} (${formatPrice(outfit.total)}): ${outfit.difference} Pieces: ${piecesText}${swapSuffix}`;
          });

          const footerLines: string[] = [];
          if (Array.isArray(result.problems) && result.problems.length > 0) {
            footerLines.push(`Internal notes (do not read aloud): ${result.problems.join('; ')}`);
          }

          return [...headerLines, ...lookLines, ...footerLines].join('\n');
        } finally {
          finishSlowWork();
          if (activeBuild?.gen === myGen) {
            activeBuild = null;
          }
        }
      }),
    }),

    pick_outfit: llm.tool({
      description: 'Focus or highlight one of the three looks (1, 2, or 3) on screen.',
      parameters: z.object({
        outfit: outfitNumberSchema,
      }),
      execute: wrapper.wrap('pick_outfit', async ({ outfit: lookNumber }) => {
        const outfit = outfitsByNumber.get(lookNumber);
        if (!outfit) {
          return `Look ${lookNumber} does not exist. ${availableLookHint()}`;
        }

        if (options.pickGate && !stateStore.get().express && looksLandedAtTurn !== null) {
          const landedAt = looksLandedAtTurn;
          const shopperChose = await waitForShopperTurnAfter(landedAt);
          if (!shopperChose) {
            // Let a real pick through as soon as the shopper answers: drop this refusal from the
            // duplicate-call cache (invalidate with no name clears every entry, this one included).
            wrapper.invalidate();
            logFn(options.room, 'pick_gate', { outfit: lookNumber, blocked: true });
            return PICK_GATE_HELD_TEXT;
          }
        }

        stateStore.dispatch({ type: 'pick_look', look: lookNumber });
        const pickedVer = mediaVersionByLook.get(lookNumber);
        if (pickedVer !== undefined) {
          pickedLookVersions.add(lookVersionKey(lookNumber, pickedVer));
        }
        if (options.renderOnPick) ensureTryOnForLook(outfit);
        maybeStartExtrasForLook(lookNumber);
        wrapper.invalidate('pick_outfit');
        const reply = await page.send('highlight', { outfit: lookNumber, piece: null });

        const st = stateStore.get();
        const detailBySlot = Object.fromEntries(
          outfit.pieces.map((p) => [p.slot, extractHeroFact(p)]),
        );
        const walkthroughActive = Boolean(
          options.walkthrough &&
            !isExpressModeState(st) &&
            options.walkthrough.start(outfit, { detailBySlot }),
        );
        if (!walkthroughActive) {
          startHighlightWalk(outfit);
        }
        const tryOnInfo = st.tryOn[lookNumber];
        let tryOnText = 'Try-on has not started yet.';
        if (tryOnInfo?.status === 'ready') {
          tryOnText = 'Try-on is ready to reveal.';
        } else if (tryOnInfo?.status === 'rendering') {
          tryOnText = 'Try-on is still rendering.';
        } else if (tryOnInfo?.status === 'failed') {
          tryOnText = 'Try-on failed for this look.';
        }

        const heroes = selectHeroPieces(outfit.pieces);
        const heroSet = new Set(heroes);
        const heroLines = heroes.map(
          (p) =>
            `- HERO (${p.slot}): ${p.item.title} (${formatPrice(p.item.price)}, ${p.item.store}) — Detail: ${extractHeroFact(p)}`,
        );
        const otherPieces = outfit.pieces.filter((p) => !heroSet.has(p));
        const otherLine =
          otherPieces.length > 0
            ? `Other pieces already on screen (do not list them): ${otherPieces.map((p) => `${p.slot}: ${p.item.title}`).join('; ')}.`
            : null;

        const statusLine = reply.ok
          ? `Look ${lookNumber} — ${outfit.name} (${formatPrice(outfit.total)}) is highlighted on screen.`
          : `Look ${lookNumber} — ${outfit.name} (${formatPrice(outfit.total)}) was selected, though the page did not confirm highlighting it.`;

        const lookIdea = outfit.story?.trim() || outfit.difference?.trim() || outfit.name;
        const swapNote = formatCritiqueSwapNote(st.critiques[lookNumber]);

        const pickGuidance = st.express
          ? 'Express mode: call show_on_me as soon as the try-on is ready without asking, no extra talk.'
          : 'Say at most TWO sentences about the look (highlight the hero piece detail, do not list the other pieces on screen, never invent materials; total about ten seconds), and this same turn MUST end with the question: "Want to see it on you?" (ask about seeing it on them). If it is the weaker look, push back once before backing their choice.';

        return [
          `${statusLine} ${tryOnText}`,
          `Look idea: ${lookIdea}`,
          ...heroLines,
          ...(otherLine ? [otherLine] : []),
          ...(swapNote ? [swapNote] : []),
          walkthroughActive ? buildWalkthroughPickInstruction() : pickGuidance,
        ].join('\n');
      }),
    }),

    show_on_me: llm.tool({
      description: 'Reveal a virtual try-on of the chosen look (defaults to the picked look) on the shopper.',
      parameters: z.object({
        outfit: outfitNumberSchema.optional(),
      }),
      execute: wrapper.wrap('show_on_me', async ({ outfit: requestedOutfit }, { toolCallId }) => {
        const resolved = resolveLook(requestedOutfit);
        if (!resolved) {
          return `No look selected to try on. ${availableLookHint()}`;
        }

        const { lookNum, outfit } = resolved;
        let job = tryOnJobs.get(lookNum);
        let tryOnInfo = stateStore.get().tryOn[lookNum];

        if (!tryOnInfo && !job) {
          job = ensureTryOnForLook(outfit);
          tryOnInfo = stateStore.get().tryOn[lookNum];
        }

        const currentSnap = options.getSnapshot?.() ?? null;
        const renderedOnModel = job ? !job.hadSnapshot : !currentSnap;
        const cameraOffFallbackNote = renderedOnModel
          ? ' Camera is off (stand-in model render); turning the camera on lets you show it on them.'
          : '';

        if (tryOnInfo?.status === 'rendering' && job) {
          // Rendered on pick, the image is at most a few seconds away: no long story over it.
          const finishSlowWork = beginSlowWork(
            'show_on_me',
            toolCallId,
            options.renderOnPick ? { initialDelayMs: RENDER_ON_PICK_FILLER_DELAY_MS } : undefined,
          );
          try {
            const outcome = await waitForJobWithTimeout(job, tryOnTimeoutMs);
            if (outcome === 'timeout') {
              return `The fitting room is jammed right now for Look ${lookNum} (${outfit.name}) and the try-on timed out. Brush it off with New York sass and pitch the flat-lay and individual pieces instead.${cameraOffFallbackNote}`;
            }
            tryOnInfo = stateStore.get().tryOn[lookNum];
          } finally {
            finishSlowWork();
          }
        }

        if (tryOnInfo?.status === 'ready' && tryOnInfo.url) {
          const reply = await page.send('reveal', { outfit: lookNum, url: tryOnInfo.url });
          if (reply.ok) {
            stateStore.dispatch({ type: 'mark_revealed', look: lookNum });

            const currentVer = mediaVersionByLook.get(lookNum);
            const verKey = currentVer !== undefined ? lookVersionKey(lookNum, currentVer) : null;
            if (verKey && swapVersions.has(verKey) && !extrasStartedVersions.has(verKey)) {
              maybeStartExtrasForLook(lookNum, { allowAfterSwap: true });
            }
            const stNow = stateStore.get();
            const tracked = verKey ? extrasStatusByVersion.get(verKey) : undefined;
            const trackedUrls = verKey ? extrasUrlsByVersion.get(verKey) : undefined;
            const extrasNow = stNow.tryOnExtras[lookNum];

            const sceneStatus: ExtraAssetStatus =
              tracked?.scene ?? (extrasNow?.scene ? 'ready' : 'absent');
            const videoStatus: ExtraAssetStatus =
              tracked?.video ?? (extrasNow?.video ? 'ready' : 'absent');
            const sceneUrl = trackedUrls?.scene ?? extrasNow?.scene;
            const videoUrl = trackedUrls?.video ?? extrasNow?.video;

            const moreBeatsComing =
              sceneStatus === 'ready' ||
              sceneStatus === 'pending' ||
              videoStatus === 'ready' ||
              videoStatus === 'pending';

            const setting =
              deriveFallbackSetting(stNow.occasion ?? '', stNow.where ?? undefined) ||
              (verKey ? (extrasSettingByVersion.get(verKey) ?? '') : '');

            const studioLine =
              options.revealSequencer?.startStudio({
                outfit: lookNum,
                version: currentVer,
                setting,
                scene: sceneStatus,
                video: videoStatus,
                ...(sceneUrl ? { sceneUrl } : {}),
                ...(videoUrl ? { videoUrl } : {}),
                sizesAlreadyPrompted: !moreBeatsComing,
                getSizesInstruction: () =>
                  buildShowOnMeSizesOnlyInstruction(
                    outfitsByNumber.get(lookNum) ?? outfit,
                    stateStore.get().sizes,
                    stateStore.get().express,
                  ),
              }) ?? buildStudioRevealLine(studioRevealCursor++);

            if (moreBeatsComing) {
              if (renderedOnModel) {
                return `Look ${lookNum} (${outfit.name}) is now revealed on screen on a model because the camera is off. Say the look is on screen on a model and that turning the camera on lets you show it on them; never say you cannot overlay it. Open with "${studioLine}" as your very first words—zero lead-in or "let's see how this comes together" wind-up—then react to the studio shot in ONE short line with loud New York friend energy, and do not ask for sizes yet—more views of this look are coming right up.`;
              }
              return `Try-on for Look ${lookNum} (${outfit.name}) is now revealed on screen. Open with "${studioLine}" as your very first words—zero lead-in or "let's see how this comes together" wind-up—then react to the studio shot in ONE short line with loud New York friend energy, and do not ask for sizes yet—more views of this look are coming right up.`;
            }

            const sizeNextStep = buildShowOnMeSizeNextStep(outfit, stNow.sizes, stNow.express);
            if (renderedOnModel) {
              return `Look ${lookNum} (${outfit.name}) is now revealed on screen on a model because the camera is off. Say the look is on screen on a model and that turning the camera on lets you show it on them; never say you cannot overlay it. Open with "${studioLine}" ${sizeNextStep}`;
            }
            return `Try-on for Look ${lookNum} (${outfit.name}) is now revealed on screen. Open with "${studioLine}" ${sizeNextStep}`;
          }
          return renderedOnModel
            ? `Try-on for Look ${lookNum} (on a model because the camera is off) is ready, but the page did not confirm revealing it.`
            : `Try-on for Look ${lookNum} is ready, but the page did not confirm revealing it.`;
        }

        return `The fitting room is jammed right now for Look ${lookNum} (${outfit.name}). Brush it off with New York sass and pitch the flat-lay and individual pieces instead.${cameraOffFallbackNote}`;
      }),
    }),

    swap_piece: llm.tool({
      description:
        'Swap a single piece in a look (defaults to the picked look) either for a numbered pick from the last search_products result or for something matching the request.',
      parameters: z.object({
        outfit: outfitNumberSchema.optional(),
        slot: slotSchema,
        request: z
          .string()
          .optional()
          .describe('What the shopper wants instead for this piece (optional when pick is given)'),
        pick: z
          .number()
          .int()
          .optional()
          .describe('1-based result number from the last search_products call to swap in that exact product'),
      }),
      execute: wrapper.wrap(
        'swap_piece',
        async ({ outfit: requestedOutfit, slot, request, pick: pickArg }, { toolCallId }) => {
        const resolved = resolveLook(requestedOutfit);
        if (!resolved) {
          return `No look selected for a swap. ${availableLookHint()}`;
        }

        // A swap that names a product from the last search uses that exact product.
        let pick = pickArg;
        if (pick === undefined && typeof request === 'string' && request.trim() && lastSearchItems.length > 0) {
          const idx = matchSearchItem(request, lastSearchItems);
          if (idx >= 0) {
            pick = idx + 1;
            logFn(options.room, 'swap_request_matched', { request, pick, title: lastSearchItems[idx]!.title });
          }
        }

        // Swap gate: a product from the search goes on the look only after the shopper has
        // spoken since those results appeared (her own "should we swap it in?" needs an answer).
        if (pick !== undefined && options.answerGate && !stateStore.get().express && lastSearchShopperTurn >= 0) {
          const since = lastSearchShopperTurn;
          const agreed = await waitUntil(() => stateStore.getShopperTurnCount() > since);
          if (!agreed) {
            wrapper.invalidate();
            logFn(options.room, 'swap_gate', { pick, blocked: true });
            options.onHeld?.('swap_piece');
            return SWAP_GATE_HELD_TEXT;
          }
        }

        const { lookNum, outfit } = resolved;
        const existingPiece = findPieceInOutfit(outfit, slot);
        const targetSlot = existingPiece?.slot ?? slot;
        const isPickedLook = stateStore.get().pickedLook === lookNum;
        const started = nowFn();

        if (pick !== undefined) {
          if (lastSearchItems.length === 0) {
            return 'NOT DONE: There is no recent product search to pick from. Call search_products first, then call swap_piece with a valid pick number.';
          }
          if (!Number.isInteger(pick) || pick < 1 || pick > lastSearchItems.length) {
            return `NOT DONE: Pick ${pick} is out of range (last search returned ${lastSearchItems.length} ${lastSearchItems.length === 1 ? 'result' : 'results'}). Call search_products first or pick a number from 1 to ${lastSearchItems.length}.`;
          }
        }

        const cleanRequest = typeof request === 'string' ? request.trim() : '';
        if (pick === undefined && !cleanRequest) {
          return 'NOT DONE: Provide either a request describing the replacement piece or a pick number from search_products.';
        }

        const finishSlowWork =
          pick === undefined ? beginSlowWork('swap_piece', toolCallId) : () => {};

        try {
          let updatedOutfit: Outfit;
          let newItem: Item | undefined;
          let swapNote: string | undefined;

          if (pick !== undefined) {
            const pickedItem = lastSearchItems[pick - 1]!;
            const newPiece: Piece = existingPiece
              ? { ...existingPiece, item: pickedItem }
              : { slot: targetSlot, item: pickedItem, why: '' };
            const pieces = existingPiece
              ? outfit.pieces.map((p) => (p === existingPiece ? newPiece : p))
              : [...outfit.pieces, newPiece];
            const recomputedTotal = roundMoney(
              pieces.reduce(
                (sum, p) => sum + (Number.isFinite(p.item.price) ? p.item.price : 0),
                0,
              ),
            );
            updatedOutfit = { ...outfit, number: lookNum, pieces, total: recomputedTotal };
            newItem = pickedItem;
          } else {
            const knownSizes = stateStore.get().sizes;
            const swapSizes: SwapSizes = {};
            const topSize =
              knownSizes.top?.trim() || knownSizes.dress?.trim() || knownSizes.layer?.trim();
            if (topSize) swapSizes.top = topSize;
            if (knownSizes.bottom?.trim()) swapSizes.bottom = knownSizes.bottom.trim();
            if (knownSizes.shoes?.trim()) swapSizes.shoes = knownSizes.shoes.trim();
            const hasSwapSizes = Object.keys(swapSizes).length > 0;
            const swapResult = await swapPieceFn(outfit, targetSlot, cleanRequest, currentBrief(), {
              room: options.room,
              ...(hasSwapSizes ? { sizes: swapSizes } : {}),
            });
            updatedOutfit = { ...swapResult.outfit, number: lookNum };
            newItem = swapResult.piece?.item;
            swapNote = swapResult.note;
          }

          const ms = Math.max(0, Math.round(nowFn() - started));

          outfitsByNumber.set(lookNum, updatedOutfit);
          stateStore.dispatch({
            type: 'update_look',
            look: outfitToStateLook(updatedOutfit, lookNum),
          });

          const reply = await page.send('updateOutfit', {
            outfit: lookNum,
            data: updatedOutfit,
            slot: targetSlot,
          });

          options.revealSequencer?.cancel(lookNum);
          startBackgroundMediaForLook(updatedOutfit, {
            isSwap: true,
            autoRevealOnReady: isPickedLook,
            swappedPieceTitle: newItem?.title ?? targetSlot,
            swappedSlot: targetSlot,
          });
          orderController.invalidateReview();
          wrapper.invalidate('swap_piece');

          logFn(options.room, 'swap', {
            outfit: lookNum,
            slot: targetSlot,
            request: cleanRequest || (newItem?.title ?? ''),
            ...(pick !== undefined ? { pick } : {}),
            ms,
            title: newItem?.title ?? null,
            price: newItem?.price ?? null,
            store: newItem?.store ?? null,
            total: updatedOutfit.total,
            ...(swapNote ? { note: swapNote } : {}),
          });

          const pieceDesc = newItem
            ? `${newItem.title} (${formatPrice(newItem.price)}, ${newItem.store})`
            : targetSlot;
          const screenStatus = reply.ok
            ? `Updated Look ${lookNum} on screen`
            : `Updated Look ${lookNum} (page did not confirm the visual update)`;
          const notePart = swapNote ? ` Note: ${swapNote}` : '';
          const sayExactNamePart = newItem?.title
            ? ` Say the exact product name "${newItem.title}".`
            : '';
          const waitTwentySecPart = isPickedLook
            ? ' Say now, in one short line, that you are putting the new piece on them and it takes about twenty seconds.'
            : '';
          const baseResult = `${screenStatus}: ${targetSlot} is now ${pieceDesc}. New look total: ${formatPrice(updatedOutfit.total)}.${notePart}${sayExactNamePart}${waitTwentySecPart} Try-on and flat-lay are refreshing.`;

          const bagLookKey = `${buildGen}:${lookNum}`;
          if (baggedLookTotals.has(bagLookKey)) {
            return `NOT IN THE BAG YET: the new ${targetSlot} is only on screen. Call add_to_bag again now with the sizes already known (ask only for a size that is truly missing for the new piece), and never say it is in the bag or give a bag total until add_to_bag returns. ${baseResult}`;
          }

          return baseResult;
        } finally {
          finishSlowWork();
        }
      }),
    }),

    show_product: llm.tool({
      description: 'Open product details for a single piece in a look (defaults to the picked look).',
      parameters: z.object({
        outfit: outfitNumberSchema.optional(),
        slot: slotSchema,
      }),
      execute: wrapper.wrap('show_product', async ({ outfit: requestedOutfit, slot }) => {
        const resolved = resolveLook(requestedOutfit);
        if (!resolved) {
          return `No look selected to inspect. ${availableLookHint()}`;
        }

        const { lookNum, outfit } = resolved;
        const piece = findPieceInOutfit(outfit, slot);
        if (!piece) {
          const slots = outfit.pieces.map((p) => p.slot).join(', ');
          return `Look ${lookNum} does not have a ${slot} piece. Available slots in Look ${lookNum}: ${slots}.`;
        }

        let images: string[] = [];
        if (typeof mediaProductImagesFn === 'function') {
          try {
            const fetched = await mediaProductImagesFn(piece.item);
            if (Array.isArray(fetched)) {
              images = fetched
                .map((u) => sanitizePageMediaUrl(u))
                .filter((u): u is string => u !== null);
            }
          } catch {
            images = [];
          }
        }
        if (images.length === 0) {
          try {
            const storeMod = await loadStoreModuleFn();
            if (
              typeof storeMod?.productImages === 'function' &&
              storeMod.productImages !== mediaProductImagesFn
            ) {
              const storeFetched = await storeMod.productImages(piece.item);
              if (Array.isArray(storeFetched)) {
                images = storeFetched
                  .map((u) => sanitizePageMediaUrl(u))
                  .filter((u): u is string => u !== null);
              }
            }
          } catch {
            images = [];
          }
        }
        if (images.length === 0) {
          const fallbackImg = sanitizePageMediaUrl(piece.item.image);
          if (fallbackImg) {
            images = [fallbackImg];
          }
        }

        const details = deriveProductDetails(piece.item.description);
        const reply = await page.send('showProduct', {
          item: piece.item,
          images,
          slot: piece.slot,
          why: piece.why,
          sizes: piece.item.sizes,
          details,
          description: piece.item.description,
        });

        const sizesText =
          piece.item.sizes.length > 0 ? piece.item.sizes.join(', ') : 'sizes not listed';
        const descText = piece.item.description?.trim() || 'No store description provided.';
        const statusLine = reply.ok
          ? `Showing product page on screen for Look ${lookNum} ${piece.slot}:`
          : `Loaded product details for Look ${lookNum} ${piece.slot} (page did not confirm opening the drawer):`;

        return [
          `${statusLine} ${piece.item.title} — ${formatPrice(piece.item.price)} at ${piece.item.store}.`,
          `Sizes in stock: ${sizesText}.`,
          `Description (state materials/construction strictly from this text only): ${descText}`,
          `Why it works in the look: ${piece.why}`,
        ].join('\n');
      }),
    }),

    hide_product: llm.tool({
      description: 'Close the currently open product detail drawer.',
      execute: wrapper.wrap('hide_product', async () => {
        const reply = await page.send('hideProduct', {});
        return reply.ok
          ? 'Closed the product view on screen.'
          : 'Tried to close the product view, though the page did not confirm.';
      }),
    }),

    show_all_looks: llm.tool({
      description: 'Return the screen to showing all three looks side by side.',
      execute: wrapper.wrap('show_all_looks', async () => {
        cancelWalk();
        options.revealSequencer?.cancel();
        stateStore.dispatch({ type: 'pick_look', look: null });
        const reply = await page.send('showAll', {});
        return reply.ok
          ? 'Showing all looks side by side on screen.'
          : 'Switched back to all looks, though the page did not confirm.';
      }),
    }),

    show_rack: llm.tool({
      description:
        'Pull up single items matching the style the shopper is currently wearing on camera. Call at most once per call right after your opening one-sentence read of their outfit.',
      parameters: z.object({
        style: z
          .string()
          .describe('2 to 5 words naming the vibe you see, e.g. "relaxed streetwear"'),
        queries: z
          .array(z.string())
          .describe(
            '2 or 3 short store search queries for single items in that style, e.g. ["oversized grey hoodie", "washed cargo pants"]',
          ),
        department: z
          .enum(['men', 'women'])
          .describe('Which department the clothes they are wearing come from'),
      }),
      execute: wrapper.wrap(
        'show_rack',
        async ({ style, queries, department }) => {
          if (rackCalled) {
            return 'Rack already shown.';
          }
          if (stateStore.get().express) {
            return 'Express mode is on: skipped the rack. Ask only for missing details (occasion, budget, sizes) in one short sentence or build right away.';
          }
          rackCalled = true;

          const started = nowFn();
          const cleanStyle = style.trim();
          const cleanQueries = (Array.isArray(queries) ? queries : [])
            .map((q) => (typeof q === 'string' ? q.trim() : ''))
            .filter(Boolean);

          let cachedStoreMod: StoreModuleLike | null | undefined;
          const getStoreMod = async (): Promise<StoreModuleLike | null> => {
            if (cachedStoreMod === undefined) {
              try {
                cachedStoreMod = await loadStoreModuleFn();
              } catch {
                cachedStoreMod = null;
              }
            }
            return cachedStoreMod;
          };

          let searchFn = options.deps?.searchProducts;
          if (!searchFn) {
            const storeMod = await getStoreMod();
            if (typeof storeMod?.searchMixed === 'function') {
              searchFn = storeMod.searchMixed;
            } else if (typeof storeMod?.search === 'function') {
              searchFn = storeMod.search;
            }
          }

          let searchByPhotoFn: SearchByPhotoFn | undefined;
          if (options.deps && 'searchByPhoto' in options.deps) {
            searchByPhotoFn = options.deps.searchByPhoto ?? undefined;
          } else {
            const storeMod = await getStoreMod();
            searchByPhotoFn = resolveSearchByPhoto(storeMod);
          }

          let frameJpeg: Uint8Array | null = null;
          if (typeof options.getLatestFrameJpeg === 'function') {
            try {
              const candidate = options.getLatestFrameJpeg();
              if (candidate && candidate.byteLength > 0) {
                frameJpeg = candidate;
              }
            } catch {
              frameJpeg = null;
            }
          }

          const usePhoto = Boolean(searchByPhotoFn && frameJpeg);

          logFn(options.room, 'rack_start', {
            style: cleanStyle,
            queries: cleanQueries,
            department,
            photo: usePhoto,
          });

          const textPromises = cleanQueries.map((q) =>
            searchFn
              ? runRackQueryWithTimeout(() => searchFn(q, department, { limit: 8 }))
              : Promise.resolve<Item[]>([]),
          );

          const photoPromise: Promise<Item[]> =
            usePhoto && searchByPhotoFn && frameJpeg
              ? runRackQueryWithTimeout(() =>
                  searchByPhotoFn(frameJpeg, department, { limit: MAX_RACK_ITEMS }),
                )
              : Promise.resolve<Item[]>([]);

          const [photoItems, ...queryItemLists] = await Promise.all([
            photoPromise,
            ...textPromises,
          ]);

          const merged: Item[] = [];
          const seenIds = new Set<string>();
          const seenUrls = new Set<string>();

          const tryAdd = (item: Item | undefined | null): boolean => {
            if (!item || typeof item !== 'object') return false;
            if (sanitizePageMediaUrl(item.image) === null) return false;
            const id = typeof item.id === 'string' ? item.id.trim() : '';
            const url = typeof item.url === 'string' ? item.url.trim().toLowerCase() : '';
            if ((id && seenIds.has(id)) || (url && seenUrls.has(url))) {
              return false;
            }
            if (id) seenIds.add(id);
            if (url) seenUrls.add(url);
            merged.push(item);
            return true;
          };

          // Alice's own searches name what she sees ("button down shirt", "chinos"), so they lead.
          // Camera-photo matches lean toward whatever the stores stock most (often streetwear),
          // so they get at most a third of the rack, then fill any gaps.
          const photoSlots = Math.min(RACK_PHOTO_SLOTS, photoItems.length);
          const cursors = queryItemLists.map(() => 0);
          const fillFromQueries = (limit: number) => {
            while (merged.length < limit) {
              let addedInRound = false;
              for (let qi = 0; qi < queryItemLists.length && merged.length < limit; qi += 1) {
                const list = queryItemLists[qi]!;
                while (cursors[qi]! < list.length) {
                  const candidate = list[cursors[qi]!]!;
                  cursors[qi] = cursors[qi]! + 1;
                  if (tryAdd(candidate)) {
                    addedInRound = true;
                    break;
                  }
                }
              }
              if (!addedInRound) break;
            }
          };
          fillFromQueries(MAX_RACK_ITEMS - photoSlots);
          let photoCursor = 0;
          const fillFromPhoto = (limit: number) => {
            while (merged.length < limit && photoCursor < photoItems.length) {
              tryAdd(photoItems[photoCursor]);
              photoCursor += 1;
            }
          };
          fillFromPhoto(MAX_RACK_ITEMS);
          fillFromQueries(MAX_RACK_ITEMS);

          const perQueryCounts = queryItemLists.map((list) => list.length);
          const ms = Math.max(0, Math.round(nowFn() - started));

          logFn(options.room, 'rack_done', {
            items: merged.length,
            ms,
            per_query: perQueryCounts,
            photo_items: photoItems.length,
          });

          if (merged.length === 0) {
            return 'NOT DONE: nothing came back. Skip the rack and ask what the occasion is.';
          }

          await page.send('showSearch', {
            query: cleanStyle,
            items: merged,
            title: 'On the racks for you',
            rack: true,
          });

          return `Rack is on screen: ${merged.length} items in ${cleanStyle}. Say one short line that you pulled a few things off the racks that go with what they have on (never say "they're in"), then ask: dressing for an occasion, or hunting for one specific item? If you already said this line or asked that question, stay silent and do not repeat it.`;
        },
        { dedupe: false },
      ),
    }),

    search_products: llm.tool({
      description:
        'Search the store catalog for one specific kind of item the shopper names (e.g. "black loafers", "a linen shirt"). Never use it for outfits or looks for an occasion: that is build_outfits.',
      parameters: z.object({
        query: z.string().describe('Product search query'),
        max_price: z.number().optional().describe('Optional maximum price in US dollars'),
      }),
      execute: wrapper.wrap('search_products', async ({ query, max_price }, { toolCallId }) => {
        const finishSlowWork = beginSlowWork('search_products', toolCallId);
        try {
          let searchFn = options.deps?.searchProducts;
          if (!searchFn) {
            const storeMod = await loadStoreModuleFn();
            if (typeof storeMod?.searchMixed === 'function') {
              searchFn = storeMod.searchMixed;
            } else if (typeof storeMod?.search === 'function') {
              searchFn = storeMod.search;
            }
          }

          if (!searchFn) {
            return 'Standalone product search is not available yet. Pivot back to the curated looks with attitude or offer to swap a piece in one of them.';
          }

          const gender: Gender = stateStore.get().department ?? 'women';
          const searchOpts: SearchOpts = { limit: 8 };
          if (max_price !== undefined) {
            searchOpts.maxPrice = max_price;
          }

          const res = await searchFn(query, gender, searchOpts);
          const items = Array.isArray(res?.items) ? res.items : [];
          lastSearchItems = items.slice(0, 8);
          lastSearchShopperTurn = stateStore.getShopperTurnCount();
          wrapper.invalidate('search_products');
          const reply = await page.send('showSearch', { query, items });

          if (items.length === 0) {
            return `Nothing in stock matched "${query}"${max_price !== undefined ? ` under ${formatPrice(max_price)}` : ''}. Shrug it off and steer them back to the curated looks.`;
          }

          const list = lastSearchItems
            .map((item, idx) => `${idx + 1}. ${item.title} (${formatPrice(item.price)}, ${item.store})`)
            .join('; ');
          const screenNote = reply.ok
            ? `Shown ${items.length} results for "${query}" on screen:`
            : `Found ${items.length} results for "${query}" (page did not confirm displaying them):`;

          return `${screenNote} ${list}`;
        } finally {
          finishSlowWork();
        }
      }),
    }),

    add_to_bag: llm.tool({
      description: orderController.purchaseReady
        ? 'Add a look (defaults to the picked look) to the shopping bag straight away as soon as the shopper gives sizes and asks to bag, passing every known size. Never hold back the whole bag over one unavailable or missing size—baggable pieces go in and unavailable or unknown-size pieces are reported as not added. After the one short sizes clause, STOP and say nothing else until the tool result arrives; never state what is in the bag, never state a total, and never read out anything that looks like a tool call or tool output before the result. What is in the bag and the total come only from the result text. When the shopper gives a missing size after PARTLY DONE or NOT DONE, call add_to_bag again immediately with all known sizes, no question first.'
        : 'Add a look (defaults to the picked look) to the shopping bag straight away as soon as the shopper gives sizes and asks to bag, passing every known size. Never hold back the whole bag over one unavailable or missing size—baggable pieces go in and unavailable or unknown-size pieces are reported as not added. After the one short sizes clause, STOP and say nothing else until the tool result arrives; never state what is in the bag, never state a total, and never read out anything that looks like a tool call or tool output before the result. What is in the bag and the total come only from the result text. When the shopper gives a missing size after PARTLY DONE or NOT DONE, call add_to_bag again immediately with all known sizes, no question first.',
      parameters: z.object({
        outfit: outfitNumberSchema.optional(),
        sizes: z
          .record(z.string(), z.string())
          .describe(
            'Map of piece slot to the exact size the shopper said—preserve half sizes, widths, and waist with inseam, e.g. {"top": "medium", "bottom": "30x34", "shoes": "8.5 wide"}. A new size for a slot replaces the remembered size for that slot.',
          ),
      }),
      execute: wrapper.wrap(
        'add_to_bag',
        async ({ outfit: requestedOutfit, sizes }, { toolCallId }) => {
        orderController.invalidateReview();
        const resolved = resolveLook(requestedOutfit);
        if (!resolved) {
          return `NOT DONE: No look selected to add to the bag. ${availableLookHint()}`;
        }

        const { lookNum, outfit } = resolved;
        const gender: Gender = stateStore.get().department ?? 'women';

        // Safety net (Requirement 2): extract core sizes from recent shopper turns (voice & typed).
        const shopperTurns = options.getShopperTurns
          ? options.getShopperTurns()
          : stateStore.getRecentShopperTurns();
        const speechSizes = extractLatestSizesFromTurns(shopperTurns);

        const modelPassedCore: Partial<Record<CoreSizeSlot, string>> = {};
        if (sizes && typeof sizes === 'object') {
          for (const [rawSlot, rawVal] of Object.entries(sizes)) {
            const norm = normalizeSlotKey(rawSlot);
            const val = typeof rawVal === 'string' ? rawVal.trim() : '';
            if (val && (norm === 'top' || norm === 'bottom' || norm === 'shoes')) {
              modelPassedCore[norm] = val;
            }
          }
        }

        const prevRememberedSizes = stateStore.get().sizes;
        const recoveredFromSpeech: Record<string, string> = {};
        for (const slot of CORE_SIZE_SLOTS) {
          const modelVal = modelPassedCore[slot];
          const speechVal = speechSizes[slot];
          if (modelVal !== undefined && speechVal !== undefined) {
            if (!areSizesEquivalent(slot, modelVal, speechVal)) {
              logFn(options.room, 'size_mismatch', {
                slot,
                model: modelVal,
                shopper: speechVal,
              });
            }
          } else if (modelVal === undefined && !prevRememberedSizes[slot] && speechVal !== undefined) {
            recoveredFromSpeech[slot] = speechVal;
          }
        }

        const mergedIncoming: Record<string, string> = {
          ...recoveredFromSpeech,
          ...(sizes ?? {}),
        };
        if (Object.keys(mergedIncoming).length > 0) {
          const changed = stateStore.dispatch({ type: 'merge_sizes', sizes: mergedIncoming });
          if (changed.length > 0) {
            wrapper.invalidate('add_to_bag');
          }
        }

        const rememberedSizes = stateStore.get().sizes;
        const resolution = resolveOutfitSizes(outfit, rememberedSizes, gender);
        const { resolvedSizes, missingSlots, inferred } = resolution;
        let inferredJacket = resolution.inferredJacket;
        let inferredBelt = resolution.inferredBelt;

        const baggablePieces: Piece[] = [];
        const preSkippedMissing: SkippedMissingLine[] = [];
        for (const piece of outfit.pieces) {
          if (pieceNeedsSizeAndMissing(piece, resolvedSizes)) {
            preSkippedMissing.push({
              store: piece.item.store,
              line: {
                title: piece.item.title,
                slot: piece.slot,
                image: piece.item.image,
                price: Number.isFinite(piece.item.price) ? piece.item.price : 0,
                size: null,
                reason: missingSizeReasonForPiece(piece),
              },
            });
          } else {
            baggablePieces.push(piece);
          }
        }

        const hasAnyShopperSize = Object.keys(rememberedSizes).length > 0;
        if (missingSlots.length > 0 && (baggablePieces.length === 0 || !hasAnyShopperSize)) {
          return `NOT DONE: Still need sizes for: ${missingSlots.join(', ')}. Ask for just those in one question, then call add_to_bag again.`;
        }

        const dedupeKey = stableStringify({
          buildGen,
          mediaVersion: mediaVersionByLook.get(lookNum) ?? 0,
          outfit: lookNum,
          pieces: outfit.pieces.map((p) => ({
            slot: p.slot,
            id: p.item.id,
            variant_id: p.item.variant_id,
            size: resolvedSizes[p.slot.toLowerCase()] ?? null,
          })),
        });

        const earlier = baggedResults.get(dedupeKey);
        if (earlier) {
          if (earlier.startsWith('PARTLY DONE:')) {
            return `PARTLY DONE: Already tried these exact sizes. ${earlier.replace(/^PARTLY DONE:\s*/, '')}`;
          }
          return `Already in the bag. ${earlier}`;
        }

        const bagLookKey = `${buildGen}:${lookNum}`;

        const computeBagTotals = (excludeKey: string): {
          otherLooksTotal: number;
          currentTotal: number;
        } => {
          const maxByKey = new Map<string, number>();
          for (const [key, amount] of baggedLookTotals.entries()) {
            if (Number.isFinite(amount) && amount > 0) {
              maxByKey.set(key, amount);
            }
          }
          for (const entry of pendingBagReservations.values()) {
            if (Number.isFinite(entry.amount) && entry.amount > 0) {
              const prev = maxByKey.get(entry.key) ?? 0;
              if (entry.amount > prev) {
                maxByKey.set(entry.key, entry.amount);
              }
            }
          }
          let otherLooksTotal = 0;
          let currentTotal = 0;
          for (const [key, amount] of maxByKey.entries()) {
            currentTotal = roundMoney(currentTotal + amount);
            if (key !== excludeKey) {
              otherLooksTotal = roundMoney(otherLooksTotal + amount);
            }
          }
          return { otherLooksTotal, currentTotal };
        };

        const formatBagCeilingNotDone = (
          lookAmount: number,
          projectedTotal: number,
          otherTotal: number,
          currentTotal: number,
        ): string => {
          if (otherTotal > 0) {
            const shownCurrent = currentTotal > 0 ? currentTotal : otherTotal;
            return `NOT DONE: Adding Look ${lookNum} (${formatPrice(lookAmount)}) would bring the bag total across this call to ${formatPrice(projectedTotal)}, which exceeds the ${formatPrice(MAX_BUDGET_USD)} cap (current bag total is ${formatPrice(shownCurrent)}). Tell the shopper plainly with a raised eyebrow that bags are capped at $10,000 and offer to swap pieces to stay under the cap.`;
          }
          return `NOT DONE: Look ${lookNum} (${formatPrice(lookAmount)}) exceeds the ${formatPrice(MAX_BUDGET_USD)} bag cap. Tell the shopper plainly with a raised eyebrow that bags are capped at $10,000 and offer to swap pieces for a lower total.`;
        };

        const isFullOutfit = baggablePieces.length === outfit.pieces.length;
        const estimatedPiecesTotal = roundMoney(
          baggablePieces.reduce(
            (sum, p) => sum + (Number.isFinite(p.item.price) && p.item.price > 0 ? p.item.price : 0),
            0,
          ),
        );
        const rawOutfitTotal =
          Number.isFinite(outfit.total) && outfit.total > 0 ? roundMoney(outfit.total) : 0;
        const estimatedLookTotal = isFullOutfit
          ? Math.max(estimatedPiecesTotal, rawOutfitTotal)
          : estimatedPiecesTotal;
        const preTotals = computeBagTotals(bagLookKey);
        const estimatedRunningTotal = roundMoney(preTotals.otherLooksTotal + estimatedLookTotal);
        if (estimatedRunningTotal > MAX_BUDGET_USD) {
          return formatBagCeilingNotDone(
            estimatedLookTotal,
            estimatedRunningTotal,
            preTotals.otherLooksTotal,
            preTotals.currentTotal,
          );
        }

        let activeOutfit: Outfit = isFullOutfit
          ? outfit
          : { ...outfit, pieces: baggablePieces, total: estimatedPiecesTotal };

        const reservationId = Symbol(`bag:${bagLookKey}`);
        pendingBagReservations.set(reservationId, {
          key: bagLookKey,
          amount: estimatedLookTotal,
        });
        try {
          let addToBagFn = options.deps?.addToBag;
        let usedMock = false;
        let storeImportFailed = false;
        if (!addToBagFn) {
          const storeMod = await loadStoreModuleFn();
          if (storeMod === null) {
            storeImportFailed = true;
          } else if (typeof storeMod.addToBag === 'function') {
            addToBagFn = storeMod.addToBag;
          }
        }

        let bagOut: BagOut;
        if (addToBagFn) {
          bagOut = await addToBagFn(activeOutfit, resolvedSizes, gender);
        } else if (storeImportFailed) {
          usedMock = true;
          bagOut = mockAddToBag(activeOutfit, resolvedSizes, gender);
        } else {
          return 'NOT DONE: Store shopping bag is not available right now. Do not claim the bag is ready.';
        }

        let bagPayload = bagOutToPagePayload(bagOut, activeOutfit, resolvedSizes);
        let rawSummary = typeof bagOut.summary === 'string' ? bagOut.summary.trim() : '';
        let isNotDoneSummary = /^NOT DONE:/i.test(rawSummary);
        const extraSkippedMissing: SkippedMissingLine[] = [...preSkippedMissing];

        // If store returned NOT DONE for non-core items whose Item.sizes was empty
        // (e.g. multi-size belt/accessory discovered at Shopify lookup), infer from the store's
        // size preview so we never ask the shopper for jacket/belt/accessory sizes.
        if (!usedMock && addToBagFn && isNotDoneSummary) {
          const storeMissingLines = bagPayload.stores.flatMap((store) =>
            store.not_added
              .filter((line) => /no .+ size given/i.test(line.reason ?? ''))
              .map((line) => ({ store: store.store, line })),
          );
          const nonCoreMissing = storeMissingLines.filter((entry) => !isCoreSlot(entry.line.slot));
          const hasCoreMissing = storeMissingLines.some((entry) => isCoreSlot(entry.line.slot));
          let inferredAny = false;
          for (const { line } of nonCoreMissing) {
            const slotLower = line.slot.trim().toLowerCase();
            const slotNorm = normalizeSlotKey(line.slot);
            const piece =
              activeOutfit.pieces.find(
                (p) => p.slot.trim().toLowerCase() === slotLower && p.item.title === line.title,
              ) ?? activeOutfit.pieces.find((p) => p.slot.trim().toLowerCase() === slotLower);
            const previewSizes = parseSizesFromStoreReason(line.reason ?? '');

            let chosen: string | null = null;
            if (slotNorm === 'layer' && rememberedSizes.top) {
              chosen = rememberedSizes.top;
              inferredJacket = true;
            } else if (piece && isBeltPiece(piece)) {
              const ref = rememberedSizes.bottom ?? rememberedSizes.dress ?? rememberedSizes.top;
              chosen = ref
                ? inferBeltSize(ref, previewSizes, gender)
                : inferAccessoryDefaultSize(previewSizes);
              if (chosen) inferredBelt = true;
            } else {
              chosen = inferAccessoryDefaultSize(previewSizes);
            }

            if (chosen) {
              resolvedSizes[slotLower] = chosen;
              const key = piece && isBeltPiece(piece) && slotLower === 'accessory' ? 'belt' : slotLower;
              inferred[key] = chosen;
              inferredAny = true;
            }
          }

          if (inferredAny && !hasCoreMissing) {
            bagOut = await addToBagFn(activeOutfit, resolvedSizes, gender);
            bagPayload = bagOutToPagePayload(bagOut, activeOutfit, resolvedSizes);
            rawSummary = typeof bagOut.summary === 'string' ? bagOut.summary.trim() : '';
            isNotDoneSummary = /^NOT DONE:/i.test(rawSummary);
          }
        }

        // If store still returned NOT DONE because one or more pieces lacked a size (store
        // refuses the whole cart whenever any piece is missing a size), bag the pieces that
        // DO have a size and report the missing-size pieces as not added with their reason.
        if (!usedMock && addToBagFn && isNotDoneSummary) {
          const storeMissingEntries = bagPayload.stores.flatMap((store) =>
            store.not_added
              .filter((line) => /no .+ size given/i.test(line.reason ?? ''))
              .map((line) => ({ store: store.store, line })),
          );
          if (storeMissingEntries.length > 0) {
            const missingPiecesSet = new Set<Piece>();
            for (const { line } of storeMissingEntries) {
              const slotLower = line.slot.trim().toLowerCase();
              const matched =
                activeOutfit.pieces.find(
                  (p) =>
                    !missingPiecesSet.has(p) &&
                    p.slot.trim().toLowerCase() === slotLower &&
                    p.item.title.trim().toLowerCase() === line.title.trim().toLowerCase(),
                ) ??
                activeOutfit.pieces.find(
                  (p) => !missingPiecesSet.has(p) && p.slot.trim().toLowerCase() === slotLower,
                );
              if (matched) {
                missingPiecesSet.add(matched);
              }
            }

            const retryPieces = activeOutfit.pieces.filter((p) => !missingPiecesSet.has(p));
            if (retryPieces.length > 0 && retryPieces.length < activeOutfit.pieces.length) {
              for (const entry of storeMissingEntries) {
                extraSkippedMissing.push(entry);
              }
              const retryTotal = roundMoney(
                retryPieces.reduce(
                  (sum, p) =>
                    sum + (Number.isFinite(p.item.price) && p.item.price > 0 ? p.item.price : 0),
                  0,
                ),
              );
              activeOutfit = { ...activeOutfit, pieces: retryPieces, total: retryTotal };
              bagOut = await addToBagFn(activeOutfit, resolvedSizes, gender);
              bagPayload = bagOutToPagePayload(bagOut, activeOutfit, resolvedSizes);
              rawSummary = typeof bagOut.summary === 'string' ? bagOut.summary.trim() : '';
              isNotDoneSummary = /^NOT DONE:/i.test(rawSummary);
            }
          }
        }

        bagPayload = appendMissingLinesToPayload(bagPayload, extraSkippedMissing);

        const notAdded: BagNotAdded[] = [];
        for (const store of bagPayload.stores) {
          for (const line of store.not_added) {
            notAdded.push({
              store: store.store,
              title: line.title,
              reason: line.reason ?? 'unavailable',
            });
          }
        }

        if (!usedMock && isNotDoneSummary) {
          orderController.onBagFailed();
          const afterPrefix = rawSummary.replace(/^NOT DONE:\s*/i, '').trim();
          const notAddedLines = bagPayload.stores.flatMap((store) =>
            store.not_added.map((line) => ({
              title: line.title,
              slot: line.slot,
              reason: line.reason ?? '',
            })),
          );
          const missingSizeLines = notAddedLines.filter((l) => /size/i.test(l.reason));
          const coreMissingLines = missingSizeLines.filter((l) => isCoreSlot(l.slot));
          const targetLines =
            coreMissingLines.length > 0
              ? coreMissingLines
              : missingSizeLines.length > 0
                ? missingSizeLines
                : notAddedLines;
          const summaryMentionsAll =
            afterPrefix.length > 0 &&
            (targetLines.length === 0 ||
              targetLines.every((l) =>
                afterPrefix.toLowerCase().includes(l.title.toLowerCase()),
              ));

          if (summaryMentionsAll) {
            const sentence = afterPrefix.endsWith('.') ? afterPrefix : `${afterPrefix}.`;
            return `NOT DONE: ${sentence} Ask for just those in one question, then call add_to_bag again.`;
          }
          if (targetLines.length > 0) {
            const pieceList = targetLines
              .map((l) => (l.slot ? `${l.title} (${l.slot})` : l.title))
              .join(', ');
            return `NOT DONE: Still need sizes for: ${pieceList}. Ask for just those in one question, then call add_to_bag again.`;
          }
          return `NOT DONE: ${afterPrefix || 'Some pieces still need a size.'} Ask for the missing sizes in one question, then call add_to_bag again.`;
        }

        if (!usedMock && !hasRealCart(bagOut)) {
          orderController.onBagFailed();
          const skippedSummaries = notAdded.map(
            (na) => `${na.title} at ${na.store} (${na.reason.replace(/\.$/, '')})`,
          );
          if (skippedSummaries.length > 0) {
            return `NOT DONE: NOT ADDED (${notAdded.length}): ${skippedSummaries.join('; ')}. Added 0 pieces, total $0. No checkout links are on the page. Say exactly which pieces are not in the bag with their reasons and offer a swap or another size; keep it real and fast—never say a not-added piece is in the bag, never say the bag is processing, and never pitch a different look.`;
          }
          const reason = rawSummary ? ` ${rawSummary}` : '';
          return `NOT DONE: Added 0 pieces, total $0. No store cart could be created.${reason} No checkout links are on the page. Offer a swap or another size in your punchy New York voice; never say any piece is in the bag, never say the bag is processing, and never pitch a different look.`;
        }

        const addedItemsTotal = roundMoney(
          bagPayload.stores.reduce(
            (sum, store) =>
              sum +
              store.added.reduce(
                (s, line) => s + (Number.isFinite(line.price) && line.price > 0 ? line.price : 0),
                0,
              ),
            0,
          ),
        );
        const effectiveBagTotal =
          Number.isFinite(bagPayload.total) && bagPayload.total > 0
            ? roundMoney(bagPayload.total)
            : addedItemsTotal;
        const postTotals = computeBagTotals(bagLookKey);
        const actualRunningTotal = roundMoney(postTotals.otherLooksTotal + effectiveBagTotal);
        if (actualRunningTotal > MAX_BUDGET_USD) {
          return formatBagCeilingNotDone(
            effectiveBagTotal,
            actualRunningTotal,
            postTotals.otherLooksTotal,
            postTotals.currentTotal,
          );
        }

        baggedLookTotals.set(bagLookKey, effectiveBagTotal);
        baggedLooks.set(bagLookKey, {
          lookNum,
          sizes: { ...resolvedSizes },
          gender,
          sourcePieces: [...activeOutfit.pieces],
          removedSlots: new Set<string>(),
          addedSlots: extractAddedSlots(bagPayload, activeOutfit.pieces),
          payload: bagPayload,
          bagOut,
          notAdded: [...notAdded],
          usedMock,
        });

        const pageBagPayload = combineBagPayloads(baggedLooks.values());
        const reply = await page.send('bagReady', pageBagPayload);

        const combinedRealBag = combineBagOuts(baggedLooks.values());
        if (combinedRealBag) {
          orderController.onBagSettled(combinedRealBag);
        } else {
          orderController.onBagFailed();
        }

        stateStore.dispatch({
          type: 'set_bag',
          bag: {
            stores: pageBagPayload.stores,
            total: pageBagPayload.total,
            links: pageBagPayload.links,
            notAdded: combineBagNotAdded(baggedLooks.values()),
          },
        });

        logFn(options.room, 'bag', {
          outfit: lookNum,
          stores: bagPayload.stores.map((s) => ({
            store: s.store,
            added: s.added.length,
            not_added: s.not_added.length,
            subtotal: s.subtotal,
          })),
          total: bagPayload.total,
          not_added: notAdded,
          mocked: usedMock,
          inferred,
        });

        const addedCount = bagPayload.stores.reduce((sum, s) => sum + s.added.length, 0);
        const storeSummaries = bagPayload.stores
          .filter((s) => s.added.length > 0)
          .map((s) => {
            const items = s.added
              .map((line) => `${line.title}${line.size ? ` (size ${line.size})` : ''}`)
              .join(', ');
            return `${s.store}: ${items}`;
          });

        const skippedSummaries = notAdded.map(
          (na) => `${na.title} at ${na.store} (${na.reason.replace(/\.$/, '')})`,
        );

        const addedTitles = bagPayload.stores.flatMap((s) => s.added.map((line) => line.title));

        const lines: string[] = [];
        const pieceWord = addedCount === 1 ? 'piece' : 'pieces';
        const addedDetails = storeSummaries.length > 0 ? ` — ${storeSummaries.join(' | ')}` : '';
        const addedSentence = `Added ${addedCount} ${pieceWord}, total ${formatPrice(bagPayload.total)} for Look ${lookNum} (${outfit.name})${addedDetails}.`;

        if (skippedSummaries.length > 0) {
          const sayOnly =
            addedTitles.length > 0
              ? ` Say only these are in the bag: ${addedTitles.join(', ')}.`
              : '';
          lines.push(
            `PARTLY DONE: NOT ADDED (${notAdded.length}): ${skippedSummaries.join('; ')}.${sayOnly}`,
          );
          lines.push(addedSentence);
        } else {
          lines.push(addedSentence);
        }

        if (reply.ok) {
          if (bagPayload.links.length > 0) {
            const linkStores = bagPayload.links.map((l) => l.store).join(', ');
            const linkPhrase =
              bagPayload.links.length === 1 ? 'Checkout link is' : 'Checkout links are';
            lines.push(`${linkPhrase} on the page (${linkStores}).`);
          } else {
            lines.push('Bag is on the page (no store checkout links).');
          }
        } else {
          lines.push(
            'Checkout links were prepared, though the page did not confirm displaying the bag yet.',
          );
        }

        if (inferredJacket && inferredBelt) {
          lines.push(
            'You may mention briefly that you matched the jacket to their top size and the belt to their waist.',
          );
        } else if (inferredJacket) {
          lines.push('You may mention briefly that you matched the jacket to their top size.');
        } else if (inferredBelt) {
          lines.push('You may mention briefly that you matched the belt to their waist.');
        }

        if (usedMock || /mock/i.test(bagOut.summary)) {
          lines.push(`Note: ${bagOut.summary}`);
        }

        if (skippedSummaries.length > 0) {
          lines.push(
            'Tell them plainly what is in the bag and the total, say exactly which pieces are not in the bag with their reasons, and offer a swap or another size for each missing piece; keep it real and fast—never say a not-added piece is in the bag, never say the bag is processing, and never pitch a different look.',
          );
        } else {
          lines.push(
            'State plainly in your fast New York voice what is in the bag, the total, then offer in a few words to open the checkout for them—zero corporate fluff. Never say the bag is processing and never pitch a different look.',
          );
        }

        const resultText = lines.join(' ');
        baggedResults.set(dedupeKey, resultText);
        return resultText;
        } finally {
          pendingBagReservations.delete(reservationId);
        }
      }),
    }),

    open_checkout: llm.tool({
      description:
        "Open a store's real checkout window on the shopper's screen, while the call goes on. Call it as soon as the shopper wants to check out, pay, or buy what is in the bag. They review and pay in that window themselves. One store at a time: after a confirmed payment the next store's Open checkout card appears by itself, so point to that card and do not call this just because a store was paid. Say nothing about opening it until the result arrives.",
      parameters: z.object({
        store: z.string().optional().describe('Store name from the bag, only when the shopper names one'),
        paid_at: z
          .string()
          .optional()
          .describe('Store the shopper says they have just paid at, so it is not opened again'),
      }),
      execute: wrapper.wrap('open_checkout', async ({ store, paid_at }) => {
        const wanted = store?.trim();
        const paidAt = paid_at?.trim();
        const reply = await page.send('openCheckout', {
          ...(wanted ? { store: wanted } : {}),
          ...(paidAt ? { paid_at: paidAt } : {}),
        });
        const name = reply.store ?? wanted ?? 'store';
        const left = reply.stores_left ?? [];
        const next =
          left.length > 0
            ? ` Still to pay after this one: ${left.join(', ')}. When this order is confirmed, the next store's card appears by itself; just point to it. If they say they paid and no card came up, call open_checkout with paid_at "${name}".`
            : '';
        const again = reply.ordered_before
          ? ` They already ordered at ${name}: ask them to check these pieces are not ones they have bought.`
          : '';
        if (reply.ok) {
          return `OPENED: the ${name} checkout window is on their screen. Say so in one short line and that they review and pay there while you stay on the call. Never say the order is placed until they tell you.${again}${next}`;
        }
        switch (reply.error) {
          case 'needs_tap':
            return `NEEDS ONE TAP: the ${name} checkout is ready but not open yet. A card in the middle of their screen has an Open checkout button. In one upbeat line, tell them to tap Open checkout and that you stay on the call. Never say it is open, and never apologise or mention the browser.${again}${next}`;
          case 'empty_bag':
            return 'NOT DONE: there is nothing in the bag to check out yet. Offer to bag a look first.';
          case 'unknown_store':
            return `NOT DONE: ${name} has nothing to check out in the bag. Call open_checkout without a store to open the next one.`;
          case 'already_ordered':
            return 'NOT DONE: that order is already placed. Do not open it again.';
          default:
            return 'NOT CONFIRMED: the page did not say the checkout window opened. Ask them to press the checkout button in the bag.';
        }
        // Not deduped: "open the next one" repeats the same call, and an open window is only refocused
      }, { dedupe: false }),
    }),

    remove_from_bag: llm.tool({
      description:
        "Remove a single piece or an entire look ('all') from the shopping bag without changing the look on screen. Wait for this tool result before saying what is left in the bag or giving the new total.",
      parameters: z.object({
        outfit: outfitNumberSchema.optional(),
        slot: z
          .string()
          .describe(
            "Piece slot to remove (top, bottom, dress, layer, shoes, accessory, bag, or jewelry) or 'all' to remove the whole look from the bag",
          ),
      }),
      execute: wrapper.wrap(
        'remove_from_bag',
        async ({ outfit: requestedOutfit, slot }, { toolCallId }) => {
          orderController.invalidateReview();

          let resolved = resolveLook(requestedOutfit);
          if (!resolved && requestedOutfit === undefined && baggedLooks.size === 1) {
            const onlyEntry = Array.from(baggedLooks.values())[0]!;
            const onlyOutfit = outfitsByNumber.get(onlyEntry.lookNum);
            if (onlyOutfit) {
              resolved = { lookNum: onlyEntry.lookNum, outfit: onlyOutfit };
            }
          }
          if (!resolved) {
            return `NOT DONE: No look selected to remove from the bag. ${availableLookHint()}`;
          }

          const { lookNum, outfit } = resolved;
          const bagLookKey = `${buildGen}:${lookNum}`;
          const bagEntry = baggedLooks.get(bagLookKey);
          if (!bagEntry || !baggedLookTotals.has(bagLookKey)) {
            return `NOT DONE: Look ${lookNum} (${outfit.name}) is not in the bag.`;
          }

          const summarizeRemainingBag = (payload: PageActions['bagReady']): string => {
            const addedItems = payload.stores.flatMap((s) =>
              s.added.map((line) =>
                `${line.title}${line.size ? ` (size ${line.size})` : ''} at ${s.store}`,
              ),
            );
            if (addedItems.length === 0) {
              return 'The bag is now empty, total $0.';
            }
            const pieceWord = addedItems.length === 1 ? 'piece' : 'pieces';
            return `Still in the bag (${addedItems.length} ${pieceWord}): ${addedItems.join(', ')}. New total: ${formatPrice(payload.total)}.`;
          };

          const commitBagState = async (
            removedDesc: string,
            removedSlotTag: string,
          ): Promise<string> => {
            baggedResults.clear();
            wrapper.invalidate('remove_from_bag');

            const pageBagPayload = combineBagPayloads(baggedLooks.values());
            const reply = await page.send('bagReady', pageBagPayload);

            const combinedRealBag = combineBagOuts(baggedLooks.values());
            if (combinedRealBag) {
              orderController.onBagSettled(combinedRealBag);
            } else {
              orderController.onBagFailed();
            }

            stateStore.dispatch({
              type: 'set_bag',
              bag: {
                stores: pageBagPayload.stores,
                total: pageBagPayload.total,
                links: pageBagPayload.links,
                notAdded: combineBagNotAdded(baggedLooks.values()),
              },
            });

            logFn(options.room, 'bag_remove', {
              outfit: lookNum,
              slot: removedSlotTag,
              total: pageBagPayload.total,
              remaining_looks: baggedLooks.size,
            });

            const pageNote = reply.ok
              ? ''
              : ' (page did not confirm updating the bag yet)';
            const linkNote =
              pageBagPayload.links.length > 0
                ? ` Updated checkout ${pageBagPayload.links.length === 1 ? 'link is' : 'links are'} on the page (${pageBagPayload.links.map((l) => l.store).join(', ')}).`
                : '';

            return `REMOVED: Took ${removedDesc} out of the bag${pageNote}. ${summarizeRemainingBag(pageBagPayload)}${linkNote} Say what is left and the new total from this result.`;
          };

          const rawSlot = slot.trim().toLowerCase();
          if (rawSlot === 'all') {
            baggedLooks.delete(bagLookKey);
            baggedLookTotals.delete(bagLookKey);
            return await commitBagState(`all of Look ${lookNum} (${outfit.name})`, 'all');
          }

          const matchedPiece =
            findPieceInOutfit(outfit, slot) ??
            bagEntry.sourcePieces.find(
              (p) =>
                p.slot.trim().toLowerCase() === rawSlot ||
                normalizeSlotKey(p.slot) === normalizeSlotKey(rawSlot),
            );
          const targetSlot = matchedPiece?.slot ?? slot.trim();
          const targetLower = targetSlot.trim().toLowerCase();
          const targetNorm = normalizeSlotKey(targetSlot);

          const isSlotInBag =
            bagEntry.addedSlots.has(targetLower) || bagEntry.addedSlots.has(targetNorm);
          if (!isSlotInBag) {
            return `NOT DONE: ${targetSlot} is not in the bag for Look ${lookNum} (${outfit.name}). ${summarizeRemainingBag(combineBagPayloads(baggedLooks.values()))}`;
          }

          const nextRemovedSlots = new Set(bagEntry.removedSlots);
          nextRemovedSlots.add(targetLower);
          nextRemovedSlots.add(targetNorm);

          const remainingAddedPieces = bagEntry.sourcePieces.filter((p) => {
            const pl = p.slot.trim().toLowerCase();
            const pn = normalizeSlotKey(p.slot);
            if (nextRemovedSlots.has(pl) || nextRemovedSlots.has(pn)) return false;
            return bagEntry.addedSlots.has(pl) || bagEntry.addedSlots.has(pn);
          });

          const removedLabel = matchedPiece
            ? `${matchedPiece.item.title} (${targetSlot})`
            : targetSlot;

          if (remainingAddedPieces.length === 0) {
            baggedLooks.delete(bagLookKey);
            baggedLookTotals.delete(bagLookKey);
            return await commitBagState(removedLabel, targetSlot);
          }

          const remainingTotal = roundMoney(
            remainingAddedPieces.reduce(
              (sum, p) =>
                sum + (Number.isFinite(p.item.price) && p.item.price > 0 ? p.item.price : 0),
              0,
            ),
          );
          const filteredOutfit: Outfit = {
            ...outfit,
            pieces: remainingAddedPieces,
            total: remainingTotal,
          };

          const finishSlowWork = beginSlowWork('remove_from_bag', toolCallId);
          try {
            let addToBagFn = options.deps?.addToBag;
            let usedMock = false;
            let storeImportFailed = false;
            if (!addToBagFn) {
              const storeMod = await loadStoreModuleFn();
              if (storeMod === null) {
                storeImportFailed = true;
              } else if (typeof storeMod.addToBag === 'function') {
                addToBagFn = storeMod.addToBag;
              }
            }

            let bagOut: BagOut;
            if (addToBagFn) {
              bagOut = await addToBagFn(filteredOutfit, bagEntry.sizes, bagEntry.gender);
            } else if (storeImportFailed) {
              usedMock = true;
              bagOut = mockAddToBag(filteredOutfit, bagEntry.sizes, bagEntry.gender);
            } else {
              return 'NOT DONE: Store shopping bag is not available right now.';
            }

            const newLookPayload = bagOutToPagePayload(bagOut, filteredOutfit, bagEntry.sizes);
            if (!usedMock && !hasRealCart(bagOut)) {
              return `NOT DONE: Could not rebuild the bag without ${removedLabel}; the remaining items could not be placed in a store cart.`;
            }

            const newNotAdded: BagNotAdded[] = [];
            for (const store of newLookPayload.stores) {
              for (const line of store.not_added) {
                newNotAdded.push({
                  store: store.store,
                  title: line.title,
                  reason: line.reason ?? 'unavailable',
                });
              }
            }

            const addedItemsTotal = roundMoney(
              newLookPayload.stores.reduce(
                (sum, store) =>
                  sum +
                  store.added.reduce(
                    (s, line) =>
                      s + (Number.isFinite(line.price) && line.price > 0 ? line.price : 0),
                    0,
                  ),
                0,
              ),
            );
            const newEffectiveTotal =
              Number.isFinite(newLookPayload.total) && newLookPayload.total > 0
                ? roundMoney(newLookPayload.total)
                : addedItemsTotal;

            baggedLookTotals.set(bagLookKey, newEffectiveTotal);
            baggedLooks.set(bagLookKey, {
              ...bagEntry,
              removedSlots: nextRemovedSlots,
              addedSlots: extractAddedSlots(newLookPayload, filteredOutfit.pieces),
              payload: newLookPayload,
              bagOut,
              notAdded: newNotAdded,
              usedMock,
            });

            return await commitBagState(removedLabel, targetSlot);
          } finally {
            finishSlowWork();
          }
        },
      ),
    }),
    ...orderController.tools,
  };
}
