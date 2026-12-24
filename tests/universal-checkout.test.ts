import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { createAliceServer } from '../server.ts';
import { bagToPagePayload } from '../src/store/bag-page.ts';
import {
  createUniversalCheckoutClient,
  parseUniversalRequest,
  publicIp,
} from '../src/store/universal.ts';
// @ts-ignore: plain browser module
import { combinedStores, createUniversalCheckout } from '../public/js/universal-checkout.js';

const V1 = 'gid://shopify/ProductVariant/111';
const V2 = 'gid://shopify/ProductVariant/222';
const V3 = 'gid://shopify/ProductVariant/333';
const EVERLANE = 'm34kzg-ke.myshopify.com';
const KITH = 'kithnyc.myshopify.com';
const SESSION = 'https://shop.app/checkouts/uc/private-link';
const ENV = {
  ALICE_UNIVERSAL_CHECKOUT: 'on',
  SHOPIFY_AGENT_CLIENT_ID: 'client-id',
  SHOPIFY_AGENT_CLIENT_SECRET: 'client-secret',
  ALICE_UCP_PROFILE_URL: 'https://alice.test/ucp/agent-profile.json',
};
const LINES = [
  { shop: EVERLANE, variant_ids: [V1, V1] },
  { shop: KITH, variant_ids: [V2] },
];

interface Call { url: string; headers: Record<string, string>; body: any }

/** Stands in for Shopify, answering with the shapes in its docs. */
function fakeShopify(over: { cart?: (c: Call) => any; checkout?: () => any } = {}) {
  const calls: Call[] = [];
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetch = (async (url: string, init: RequestInit) => {
    const call = { url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) };
    calls.push(call);
    if (url.endsWith('/auth/access_token')) return reply({ access_token: 'tok', expires_in: 3600 });
    const args = call.body.params.arguments;
    if (call.body.params.name === 'create_cart') {
      const cart = over.cart?.(call) ?? {
        id: `gid://shopify/Cart/${new URL(url).hostname}?key=k`,
        line_items: args.cart.line_items,
      };
      return reply({ result: { structuredContent: { cart } } });
    }
    const out = over.checkout?.() ?? { structuredContent: { ucp: { status: 'success' }, continue_url: SESSION } };
    return out instanceof Response ? out : reply({ result: out });
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch };
}

test('makes one cart per store, then one checkout from their ids', async () => {
  const { calls, fetch } = fakeShopify();
  const client = createUniversalCheckoutClient({ env: ENV, fetch });
  assert.deepEqual(await client.createSession(LINES, '203.0.113.9'), { ok: true, continue_url: SESSION });

  const [token, everlane, kith, checkout] = calls;
  assert.equal(token.body.grant_type, 'client_credentials');
  assert.equal(everlane.url, `https://${EVERLANE}/api/ucp/mcp`);
  assert.deepEqual(everlane.body.params.arguments.cart.line_items, [{ item: { id: V1 }, quantity: 2 }]);
  assert.equal(everlane.headers['Shopify-Buyer-IP'], '203.0.113.9');
  assert.equal(kith.url, `https://${KITH}/api/ucp/mcp`);
  assert.equal(checkout.url, 'https://catalog.shopify.com/api/ucp/mcp');
  assert.equal(checkout.headers.Authorization, 'Bearer tok');
  assert.deepEqual(checkout.body.params.arguments, {
    meta: { 'ucp-agent': { profile: ENV.ALICE_UCP_PROFILE_URL } },
    cart_ids: [`gid://shopify/Cart/${EVERLANE}?key=k`, `gid://shopify/Cart/${KITH}?key=k`],
  });

  await client.createSession(LINES, '203.0.113.9');
  assert.equal(calls.filter((c) => c.url.endsWith('access_token')).length, 1, 'the token is reused');
});

test('without a public shopper address, carts are made without the token', async () => {
  const { calls, fetch } = fakeShopify();
  await createUniversalCheckoutClient({ env: ENV, fetch }).createSession(LINES, '127.0.0.1');
  assert.equal(calls[1].headers.Authorization, undefined);
  assert.equal(calls[1].headers['Shopify-Buyer-IP'], undefined);
  assert.equal(publicIp('::ffff:192.168.1.4'), null);
  assert.equal(publicIp('unknown'), null);
  assert.equal(publicIp('2607:f8b0::1'), '2607:f8b0::1');
});

test('does nothing until it is switched on and fully set up', async () => {
  for (const missing of Object.keys(ENV)) {
    const { calls, fetch } = fakeShopify();
    const client = createUniversalCheckoutClient({ env: { ...ENV, [missing]: '' }, fetch });
    assert.deepEqual(await client.createSession(LINES), { ok: false, code: 'not_configured' });
    assert.equal(calls.length, 0);
  }
});

