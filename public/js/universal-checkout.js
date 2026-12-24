// One "Check out" button for a bag that spans several stores, using Shopify's Universal Checkout
// (served from public/vendor/checkout-kit/). The server makes the combined checkout; this opens it
// in Shopify's window and reports which stores confirmed an order. No payment details pass here,
// and the checkout link is private to the shopper: never log or keep it.

import { orderLabel } from './checkout.js';

const KIT_URL = '/vendor/checkout-kit/shopify-universal-checkout.js';
const TAG = 'shopify-universal-checkout';
const REQUEST_TIMEOUT_MS = 30000;

function loadKit() {
  return import(KIT_URL);
}

function createKitElement() {
  const node = document.createElement(TAG);
  node.target = 'popup';
  node.telemetry = false;
  document.body.append(node);
  return node;
}

async function requestCheckout(stores) {
  const res = await fetch('/api/universal-checkout', {
    method: 'POST',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ stores }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => null);
  return res.ok && typeof data?.continue_url === 'string' ? data.continue_url : null;
}

const variantNumber = (id) => /ProductVariant\/(\d+)/.exec(String(id ?? ''))?.[1] ?? '';

/**
 * What one combined checkout would hold: [{ store, variant_ids }], one entry per store.
 * Null when one button can't stand for the whole bag: the server hasn't switched it on (lines have
 * no variant id), a line is missing its id, or fewer than two stores are left to pay.
 * `ordered` holds the variant ids already bought, which must not be bought twice.
 */
export function combinedStores(bagStores, ordered = new Set()) {
  const byStore = new Map();
  for (const entry of Array.isArray(bagStores) ? bagStores : []) {
    for (const line of Array.isArray(entry?.added) ? entry.added : []) {
      if (!line || typeof line !== 'object') continue;
      if (!entry.store || !variantNumber(line.variant_id)) return null;
      if (ordered.has(line.variant_id)) continue;
      byStore.set(entry.store, [...(byStore.get(entry.store) ?? []), line.variant_id]);
    }
  }
  if (byStore.size < 2) return null;
  return [...byStore].map(([store, variant_ids]) => ({ store, variant_ids }));
}

/**
 * status: 'idle' | 'preparing' | 'blocked' | 'open' | 'unavailable', always about one bag (`key`).
 * onStatus()                       the status changed
 * onOrder({ store, variantIds, order })  a store confirmed its order
 * onUnknownOrder()                 an order went through, but not one we can match to a store
 * onStoreFailed(store)             a store dropped out; the others can still finish
 */
export function createUniversalCheckout({
  load = loadKit,
  createElement = createKitElement,
  request = requestCheckout,
  onStatus = () => {},
  onOrder = () => {},
  onUnknownOrder = () => {},
  onStoreFailed = () => {},
} = {}) {
  let current = { key: '', status: 'idle', node: null };
  let kit = null;

  const keyOf = (stores) => JSON.stringify(stores);
  const loadOnce = () => (kit ??= Promise.resolve().then(load));

  function setStatus(entry, status) {
    entry.status = status;
    if (entry === current) onStatus();
  }

  function finish(entry, status) {
    const { node } = entry;
    entry.node = null;
    // A link works for one attempt only, so the element goes with it
    node?.remove?.();
    setStatus(entry, status);
  }

  function listen(entry, stores) {
    const settled = new Set(); // shop ids already reported as ordered or failed
    const storeByShop = new Map();

    const findStore = ({ context, checkout }) => {
      const known = storeByShop.get(context?.shopId);
      if (known) return known;
      const ids = new Set((checkout?.line_items ?? []).map((l) => variantNumber(l?.item?.id)));
      const match = stores.find((s) => s.variant_ids.some((id) => ids.has(variantNumber(id))));
      if (match && context?.shopId) storeByShop.set(context.shopId, match);
      return match ?? null;
    };

    const failed = (row) => {
      const store = findStore(row);
      if (settled.has(row.context.shopId)) return;
      settled.add(row.context.shopId);
      if (store) onStoreFailed(store.store);
    };

    const onSnapshot = (event) => {
      for (const row of event.detail ?? []) {
        findStore(row);
        if (row.context?.status === 'ejected') failed(row);
      }
    };

    entry.node.addEventListener('start', onSnapshot);
    entry.node.addEventListener('update', onSnapshot);
    entry.node.addEventListener('complete', (event) => {
      for (const row of event.detail ?? []) {
        const own = row.context?.status;
        const status = own === undefined || own === 'active' ? row.checkout?.status : own;
        if (status !== 'completed' || settled.has(row.context?.shopId)) continue;
        settled.add(row.context?.shopId);
        const store = findStore(row);
        if (store) {
          onOrder({ store: store.store, variantIds: store.variant_ids, order: orderLabel(row.checkout) });
        } else {
          onUnknownOrder();
        }
      }
    });
    entry.node.addEventListener('error', (event) => {
      for (const row of event.detail ?? []) {
        console.warn('[checkout] combined checkout reported', row.error?.code);
        if (row.context?.shopId) failed(row);
        else finish(entry, 'unavailable');
      }
    });
    entry.node.addEventListener('blocked', () => setStatus(entry, 'blocked'));
    entry.node.addEventListener('close', () => {
      // Dismissing a blocked window also closes it; the link is still unused then
      if (entry.status === 'open') finish(entry, 'idle');
    });
  }

  /** Call from the button's click. */
  async function press(stores) {
    const key = keyOf(stores);
    if (current.status === 'open') {
      // Whatever it holds, one payment window at a time
      current.node.focus();
      return;
    }
    if (current.key === key && current.status === 'blocked') {
      current.status = 'open';
      onStatus();
      current.node.open();
      return;
    }
    if (current.key === key && current.status === 'preparing') return;

    current.node?.remove?.();
    const entry = { key, status: 'idle', node: null };
    current = entry;
    setStatus(entry, 'preparing');
    let url = null;
    try {
      [url] = await Promise.all([request(stores), loadOnce()]);
    } catch (err) {
      kit = null;
      console.warn('[checkout] combined checkout unavailable', err?.name);
    }
    if (entry !== current) return; // the bag changed while this was being made
    if (!url) {
      setStatus(entry, 'unavailable');
      return;
    }
    entry.node = createElement();
    entry.node.src = url;
    listen(entry, stores);
    entry.status = 'open';
    onStatus();
    entry.node.open();
  }

  return {
    press,
    /** Load Shopify's script ahead of the click, so the window opens sooner. */
    warm: () => void loadOnce().catch(() => (kit = null)),
    isOpen: () => current.status === 'open',
    statusFor: (stores) =>
      current.status === 'open' || (stores && current.key === keyOf(stores)) ? current.status : 'idle',
    /** The bag changed: forget an attempt that was not opened yet. */
    bagChanged(stores) {
      if (current.status === 'open' || current.key === (stores ? keyOf(stores) : '')) return;
      current.node?.remove?.();
      current = { key: '', status: 'idle', node: null };
    },
  };
}
