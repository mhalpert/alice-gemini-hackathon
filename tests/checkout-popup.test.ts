import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
// @ts-ignore: plain browser module
import { createCheckoutPopups, orderLabel, STORE_ORIGINS } from '../public/js/checkout.js';
import { STORES } from '../src/store/stores.ts';

const NOVA = 'https://www.fashionnova.com/cart/c/abc?key=1';
const KITH = 'https://kith.com/cart/c/def?key=2';

class FakeKit extends EventTarget {
  src = '';
  opens = 0;
  focuses = 0;
  open() {
    this.opens += 1;
  }
  focus() {
    this.focuses += 1;
  }
  emit(type: string, detail: unknown = null) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
}

async function setup() {
  const nodes: FakeKit[] = [];
  const popups = createCheckoutPopups({
    load: async () => {},
    createElement: () => {
      const node = new FakeKit();
      nodes.push(node);
      return node;
    },
  });
  await popups.loaded;
  return { popups, nodes };
}

test('leaves the link alone until the kit has loaded, and when it cannot load', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const popups = createCheckoutPopups({
    load: () => Promise.reject(new Error('missing')),
    createElement: () => assert.fail('must not create an element'),
  });
  assert.equal(popups.open(NOVA), false);
  await popups.loaded;
  assert.equal(popups.open(NOVA), false);
});

test('opens the link unchanged and only accepts https', async () => {
  const { popups, nodes } = await setup();
  assert.equal(popups.open('http://kith.com/cart'), false);
  assert.equal(popups.open(NOVA), true);
  assert.equal(nodes[0].src, NOVA);
  assert.equal(nodes[0].opens, 1);
});

test('a second store gets its own window; the same store is focused, then reopened after close', async () => {
  const { popups, nodes } = await setup();
  popups.open(NOVA);
  popups.open(KITH);
  assert.deepEqual(nodes.map((n) => n.src), [NOVA, KITH]);

  popups.open(NOVA);
  assert.equal(nodes[0].opens, 1);
  assert.equal(nodes[0].focuses, 1);

  nodes[0].emit('close');
  popups.open(NOVA);
  assert.equal(nodes[0].opens, 2);
  assert.equal(nodes.length, 2);
});

test('only a complete event counts as an order; closing does not', async () => {
  const { popups, nodes } = await setup();
  const done: unknown[] = [];
  popups.open(NOVA, { onComplete: (r: unknown) => done.push(r) });
  nodes[0].emit('start', { checkout: {} });
  nodes[0].emit('close');
  assert.deepEqual(done, []);
  popups.open(NOVA, { onComplete: (r: unknown) => done.push(r) });
  nodes[0].emit('complete', { checkout: { order: { id: 'gid://1', label: '#1001' } } });
  assert.deepEqual(done, [{ order: '#1001' }]);
});

test('a blocked popup reports it and hands every later click back to the link', async () => {
  const { popups, nodes } = await setup();
  let unavailable = 0;
  popups.open(NOVA, { onUnavailable: () => (unavailable += 1) });
  nodes[0].emit('blocked', { code: 'popup_blocked' });
  assert.equal(unavailable, 1);
  assert.equal(popups.open(NOVA), false);
  assert.equal(popups.open(KITH), false);
});

test('a store whose checkout errors falls back to its link; other stores still get a popup', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const { popups, nodes } = await setup();
  let unavailable = 0;
  popups.open(NOVA, { onUnavailable: () => (unavailable += 1) });
  nodes[0].emit('error', { error: { code: 'embedded_checkout_unavailable' } });
  assert.equal(unavailable, 1);
  assert.equal(popups.open(NOVA), false);
  assert.equal(popups.open(KITH), true);
});

test('orderLabel copes with missing order details', () => {
  assert.equal(orderLabel(undefined), '');
  assert.equal(orderLabel({ order: { id: 'x' } }), '');
  assert.equal(orderLabel({ order: { label: ' #7 ' } }), '#7');
});

test('npm install vendors every file the popup imports', () => {
  const dir = new URL('../public/vendor/checkout-kit/', import.meta.url);
  const seen = new Set<string>();
  const visit = (url: URL): void => {
    if (seen.has(url.href)) return;
    seen.add(url.href);
    assert.ok(existsSync(url), `missing ${url.pathname}`);
    const src = readFileSync(url, 'utf8');
    for (const m of src.matchAll(/(?:from|import)\s*\(?\s*["'`](\.[^"'`]+)["'`]/g)) visit(new URL(m[1], url));
  };
  visit(new URL('shopify-checkout.js', dir));
  assert.ok(seen.size > 1);
});

test("the kit trusts exactly the sites of the stores we sell, where their checkouts end up", () => {
  const expected = STORES.flatMap(({ site }) => [`https://${site}`, `https://*.${site}`]);
  assert.deepEqual([...STORE_ORIGINS].sort(), expected.sort());
});

test('a window Alice opens without a click reports a block, and a click afterwards still works', async () => {
  const { popups, nodes } = await setup();
  let unavailable = 0;
  popups.open(NOVA);
  nodes[0].emit('close');
  nodes[0].open = function () {
    this.opens += 1;
    this.emit('blocked', { code: 'popup_blocked' });
  };
  assert.equal(popups.openUnprompted(NOVA, { onUnavailable: () => (unavailable += 1) }), false);
  assert.equal(unavailable, 0);

  nodes[0].open = FakeKit.prototype.open;
  assert.equal(popups.open(NOVA), true);
  assert.equal(popups.openUnprompted(KITH), true);
  assert.equal(popups.openUnprompted(KITH), true);
  assert.equal(nodes[1].opens, 1);
  assert.equal(nodes[1].focuses, 1);
});