test('a cart that drops a piece never reaches checkout', async () => {
  const { calls, fetch } = fakeShopify({
    cart: (c) => ({ id: 'gid://shopify/Cart/x', line_items: c.url.includes(KITH) ? [] : c.body.params.arguments.cart.line_items }),
  });
  const res = await createUniversalCheckoutClient({ env: ENV, fetch }).createSession(LINES);
  assert.deepEqual(res, { ok: false, code: 'cart_incomplete' });
  assert.ok(!calls.some((c) => c.url.includes('catalog.shopify.com')));
});

test('a refused, failed or unexpected checkout is reported by code and never retried', async () => {
  const cases: [any, string][] = [
    [{ structuredContent: { ucp: { status: 'error' }, carts: [], messages: [{ code: 'currency_mismatch' }] } }, 'currency_mismatch'],
    [{ isError: true, structuredContent: { ucp: { status: 'error' }, messages: [{ code: 'checkout_timeout' }] } }, 'checkout_timeout'],
    [{ structuredContent: { ucp: { status: 'success' }, continue_url: 'https://shop.app.evil.example/x' } }, 'unexpected_host'],
    [new Response('{}', { status: 401 }), 'checkout_http_401'],
  ];
  for (const [out, code] of cases) {
    const { calls, fetch } = fakeShopify({ checkout: () => out });
    const res = await createUniversalCheckoutClient({ env: ENV, fetch }).createSession(LINES);
    assert.deepEqual(res, { ok: false, code });
    assert.equal(calls.filter((c) => c.url.includes('catalog.shopify.com')).length, 1);
  }
});

test('only known stores and Shopify variant ids are accepted', () => {
  assert.deepEqual(
    parseUniversalRequest({ stores: [{ store: 'Kith', variant_ids: [V1] }, { store: 'kith', variant_ids: [V2] }] }),
    [{ shop: KITH, variant_ids: [V1, V2] }]
  );
  for (const bad of [
    null, {}, { stores: [] },
    { stores: [{ store: 'evil.example', variant_ids: [V1] }] },
    { stores: [{ store: 'Kith', variant_ids: [] }] },
    { stores: [{ store: 'Kith', variant_ids: ['gid://shopify/Cart/1'] }] },
    { stores: [{ store: 'Kith', variant_ids: Array(41).fill(V1) }] },
  ]) assert.equal(parseUniversalRequest(bad), null);
});

