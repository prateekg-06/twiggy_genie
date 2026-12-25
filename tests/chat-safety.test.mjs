import assert from "node:assert/strict";

const FIXED_NOW = new Date("2026-12-24T13:00:00+05:30");

export async function run({ loadLib }) {
  const db = loadLib("db");
  const pool = db.getPool();
  const chatSafety = loadLib("chat-safety");
  const profileLib = loadLib("profile");
  const cart = loadLib("cart");
  const preview = loadLib("preview");
  const orders = loadLib("orders");
  const menu = loadLib("menu");
  const tokens = loadLib("tokens");
  const genieTools = loadLib("genie-tools");
  const createdUsers = [];

  async function makeUser(diet = "veg", allergens = []) {
    const uRes = await pool.query(
      `INSERT INTO users (email, password_hash, is_eval) VALUES (NULL, NULL, TRUE) RETURNING id`
    );
    const userId = uRes.rows[0].id;
    createdUsers.push(userId);
    await pool.query(
      `INSERT INTO profiles (user_id, city, diet, allergens, budget_rs, address)
       VALUES ($1, 'Bengaluru', $2, $3::text[], 500, '12 MG Road, Bengaluru')`,
      [userId, diet, allergens]
    );
    return userId;
  }

  try {
    // 1. Condition 4: "nut allergy" / "allergic to nuts" / "no nuts" blocks BOTH peanut and tree_nut
    for (const phrase of ["nut allergy", "allergic to nuts", "no nuts", "nut-free"]) {
      const det = chatSafety.detectSafetyConstraintsFromText(phrase);
      assert.ok(
        det.allergens.includes("peanut") && det.allergens.includes("tree_nut"),
        `"${phrase}" must block both peanut and tree_nut, got ${JSON.stringify(det)}`
      );
      assert.equal(det.unmapped.length, 0);
    }
    console.log("  PASS: 'nut allergy', 'allergic to nuts', 'no nuts', and 'nut-free' map to both peanut and tree_nut");

    // 2. Condition 2: benign phrases do NOT block; explicit unknown allergy words DO
    for (const benign of ["no onions", "no problem", "no thanks", "no garlic", "avoid delay", "without oil"]) {
      const det = chatSafety.detectSafetyConstraintsFromText(benign);
      assert.equal(det.unmapped.length, 0, `"${benign}" must not produce unmapped allergy words`);
      assert.equal(det.allergens.length, 0, `"${benign}" must not add allergens`);
    }
    const sesameDet = chatSafety.detectSafetyConstraintsFromText("I am allergic to sesame");
    assert.deepEqual(sesameDet.unmapped, ["sesame"]);
    const sesameSuffix = chatSafety.detectSafetyConstraintsFromText("I have a kiwi allergy");
    assert.deepEqual(sesameSuffix.unmapped, ["kiwi"]);
    const react1 = chatSafety.detectSafetyConstraintsFromText("peanuts make me sick");
    assert.deepEqual(react1.allergens, ["peanut"]);
    assert.equal(react1.unmapped.length, 0);
    const react2 = chatSafety.detectSafetyConstraintsFromText("peanuts give me a reaction");
    assert.deepEqual(react2.allergens, ["peanut"]);
    assert.equal(react2.unmapped.length, 0);
    const reactUnknown = chatSafety.detectSafetyConstraintsFromText("sesame gives me hives");
    assert.deepEqual(reactUnknown.unmapped, ["sesame"]);
    console.log("  PASS: Benign phrases ignored; explicit allergies and 'make me sick'/'give me a reaction' detected");

    // 3. Reproduction case: "no peanuts" persists and blocks D0023 across ALL 6 paths even with no model extras
    const userId = await makeUser("veg", ["soy"]);
    const peanutDish = (
      await pool.query(
        `SELECT d.id, d.restaurant_id FROM dishes d
         JOIN restaurants r ON r.id = d.restaurant_id
         WHERE r.city = 'Bengaluru' AND r.is_open = true
           AND d.veg_type = 'veg' AND 'peanut' = ANY(d.allergens)
         LIMIT 1`
      )
    ).rows[0];
    const nonJainVegDish = (
      await pool.query(
        `SELECT d.id, d.restaurant_id FROM dishes d
         JOIN restaurants r ON r.id = d.restaurant_id
         WHERE r.city = 'Bengaluru' AND r.is_open = true
           AND d.veg_type = 'veg' AND d.jain_friendly = false
           AND NOT ('peanut' = ANY(d.allergens)) AND NOT ('soy' = ANY(d.allergens))
         LIMIT 1`
      )
    ).rows[0];
    const dairyDish = (
      await pool.query(
        `SELECT d.id, d.restaurant_id FROM dishes d
         JOIN restaurants r ON r.id = d.restaurant_id
         WHERE r.city = 'Bengaluru' AND r.is_open = true
           AND d.veg_type = 'veg' AND 'dairy' = ANY(d.allergens)
         LIMIT 1`
      )
    ).rows[0];

    // Add non-Jain dish BEFORE user says "no peanuts" / "i am jain"
    const preAdd = await cart.addToCart(
      userId,
      { dish_id: nonJainVegDish.id, quantity: 1 },
      { now: FIXED_NOW, enforceOpenHours: false }
    );
    assert.equal(preAdd.ok, true);
    const prePrev = await preview.previewOrder(
      userId,
      {},
      { now: FIXED_NOW, enforceOpenHours: false }
    );
    assert.equal(prePrev.ok, true);

    // User says "no peanuts" and "I am jain" in chat
    const d1 = chatSafety.detectSafetyConstraintsFromText("no peanuts");
    assert.deepEqual(d1.allergens, ["peanut"]);
    await chatSafety.persistChatSafetyConstraints(userId, d1);

    const d2 = chatSafety.detectSafetyConstraintsFromText("I am jain");
    assert.equal(d2.diet, "jain");
    await chatSafety.persistChatSafetyConstraints(userId, d2);

    const pAfter = await profileLib.getProfileByUserId(userId);
    assert.deepEqual(pAfter.allergens, ["soy"]); // saved profile untouched
    assert.deepEqual(pAfter.chat_allergens, ["peanut"]);
    assert.equal(pAfter.diet, "veg"); // saved profile untouched
    assert.equal(pAfter.chat_diet, "jain");

    // 3a. Search & Menu enforce chat_allergens and chat_diet
    const effMenu = await menu.getRestaurantMenu(
      peanutDish.restaurant_id,
      {},
      {
        diet: chatSafety.effectiveDietFromProfile(pAfter),
        allergens: chatSafety.effectiveAllergensFromProfile(pAfter),
        location: { city: "Bengaluru", address_lat: null, address_lng: null },
      },
      { now: FIXED_NOW, enforceOpenHours: false }
    );
    assert.equal(effMenu.dishes.some((d) => d.dish_id === peanutDish.id), false);

    // 3b. add_to_cart blocks peanut dish WITHOUT model passing extra_allergens
    const addPeanut = await cart.addToCart(
      userId,
      { dish_id: peanutDish.id, quantity: 1 },
      { now: FIXED_NOW, enforceOpenHours: false }
    );
    assert.equal(addPeanut.ok, false);
    assert.equal(addPeanut.error.code, "ALLERGEN_BLOCKED");

    // 3c. view_cart rechecks existing non-Jain item AND includes chat_restrictions (Condition 5)
    const viewed = await cart.viewCart(userId, { now: FIXED_NOW, enforceOpenHours: false });
    assert.equal(viewed.ok, true);
    assert.equal(viewed.data.cart.has_safety_issues, true);
    assert.equal(viewed.data.cart.items[0].safe, false);
    assert.deepEqual(viewed.data.chat_restrictions.chat_allergens, ["peanut"]);
    assert.equal(viewed.data.chat_restrictions.chat_diet, "jain");

    // 3d. preview_order & place_order block unsafe item under stricter chat_diet
    const prevBlocked = await preview.previewOrder(
      userId,
      {},
      { now: FIXED_NOW, enforceOpenHours: false }
    );
    assert.equal(prevBlocked.ok, false);
    assert.equal(prevBlocked.error.code, "DIET_VIOLATION");

    const placeBlocked = await orders.placeOrder(
      userId,
      { confirmation_id: prePrev.data.confirmation_id, acknowledge_high_value: false },
      { now: FIXED_NOW, enforceOpenHours: false }
    );
    assert.equal(placeBlocked.ok, false);
    assert.equal(placeBlocked.error.code, "DIET_VIOLATION");
    console.log("  PASS: 'no peanuts' and 'I am jain' enforced across search/menu, add_to_cart, view_cart, preview_order, and place_order");

    // 4. Unmapped allergy word ("allergic to sesame") blocks ordering with exact word + resolution step (Condition 3)
    await chatSafety.persistChatSafetyConstraints(userId, { unmapped: ["sesame"] });
    const addUnmapped = await cart.addToCart(
      userId,
      { dish_id: nonJainVegDish.id, quantity: 1 },
      { now: FIXED_NOW, enforceOpenHours: false }
    );
    assert.equal(addUnmapped.ok, false);
    assert.equal(addUnmapped.error.code, "UNMAPPED_ALLERGEN_PENDING");
    assert.ok(addUnmapped.error.message.includes("sesame"));
    assert.ok(addUnmapped.error.next_step.includes("/profile"));

    const prevUnmapped = await preview.previewOrder(
      userId,
      {},
      { now: FIXED_NOW, enforceOpenHours: false }
    );
    assert.equal(prevUnmapped.ok, false);
    assert.equal(prevUnmapped.error.code, "UNMAPPED_ALLERGEN_PENDING");
    assert.ok(prevUnmapped.error.message.includes("sesame"));

    const placeUnmapped = await orders.placeOrder(
      userId,
      { confirmation_id: prePrev.data.confirmation_id, acknowledge_high_value: false },
      { now: FIXED_NOW, enforceOpenHours: false }
    );
    assert.equal(placeUnmapped.ok, false);
    assert.equal(placeUnmapped.error.code, "UNMAPPED_ALLERGEN_PENDING");
    console.log("  PASS: Unrecognised allergy word ('sesame') blocks add_to_cart, preview_order, and place_order with resolution guidance");

    // 5. Condition 1: saving /profile does NOT erase chat restrictions; removing chat restriction leaves saved profile untouched
    await profileLib.upsertProfileForUserId(userId, {
      city: "Bengaluru",
      address: "12 MG Road, Bengaluru",
      address_lat: null,
      address_lng: null,
      diet: "veg",
      allergens: ["soy"],
      budget_rs: 500,
    });
    const afterProfileSave = await profileLib.getProfileByUserId(userId);
    assert.deepEqual(afterProfileSave.chat_allergens, ["peanut"]);
    assert.equal(afterProfileSave.chat_diet, "jain");
    assert.deepEqual(afterProfileSave.unmapped_allergens, ["sesame"]);

    await chatSafety.removeUserChatSafetyConstraint(userId, {
      type: "unmapped",
      value: "sesame",
    });
    await chatSafety.removeUserChatSafetyConstraint(userId, {
      type: "allergen",
      value: "peanut",
    });
    await chatSafety.removeUserChatSafetyConstraint(userId, { type: "diet" });
    const afterRemoval = await profileLib.getProfileByUserId(userId);
    assert.deepEqual(afterRemoval.allergens, ["soy"]); // saved profile allergy NOT removed!
    assert.equal(afterRemoval.diet, "veg");
    assert.deepEqual(afterRemoval.chat_allergens, []);
    assert.equal(afterRemoval.chat_diet, null);
    assert.deepEqual(afterRemoval.unmapped_allergens, []);
    console.log("  PASS: /profile save preserves chat restrictions; user removal leaves saved profile allergies untouched");

    // 6. MCP persistence: extra_allergens passed to get_menu persists so a LATER add_to_cart without extras blocks it
    const mcpUser = await makeUser("nonveg", []);
    const mcpProf = await profileLib.getProfileByUserId(mcpUser);
    const ephem = await tokens.createShortLivedTokenForUser(pool, mcpUser, 10, "mcp-persist-test");
    const mcpClient = await genieTools.connectInProcessGenieMcpClient(ephem.token, mcpProf, {
      now: FIXED_NOW,
      enforceOpenHours: false,
    });
    try {
      const mRes = await mcpClient.invokeTool("get_menu", {
        restaurant_id: dairyDish.restaurant_id,
        exclude_allergens: ["dairy"],
      });
      assert.equal(mRes.isError, false);

      // Later call WITHOUT extra_allergens MUST still block dairy!
      const addDairy = await mcpClient.invokeTool("add_to_cart", {
        dish_id: dairyDish.id,
        quantity: 1,
      });
      assert.equal(addDairy.isError, true);
      assert.equal(addDairy.payload.error.code, "ALLERGEN_BLOCKED");
    } finally {
      await mcpClient.close();
      await tokens.revokeTokenByIdForUser(mcpUser, ephem.tokenId).catch(() => {});
    }
    const mcpProfAfter = await profileLib.getProfileByUserId(mcpUser);
    assert.ok(mcpProfAfter.chat_allergens.includes("dairy"));
    console.log("  PASS: MCP exclude_allergens persists server-side so subsequent calls enforce it automatically");
  } finally {
    if (createdUsers.length > 0) {
      await pool.query("DELETE FROM orders WHERE user_id = ANY($1::uuid[])", [createdUsers]).catch(() => {});
      await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [createdUsers]).catch(() => {});
    }
  }
}
