// One checkout for a bag that spans several stores, using Shopify's Universal Checkout.
// https://shopify.dev/docs/agents/carts-and-checkout/universal-checkout
//
// This makes one cart per store, asks Shopify to combine them, and returns the link to the
// combined checkout. The shopper reviews and pays in Shop Pay; nothing here can place an order.
//
// The combined link opens the shopper's checkout for anyone who has it, and cart ids carry a key.
// Neither they nor the access token may be logged, stored, or put in an error message.
import net from 'node:net';
import { STORES } from './stores.ts';

const TOKEN_URL = 'https://api.shopify.com/auth/access_token';
const GLOBAL_URL = 'https://catalog.shopify.com/api/ucp/mcp';
const TOKEN_TIMEOUT_MS = 5_000;
const CART_TIMEOUT_MS = 6_000;
const CHECKOUT_TIMEOUT_MS = 12_000;
const TOKEN_MARGIN_MS = 5 * 60_000;
const DEFAULT_TOKEN_TTL_S = 3600;

export const MAX_UNIVERSAL_LINES = 40;
const VARIANT_GID_RE = /^gid:\/\/shopify\/ProductVariant\/\d{1,20}$/;

type Env = Record<string, string | undefined>;

export interface UniversalStoreRequest {
  store: string;
  variant_ids: string[];
}

export interface UniversalStoreLines {
  shop: string;
  /** Repeated ids mean a quantity above one. */
  variant_ids: string[];
}

export type UniversalResult = { ok: true; continue_url: string } | { ok: false; code: string };

export interface UniversalCheckoutClient {
  createSession(stores: UniversalStoreLines[], buyerIp?: string): Promise<UniversalResult>;
}

/** The switch alone. It also decides whether bag lines carry the variant ids the page needs. */
export function isUniversalCheckoutOn(env: Env = process.env): boolean {
  return env.ALICE_UNIVERSAL_CHECKOUT?.trim() === 'on';
}

export function isVariantGid(raw: unknown): raw is string {
  return typeof raw === 'string' && VARIANT_GID_RE.test(raw);
}

/** The variant id for a bag line, only while the combined checkout is switched on. */
export function checkoutVariantField(variantId: unknown, env?: Env): { variant_id?: string } {
  return isUniversalCheckoutOn(env) && isVariantGid(variantId) ? { variant_id: variantId } : {};
}

/** Accepts only known stores and Shopify variant ids; merges repeated stores into one cart each. */
export function parseUniversalRequest(raw: unknown): UniversalStoreLines[] | null {
  const stores = (raw as { stores?: unknown } | null)?.stores;
  if (!Array.isArray(stores) || stores.length === 0 || stores.length > MAX_UNIVERSAL_LINES) return null;

  const byShop = new Map<string, string[]>();
  let count = 0;
  for (const entry of stores as Partial<UniversalStoreRequest>[]) {
    const name = typeof entry?.store === 'string' ? entry.store.trim().toLowerCase() : '';
    const known = STORES.find((s) => s.name.toLowerCase() === name);
    const ids = entry?.variant_ids;
    if (!known || !Array.isArray(ids) || ids.length === 0 || !ids.every(isVariantGid)) return null;
    count += ids.length;
    if (count > MAX_UNIVERSAL_LINES) return null;
    byShop.set(known.shop, [...(byShop.get(known.shop) ?? []), ...ids]);
  }
  return [...byShop].map(([shop, variant_ids]) => ({ shop, variant_ids }));
}

/** Shopify wants the shopper's own address with a token; a private or missing one is not it. */
export function publicIp(raw: string | undefined): string | null {
  const ip = (raw ?? '').replace(/^::ffff:/i, '');
  const family = net.isIP(ip);
  if (family === 4) {
    const [a, b] = ip.split('.').map(Number);
    const isPrivate =
      a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
    return isPrivate ? null : ip;
  }
  if (family === 6) return /^(::1?$|f[cd]|fe[89ab])/i.test(ip) ? null : ip;
  return null;
}

/** Failure with a short code that is safe to log. */
class UniversalError extends Error {
  code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

function safeCode(raw: unknown, fallback: string): string {
  return typeof raw === 'string' && /^[a-z0-9_]{1,60}$/i.test(raw) ? raw : fallback;
}

function countIds(ids: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  return counts;
}

function isShopHost(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === 'https:' && (hostname === 'shop.app' || hostname.endsWith('.shop.app'));
  } catch {
    return false;
  }
}

