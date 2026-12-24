// Opens a store's own checkout in a popup over the shop, using Shopify's Checkout Kit
// (copied into public/vendor/checkout-kit/ by scripts/vendor.mjs).
//
// The bag's "Checkout at <store>" button stays a normal link. open() returns true only when
// it has taken over the click; on false the caller lets the link open a new tab as before.
// Payment happens on the store's page. Nothing here reads or sends payment details.

const KIT_URL = '/vendor/checkout-kit/shopify-checkout.js';
const TAG = 'shopify-checkout';

// Cart links start on the store's myshopify.com address, then move to the store's own site.
// The kit ignores messages from any site not listed here, and a checkout that gets no answer
// replaces itself with an error page after ten seconds. Keep in step with the stores we sell.
export const STORE_ORIGINS = ['fashionnova.com', 'everlane.com', 'stevemadden.com', 'kith.com'].flatMap(
  (host) => [`https://${host}`, `https://*.${host}`]
);

function loadKit() {
  return import(KIT_URL);
}

function createKitElement() {
  const node = document.createElement(TAG);
  node.target = 'popup';
  node.telemetry = false;
  node.allowedOrigins = STORE_ORIGINS;
  document.body.append(node);
  return node;
}

/** The order number or id Shopify reports on completion, when it sends one. */
export function orderLabel(checkout) {
  const order = checkout && typeof checkout === 'object' ? checkout.order : null;
  const label = order && typeof order === 'object' ? order.label : null;
  return typeof label === 'string' && label.trim() ? label.trim().slice(0, 40) : '';
}

export function createCheckoutPopups({ load = loadKit, createElement = createKitElement } = {}) {
  let ready = false;
  // Once the browser blocks a popup, plain links are the reliable way for the rest of the visit.
  let blocked = false;
  // One element per checkout link: changing an element's link would close a window that is
  // open on another store, possibly in the middle of a payment.
  const windows = new Map();

  const loaded = Promise.resolve()
    .then(load)
    .then(
      () => {
        ready = true;
      },
      (err) => {
        console.warn('[checkout] popup unavailable, using plain links', err);
      }
    );

  function open(url, { onComplete, onUnavailable, unprompted = false } = {}) {
    if (!ready || blocked || typeof url !== 'string' || !url.startsWith('https://')) return false;

    let entry = windows.get(url);
    if (entry?.failed) return false;
    if (entry?.isOpen) {
      entry.node.focus();
      return true;
    }
    if (!entry) {
      const node = createElement();
      node.src = url;
      entry = { node, isOpen: false, failed: false, handlers: {} };
      windows.set(url, entry);
      const current = entry;
      node.addEventListener('complete', (event) => {
        current.handlers.onComplete?.({ order: orderLabel(event.detail?.checkout) });
      });
      node.addEventListener('close', () => {
        current.isOpen = false;
      });
      node.addEventListener('blocked', () => {
        current.isOpen = false;
        // Without a click behind it, a block says nothing about whether a click would work
        if (current.unprompted) return;
        blocked = true;
        current.handlers.onUnavailable?.();
      });
      node.addEventListener('error', (event) => {
        console.warn('[checkout] store checkout reported', event.detail?.error?.code);
        current.failed = true;
        current.isOpen = false;
        current.handlers.onUnavailable?.();
      });
    }
    entry.handlers = { onComplete, onUnavailable };
    entry.isOpen = true;
    entry.unprompted = unprompted;
    entry.node.open();
    entry.unprompted = false;
    return true;
  }

  // For when Alice opens the checkout and no click is behind it. True only when the window is
  // really open: browsers hold it back unless the shopper allows pop-ups for this site.
  function openUnprompted(url, handlers = {}) {
    return open(url, { ...handlers, unprompted: true }) && windows.get(url).isOpen;
  }

  return { open, openUnprompted, loaded };
}
