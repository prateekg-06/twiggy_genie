import assert from "node:assert/strict";

const NOON_IST = new Date("2026-12-24T12:00:00+05:30");

function plusMinutes(base, minutes, extraSeconds = 0) {
  return new Date(base.getTime() + minutes * 60 * 1000 + extraSeconds * 1000);
}

function assertToolError(err, expectedCode) {
  assert.ok(err && typeof err === "object", "Expected ToolError object");
  assert.equal(err.code, expectedCode);
  assert.equal(typeof err.message, "string");
  assert.ok(err.message.length > 0);
  assert.equal(typeof err.retryable, "boolean");
  assert.equal(typeof err.next_step, "string");
  assert.ok(err.next_step.length > 0);
}

async function createTestUser(pool, profile) {
  const userRes = await pool.query(
    `INSERT INTO users (email, password_hash, is_eval) VALUES (NULL, NULL, TRUE) RETURNING id`
  );
  const userId = userRes.rows[0].id;
  await pool.query(
    `INSERT INTO profiles (user_id, city, diet, allergens, budget_rs)
     VALUES ($1, $2, $3, $4, $5)`,
    [userId, profile.city, profile.diet, profile.allergens, profile.budget_rs ?? null]
  );
  return userId;
}

async function placeR001Order(cart, preview, orders, userId, now) {
  const opts = { now, enforceOpenHours: true };
  assert.equal((await cart.addToCart(userId, { dish_id: "D0003", quantity: 1 }, opts)).ok, true); // prep 10
  assert.equal((await cart.addToCart(userId, { dish_id: "D0004", quantity: 1 }, opts)).ok, true); // prep 18
  const prev = await preview.previewOrder(userId, {}, opts);
  assert.equal(prev.ok, true);
  const placed = await orders.placeOrder(
    userId,
    { confirmation_id: prev.data.confirmation_id, acknowledge_high_value: false },
    opts
  );
  assert.equal(placed.ok, true);
  return placed.data;
}

