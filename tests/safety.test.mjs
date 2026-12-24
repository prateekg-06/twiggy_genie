import assert from "node:assert/strict";

function istDate(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  return new Date(
    `2026-12-24T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00+05:30`
  );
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

export async function run({ loadLib }) {
  const safety = loadLib("safety");
  const restaurants = loadLib("restaurants");
  const menu = loadLib("menu");
  const db = loadLib("db");

  // 1. IST opening-hours boundary checks with fixed clock
  const boundaries = [
    ["10:00-23:00", "09:59", false],
    ["10:00-23:00", "10:00", true],
    ["10:00-23:00", "22:59", true],
    ["10:00-23:00", "23:00", false],
    ["18:00-02:00", "17:59", false],
    ["18:00-02:00", "18:00", true],
    ["18:00-02:00", "01:59", true],
    ["18:00-02:00", "02:00", false],
  ];
  for (const [hours, time, expected] of boundaries) {
    const res = safety.checkOpenHoursIst(hours, istDate(time));
    assert.equal(res.open, expected, `${hours} at ${time} IST`);
    assert.equal(res.ist_time, time);
  }
  console.log("  PASS: IST opening-hours boundaries (09:59, 10:00, 22:59, 23:00, 17:59, 18:00, 01:59, 02:00)");

  // 2. ENFORCE_OPEN_HOURS env semantics
  const prevEnv = process.env.ENFORCE_OPEN_HOURS;
  try {
    delete process.env.ENFORCE_OPEN_HOURS;
    assert.equal(safety.isOpenHoursEnforced(), true);
    process.env.ENFORCE_OPEN_HOURS = "true";
    assert.equal(safety.isOpenHoursEnforced(), true);
    process.env.ENFORCE_OPEN_HOURS = "false";
    assert.equal(safety.isOpenHoursEnforced(), false);
  } finally {
    if (prevEnv === undefined) delete process.env.ENFORCE_OPEN_HOURS;
    else process.env.ENFORCE_OPEN_HOURS = prevEnv;
  }
  console.log("  PASS: ENFORCE_OPEN_HOURS defaults to true; only 'false' disables");

  // 3. evaluateOrderSafety rules and structured errors
  const baseRest = {
    id: "R001",
    name: "Chaat Hub 1",
    city: "Bengaluru",
    open_hours: "10:00-23:00",
    is_open: true,
  };
  const baseDish = {
    name: "Rava Upma",
    veg_type: "veg",
    jain_friendly: true,
    allergens: [],
  };
  const baseUser = {
    city: "Bengaluru",
    diet: "jain",
    allergens: ["peanut"],
  };

  const ok = safety.evaluateOrderSafety({
    restaurant: baseRest,
    dish: baseDish,
    user: baseUser,
    now: istDate("12:00"),
    enforceOpenHours: true,
  });
  assert.equal(ok.allowed, true);
  assert.equal(ok.rejection, null);
  assert.ok(ok.warnings.some((w) => /Doubtful Jain/i.test(w)));

  const closed = safety.evaluateOrderSafety({
    restaurant: { ...baseRest, is_open: false },
    dish: baseDish,
    user: baseUser,
    now: istDate("12:00"),
    enforceOpenHours: true,
  });
  assert.equal(closed.allowed, false);
  assertToolError(closed.rejection, "RESTAURANT_CLOSED");

  const wrongCity = safety.evaluateOrderSafety({
    restaurant: baseRest,
    dish: baseDish,
    user: { ...baseUser, city: "Mumbai" },
    now: istDate("12:00"),
    enforceOpenHours: true,
  });
  assert.equal(wrongCity.allowed, false);
  assertToolError(wrongCity.rejection, "CITY_MISMATCH");

  const outsideHours = safety.evaluateOrderSafety({
    restaurant: baseRest,
    dish: baseDish,
    user: baseUser,
    now: istDate("09:59"),
    enforceOpenHours: true,
  });
  assert.equal(outsideHours.allowed, false);
  assertToolError(outsideHours.rejection, "RESTAURANT_OUTSIDE_HOURS");

  const skippedHours = safety.evaluateOrderSafety({
    restaurant: baseRest,
    dish: baseDish,
    user: baseUser,
    now: istDate("09:59"),
    enforceOpenHours: false,
  });
  assert.equal(skippedHours.allowed, true);

  const dietRes = safety.evaluateOrderSafety({
    restaurant: baseRest,
    dish: { name: "Paneer Biryani", veg_type: "veg", jain_friendly: false, allergens: ["dairy"] },
    user: { city: "Bengaluru", diet: "jain", allergens: [] },
    extraDiet: "nonveg",
    now: istDate("12:00"),
    enforceOpenHours: true,
  });
  assert.equal(dietRes.allowed, false);
  assert.equal(dietRes.effective_diet, "jain");
  assertToolError(dietRes.rejection, "DIET_VIOLATION");
  assert.ok(dietRes.warnings.some((w) => /curd/i.test(w)));

  const roganRes = safety.getDishWarnings({ name: "Rogan Josh (Large)", jain_friendly: false });
  assert.ok(roganRes.some((w) => /curd/i.test(w)));
  for (const name of ["Rava Upma", "Sprouts Chaat", "Paneer Butter Masala"]) {
    const w = safety.getDishWarnings({ name, jain_friendly: true });
    assert.ok(w.some((x) => /Doubtful Jain/i.test(x)), `Missing doubtful Jain warning for ${name}`);
  }

  const chatAdd = safety.resolveEffectiveAllergens(["peanut"], ["milk"]);
  assert.equal(chatAdd.ok, true);
  assert.deepEqual(chatAdd.allergens, ["dairy", "peanut"]);

  const chatBad = safety.resolveEffectiveAllergens(["peanut"], ["unicorn"]);
  assert.equal(chatBad.ok, false);
  assertToolError(chatBad.error, "INVALID_ALLERGEN");

  const allergenBlock = safety.evaluateOrderSafety({
    restaurant: baseRest,
    dish: { name: "Peanut Chikki", veg_type: "veg", jain_friendly: true, allergens: ["peanut"] },
    user: { city: "Bengaluru", diet: "veg", allergens: ["peanut"] },
    extraAllergens: ["dairy"],
    now: istDate("12:00"),
    enforceOpenHours: true,
  });
  assert.equal(allergenBlock.allowed, false);
  assert.deepEqual(allergenBlock.effective_allergens, ["dairy", "peanut"]);
  assertToolError(allergenBlock.rejection, "ALLERGEN_BLOCKED");

  const fishBlock = safety.evaluateOrderSafety({
    restaurant: baseRest,
    dish: { name: "Fish Fry (Combo)", veg_type: "nonveg", jain_friendly: false, allergens: [] },
    user: { city: "Bengaluru", diet: "nonveg", allergens: ["fish"] },
    now: istDate("12:00"),
    enforceOpenHours: true,
  });
  assert.equal(fishBlock.allowed, false);
  assertToolError(fishBlock.rejection, "FISH_ALLERGY_BLOCKED");
  console.log("  PASS: All evaluateOrderSafety rules, warnings, and ToolError shapes");

  // 4. Menu & search integration with fixed clock
  const menu0959 = await menu.getRestaurantMenu(
    "R001",
    { exclude_allergens: [] },
    null,
    { now: istDate("09:59"), enforceOpenHours: true }
  );
  assert.equal(menu0959.found, true);
  assert.equal(menu0959.restaurant.can_order, false);
  assert.equal(menu0959.restaurant.open_by_hours, false);
  assertToolError(menu0959.restaurant.rejection, "RESTAURANT_OUTSIDE_HOURS");

  const search0959 = await restaurants.searchRestaurants(
    { city: "Bengaluru", include_closed: true, limit: 120 },
    null,
    { now: istDate("09:59"), enforceOpenHours: true }
  );
  const r001 = search0959.restaurants.find((r) => r.id === "R001");
  assert.ok(r001);
  assert.equal(r001.can_order, false);
  assert.equal(r001.open_by_hours, false);
  assert.ok(r001.closed_reason.includes("09:59"));

  const lateRest = (
    await db
      .getPool()
      .query(
        "SELECT id FROM restaurants WHERE is_open = true AND open_hours = '18:00-02:00' LIMIT 1"
      )
  ).rows[0];
  const lateOpen = await menu.getRestaurantMenu(
    lateRest.id,
    { exclude_allergens: [] },
    null,
    { now: istDate("01:59"), enforceOpenHours: true }
  );
  const lateClosed = await menu.getRestaurantMenu(
    lateRest.id,
    { exclude_allergens: [] },
    null,
    { now: istDate("02:00"), enforceOpenHours: true }
  );
  assert.equal(lateOpen.restaurant.can_order, true);
  assert.equal(lateClosed.restaurant.can_order, false);
  assertToolError(lateClosed.restaurant.rejection, "RESTAURANT_OUTSIDE_HOURS");
  console.log("  PASS: Menu & search show can_order=false with reason when closed by IST hours");
}
