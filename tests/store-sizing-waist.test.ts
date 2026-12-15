import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchSizeDetail, waistChoicesForLetter } from '../src/store/sizing.ts';

const WAISTS = ['30', '32', '34', '36', '38', '40', '42'];

test('letter size on waist-only trousers becomes a two-option question', () => {
  const d = matchSizeDetail('large', WAISTS, { slot: 'bottom', gender: 'men', available: WAISTS });
  assert.equal(d.label, null);
  assert.deepEqual(d.waistChoices, ['36', '38']);
  assert.match(d.soldOutReason ?? '', /Since you said large, I'd go with a 36 or 38 waist/);
  assert.deepEqual(waistChoicesForLetter('medium', WAISTS)?.choices, ['32', '34']);
  assert.deepEqual(waistChoicesForLetter('XL', WAISTS)?.choices, ['38', '40']);
});

test('only in-stock waists are offered, and one is enough', () => {
  assert.deepEqual(waistChoicesForLetter('large', WAISTS, ['30', '32', '36'])?.choices, ['36']);
  assert.match(
    matchSizeDetail('large', WAISTS, { slot: 'bottom', gender: 'men', available: ['36'] }).soldOutReason ?? '',
    /a 36 waist in these\. Does that work\?/,
  );
  assert.deepEqual(waistChoicesForLetter('large', WAISTS, ['30'])?.choices, []);
});

test('leaves other cases alone: numeric asks, letter-sized trousers, tops, women', () => {
  assert.equal(matchSizeDetail('34', WAISTS, { slot: 'bottom', gender: 'men', available: WAISTS }).label, '34');
  assert.equal(matchSizeDetail('large', ['S', 'M', 'L'], { slot: 'bottom', gender: 'men' }).label, 'L');
  assert.equal(matchSizeDetail('large', WAISTS, { slot: 'top', gender: 'men' }).waistChoices, undefined);
  assert.equal(matchSizeDetail('large', WAISTS, { slot: 'bottom', gender: 'women' }).waistChoices, undefined);
});

test('a size listed twice uses the in-stock listing ("L" sold out, "Large (L)" in stock)', async () => {
  const { sizeLetterOfLabel } = await import('../src/store/catalog.ts');
  assert.equal(sizeLetterOfLabel('Large (L)'), 'L');
  assert.equal(sizeLetterOfLabel('L'), 'L');
  assert.equal(sizeLetterOfLabel('Extra large (XL)'), 'XL');
  assert.equal(sizeLetterOfLabel('32'), null);
});
