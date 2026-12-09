// Diagnostic: open the call page with a fake mic/camera, press Talk, report what the page does.
// usage: node scripts/trial/probe.mjs <url> <audio.wav> [seconds]
import { chromium } from 'playwright';
import path from 'node:path';
const [url, audio, secs = '14'] = process.argv.slice(2);
const video = path.resolve('data/harness/shopper.y4m');
const browser = await chromium.launch({ headless: process.env.PROBE_HEADFUL !== '1', ...(process.env.PROBE_CHANNEL ? { channel: process.env.PROBE_CHANNEL } : {}), args: [
  '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
  `--use-file-for-fake-audio-capture=${path.resolve(audio)}%noloop`,
  `--use-file-for-fake-video-capture=${video}`, '--autoplay-policy=no-user-gesture-required', ...(process.env.PROBE_ARGS ? process.env.PROBE_ARGS.split(' ') : [])] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ['microphone', 'camera'] });
const page = await ctx.newPage();
const msgs = [];
page.on('console', (m) => msgs.push(`[${m.type()}] ${m.text().slice(0, 240)}`));
page.on('pageerror', (e) => msgs.push(`[pageerror] ${e.message.slice(0, 240)}`));
page.on('requestfailed', (r) => msgs.push(`[reqfailed] ${r.url().slice(0, 120)} ${r.failure()?.errorText}`));
await page.goto(url, { waitUntil: 'domcontentloaded' });
await page.locator('.call-start__talk').click();
await page.waitForTimeout(Number(secs) * 1000);
console.log('body class:', await page.evaluate(() => document.body.className));
console.log('visible text near call start:', (await page.evaluate(() => (document.querySelector('.call-start')?.innerText || '').slice(0, 300))).replace(/\n+/g, ' | '));
console.log(msgs.filter((m) => !/^\[(log|debug|info)\]/.test(m)).slice(0, 25).join('\n') || '(no warnings or errors)');
console.log('--- last log lines'); console.log(msgs.slice(-12).join('\n'));
await page.screenshot({ path: process.argv[5] || '/private/tmp/claude-501/s/932348388006/scratchpad/probe.png' });
await browser.close();
