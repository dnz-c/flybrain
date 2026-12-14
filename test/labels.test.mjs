import { test } from 'node:test';
import assert from 'node:assert/strict';
import { placeLabel, LABEL_H } from '../src/viz/labels.js';

test('label placement ends where (y + 19) - y rounds below 19 (the page freeze)', () => {
  const y0 = 1016.2759669695967; // a real case: (y0 + 19) - y0 === 18.999999999999996
  assert.ok((y0 + LABEL_H) - y0 < LABEL_H);
  const placed = [];
  placeLabel(placed, 300, y0, 80);
  const b = placeLabel(placed, 310, y0 + 5, 80);
  assert.equal(b.y, Math.round(y0) + LABEL_H);
});

test('label placement: many overlapping labels end up apart', () => {
  let seed = 7;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let round = 0; round < 200; round++) {
    const placed = [];
    for (let i = 0; i < 25; i++) placeLabel(placed, 400 + rand() * 120, 500 + rand() * 60, 60 + rand() * 60);
    for (let i = 0; i < placed.length; i++) for (let j = 0; j < i; j++) {
      const a = placed[i], b = placed[j];
      const overlap = a.x < b.x + b.w && b.x < a.x + a.w && Math.abs(a.y - b.y) < LABEL_H;
      assert.ok(!overlap, `labels ${j} and ${i} overlap`);
    }
  }
});