export function createUniversalCheckoutClient(deps: {
  env?: Env;
  fetch?: typeof fetch;
  now?: () => number;
} = {}): UniversalCheckoutClient {
  const env = deps.env ?? process.env;
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? (() => Date.now());
  let token: { value: string; expiresAt: number } | null = null;
  let tokenRequest: Promise<string> | null = null;

  async function post(
    url: string,
    headers: Record<string, string>,
    body: unknown,
    timeoutMs: number,
    what: string,
  ): Promise<any> {
    let res: Response;
    let data: any;
    try {
      res = await doFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
        body: JSON.stringify(body),
        redirect: 'error', // never carry the token or secret to another host
        signal: AbortSignal.timeout(timeoutMs),
      });
      data = await res.json().catch(() => null);
    } catch (err) {
      const timedOut = (err as Error)?.name === 'TimeoutError';
      throw new UniversalError(`${what}_${timedOut ? 'timeout' : 'unreachable'}`);
    }
    if (!res.ok) throw new UniversalError(`${what}_http_${res.status}`);
    return data;
  }

  async function fetchToken(): Promise<string> {
    const data = await post(
      TOKEN_URL,
      {},
      {
        client_id: env.SHOPIFY_AGENT_CLIENT_ID?.trim(),
        client_secret: env.SHOPIFY_AGENT_CLIENT_SECRET?.trim(),
        grant_type: 'client_credentials',
      },
      TOKEN_TIMEOUT_MS,
      'token',
    );
    if (typeof data?.access_token !== 'string' || !data.access_token) {
      throw new UniversalError('token_missing');
    }
    const ttlS = Number(data.expires_in) > 0 ? Number(data.expires_in) : DEFAULT_TOKEN_TTL_S;
    token = { value: data.access_token, expiresAt: now() + ttlS * 1000 };
    return data.access_token;
  }

  function getToken(): Promise<string> {
    if (token && now() < token.expiresAt - TOKEN_MARGIN_MS) return Promise.resolve(token.value);
    tokenRequest ??= fetchToken().finally(() => {
      tokenRequest = null;
    });
    return tokenRequest;
  }

  async function callTool(
    url: string,
    name: string,
    args: Record<string, unknown>,
    headers: Record<string, string>,
    timeoutMs: number,
    what: string,
  ): Promise<{ payload: any; isError: boolean }> {
    const data = await post(
      url,
      headers,
      {
        jsonrpc: '2.0',
        method: 'tools/call',
        id: 1,
        params: {
          name,
          arguments: {
            meta: { 'ucp-agent': { profile: env.ALICE_UCP_PROFILE_URL?.trim() } },
            ...args,
          },
        },
      },
      timeoutMs,
      what,
    );
    if (data?.error || !data?.result?.structuredContent) throw new UniversalError(`${what}_rejected`);
    return { payload: data.result.structuredContent, isError: data.result.isError === true };
  }

  async function createStoreCart(
    { shop, variant_ids }: UniversalStoreLines,
    headers: Record<string, string>,
  ): Promise<string> {
    const wanted = countIds(variant_ids);
    const { payload, isError } = await callTool(
      `https://${shop}/api/ucp/mcp`,
      'create_cart',
      {
        cart: {
          line_items: [...wanted].map(([id, quantity]) => ({ item: { id }, quantity })),
          context: { address_country: 'US' },
        },
      },
      headers,
      CART_TIMEOUT_MS,
      'cart',
    );
    const cart = payload.cart ?? payload;
    if (isError || typeof cart.id !== 'string' || !cart.id) throw new UniversalError('cart_rejected');

    // Never open a checkout that quietly leaves out part of the look
    const got = new Map<string, number>();
    for (const line of Array.isArray(cart.line_items) ? cart.line_items : []) {
      const id = String(line?.item?.id ?? '').split('?')[0];
      got.set(id, (got.get(id) ?? 0) + (Number(line?.quantity) || 0));
    }
    for (const [id, quantity] of wanted) {
      if ((got.get(id) ?? 0) !== quantity) throw new UniversalError('cart_incomplete');
    }
    return cart.id;
  }

  async function createSession(
    stores: UniversalStoreLines[],
    buyerIp?: string,
  ): Promise<UniversalResult> {
    if (
      !isUniversalCheckoutOn(env) ||
      !env.SHOPIFY_AGENT_CLIENT_ID?.trim() ||
      !env.SHOPIFY_AGENT_CLIENT_SECRET?.trim() ||
      !env.ALICE_UCP_PROFILE_URL?.trim().startsWith('https://')
    ) {
      return { ok: false, code: 'not_configured' };
    }

    try {
      const auth = { Authorization: `Bearer ${await getToken()}` };
      // Cart calls that carry a token are refused without the shopper's address, and there is no
      // placeholder for it. Without one (local use), make the carts without the token.
      const ip = publicIp(buyerIp);
      const cartHeaders: Record<string, string> = ip ? { ...auth, 'Shopify-Buyer-IP': ip } : {};
      const cart_ids = await Promise.all(stores.map((s) => createStoreCart(s, cartHeaders)));

      // Not retried: after a timeout the checkout may already exist
      const { payload, isError } = await callTool(
        GLOBAL_URL,
        'create_checkout',
        { cart_ids },
        auth,
        CHECKOUT_TIMEOUT_MS,
        'checkout',
      );
      if (isError || payload.ucp?.status !== 'success' || typeof payload.continue_url !== 'string') {
        return { ok: false, code: safeCode(payload.messages?.[0]?.code, 'checkout_unavailable') };
      }
      if (!isShopHost(payload.continue_url)) return { ok: false, code: 'unexpected_host' };
      return { ok: true, continue_url: payload.continue_url };
    } catch (err) {
      const code = err instanceof UniversalError ? err.code : 'failed';
      if (code.endsWith('_http_401')) token = null; // a revoked token; the next press gets a new one
      return { ok: false, code };
    }
  }

  return { createSession };
}
