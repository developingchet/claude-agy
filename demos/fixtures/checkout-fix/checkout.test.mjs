import assert from 'node:assert/strict';
import test from 'node:test';
import { totalAfterCoupon } from './checkout.mjs';

test('a 25% coupon on a 200 order charges 150', () => {
  assert.equal(totalAfterCoupon(200, 25), 150);
});
