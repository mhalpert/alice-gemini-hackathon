// Try the one-button checkout with a stand-in for Shopify: node scripts/universal-checkout-demo.ts
// Then open http://localhost:3100 and add pieces from two or more stores to the bag.
//
// Nothing here contacts Shopify or a store, and nothing can be bought. Prices and pictures come from
// the ready-made looks; carts, the combined checkout and its window are pretend.
import http from 'node:http';
import { readFileSync } from 'node:fs';

process.env.ALICE_UNIVERSAL_CHECKOUT = 'on';
const { createAliceHandler } = await import('../server.ts');
const { createUniversalCheckoutClient } = await import('../src/store/universal.ts');

const PORT = Number(process.env.PORT) || 3100;
const env = {
  ALICE_UNIVERSAL_CHECKOUT: 'on',
  ALICE_AGENT_NAME: 'alice-trial-checkout-demo',
  SHOPIFY_AGENT_CLIENT_ID: 'stand-in',
  SHOPIFY_AGENT_CLIENT_SECRET: 'stand-in',
  ALICE_UCP_PROFILE_URL: 'https://alice.invalid/ucp/agent-profile.json',
};

const sets = JSON.parse(readFileSync(new URL('../src/library/sets.json', import.meta.url), 'utf8')).sets;
const items = new Map<string, any>();
for (const set of sets) for (const outfit of set.outfits) for (const { item } of outfit.pieces) {
  items.set(item.id, item);
  items.set(item.variant_id, item);
}

const checkouts = new Map<string, any[]>(); // pretend checkout id -> its stores

const fakeFetch = (async (url: string, init: RequestInit) => {
  const reply = (body: unknown) => new Response(JSON.stringify(body));
  if (url.endsWith('/auth/access_token')) return reply({ access_token: 'stand-in', expires_in: 3600 });
  const { name, arguments: args } = JSON.parse(String(init.body)).params;
  if (name === 'create_cart') {
    const id = `gid://shopify/Cart/${new URL(url).hostname}?key=${encodeURIComponent(JSON.stringify(args.cart.line_items))}`;
    return reply({ result: { structuredContent: { cart: { id, line_items: args.cart.line_items } } } });
  }
  const id = `standin-${checkouts.size + 1}`;
  checkouts.set(id, args.cart_ids.map((cart: string, i: number) => {
    const line_items = JSON.parse(decodeURIComponent(cart.split('?key=')[1]));
    const found = line_items.map((l: any) => items.get(l.item.id));
    return {
      shopId: String(i + 1),
      store: found[0]?.store ?? 'Store',
      lines: found.map((f: any) => f?.title ?? 'Item'),
      line_items,
    };
  }));
  return reply({ result: { structuredContent: { ucp: { status: 'success' }, continue_url: `https://shop.app/checkouts/uc/${id}` } } });
}) as unknown as typeof fetch;

const alice = createAliceHandler({
  env,
  calllog: () => {},
  universalCheckout: createUniversalCheckoutClient({ env, fetch: fakeFetch }),
  store: {
    storefront: async () => ({ sections: [] }) as any,
    search: async () => ({ items: [], source: 'empty', ms: 0 }),
    searchMixed: async () => ({ items: [], source: 'empty', ms: 0 }),
    getProduct: async (id) => {
      const item = items.get(id);
      return item && ({
        id: item.id, title: item.title, description: '', description_html: '', images: [item.image],
        options: [], selected: [],
        variant: { id: item.variant_id, price: item.price, available: true, options: [], url: item.url },
      } as any);
    },
    sizeVariant: async (variant_id, size) =>
      ({ ok: true, variant_id, size, available: true, sizes_available: [size], nearest: null }) as any,
    createCart: async (shop, lines) => ({
      cart_id: 'stand-in',
      continue_url: `https://${shop}/cart/stand-in`,
      total_usd: lines.reduce((sum, l) => sum + (items.get(l.variant_id)?.price ?? 0), 0),
      line_items: lines.map((l) => ({ item: { id: l.variant_id }, quantity: 1 })),
      messages: [],
      ms: 1,
    }),
  },
});

// Takes the place of Shopify's checkout element: opens the pretend window and reports its events
const KIT = `
customElements.define('shopify-universal-checkout', class extends HTMLElement {
  open() {
    this.win = window.open('/standin-checkout?id=' + new URL(this.src).pathname.split('/').pop(), 'standin', 'popup,width=480,height=820');
    if (!this.win) { this.dispatchEvent(new CustomEvent('blocked', { detail: { code: 'popup_blocked' } })); return; }
    this.onMessage = (e) => {
      if (e.origin === location.origin && e.source === this.win) this.dispatchEvent(new CustomEvent(e.data.type, { detail: e.data.detail }));
    };
    addEventListener('message', this.onMessage);
    this.timer = setInterval(() => { if (this.win.closed) { this.stop(); this.dispatchEvent(new CustomEvent('close', { detail: null })); } }, 300);
  }
  stop() { clearInterval(this.timer); removeEventListener('message', this.onMessage); }
  focus() { this.win?.focus(); }
});`;

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

function checkoutPage(id: string): string {
  const stores = checkouts.get(id) ?? [];
  return `<!doctype html><meta charset="utf-8"><title>Stand-in checkout</title>
<style>body{font:15px system-ui;margin:24px;color:#222}b{display:block;margin-top:16px}button{display:block;width:100%;padding:12px;margin-top:12px;font:inherit}.note{background:#fff3cd;padding:12px}</style>
<p class="note">Stand-in for Shopify's checkout window. Nothing is bought and no payment is taken.</p>
${stores.map((s) => `<b>${esc(s.store)}</b>${s.lines.map((l: string) => `<div>${esc(l)}</div>`).join('')}`).join('')}
<button id="all">Pretend every store takes the order</button>
<button id="some">Pretend the last store can't</button>
<script>
const stores = ${JSON.stringify(stores).replace(/</g, '\\u003c')};
const row = (s, status, order) => ({ context: { sessionId: 's', revision: 1, shopId: s.shopId, status: status === 'ejected' ? status : 'active' }, checkout: { status, line_items: s.line_items, order } });
const send = (type, detail) => (opener ?? parent).postMessage({ type, detail }, location.origin);
send('start', stores.map((s) => row(s, 'incomplete')));
const done = (list) => send('complete', list.map((s) => row(s, 'completed', { label: '#TEST-' + s.shopId })));
all.onclick = () => { done(stores); setTimeout(close, 300); };
some.onclick = () => { done(stores.slice(0, -1)); send('update', [row(stores.at(-1), 'ejected')]); setTimeout(close, 300); };
</script>`;
}

http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname === '/vendor/checkout-kit/shopify-universal-checkout.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(KIT);
  } else if (url.pathname === '/standin-checkout') {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(checkoutPage(url.searchParams.get('id') ?? ''));
  } else {
    alice(req, res);
  }
}).listen(PORT, '127.0.0.1', () => console.log(`Stand-in checkout demo: http://localhost:${PORT}`));
