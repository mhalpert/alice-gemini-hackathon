import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refreshSets } from '../src/library/refresh.ts';
import type { LibrarySet, LookupEntry } from '../src/library/index.ts';
import type { Item, Outfit, Piece } from '../src/types.ts';

const item = (id: string, price: number): Item =>
  ({ id: `p-${id}`, variant_id: `v-${id}`, title: `Item ${id}`, price, store: 'S', image: '', url: '', department: 'men' }) as unknown as Item;
const outfit = (name: string, ids: Array<[string, string, number]>): Outfit =>
  ({ name, pieces: ids.map(([slot, id, price]) => ({ slot, item: item(id, price) })), total: 0 }) as unknown as Outfit;

test('refreshSets: updates prices, swaps sold-out pieces, records renames, skips duplicates', async () => {
  const set: LibrarySet = {
    key: 'beach', gender: 'men', occasion: 'beach day', budget_usd: 300, vectors: [], built_ms: 1,
    outfits: [
      outfit('Coral Day', [['top', 'a', 40], ['bottom', 'b', 50]]),
      outfit('Navy Day', [['top', 'c', 45], ['bottom', 'd', 55]]),
    ],
  };
  const stock = new Map<string, LookupEntry>([
    ['v-a', { item: null, available: true, price: 42 }], // price change
    ['v-b', { item: null, available: false, price: null }], // sold out -> swap to new item
    ['v-c', { item: null, available: true, price: 45 }],
    ['v-d', { item: null, available: false, price: null }], // sold out -> replacement already used in look 1
  ]);
  let calls = 0;
  const report = await refreshSets([set], {
    lookup: async () => stock,
    swap: async (o, slot) => {
      calls += 1;
      const next: Piece = { slot, item: calls === 1 ? item('x', 60) : item('x', 60) } as Piece;
      const pieces = o.pieces.map((p) => (p.slot === slot ? next : p));
      return { outfit: { ...o, name: calls === 1 ? 'Coral Linen Day' : o.name, pieces }, piece: next };
    },
  });
  assert.equal(report.pieces, 4);
  assert.equal(report.soldOut, 2);
  assert.equal(report.swapped, 1);
  assert.equal(report.notSwapped, 1, 'second swap reuses the item already in look 1');
  assert.equal(report.pricesUpdated, 1);
  assert.equal(set.outfits[0]!.name, 'Coral Linen Day');
  assert.equal(set.outfits[0]!.total, 102);
  assert.equal(set.outfits[1]!.pieces[1]!.item.variant_id, 'v-d', 'look 2 keeps its piece when the swap would duplicate');
  assert.deepEqual(report.renames.get('beach|men'), [{ index: 0, from: 'Coral Day', to: 'Coral Linen Day' }]);
});
