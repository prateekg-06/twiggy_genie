import assert from "node:assert/strict";

const NOON_IST = new Date("2026-12-24T12:00:00+05:30");
const BEFORE_EXPIRY_IST = new Date(NOON_IST.getTime() + 4 * 60 * 1000 + 59 * 1000);
const AT_EXPIRY_IST = new Date(NOON_IST.getTime() + 5 * 60 * 1000);

async function createTestUser(pool, profile) {
  const userRes = await pool.query(
    `INSERT INTO users (email, password_hash, is_eval) VALUES (NULL, NULL, TRUE) RETURNING id`
  );
  const userId = userRes.rows[0].id;
  await pool.query(
    `INSERT INTO profiles (user_id, city, address, address_lat, address_lng, diet, allergens, budget_rs)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      userId,
      profile.city,
      profile.address ?? null,
      profile.address_lat ?? null,
      profile.address_lng ?? null,
      profile.diet,
      profile.allergens,
      profile.budget_rs ?? null,
    ]
  );
  return userId;
}

async function withClient(pool, fn) {
  const client = await pool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

export async function run({ loadLib }) {
  const db = loadLib("db");
  const cart = loadLib("cart");
  const preview = loadLib("preview");
  const pool = db.getPool();
  const createdUsers = [];

  try {
    const opts = { now: NOON_IST, enforceOpenHours: true };

    // 1. Empty cart -> CART_EMPTY
    const userEmpty = await createTestUser(pool, {
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    createdUsers.push(userEmpty);

    const emptyPreview = await preview.previewOrder(userEmpty, {}, opts);
    assert.equal(emptyPreview.ok, false);
    assert.equal(emptyPreview.error.code, "CART_EMPTY");
    console.log("  PASS: Empty cart rejected with CART_EMPTY");

    // 2. Valid preview (slowest item prep + travel, city-centre fallback, 5-min expiry, warnings)
    const userA = await createTestUser(pool, {
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
      budget_rs: 500,
    });
    createdUsers.push(userA);

    assert.equal((await cart.addToCart(userA, { dish_id: "D0003", quantity: 1 }, opts)).ok, true); // prep 10, price 343
    assert.equal((await cart.addToCart(userA, { dish_id: "D0004", quantity: 1 }, opts)).ok, true); // prep 18, price 286

    const validPrev = await preview.previewOrder(userA, {}, opts);
    assert.equal(validPrev.ok, true);
    assert.equal(validPrev.data.total_rs, 629);
    assert.equal(validPrev.data.slowest_prep_minutes, 18);
    assert.equal(validPrev.data.eta_minutes, 43); // 18 prep + 25 travel from Bengaluru centre
    assert.equal(validPrev.data.location_source, "city_centre");
    assert.equal(validPrev.data.delivery_location.fallback_used, true);
    assert.equal(validPrev.data.requires_high_value_ack, false);
    assert.equal(validPrev.data.requires_budget_ack, true);
    assert.equal(validPrev.data.budget_excess_rs, 129);
    assert.equal(validPrev.data.over_budget, true);
    assert.ok(validPrev.data.warnings.some((w) => /Doubtful Jain/i.test(w)));
    assert.ok(validPrev.data.warnings.some((w) => /over your profile budget/i.test(w)));

    const ttlMs =
      new Date(validPrev.data.expires_at).getTime() -
      new Date(validPrev.data.created_at).getTime();
    assert.equal(ttlMs, 5 * 60 * 1000);

    // Valid before expiry (4m59s)
    await withClient(pool, async (client) => {
      const okCheck = await preview.validateConfirmation(client, {
        userId: userA,
        confirmationId: validPrev.data.confirmation_id,
        acknowledgeOverBudget: true,
        now: BEFORE_EXPIRY_IST,
        enforceOpenHours: true,
      });
      assert.equal(okCheck.ok, true);
      assert.equal(okCheck.data.total_rs, 629);
    });
    console.log("  PASS: Valid preview (slowest prep 18+25=43m, city-centre fallback, 5m expiry, valid at 4m59s)");

    // 3. Expired (fixed clock at exactly 5m00s)
    await withClient(pool, async (client) => {
      const expCheck = await preview.validateConfirmation(client, {
        userId: userA,
        confirmationId: validPrev.data.confirmation_id,
        now: AT_EXPIRY_IST,
        enforceOpenHours: true,
      });
      assert.equal(expCheck.ok, false);
      assert.equal(expCheck.error.code, "CONFIRMATION_EXPIRED");
    });
    console.log("  PASS: Expired confirmation rejected at 5m00s with CONFIRMATION_EXPIRED");

    // 4. Other user cannot validate User A's confirmation
    await withClient(pool, async (client) => {
      const otherCheck = await preview.validateConfirmation(client, {
        userId: userEmpty,
        confirmationId: validPrev.data.confirmation_id,
        now: BEFORE_EXPIRY_IST,
        enforceOpenHours: true,
      });
      assert.equal(otherCheck.ok, false);
      assert.equal(otherCheck.error.code, "CONFIRMATION_NOT_FOUND");
    });
    console.log("  PASS: Other user rejected with CONFIRMATION_NOT_FOUND");

    // 5. Changed price detected atomically (using a rolled-back transaction — never mutates real data)
    await withClient(pool, async (client) => {
      await client.query("BEGIN");
      try {
        await client.query("UPDATE dishes SET price = price + 10 WHERE id = 'D0003'");
        const priceCheck = await preview.validateConfirmation(client, {
          userId: userA,
          confirmationId: validPrev.data.confirmation_id,
          now: BEFORE_EXPIRY_IST,
          enforceOpenHours: true,
        });
        assert.equal(priceCheck.ok, false);
        assert.equal(priceCheck.error.code, "PRICE_CHANGED");
      } finally {
        await client.query("ROLLBACK");
      }
    });
    console.log("  PASS: Changed price rejected with PRICE_CHANGED (rolled back, DB unchanged)");

    // 6. Changed cart cancels preview; direct version bump also rejected as CART_CHANGED
    const prev2 = await preview.previewOrder(userA, {}, opts);
    assert.equal(prev2.ok, true);
    assert.equal((await cart.setCartItemQuantity(userA, { dish_id: "D0003", quantity: 2 }, opts)).ok, true);
    await withClient(pool, async (client) => {
      const cancelledCheck = await preview.validateConfirmation(client, {
        userId: userA,
        confirmationId: prev2.data.confirmation_id,
        now: BEFORE_EXPIRY_IST,
        enforceOpenHours: true,
      });
      assert.equal(cancelledCheck.ok, false);
      assert.equal(cancelledCheck.error.code, "CONFIRMATION_CANCELLED");
    });

    const prev3 = await preview.previewOrder(userA, {}, opts);
    assert.equal(prev3.ok, true);
    await withClient(pool, async (client) => {
      await client.query("BEGIN");
      try {
        await client.query(
          "UPDATE carts SET version = version + 1 WHERE id = $1",
          [prev3.data.cart_id]
        );
        const verCheck = await preview.validateConfirmation(client, {
          userId: userA,
          confirmationId: prev3.data.confirmation_id,
          now: BEFORE_EXPIRY_IST,
          enforceOpenHours: true,
        });
        assert.equal(verCheck.ok, false);
        assert.equal(verCheck.error.code, "CART_CHANGED");
      } finally {
        await client.query("ROLLBACK");
      }
    });
    console.log("  PASS: Cart change cancels preview (CONFIRMATION_CANCELLED) and version mismatch returns CART_CHANGED");

    // 7. Exactly Rs 2000 (no ack required) vs Rs 2001 (ack required) + saved address
    const r001Coords = (
      await pool.query("SELECT lat, lng FROM restaurants WHERE id = 'R001'")
    ).rows[0];
    const userHv = await createTestUser(pool, {
      city: "Bengaluru",
      address: "MG Road Test Flat",
      address_lat: r001Coords.lat,
      address_lng: r001Coords.lng,
      diet: "veg",
      allergens: [],
    });
    createdUsers.push(userHv);
    assert.equal((await cart.addToCart(userHv, { dish_id: "D0003", quantity: 1 }, opts)).ok, true);

    // Helper: set D0003 price inside a rolled-back transaction and insert matching preview
    async function testExactTotal(targetTotal) {
      await withClient(pool, async (client) => {
        await client.query("BEGIN");
        try {
          await client.query("UPDATE dishes SET price = $1 WHERE id = 'D0003'", [targetTotal]);
          const cartRow = (
            await client.query("SELECT id, version FROM carts WHERE user_id = $1 AND status = 'active'", [userHv])
          ).rows[0];
          const snap = [
            {
              dish_id: "D0003",
              name: "Rava Upma",
              unit_price_rs: targetTotal,
              quantity: 1,
              line_total_rs: targetTotal,
              veg_type: "veg",
              jain_friendly: true,
              spice_level: 1,
              allergens: [],
              prep_minutes: 10,
              warnings: [],
            },
          ];
          const hash = preview.computeCartHash("R001", 0, snap);
          const requiresAck = targetTotal > 2000;
          const pRow = (
            await client.query(
              `INSERT INTO previews (
                 user_id, cart_id, cart_version, cart_hash, restaurant_id,
                 items_snapshot, subtotal_rs, delivery_fee_rs, total_rs,
                 requires_high_value_ack, created_at, expires_at
               )
               VALUES ($1, $2, $3, $4, 'R001', $5::jsonb, $6, 0, $6, $7, $8, $9)
               RETURNING id`,
              [
                userHv,
                cartRow.id,
                cartRow.version,
                hash,
                JSON.stringify(snap),
                targetTotal,
                requiresAck,
                NOON_IST,
                AT_EXPIRY_IST,
              ]
            )
          ).rows[0];

          const withoutAck = await preview.validateConfirmation(client, {
            userId: userHv,
            confirmationId: pRow.id,
            acknowledgeHighValue: false,
            now: BEFORE_EXPIRY_IST,
            enforceOpenHours: true,
          });

          if (targetTotal === 2000) {
            assert.equal(withoutAck.ok, true);
            assert.equal(withoutAck.data.requires_high_value_ack, false);
            assert.equal(withoutAck.data.delivery_address, "MG Road Test Flat");
            assert.equal(withoutAck.data.eta_minutes, 10); // saved_address at R001
          } else {
            assert.equal(withoutAck.ok, false);
            assert.equal(withoutAck.error.code, "HIGH_VALUE_ACK_REQUIRED");

            const withAck = await preview.validateConfirmation(client, {
              userId: userHv,
              confirmationId: pRow.id,
              acknowledgeHighValue: true,
              now: BEFORE_EXPIRY_IST,
              enforceOpenHours: true,
            });
            assert.equal(withAck.ok, true);
            assert.equal(withAck.data.requires_high_value_ack, true);
            assert.equal(withAck.data.high_value_acknowledged, true);
          }
        } finally {
          await client.query("ROLLBACK");
        }
      });
    }

    await testExactTotal(2000);
    await testExactTotal(2001);
    console.log("  PASS: Exactly Rs 2000 allowed without ack (+ saved_address ETA=10m); Rs 2001 requires acknowledge_high_value=true");

    // 8. Also test previewOrder directly returns requires_high_value_ack=true when quantity pushes total > 2000
    assert.equal((await cart.setCartItemQuantity(userHv, { dish_id: "D0003", quantity: 6 }, opts)).ok, true); // 6 * 343 = 2058
    const hvPreview = await preview.previewOrder(userHv, {}, opts);
    assert.equal(hvPreview.ok, true);
    assert.equal(hvPreview.data.total_rs, 2058);
    assert.equal(hvPreview.data.requires_high_value_ack, true);
    assert.equal(hvPreview.data.delivery_address, "MG Road Test Flat");
    assert.equal(hvPreview.data.location_source, "saved_address");
    assert.ok(hvPreview.data.warnings.some((w) => /exceeds Rs 2000/i.test(w)));
    console.log(`  PASS: Real previewOrder > 2000 (Rs ${hvPreview.data.total_rs}) sets requires_high_value_ack=true`);

    // 9. Unsafe item after profile change
    const nonVegDish = (
      await pool.query(
        `SELECT d.id FROM dishes d
         JOIN restaurants r ON r.id = d.restaurant_id
         WHERE r.city = 'Bengaluru' AND r.is_open = true AND r.open_hours = '10:00-23:00'
           AND d.veg_type = 'nonveg'
         LIMIT 1`
      )
    ).rows[0];
    const userUnsafe = await createTestUser(pool, {
      city: "Bengaluru",
      diet: "nonveg",
      allergens: [],
    });
    createdUsers.push(userUnsafe);
    assert.equal((await cart.addToCart(userUnsafe, { dish_id: nonVegDish.id, quantity: 1 }, opts)).ok, true);
    const unsafePrev = await preview.previewOrder(userUnsafe, {}, opts);
    assert.equal(unsafePrev.ok, true);

    await pool.query("UPDATE profiles SET diet = 'veg' WHERE user_id = $1", [userUnsafe]);

    const unsafeRePreview = await preview.previewOrder(userUnsafe, {}, opts);
    assert.equal(unsafeRePreview.ok, false);
    assert.equal(unsafeRePreview.error.code, "DIET_VIOLATION");

    await withClient(pool, async (client) => {
      const unsafeVal = await preview.validateConfirmation(client, {
        userId: userUnsafe,
        confirmationId: unsafePrev.data.confirmation_id,
        now: BEFORE_EXPIRY_IST,
        enforceOpenHours: true,
      });
      assert.equal(unsafeVal.ok, false);
      assert.equal(unsafeVal.error.code, "DIET_VIOLATION");
    });
    console.log("  PASS: Unsafe item after profile change rejected on both previewOrder and validateConfirmation (DIET_VIOLATION)");
  } finally {
    if (createdUsers.length > 0) {
      await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [
        createdUsers,
      ]);
    }
  }
}
