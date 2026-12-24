// Copies the browser builds of livekit-client and Shopify's Checkout Kit into public/vendor/
// so the page can import them with no bundler and no CDN (venue Wi-Fi is not something to depend on in a demo).
// Runs after every `npm install`. public/vendor/ is gitignored.
import { copyFileSync, cpSync, mkdirSync } from 'node:fs';

const from = new URL('../node_modules/livekit-client/dist/livekit-client.esm.mjs', import.meta.url);
const toDir = new URL('../public/vendor/', import.meta.url);

try {
  mkdirSync(toDir, { recursive: true });
  copyFileSync(from, new URL('livekit-client.esm.mjs', toDir));
  console.log('vendor: copied livekit-client into public/vendor/');
} catch (err) {
  console.warn('vendor: could not copy livekit-client (run npm install again):', err.message);
}

const kitFrom = new URL('../node_modules/@shopify/checkout-kit/dist/', import.meta.url);
const kitTo = new URL('checkout-kit/', toDir);

try {
  mkdirSync(new URL('chunks/', kitTo), { recursive: true });
  copyFileSync(new URL('shopify-checkout.js', kitFrom), new URL('shopify-checkout.js', kitTo));
  cpSync(new URL('chunks/', kitFrom), new URL('chunks/', kitTo), {
    recursive: true,
    filter: (src) => !/\.(d\.ts|map)$/.test(src),
  });
  console.log('vendor: copied checkout-kit into public/vendor/');
} catch (err) {
  console.warn('vendor: could not copy checkout-kit (run npm install again):', err.message);
}
