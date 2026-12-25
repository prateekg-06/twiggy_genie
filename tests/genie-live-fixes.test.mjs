import assert from "node:assert/strict";
import { stepCountIs, streamText } from "ai";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";

const FIXED_NOW = new Date("2026-12-24T13:00:00+05:30");

function makeFinishUsage() {
  return {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
  };
}

function makeFakeModel(calls, finalText = "Done.") {
  let idx = 0;
  return new MockLanguageModelV4({
    doStream: async () => {
      if (idx < calls.length) {
        const call = calls[idx++];
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: "tool-call",
                toolCallId: `lf-tc-${idx}`,
                toolName: call.name,
                input: JSON.stringify(call.args ?? {}),
              },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool-calls" },
                usage: makeFinishUsage(),
              },
            ],
          }),
        };
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: finalText },
            { type: "text-end", id: "t1" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: makeFinishUsage(),
            },
          ],
        }),
      };
    },
  });
}

async function runFakeTurn({
  genieGuard,
  genieTools,
  tokens,
  pool,
  userId,
  profile,
  userText,
  calls,
  finalText,
}) {
  const ephem = await tokens.createShortLivedTokenForUser(
    pool,
    userId,
    10,
    "genie-live-fixes-test"
  );
  const guard = new genieGuard.GenieTurnGuard();
  const toolEvents = [];
  const inProc = await genieTools.connectInProcessGenieMcpClient(
    ephem.token,
    profile,
    {
      now: FIXED_NOW,
      enforceOpenHours: false,
      onToolCall: (t) => toolEvents.push(t),
    }
  );
  try {
    const tools = genieTools.createGuardedGenieTools(guard, inProc.invokeTool, {
      userId,
      currentUserText: userText,
      now: FIXED_NOW,
    });
    const result = streamText({
      model: makeFakeModel(calls, finalText),
      prompt: userText,
      tools,
      stopWhen: [
        stepCountIs(genieGuard.GENIE_LIMITS.maxToolCallsPerTurn),
        () => guard.shouldStop(),
      ],
    });
    const chunks = [];
    const pumped = await genieGuard.pumpUiMessageStream(
      result.toUIMessageStream(),
      (c) => chunks.push(c),
      { guard, idPrefix: "lf-test" }
    );
    return { guard, toolEvents, pumped, chunks };
  } finally {
    await inProc.close();
  }
}

