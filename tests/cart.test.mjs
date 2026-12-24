import assert from "node:assert/strict";
import crypto from "node:crypto";

const NOON_IST = new Date("2026-12-24T12:00:00+05:30");
const EARLY_IST = new Date("2026-12-24T09:59:00+05:30");

async function createTestUser(pool, profile) {
  const userRes = await pool.query(
    `INSERT INTO users (email, password_hash, is_eval) VALUES (NULL, NULL, TRUE) RETURNING id`
  );
  const userId = userRes.rows[0].id;
  await pool.query(
    `INSERT INTO profiles (user_id, city, diet, allergens, budget_rs)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      userId,
      profile.city,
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
  const pool = db.getPool();
  const createdUsers = [];

  try {
    // Look up a second open 10:00-23:00 Bengaluru restaurant + dishes dynamically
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
        `SELECT id, name, price FROM dishes
         WHERE restaurant_id = $1
           AND veg_type = 'veg'
           AND NOT ('dairy' = ANY(allergens))
         ORDER BY id ASC LIMIT 1`,
        [blrRest2.id]
      )
    ).rows[0];

    const fishDish = (
      await pool.query(
        `SELECT d.id, r.city
         FROM dishes d
         JOIN restaurants r ON r.id = d.restaurant_id
         WHERE r.is_open = true AND r.open_hours = '10:00-23:00' AND d.name ILIKE '%fish%'
         LIMIT 1`
      )
    ).rows[0];

    const allergenDish = (
      await pool.query(
        `SELECT d.id, d.allergens
         FROM dishes d
         JOIN restaurants r ON r.id = d.restaurant_id
         WHERE r.city = 'Bengaluru' AND r.is_open = true AND r.open_hours = '10:00-23:00'
           AND d.veg_type = 'veg' AND 'dairy' = ANY(d.allergens)
         LIMIT 1`
      )
    ).rows[0];

    const nonVegDish = (
      await pool.query(
        `SELECT d.id
         FROM dishes d
         JOIN restaurants r ON r.id = d.restaurant_id
         WHERE r.city = 'Bengaluru' AND r.is_open = true AND r.open_hours = '10:00-23:00'
           AND d.veg_type = 'nonveg'
         LIMIT 1`
      )
    ).rows[0];

    const closedRestDish = (
      await pool.query(
        `SELECT id FROM dishes WHERE restaurant_id = 'R013' ORDER BY id ASC LIMIT 1`
      )
    ).rows[0];

    const mumbaiDish = (
      await pool.query(
        `SELECT d.id
         FROM dishes d
         JOIN restaurants r ON r.id = d.restaurant_id
         WHERE r.city = 'Mumbai' AND r.is_open = true AND r.open_hours = '10:00-23:00'
           AND d.veg_type = 'veg'
         LIMIT 1`
      )
    ).rows[0];

    const opts = { now: NOON_IST, enforceOpenHours: true };

    // 1. Unsafe dishes rejected
    const userSafe = await createTestUser(pool, {
      city: "Bengaluru",
      diet: "veg",
      allergens: ["dairy"],
      budget_rs: 500,
    });
    createdUsers.push(userSafe);

    const rAllergen = await cart.addToCart(userSafe, { dish_id: allergenDish.id, quantity: 1 }, opts);
    assert.equal(rAllergen.ok, false);
    assert.equal(rAllergen.error.code, "ALLERGEN_BLOCKED");

    const rDiet = await cart.addToCart(userSafe, { dish_id: nonVegDish.id, quantity: 1 }, opts);
    assert.equal(rDiet.ok, false);
    assert.equal(rDiet.error.code, "DIET_VIOLATION");

    const rClosed = await cart.addToCart(userSafe, { dish_id: closedRestDish.id, quantity: 1 }, opts);
    assert.equal(rClosed.ok, false);
    assert.equal(rClosed.error.code, "RESTAURANT_CLOSED");

    const rHours = await cart.addToCart(
      userSafe,
      { dish_id: "D0003", quantity: 1 },
      { now: EARLY_IST, enforceOpenHours: true }
    );
    assert.equal(rHours.ok, false);
    assert.equal(rHours.error.code, "RESTAURANT_OUTSIDE_HOURS");

    const rCity = await cart.addToCart(userSafe, { dish_id: mumbaiDish.id, quantity: 1 }, opts);
    assert.equal(rCity.ok, false);
    assert.equal(rCity.error.code, "CITY_MISMATCH");

    const rBadAllergen = await cart.addToCart(
      userSafe,
      { dish_id: "D0003", quantity: 1, extra_allergens: ["unicorn"] },
      opts
    );
    assert.equal(rBadAllergen.ok, false);
    assert.equal(rBadAllergen.error.code, "INVALID_ALLERGEN");

    const userFish = await createTestUser(pool, {
      city: fishDish.city,
      diet: "nonveg",
      allergens: ["fish"],
    });
    createdUsers.push(userFish);
    const rFish = await cart.addToCart(userFish, { dish_id: fishDish.id, quantity: 1 }, opts);
    assert.equal(rFish.ok, false);
    assert.equal(rFish.error.code, "FISH_ALLERGY_BLOCKED");

    const emptyAfterRejections = await cart.viewCart(userSafe, opts);
    assert.equal(emptyAfterRejections.ok, true);
    assert.equal(emptyAfterRejections.data.cart, null);
    console.log("  PASS: Unsafe dishes rejected (allergen, fish, diet, closed, outside hours, city mismatch, invalid allergen)");

    // 2. Duplicate dish names by dish_id (D0003 & D0004 Rava Upma under R001) + version bumps
    const addD3 = await cart.addToCart(userSafe, { dish_id: "D0003", quantity: 1 }, opts);
    assert.equal(addD3.ok, true);
    const v1 = addD3.data.cart.version;
    assert.equal(addD3.data.cart.items.length, 1);

    const addD4 = await cart.addToCart(userSafe, { dish_id: "D0004", quantity: 1 }, opts);
    assert.equal(addD4.ok, true);
    const v2 = addD4.data.cart.version;
    assert.ok(v2 > v1, `Expected version to rise (${v2} > ${v1})`);
    assert.equal(addD4.data.cart.items.length, 2);
    const item3 = addD4.data.cart.items.find((i) => i.dish_id === "D0003");
    const item4 = addD4.data.cart.items.find((i) => i.dish_id === "D0004");
    assert.ok(item3 && item4);
    assert.equal(item3.name, "Rava Upma");
    assert.equal(item4.name, "Rava Upma");
    assert.notEqual(item3.unit_price_rs, item4.unit_price_rs);
    assert.equal(addD4.data.cart.over_budget, true);
    assert.ok(addD4.data.cart.warnings.some((w) => /Doubtful Jain/i.test(w)));
    assert.ok(addD4.data.cart.warnings.some((w) => /over your profile budget/i.test(w)));
    console.log(`  PASS: Duplicate Rava Upma tracked separately (D0003=${item3.unit_price_rs}, D0004=${item4.unit_price_rs}), versions ${v1}->${v2}`);

    // Insert active preview and confirm next cart change cancels it
    const previewRes = await pool.query(
      `INSERT INTO previews (
         user_id, cart_id, cart_version, cart_hash, restaurant_id,
         items_snapshot, subtotal_rs, delivery_fee_rs, total_rs, requires_high_value_ack
       )
       VALUES ($1, $2, $3, $4, 'R001', $5::jsonb, 629, 0, 629, false)
       RETURNING id`,
      [
        userSafe,
        addD4.data.cart.cart_id,
        v2,
        crypto.createHash("sha256").update("snap").digest("hex"),
        JSON.stringify([{ dish_id: "D0003", quantity: 1 }]),
      ]
    );
    const previewId = previewRes.rows[0].id;

    // 3. Set quantity & quantity 0 removes
    const setQty = await cart.setCartItemQuantity(userSafe, { dish_id: "D0003", quantity: 2 }, opts);
    assert.equal(setQty.ok, true);
    const v3 = setQty.data.cart.version;
    assert.ok(v3 > v2);
    assert.equal(setQty.data.cart.items.find((i) => i.dish_id === "D0003").quantity, 2);

    const cancelledPreview = (
      await pool.query("SELECT cancelled_at FROM previews WHERE id = $1", [previewId])
    ).rows[0];
    assert.ok(cancelledPreview.cancelled_at !== null, "Cart change must cancel preview");

    const rmD4 = await cart.addToCart(userSafe, { dish_id: "D0004", quantity: 0 }, opts);
    assert.equal(rmD4.ok, true);
    const v4 = rmD4.data.cart.version;
    assert.ok(v4 > v3);
    assert.equal(rmD4.data.cart.items.length, 1);
    assert.equal(rmD4.data.cart.items[0].dish_id, "D0003");
    console.log(`  PASS: Set quantity, preview cancelled on change, quantity=0 removes (versions ${v2}->${v3}->${v4})`);

    // 4. Switching restaurants saves old cart, reopening works, emptying new cart restores previous and rechecks
    const switchTo2 = await cart.addToCart(
      userSafe,
      { dish_id: blrRest2Dish.id, quantity: 1 },
      opts
    );
    assert.equal(switchTo2.ok, true);
    assert.equal(switchTo2.data.cart.restaurant_id, blrRest2.id);
    assert.ok(switchTo2.data.switched && switchTo2.data.switched.reopened_saved_cart === false);
    assert.equal(switchTo2.data.saved_carts.length, 1);
    assert.equal(switchTo2.data.saved_carts[0].restaurant_id, "R001");

    const activeCount = (
      await pool.query(
        `SELECT COUNT(*)::int AS c FROM carts WHERE user_id = $1 AND status = 'active'`,
        [userSafe]
      )
    ).rows[0].c;
    assert.equal(activeCount, 1);

    // Mutate profile so D0003 becomes unsafe (or test restaurant closed by hours on restore)
    // First empty R002 cart -> restores R001 saved cart and rechecks it at 09:59 IST (closed by hours!)
    const restoredAtEarly = await cart.setCartItemQuantity(
      userSafe,
      { dish_id: blrRest2Dish.id, quantity: 0 },
      { now: EARLY_IST, enforceOpenHours: true }
    );
    assert.equal(restoredAtEarly.ok, true);
    assert.ok(restoredAtEarly.data.restored);
    assert.equal(restoredAtEarly.data.cart.restaurant_id, "R001");
    assert.equal(restoredAtEarly.data.cart.items[0].dish_id, "D0003");
    assert.equal(restoredAtEarly.data.cart.items[0].quantity, 2);
    assert.equal(restoredAtEarly.data.cart.has_safety_issues, true);
    assert.equal(restoredAtEarly.data.cart.restaurant_orderable, false);
    assert.equal(restoredAtEarly.data.cart.restaurant_rejection.code, "RESTAURANT_OUTSIDE_HOURS");
    console.log(`  PASS: Switching saved R001, emptying ${blrRest2.id} restored R001 and rechecked safety (outside hours flagged)`);

    // 5. viewCart rechecks items after profile restriction change
    const userRecheck = await createTestUser(pool, {
      city: "Bengaluru",
      diet: "nonveg",
      allergens: [],
    });
    createdUsers.push(userRecheck);
    const addNonVeg = await cart.addToCart(userRecheck, { dish_id: nonVegDish.id, quantity: 1 }, opts);
    assert.equal(addNonVeg.ok, true);
    assert.equal(addNonVeg.data.cart.has_safety_issues, false);

    await pool.query(`UPDATE profiles SET diet = 'veg' WHERE user_id = $1`, [userRecheck]);
    const rechecked = await cart.viewCart(userRecheck, opts);
    assert.equal(rechecked.ok, true);
    assert.equal(rechecked.data.cart.has_safety_issues, true);
    assert.equal(rechecked.data.cart.items[0].safe, false);
    assert.equal(rechecked.data.cart.items[0].issues[0].code, "DIET_VIOLATION");
    console.log("  PASS: viewCart rechecks all items after profile becomes stricter");

    // 6. Another user's cart isolation
    const userOther = await createTestUser(pool, {
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    createdUsers.push(userOther);
    const otherView = await cart.viewCart(userOther, opts);
    assert.equal(otherView.ok, true);
    assert.equal(otherView.data.cart, null);

    const stealRm = await cart.setCartItemQuantity(
      userOther,
      { dish_id: "D0003", quantity: 0 },
      opts
    );
    assert.equal(stealRm.ok, false);
    assert.equal(stealRm.error.code, "CART_EMPTY");

    const safeStillThere = await cart.viewCart(userSafe, opts);
    assert.equal(safeStillThere.data.cart.items[0].dish_id, "D0003");
    assert.equal(safeStillThere.data.cart.items[0].quantity, 2);
    console.log("  PASS: Another user cannot view or modify someone else's cart");

    // 7. Two simultaneous adds on a fresh user with NO existing cart
    const userRace = await createTestUser(pool, {
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    createdUsers.push(userRace);
    const [race1, race2] = await Promise.all([
      cart.addToCart(userRace, { dish_id: "D0001", quantity: 1 }, opts),
      cart.addToCart(userRace, { dish_id: "D0001", quantity: 1 }, opts),
    ]);
    assert.equal(race1.ok, true, `race1 failed: ${JSON.stringify(race1)}`);
    assert.equal(race2.ok, true, `race2 failed: ${JSON.stringify(race2)}`);

    const raceFinal = await cart.viewCart(userRace, opts);
    assert.equal(raceFinal.data.cart.items.length, 1);
    assert.equal(raceFinal.data.cart.items[0].dish_id, "D0001");
    assert.equal(raceFinal.data.cart.items[0].quantity, 2);
    assert.ok(raceFinal.data.cart.version >= 2);
    const raceActiveCount = (
      await pool.query(
        `SELECT COUNT(*)::int AS c FROM carts WHERE user_id = $1 AND status = 'active'`,
        [userRace]
      )
    ).rows[0].c;
    assert.equal(raceActiveCount, 1);
    console.log(`  PASS: Two simultaneous adds -> 1 active cart, quantity=2, version=${raceFinal.data.cart.version}`);
  } finally {
    if (createdUsers.length > 0) {
      await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [
        createdUsers,
      ]);
    }
  }
}
