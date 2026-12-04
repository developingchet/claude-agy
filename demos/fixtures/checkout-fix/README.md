# Checkout fixture

A two-file project with one deliberate bug: `totalAfterCoupon` returns the discount amount instead of the discounted total.

Run the failing test:

```bash
node --test checkout.test.mjs
```

Expected before a fix:

```text
actual: 50
expected: 150
```

Expected after a correct fix:

```text
pass 1
fail 0
```

The correct behavior is `subtotal * (1 - percentOff / 100)`.
