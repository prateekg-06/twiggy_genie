import assert from "node:assert/strict";

const NOON_IST = new Date("2026-12-24T12:00:00+05:30");
const EARLY_IST = new Date("2026-12-24T09:59:00+05:30");
const EXPIRED_IST = new Date(NOON_IST.getTime() + 5 * 60 * 1000);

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

export async function run({ loadLib }) {
  const db = loadLib("db");
  const cart = loadLib("cart");
  const preview = loadLib("preview");
  const orders = loadLib("orders");
  const pool = db.getPool();
  const createdUsers = [];

  try {
    const opts = { now: NOON_IST, enforceOpenHours: true };

    const blrRest2 = (
      await pool.query(
        `SELECT r.id, r.name
         FROM restaurants r
         WHERE r.city = 'Bengaluru'
           AND r.is_open = true
           AND r.open_hours = '10:00-23:00'
           AND r.id <> 'R001'
         ORDER BY r.id ASC
         LIMIT 1`
      )
    ).rows[0];
    const blrRest2Dish = (
      await pool.query(
        `SELECT id FROM dishes
         WHERE restaurant_id = $1 AND veg_type = 'veg'
         ORDER BY id ASC LIMIT 1`,
        [blrRest2.id]
      )
    ).rows[0];

    // 1. Success + saved cart reactivation + status timestamps + order_items snapshot
    const userA = await createTestUser(pool, {
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    createdUsers.push(userA);

    // Start cart at blrRest2, then switch to R001 so blrRest2 is saved
    assert.equal((await cart.addToCart(userA, { dish_id: blrRest2Dish.id, quantity: 1 }, opts)).ok, true);
    assert.equal((await cart.addToCart(userA, { dish_id: "D0003", quantity: 1 }, opts)).ok, true); // prep 10, price 343
    assert.equal((await cart.addToCart(userA, { dish_id: "D0004", quantity: 1 }, opts)).ok, true); // prep 18, price 286

    const prevA = await preview.previewOrder(userA, {}, opts);
    assert.equal(prevA.ok, true);

    const placedA = await orders.placeOrder(
      userA,
      { confirmation_id: prevA.data.confirmation_id, acknowledge_high_value: false },
      opts
    );
    assert.equal(placedA.ok, true, `placeOrder failed: ${JSON.stringify(placedA)}`);
    assert.equal(placedA.data.status, "PLACED");
    assert.equal(placedA.data.total_rs, 629);
    assert.equal(placedA.data.items.length, 2);
    assert.ok(placedA.data.restored_cart);
    assert.equal(placedA.data.restored_cart.restaurant_id, blrRest2.id);

    // Verify exact status timestamps
    const tPlaced = new Date(placedA.data.timestamps.placed_at).getTime();
    const tAccepted = new Date(placedA.data.timestamps.accepted_at).getTime();
    const tPreparing = new Date(placedA.data.timestamps.preparing_at).getTime();
    const tOut = new Date(placedA.data.timestamps.out_for_delivery_at).getTime();
    const tDelivered = new Date(placedA.data.timestamps.delivered_at).getTime();
    assert.equal((tAccepted - tPlaced) / 60000, 1);
    assert.equal((tPreparing - tPlaced) / 60000, 2);
    assert.equal((tOut - tPlaced) / 60000, 18); // slowest prep (D0004 = 18m)
    assert.equal((tDelivered - tOut) / 60000, 25); // travel from Bengaluru centre = 25m
    assert.equal(placedA.data.eta_minutes, 43);

    const tsObj = {
      placed_at: new Date(tPlaced),
      accepted_at: new Date(tAccepted),
      preparing_at: new Date(tPreparing),
      out_for_delivery_at: new Date(tOut),
      delivered_at: new Date(tDelivered),
      cancelled_at: null,
    };
    assert.equal(orders.computeOrderStatus(tsObj, new Date(tPlaced)), "PLACED");
    assert.equal(orders.computeOrderStatus(tsObj, new Date(tAccepted)), "ACCEPTED");
    assert.equal(orders.computeOrderStatus(tsObj, new Date(tPreparing)), "PREPARING");
    assert.equal(orders.computeOrderStatus(tsObj, new Date(tOut)), "OUT_FOR_DELIVERY");
    assert.equal(orders.computeOrderStatus(tsObj, new Date(tDelivered)), "DELIVERED");

    // Verify DB state: preview used, order_items frozen, ordered cart marked 'ordered', saved cart reactivated
    const pRowA = (await pool.query("SELECT used_at, high_value_ack_at FROM previews WHERE id = $1", [prevA.data.confirmation_id])).rows[0];
    assert.ok(pRowA.used_at !== null && pRowA.high_value_ack_at === null);

    const oiCountA = (await pool.query("SELECT COUNT(*)::int AS c FROM order_items WHERE order_id = $1", [placedA.data.order_id])).rows[0].c;
    assert.equal(oiCountA, 2);

    const orderedCart = (await pool.query("SELECT status FROM carts WHERE id = $1", [prevA.data.cart_id])).rows[0];
    assert.equal(orderedCart.status, "ordered");

    const activeAfter = await cart.viewCart(userA, opts);
    assert.equal(activeAfter.data.cart.restaurant_id, blrRest2.id);
    console.log(`  PASS: Order placed (Rs 629, timestamps +1/+2/+18/+43m), preview used, order_items saved, saved cart ${blrRest2.id} reactivated`);

    // 2. No confirmation ID
    const noId = await orders.placeOrder(userA, { confirmation_id: "", acknowledge_high_value: false }, opts);
    assert.equal(noId.ok, false);
    assert.equal(noId.error.code, "MISSING_CONFIRMATION_ID");
    console.log("  PASS: Missing confirmation_id rejected (MISSING_CONFIRMATION_ID)");

    // 3. Reused confirmation ID
    const reused = await orders.placeOrder(
      userA,
      { confirmation_id: prevA.data.confirmation_id, acknowledge_high_value: false },
      opts
    );
    assert.equal(reused.ok, false);
    assert.equal(reused.error.code, "CONFIRMATION_ALREADY_USED");
    console.log("  PASS: Reused confirmation_id rejected (CONFIRMATION_ALREADY_USED)");

    // 4. Two simultaneous placements make exactly one order
    const userRace = await createTestUser(pool, {
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    createdUsers.push(userRace);
    assert.equal((await cart.addToCart(userRace, { dish_id: "D0003", quantity: 1 }, opts)).ok, true);
    const prevRace = await preview.previewOrder(userRace, {}, opts);
    assert.equal(prevRace.ok, true);

    const [p1, p2] = await Promise.all([
      orders.placeOrder(userRace, { confirmation_id: prevRace.data.confirmation_id, acknowledge_high_value: false }, opts),
      orders.placeOrder(userRace, { confirmation_id: prevRace.data.confirmation_id, acknowledge_high_value: false }, opts),
    ]);
    const successes = [p1, p2].filter((r) => r.ok);
    const failures = [p1, p2].filter((r) => !r.ok);
    assert.equal(successes.length, 1, `Expected 1 success, got ${successes.length}`);
    assert.equal(failures.length, 1);
    assert.equal(failures[0].error.code, "CONFIRMATION_ALREADY_USED");
    const raceOrderCount = (await pool.query("SELECT COUNT(*)::int AS c FROM orders WHERE user_id = $1", [userRace])).rows[0].c;
    assert.equal(raceOrderCount, 1);
    console.log("  PASS: Two simultaneous placements created exactly 1 order (second got CONFIRMATION_ALREADY_USED)");

    // 5. Failure cases save nothing (expired, other user, closed by hours)
    const userFail = await createTestUser(pool, {
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    createdUsers.push(userFail);
    assert.equal((await cart.addToCart(userFail, { dish_id: "D0003", quantity: 1 }, opts)).ok, true);
    const prevFail = await preview.previewOrder(userFail, {}, opts);
    assert.equal(prevFail.ok, true);

    const expRes = await orders.placeOrder(
      userFail,
      { confirmation_id: prevFail.data.confirmation_id, acknowledge_high_value: false },
      { now: EXPIRED_IST, enforceOpenHours: true }
    );
    assert.equal(expRes.ok, false);
    assert.equal(expRes.error.code, "CONFIRMATION_EXPIRED");

    const otherRes = await orders.placeOrder(
      userA,
      { confirmation_id: prevFail.data.confirmation_id, acknowledge_high_value: false },
      opts
    );
    assert.equal(otherRes.ok, false);
    assert.equal(otherRes.error.code, "CONFIRMATION_NOT_FOUND");

    const closedHoursRes = await orders.placeOrder(
      userFail,
      { confirmation_id: prevFail.data.confirmation_id, acknowledge_high_value: false },
      { now: EARLY_IST, enforceOpenHours: true }
    );
    assert.equal(closedHoursRes.ok, false);
    assert.equal(closedHoursRes.error.code, "RESTAURANT_OUTSIDE_HOURS");

    // Verify closed restaurant flag (is_open=false) inside a rolled-back transaction
    const checkClient = await pool.connect();
    try {
      await checkClient.query("BEGIN");
      await checkClient.query("UPDATE restaurants SET is_open = false WHERE id = 'R001'");
      const closedFlagCheck = await preview.validateConfirmation(checkClient, {
        userId: userFail,
        confirmationId: prevFail.data.confirmation_id,
        now: NOON_IST,
        enforceOpenHours: true,
      });
      assert.equal(closedFlagCheck.ok, false);
      assert.equal(closedFlagCheck.error.code, "RESTAURANT_CLOSED");
    } finally {
      await checkClient.query("ROLLBACK").catch(() => {});
      checkClient.release();
    }

    const failOrders = (await pool.query("SELECT COUNT(*)::int AS c FROM orders WHERE user_id = $1", [userFail])).rows[0].c;
    const failPrev = (await pool.query("SELECT used_at FROM previews WHERE id = $1", [prevFail.data.confirmation_id])).rows[0];
    const failCart = (await pool.query("SELECT status FROM carts WHERE id = $1", [prevFail.data.cart_id])).rows[0];
    assert.equal(failOrders, 0);
    assert.equal(failPrev.used_at, null);
    assert.equal(failCart.status, "active");
    console.log("  PASS: Expired, other user, outside hours, and closed restaurant rejected; 0 orders saved, preview unused, cart still active");

    // 6. Above Rs 2000 (Rs 2058) without acknowledgement -> rejected, nothing saved; with acknowledgement -> succeeds
    const userHv = await createTestUser(pool, {
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    createdUsers.push(userHv);
    assert.equal((await cart.addToCart(userHv, { dish_id: "D0003", quantity: 6 }, opts)).ok, true); // 6 * 343 = 2058
    const prevHv = await preview.previewOrder(userHv, {}, opts);
    assert.equal(prevHv.ok, true);
    assert.equal(prevHv.data.total_rs, 2058);
    assert.equal(prevHv.data.requires_high_value_ack, true);

    const hvDenied = await orders.placeOrder(
      userHv,
      { confirmation_id: prevHv.data.confirmation_id, acknowledge_high_value: false },
      opts
    );
    assert.equal(hvDenied.ok, false);
    assert.equal(hvDenied.error.code, "HIGH_VALUE_ACK_REQUIRED");

    const hvOrderCountBefore = (await pool.query("SELECT COUNT(*)::int AS c FROM orders WHERE user_id = $1", [userHv])).rows[0].c;
    const hvPrevBefore = (await pool.query("SELECT used_at, high_value_ack_at FROM previews WHERE id = $1", [prevHv.data.confirmation_id])).rows[0];
    assert.equal(hvOrderCountBefore, 0);
    assert.equal(hvPrevBefore.used_at, null);
    assert.equal(hvPrevBefore.high_value_ack_at, null);

    const hvOk = await orders.placeOrder(
      userHv,
      { confirmation_id: prevHv.data.confirmation_id, acknowledge_high_value: true },
      opts
    );
    assert.equal(hvOk.ok, true);
    assert.equal(hvOk.data.high_value_acknowledged, true);
    const hvPrevAfter = (await pool.query("SELECT used_at, high_value_ack_at, first_confirmed_at, confirm_stage FROM previews WHERE id = $1", [prevHv.data.confirmation_id])).rows[0];
    assert.ok(hvPrevAfter.used_at !== null && hvPrevAfter.high_value_ack_at !== null);
    assert.ok(hvPrevAfter.first_confirmed_at !== null && hvPrevAfter.confirm_stage === "confirmed");
    console.log("  PASS: >Rs 2000 (Rs 2058) blocked without ack (nothing saved); succeeded with acknowledge_high_value=true (confirm_stage=confirmed, first_confirmed_at set)");
  } finally {
    if (createdUsers.length > 0) {
      await pool.query("DELETE FROM orders WHERE user_id = ANY($1::uuid[])", [
        createdUsers,
      ]);
      await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [
        createdUsers,
      ]);
    }
  }
}