test('the route is absent when off, and keeps the checkout link out of the logs when on', async (t) => {
  const logged: string[] = [];
  t.mock.method(console, 'log', (...a: unknown[]) => logged.push(a.join(' ')));
  const post = async (env: Record<string, string>, result: any, body: unknown) => {
    const srv = createAliceServer({
      env,
      calllog: (...a) => logged.push(JSON.stringify(a)),
      universalCheckout: { createSession: async () => result },
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const res = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/universal-checkout`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const out = { status: res.status, body: await res.json() };
    await new Promise((r) => srv.close(r));
    return out;
  };
  const body = { stores: [{ store: 'Kith', variant_ids: [V1] }] };
  const ok = { ok: true, continue_url: SESSION };
  assert.equal((await post({}, ok, body)).status, 404);
  assert.equal((await post(ENV, ok, { stores: 'x' })).status, 400);
  assert.deepEqual(await post(ENV, ok, body), { status: 200, body: { continue_url: SESSION } });
  assert.deepEqual((await post(ENV, { ok: false, code: 'currency_mismatch' }, body)).body, {
    error: 'unavailable', code: 'currency_mismatch',
  });
  assert.ok(!logged.join('\n').includes('private-link'));
});

test('bag lines carry variant ids only while the switch is on', (t) => {
  const bag = {
    carts: [{
      store: 'Kith', store_domain: KITH, cart_id: 'c', continue_url: null, total_usd: 1,
      added: [{ variant_id: V1, title: 'Tee' }], not_added: [], ms: 1,
    }],
    summary: '', total_usd: 1,
  } as any;
  const before = process.env.ALICE_UNIVERSAL_CHECKOUT;
  t.after(() => {
    if (before === undefined) delete process.env.ALICE_UNIVERSAL_CHECKOUT;
    else process.env.ALICE_UNIVERSAL_CHECKOUT = before;
  });
  delete process.env.ALICE_UNIVERSAL_CHECKOUT;
  assert.ok(!('variant_id' in bagToPagePayload(bag).stores[0].added[0]));
  process.env.ALICE_UNIVERSAL_CHECKOUT = 'on';
  assert.equal(bagToPagePayload(bag).stores[0].added[0].variant_id, V1);
});

// ---- The page ----

const STORES = [{ store: 'Everlane', variant_ids: [V1] }, { store: 'Kith', variant_ids: [V2] }];

class FakeKit extends EventTarget {
  src = ''; opens = 0; focuses = 0; removed = false;
  open() { this.opens += 1; }
  focus() { this.focuses += 1; }
  remove() { this.removed = true; }
  emit(type: string, detail: unknown = null) { this.dispatchEvent(new CustomEvent(type, { detail })); }
}

const row = (shopId: string, variant: string, status: string, label?: string) => ({
  context: { sessionId: 's', revision: 1, shopId },
  checkout: { status, line_items: [{ item: { id: `${variant}?x=1` } }], ...(label ? { order: { label } } : {}) },
});

function page(request: (s: unknown) => Promise<string | null> = async () => SESSION) {
  const nodes: FakeKit[] = [];
  const events: unknown[] = [];
  const ui = createUniversalCheckout({
    load: async () => {},
    createElement: () => { const n = new FakeKit(); nodes.push(n); return n; },
    request,
    onOrder: (o: unknown) => events.push(o),
    onUnknownOrder: () => events.push('unknown'),
    onStoreFailed: (s: string) => events.push(`failed ${s}`),
  });
  return { ui, nodes, events };
}

test('one button needs two stores left to pay and an id on every piece', () => {
  const bag = [
    { store: 'Everlane', added: [{ variant_id: V1 }] },
    { store: 'Kith', added: [{ variant_id: V2 }] },
    { store: 'Everlane', added: [{ variant_id: V3 }] },
  ];
  assert.deepEqual(combinedStores(bag), [
    { store: 'Everlane', variant_ids: [V1, V3] }, { store: 'Kith', variant_ids: [V2] },
  ]);
  assert.equal(combinedStores(bag, new Set([V2])), null);
  assert.equal(combinedStores([...bag, { store: 'Kith', added: [{ title: 'no id' }] }]), null);
  assert.equal(combinedStores(bag.slice(0, 1)), null);
});

test('reports each store that confirms, once, and drops the link when the window closes', async () => {
  const { ui, nodes, events } = page();
  await ui.press(STORES);
  assert.equal(nodes[0].src, SESSION);
  assert.equal(nodes[0].opens, 1);
  assert.equal(ui.statusFor(STORES), 'open');

  nodes[0].emit('start', [row('1', V1, 'incomplete'), row('2', V2, 'incomplete')]);
  nodes[0].emit('complete', [row('1', V1, 'completed', '#1001')]);
  nodes[0].emit('complete', [row('1', V1, 'completed', '#1001')]);
  const ejected = row('2', V2, 'incomplete');
  nodes[0].emit('update', [{ ...ejected, context: { ...ejected.context, status: 'ejected' } }]);
  nodes[0].emit('error', [{ context: { shopId: '2' }, error: { code: 'unknown' } }]);
  assert.deepEqual(events, [{ store: 'Everlane', variantIds: [V1], order: '#1001' }, 'failed Kith']);

  nodes[0].emit('close');
  assert.equal(nodes[0].removed, true);
  assert.equal(ui.statusFor(STORES), 'idle');
  await ui.press(STORES);
  assert.equal(nodes.length, 2, 'a new attempt gets a new checkout');
});

test('closing is not an order, and an order that matches no store is flagged', async () => {
  const { ui, nodes, events } = page();
  await ui.press(STORES);
  nodes[0].emit('complete', [row('9', V3, 'completed')]);
  nodes[0].emit('close');
  assert.deepEqual(events, ['unknown']);
});

test('a blocked window opens the same checkout on the next press', async () => {
  let requests = 0;
  const { ui, nodes } = page(async () => { requests += 1; return SESSION; });
  await ui.press(STORES);
  nodes[0].emit('blocked', { code: 'popup_blocked' });
  assert.equal(ui.statusFor(STORES), 'blocked');
  await ui.press(STORES);
  assert.equal(nodes[0].opens, 2);
  assert.equal(requests, 1);
});

test('falls back when there is no combined checkout, and a session failure does too', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const none = page(async () => null);
  await none.ui.press(STORES);
  assert.equal(none.ui.statusFor(STORES), 'unavailable');
  assert.equal(none.nodes.length, 0);

  const broken = page();
  await broken.ui.press(STORES);
  broken.nodes[0].emit('error', [{ error: { code: 'sdk_error' } }]);
  assert.equal(broken.ui.statusFor(STORES), 'unavailable');
});

test('a checkout made for a bag that has since changed is never opened', async () => {
  let release: (v: string) => void = () => {};
  const { ui, nodes } = page(() => new Promise((r) => { release = r; }));
  const pressing = ui.press(STORES);
  await new Promise((r) => setImmediate(r));
  ui.bagChanged(null);
  release(SESSION);
  await pressing;
  assert.equal(nodes.length, 0);
});

test('the profile Shopify reads names the combined checkout, and the kit files are in place', () => {
  const profile = JSON.parse(readFileSync(new URL('../public/ucp/agent-profile.json', import.meta.url), 'utf8'));
  assert.ok(profile.ucp.capabilities['dev.shopify.shopping.universal_checkout']);
  const dir = new URL('../public/vendor/checkout-kit/', import.meta.url);
  const src = readFileSync(new URL('shopify-universal-checkout.js', dir), 'utf8');
  for (const m of src.matchAll(/from\s*["'](\.[^"']+)["']/g)) assert.ok(existsSync(new URL(m[1], dir)));
});