export async function run({ loadLib }) {
  const db = loadLib("db");
  const cart = loadLib("cart");
  const restaurants = loadLib("restaurants");
  const tokens = loadLib("tokens");
  const genieGuard = loadLib("genie-guard");
  const genieTools = loadLib("genie-tools");
  const pool = db.getPool();
  const createdUsers = [];

  try {
    // 1. "desert" typo normalization + wrong switch wording sanitizer + system prompt rules
    assert.equal(restaurants.normalizeCuisine("desert"), "Desserts");
    assert.equal(restaurants.normalizeCuisine("deserts"), "Desserts");
    assert.deepEqual(
      restaurants.normalizeSearchCategoryFilters({ dish_name: "desert" }),
      { cuisine: "Desserts", dish_name: undefined }
    );

    const scrubbed = genieGuard.sanitizeCartSwitchWording(
      "Adding items from another restaurant will clear your current cart."
    );
    assert.ok(!/clear your current cart/i.test(scrubbed));
    assert.match(scrubbed, /save your current cart/i);

    const scrubbed2 = genieGuard.sanitizeCartSwitchWording(
      "Switching restaurants will replace your cart items."
    );
    assert.ok(!/replace your cart/i.test(scrubbed2));
    assert.match(scrubbed2, /save your current cart/i);
    console.log("  PASS: 'desert' typo maps to Desserts and wrong clear/replace wording is scrubbed");

    // 2. Dish ID stripping (only keeps exact-name duplicates, even when split across deltas)
    const idStream = new ReadableStream({
      start(c) {
        c.enqueue({ type: "text-start", id: "id1" });
        c.enqueue({ type: "text-delta", id: "id1", delta: "Gulab Jamun (ID: D0" });
        c.enqueue({ type: "text-delta", id: "id1", delta: "162) — Rs 148. Fruit Custard (ID: D0153) vs Fruit Custard (ID: D0155)." });
        c.enqueue({ type: "text-end", id: "id1" });
        c.enqueue({ type: "finish", finishReason: "stop" });
        c.close();
      },
    });
    const idGuard = new genieGuard.GenieTurnGuard();
    idGuard.recordDishSeen("R007", "D0162", "Gulab Jamun (Large)");
    idGuard.recordDishSeen("R007", "D0153", "Fruit Custard");
    idGuard.recordDishSeen("R007", "D0155", "Fruit Custard");
    const idOut = await genieGuard.pumpUiMessageStream(idStream, () => {}, {
      guard: idGuard,
      idPrefix: "id-test",
    });
    assert.ok(!idOut.emittedText.includes("D0162"), "Unique dish ID must be hidden");
    assert.ok(idOut.emittedText.includes("D0153"), "Duplicate dish ID must be kept");
    assert.ok(idOut.emittedText.includes("D0155"), "Duplicate dish ID must be kept");
    assert.equal(idOut.sawTruncatedReply, false);
    console.log("  PASS: Dish IDs hidden unless two dishes share the exact same name (including split deltas)");

    // 3. Truncated / partial / error / empty stream guarantees
    const partialErrStream = new ReadableStream({
      start(c) {
        c.enqueue({ type: "text-start", id: "p1" });
        c.enqueue({ type: "text-delta", id: "p1", delta: "Here are some desserts from" });
        c.enqueue({ type: "text-end", id: "p1" });
        c.enqueue({ type: "error", errorText: "Service error" });
        c.close();
      },
    });
    const partialErrRes = await genieGuard.pumpUiMessageStream(partialErrStream, () => {}, {
      idPrefix: "pe",
    });
    assert.equal(partialErrRes.sawTruncatedReply, true);
    assert.match(partialErrRes.emittedText, /cut off before finishing/i);

    const lenStream = new ReadableStream({
      start(c) {
        c.enqueue({ type: "text-start", id: "l1" });
        c.enqueue({ type: "text-delta", id: "l1", delta: "1. Fruit Custard is Rs 148." });
        c.enqueue({ type: "text-end", id: "l1" });
        c.enqueue({ type: "finish", finishReason: "length" });
        c.close();
      },
    });
    const lenRes = await genieGuard.pumpUiMessageStream(lenStream, () => {}, { idPrefix: "len" });
    assert.equal(lenRes.sawTruncatedReply, true);
    assert.match(lenRes.emittedText, /cut off before finishing/i);

    const danglingStream = new ReadableStream({
      start(c) {
        c.enqueue({ type: "text-start", id: "d1" });
        c.enqueue({ type: "text-delta", id: "d1", delta: "You have an item in your cart from" });
        c.enqueue({ type: "text-end", id: "d1" });
        c.enqueue({ type: "finish", finishReason: "stop" });
        c.close();
      },
    });
    const danglingRes = await genieGuard.pumpUiMessageStream(danglingStream, () => {}, {
      idPrefix: "dang",
    });
    assert.equal(danglingRes.sawTruncatedReply, true);
    assert.match(danglingRes.emittedText, /incomplete/i);

    const normalListStream = new ReadableStream({
      start(c) {
        c.enqueue({ type: "text-start", id: "n1" });
        c.enqueue({ type: "text-delta", id: "n1", delta: "- Fruit Custard: Rs 124, listed allergens: dairy" });
        c.enqueue({ type: "text-end", id: "n1" });
        c.enqueue({ type: "finish", finishReason: "stop" });
        c.close();
      },
    });
    const normalListRes = await genieGuard.pumpUiMessageStream(normalListStream, () => {}, {
      idPrefix: "norm",
    });
    assert.equal(normalListRes.sawTruncatedReply, false);
    console.log("  PASS: Partial error, length cutoff, and dangling replies emit notices; normal lists stay clean");

    // 4. Real DB conversation: add from R001, refuse restaurant-only switch add, refuse ambiguous variant, switch saves old cart
    const uRes = await pool.query(
      `INSERT INTO users (email, password_hash, is_eval) VALUES (NULL, NULL, TRUE) RETURNING id`
    );
    const userId = uRes.rows[0].id;
    createdUsers.push(userId);
    await pool.query(
      `INSERT INTO profiles (user_id, city, diet, allergens, budget_rs, address)
       VALUES ($1, 'Bengaluru', 'veg', ARRAY['peanut']::text[], 500, 'MG Road, Bengaluru')`,
      [userId]
    );
    const profile = {
      city: "Bengaluru",
      address: "MG Road, Bengaluru",
      address_lat: null,
      address_lng: null,
      diet: "veg",
      allergens: ["peanut"],
      budget_rs: 500,
      updated_at: FIXED_NOW.toISOString(),
    };

    const initAdd = await cart.addToCart(
      userId,
      { dish_id: "D0003", quantity: 1 },
      { now: FIXED_NOW, enforceOpenHours: false }
    );
    assert.equal(initAdd.ok, true);

    // 4a. "switch to Dosa Junction 7" must NOT add anything even though "Dosa" is in restaurant name
    const switchOnly = await runFakeTurn({
      genieGuard,
      genieTools,
      tokens,
      pool,
      userId,
      profile,
      userText: "switch to Dosa Junction 7",
      calls: [{ name: "add_to_cart", args: { dish_id: "D0162", quantity: 1 } }],
      finalText: "Switched.",
    });
    assert.equal(switchOnly.toolEvents.length, 0, "MCP add_to_cart must be blocked before executing");
    assert.ok(switchOnly.guard.actionsDone.some((a) => a.includes("DISH_NOT_SPECIFIED")));

    // 4b. "A desert under 200" must NOT add anything either
    const desertBrowse = await runFakeTurn({
      genieGuard,
      genieTools,
      tokens,
      pool,
      userId,
      profile,
      userText: "A desert under 200",
      calls: [
        { name: "search_restaurants", args: { dish_name: "desert", max_price: 200 } },
        { name: "add_to_cart", args: { dish_id: "D0153", quantity: 1 } },
      ],
      finalText: "Here are dessert options under Rs 200.",
    });
    assert.equal(desertBrowse.toolEvents.length, 1, "Only search_restaurants should hit MCP");
    assert.equal(desertBrowse.toolEvents[0].name, "search_restaurants");
    assert.ok(desertBrowse.guard.actionsDone.some((a) => a.includes("DISH_NOT_SPECIFIED")));
    console.log("  PASS: Restaurant-only switch and 'A desert under 200' cannot trigger add_to_cart");

    // 4c. Ambiguous close variants: "add Fruit Custard from Dosa Junction 7" (plain D0153/D0155 + (Regular))
    const ambigVariant = await runFakeTurn({
      genieGuard,
      genieTools,
      tokens,
      pool,
      userId,
      profile,
      userText: "add Fruit Custard from Dosa Junction 7",
      calls: [{ name: "add_to_cart", args: { dish_id: "D0153", quantity: 1 } }],
      finalText: "Which variant would you like?",
    });
    assert.equal(ambigVariant.toolEvents.length, 0, "Ambiguous variant add must be blocked in code");
    assert.ok(ambigVariant.guard.actionsDone.some((a) => a.includes("DISH_VARIANT_AMBIGUOUS")));
    const r007Variants = (
      await pool.query(
        `SELECT id, name, price, spice_level, prep_minutes FROM dishes WHERE restaurant_id = 'R007' AND name ILIKE 'Fruit Custard%' ORDER BY name, id`
      )
    ).rows;
    assert.ok(r007Variants.length >= 2);
    const gateCheck = genieGuard.verifyGenieAddToCartAllowed({
      userText: "add Fruit Custard from Dosa Junction 7",
      dishId: r007Variants[0].id,
      dishName: r007Variants[0].name,
      restaurantName: "Dosa Junction 7",
      quantity: 1,
      siblingsInRestaurant: r007Variants.map((r) => ({
        dish_id: r.id,
        name: r.name,
        price: r.price,
        spice_level: r.spice_level,
        prep_minutes: r.prep_minutes,
      })),
    });
    assert.equal(gateCheck.ok, false);
    assert.equal(gateCheck.error.code, "DISH_VARIANT_AMBIGUOUS");
    assert.match(gateCheck.error.message, /Rs 148/);
    assert.match(gateCheck.error.message, /spice/i);
    assert.match(gateCheck.error.message, /Regular/);
    console.log("  PASS: Close variants (plain and '(Regular)') block add_to_cart and ask with price and spice");

    // 4d. Explicit dish switch from R001 -> R007 (D0162 Gulab Jamun (Large)) emits exact tool switch notice in code & saves R001
    const realSwitch = await runFakeTurn({
      genieGuard,
      genieTools,
      tokens,
      pool,
      userId,
      profile,
      userText: "add Gulab Jamun (Large) from Dosa Junction 7",
      calls: [{ name: "add_to_cart", args: { dish_id: "D0162", quantity: 1 } }],
      finalText: "Added Gulab Jamun (Large) (ID: D0162). Note: this will clear your current cart.",
    });
    assert.equal(realSwitch.toolEvents.length, 1);
    assert.equal(realSwitch.pumped.emittedSwitchNotice, true);
    assert.ok(!/clear your current cart/i.test(realSwitch.pumped.emittedText));
    assert.ok(!realSwitch.pumped.emittedText.includes("D0162"), "Unique dish ID must be hidden");
    assert.match(
      realSwitch.pumped.emittedText,
      /Saved your cart from .+ and started a new cart for Dosa Junction 7\./
    );
    const savedRows = (
      await pool.query(
        `SELECT restaurant_id, status FROM carts WHERE user_id = $1 AND status = 'saved'`,
        [userId]
      )
    ).rows;
    assert.equal(savedRows.length, 1);
    assert.equal(savedRows[0].restaurant_id, "R001");
    console.log("  PASS: Real switch saves R001 cart, emits exact tool switch message in code, scrubs clear wording, hides unique ID");
  } finally {
    if (createdUsers.length > 0) {
      await pool
        .query("DELETE FROM users WHERE id = ANY($1::uuid[])", [createdUsers])
        .catch(() => {});
    }
  }
}
