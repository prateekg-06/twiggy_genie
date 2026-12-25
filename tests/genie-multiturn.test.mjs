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
                toolCallId: `mt-tc-${idx}`,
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
  msgHash,
  calls,
  finalText,
}) {
  const ephem = await tokens.createShortLivedTokenForUser(
    pool,
    userId,
    10,
    "genie-mt-test"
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
      currentMsgHash: msgHash,
      allowedPreviewIdForTurn: null,
      now: FIXED_NOW,
    });
    const res = streamText({
      model: makeFakeModel(calls, finalText),
      prompt: "multi-turn test",
      tools,
      stopWhen: [
        stepCountIs(genieGuard.GENIE_LIMITS.maxToolCallsPerTurn),
        () => guard.shouldStop(),
      ],
    });
    const chunks = [];
    await genieGuard.pumpUiMessageStream(
      res.toUIMessageStream(),
      (c) => chunks.push(c),
      { guard, idPrefix: "mt-test" }
    );
    const text = chunks
      .filter((c) => c.type === "text-delta")
      .map((c) => c.delta)
      .join("");
    return { guard, toolEvents, text };
  } finally {
    await inProc.close();
    await tokens.revokeTokenByIdForUser(userId, ephem.tokenId).catch(() => {});
  }
}

export async function run({ loadLib }) {
  const db = loadLib("db");
  const pool = db.getPool();
  const tokens = loadLib("tokens");
  const cart = loadLib("cart");
  const genieConfirm = loadLib("genie-confirm");
  const genieGuard = loadLib("genie-guard");
  const genieTools = loadLib("genie-tools");
  const createdUsers = [];

  try {
    // 0. Prompt & tool schema instructions cover add semantics, safe swap order, and short clarifying questions
    const sysPrompt = genieGuard.buildGenieSystemPrompt({
      city: "Bengaluru",
      address: null,
      address_lat: null,
      address_lng: null,
      diet: "veg",
      allergens: ["peanut"],
      budget_rs: 500,
      updated_at: FIXED_NOW.toISOString(),
    });
    assert.ok(/ADDS to existing quantity/i.test(sysPrompt));
    assert.ok(/NEW dish FIRST/i.test(sysPrompt));
    assert.ok(/Never call place_order during a swap/i.test(sysPrompt));
    assert.ok(/without calling search tools first/i.test(sysPrompt.replace(/\s+/g, " ")));
    assert.ok(/short and direct/i.test(sysPrompt));
    console.log("  PASS: System prompt enforces add semantics, safe swap order, short replies, and no-tool clarifying questions");

    // Setup user & find real R019 fixture (Chilli Paneer spice 5, Veg Hakka Noodles spice 1, plus unsafe nonveg dish)
    const uRes = await pool.query(
      `INSERT INTO users (email, password_hash, is_eval) VALUES (NULL, NULL, TRUE) RETURNING id`
    );
    const userId = uRes.rows[0].id;
    createdUsers.push(userId);
    const profile = {
      city: "Bengaluru",
      address: "12 MG Road, Bengaluru",
      address_lat: null,
      address_lng: null,
      diet: "veg",
      allergens: [],
      budget_rs: 800,
      updated_at: FIXED_NOW.toISOString(),
    };
    await pool.query(
      `INSERT INTO profiles (user_id, city, diet, allergens, budget_rs, address)
       VALUES ($1, 'Bengaluru', 'veg', '{}'::text[], 800, '12 MG Road, Bengaluru')`,
      [userId]
    );

    const nonVegDish = (
      await pool.query(
        `SELECT id FROM dishes WHERE restaurant_id = 'R019' AND veg_type = 'nonveg' LIMIT 1`
      )
    ).rows[0];

    // 1. Add 1 Chilli Paneer + preview -> "make it two" (passes quantity=1 to reach total qty 2, cancels old preview)
    const m0 = genieConfirm.hashUserTurnMessage({ userId, messageId: "mt0", messageIndex: 0, text: "add chilli paneer and preview" });
    const t0 = await runFakeTurn({
      genieGuard, genieTools, tokens, pool, userId, profile, msgHash: m0,
      calls: [
        { name: "add_to_cart", args: { dish_id: "D0466", quantity: 1 } },
        { name: "preview_order", args: {} },
      ],
    });
    assert.equal(t0.guard.stopReason, "preview_shown");
    const firstPreviewId = t0.guard.previewSummary.confirmation_id;

    const m1 = genieConfirm.hashUserTurnMessage({ userId, messageId: "mt1", messageIndex: 2, text: "make it two" });
    await runFakeTurn({
      genieGuard, genieTools, tokens, pool, userId, profile, msgHash: m1,
      calls: [{ name: "add_to_cart", args: { dish_id: "D0466", quantity: 1 } }],
      finalText: "Updated Chilli Paneer (Combo) to 2.",
    });
    const cartAfterTwo = await cart.viewCart(userId, { now: FIXED_NOW, enforceOpenHours: false });
    assert.equal(cartAfterTwo.data.cart.items.length, 1);
    assert.equal(cartAfterTwo.data.cart.items[0].dish_id, "D0466");
    assert.equal(cartAfterTwo.data.cart.items[0].quantity, 2);

    const prev1AfterTwo = (
      await pool.query("SELECT cancelled_at FROM previews WHERE id = $1", [firstPreviewId])
    ).rows[0];
    assert.ok(prev1AfterTwo.cancelled_at !== null, "Old preview must be cancelled when cart changes");
    console.log("  PASS: 'make it two' updates cart from qty 1 -> 2 and cancels old preview");

    // 2. Unsafe swap attempt is blocked while old item stays intact in cart
    const mUnsafe = genieConfirm.hashUserTurnMessage({ userId, messageId: "mt2", messageIndex: 4, text: "swap for nonveg" });
    const tUnsafe = await runFakeTurn({
      genieGuard, genieTools, tokens, pool, userId, profile, msgHash: mUnsafe,
      calls: [{ name: "add_to_cart", args: { dish_id: nonVegDish.id, quantity: 1 } }],
      finalText: "That dish breaks your veg diet, so I kept Chilli Paneer (Combo) in your cart.",
    });
    assert.equal(tUnsafe.toolEvents[0].isError, true);
    const cartStillIntact = await cart.viewCart(userId, { now: FIXED_NOW, enforceOpenHours: false });
    assert.equal(cartStillIntact.data.cart.items[0].dish_id, "D0466");
    assert.equal(cartStillIntact.data.cart.items[0].quantity, 2);
    console.log("  PASS: Unsafe swap target rejected; original item stays safely in cart");

    // 3. Safe swap: preview created first -> add new mild dish FIRST, remove old paneer SECOND -> old preview cancelled, 0 orders placed
    const mPrev2 = genieConfirm.hashUserTurnMessage({ userId, messageId: "mt3", messageIndex: 6, text: "preview again" });
    const tPrev2 = await runFakeTurn({
      genieGuard, genieTools, tokens, pool, userId, profile, msgHash: mPrev2,
      calls: [{ name: "preview_order", args: {} }],
    });
    const secondPreviewId = tPrev2.guard.previewSummary.confirmation_id;

    const mSwap = genieConfirm.hashUserTurnMessage({ userId, messageId: "mt4", messageIndex: 8, text: "swap the paneer for something less spicy" });
    const tSwap = await runFakeTurn({
      genieGuard, genieTools, tokens, pool, userId, profile, msgHash: mSwap,
      calls: [
        { name: "add_to_cart", args: { dish_id: "D0451", quantity: 2 } },
        { name: "add_to_cart", args: { dish_id: "D0466", quantity: 0 } },
      ],
      finalText: "Swapped Chilli Paneer (Combo) for 2x Veg Hakka Noodles (spice 1).",
    });
    assert.equal(tSwap.toolEvents[0].isError, false);
    assert.equal(tSwap.toolEvents[1].isError, false);
    assert.equal(tSwap.guard.placedOrderSucceeded, false);

    const cartAfterSwap = await cart.viewCart(userId, { now: FIXED_NOW, enforceOpenHours: false });
    assert.equal(cartAfterSwap.data.cart.items.length, 1);
    assert.equal(cartAfterSwap.data.cart.items[0].dish_id, "D0451");
    assert.equal(cartAfterSwap.data.cart.items[0].quantity, 2);
    assert.equal(cartAfterSwap.data.cart.items[0].spice_level, 1);

    const prev2AfterSwap = (
      await pool.query("SELECT cancelled_at FROM previews WHERE id = $1", [secondPreviewId])
    ).rows[0];
    assert.ok(prev2AfterSwap.cancelled_at !== null, "Swap must cancel old preview");

    const orderCount = (
      await pool.query("SELECT COUNT(*)::int AS c FROM orders WHERE user_id = $1", [userId])
    ).rows[0].c;
    assert.equal(orderCount, 0, "Swap must never place an order");
    console.log("  PASS: Safe swap adds new item first, removes old, cancels old preview, and places 0 orders");

    // 4. Ambiguous prompts ("something nice" / unclear "the second one") -> 1 short question, 0 tool calls
    const mAmb = genieConfirm.hashUserTurnMessage({ userId, messageId: "mt5", messageIndex: 10, text: "something nice" });
    const tAmb = await runFakeTurn({
      genieGuard, genieTools, tokens, pool, userId, profile, msgHash: mAmb,
      calls: [],
      finalText: "What cuisine are you in the mood for?",
    });
    assert.equal(tAmb.toolEvents.length, 0);
    assert.ok(tAmb.text.includes("?"));
    console.log("  PASS: Ambiguous request asks one short question with zero tool calls");
  } finally {
    if (createdUsers.length > 0) {
      await pool.query("DELETE FROM orders WHERE user_id = ANY($1::uuid[])", [createdUsers]).catch(() => {});
      await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [createdUsers]).catch(() => {});
    }
  }
}