export async function run({ loadLib }) {
  const db = loadLib("db");
  const cart = loadLib("cart");
  const preview = loadLib("preview");
  const orders = loadLib("orders");
  const pool = db.getPool();
  const createdUsers = [];

  try {
    const userA = await createTestUser(pool, {
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    const userB = await createTestUser(pool, {
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    createdUsers.push(userA, userB);

    // 1. Track every status with fixed clock + cancel_until check
    const order1 = await placeR001Order(cart, preview, orders, userA, NOON_IST);
    assert.equal(order1.can_cancel, true);
    assert.equal(order1.cancel_until, order1.timestamps.preparing_at);

    const statusTimeline = [
      [0, "PLACED", true],
      [1, "ACCEPTED", true],
      [2, "PREPARING", false],
      [18, "OUT_FOR_DELIVERY", false],
      [43, "DELIVERED", false],
    ];
    for (const [offsetMin, expectedStatus, expectedCanCancel] of statusTimeline) {
      const tracked = await orders.trackOrder(userA, order1.order_id, {
        now: plusMinutes(NOON_IST, offsetMin),
      });
      assert.equal(tracked.ok, true);
      assert.equal(tracked.data.status, expectedStatus, `At +${offsetMin}m expected ${expectedStatus}`);
      assert.equal(tracked.data.can_cancel, expectedCanCancel);
      assert.equal(tracked.data.cancel_until, order1.timestamps.preparing_at);
      assert.equal(tracked.data.items.length, 2);
    }
    console.log("  PASS: Tracked every status (PLACED +0m, ACCEPTED +1m, PREPARING +2m, OUT_FOR_DELIVERY +18m, DELIVERED +43m) and cancel_until");

    // 2. Refused from PREPARING onward (DB stays uncancelled)
    for (const [offsetMin, label] of [
      [2, "PREPARING"],
      [18, "OUT_FOR_DELIVERY"],
      [43, "DELIVERED"],
    ]) {
      const refused = await orders.cancelOrder(userA, order1.order_id, {
        now: plusMinutes(NOON_IST, offsetMin),
      });
      assert.equal(refused.ok, false);
      assert.equal(refused.status, 409);
      assertToolError(refused.error, "ORDER_CANNOT_CANCEL");
      assert.ok(refused.error.message.includes(label));
    }
    const order1Row = (await pool.query("SELECT cancelled_at FROM orders WHERE id = $1", [order1.order_id])).rows[0];
    assert.equal(order1Row.cancelled_at, null);
    console.log("  PASS: Cancel refused in PREPARING, OUT_FOR_DELIVERY, and DELIVERED with ORDER_CANNOT_CANCEL");

    // 3. Another user cannot track or cancel User A's order (404)
    const otherTrack = await orders.trackOrder(userB, order1.order_id, { now: NOON_IST });
    assert.equal(otherTrack.ok, false);
    assert.equal(otherTrack.status, 404);
    assertToolError(otherTrack.error, "ORDER_NOT_FOUND");

    const otherCancel = await orders.cancelOrder(userB, order1.order_id, { now: NOON_IST });
    assert.equal(otherCancel.ok, false);
    assert.equal(otherCancel.status, 404);
    assertToolError(otherCancel.error, "ORDER_NOT_FOUND");
    console.log("  PASS: Another user gets 404 ORDER_NOT_FOUND for track and cancel");

    // 4. Cancel in PLACED (+0m30s) + cancel twice -> ORDER_ALREADY_CANCELLED + stays CANCELLED past delivered_at
    const orderPlaced = await placeR001Order(cart, preview, orders, userA, NOON_IST);
    const cancelledPlaced = await orders.cancelOrder(userA, orderPlaced.order_id, {
      now: plusMinutes(NOON_IST, 0, 30),
    });
    assert.equal(cancelledPlaced.ok, true);
    assert.equal(cancelledPlaced.data.status, "CANCELLED");
    assert.equal(cancelledPlaced.data.cancelled_from_status, "PLACED");
    assert.equal(cancelledPlaced.data.can_cancel, false);
    assert.ok(cancelledPlaced.data.timestamps.cancelled_at !== null);

    const cancelTwice = await orders.cancelOrder(userA, orderPlaced.order_id, {
      now: plusMinutes(NOON_IST, 0, 45),
    });
    assert.equal(cancelTwice.ok, false);
    assert.equal(cancelTwice.status, 409);
    assertToolError(cancelTwice.error, "ORDER_ALREADY_CANCELLED");

    const trackAfterCancel = await orders.trackOrder(userA, orderPlaced.order_id, {
      now: plusMinutes(NOON_IST, 60),
    });
    assert.equal(trackAfterCancel.ok, true);
    assert.equal(trackAfterCancel.data.status, "CANCELLED");
    console.log("  PASS: Cancel in PLACED succeeded, second cancel returned ORDER_ALREADY_CANCELLED, stays CANCELLED past ETA");

    // 5. Cancel in ACCEPTED (+1m59s, right before preparing_at)
    const orderAccepted = await placeR001Order(cart, preview, orders, userA, NOON_IST);
    const cancelledAccepted = await orders.cancelOrder(userA, orderAccepted.order_id, {
      now: plusMinutes(NOON_IST, 1, 59),
    });
    assert.equal(cancelledAccepted.ok, true);
    assert.equal(cancelledAccepted.data.status, "CANCELLED");
    assert.equal(cancelledAccepted.data.cancelled_from_status, "ACCEPTED");
    assert.equal(cancelledAccepted.data.can_cancel, false);
    console.log("  PASS: Cancel in ACCEPTED (+1m59s) succeeded with cancelled_from_status=ACCEPTED");

    // 6. Invalid UUID -> 400 INVALID_ORDER_ID
    const badTrack = await orders.trackOrder(userA, "not-a-uuid", { now: NOON_IST });
    const badCancel = await orders.cancelOrder(userA, "not-a-uuid", { now: NOON_IST });
    assert.equal(badTrack.status, 400);
    assertToolError(badTrack.error, "INVALID_ORDER_ID");
    assert.equal(badCancel.status, 400);
    assertToolError(badCancel.error, "INVALID_ORDER_ID");
    console.log("  PASS: Invalid order UUID rejected with 400 INVALID_ORDER_ID");
  } finally {
    if (createdUsers.length > 0) {
      await pool.query("DELETE FROM orders WHERE user_id = ANY($1::uuid[])", [createdUsers]);
      await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [createdUsers]);
    }
  }
}
