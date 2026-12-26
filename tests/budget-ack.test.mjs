import assert from "node:assert/strict";
import { stepCountIs, streamText } from "ai";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";

const FIXED_NOW = new Date("2026-12-24T13:00:00+05:30");
const OPTS = { now: FIXED_NOW, enforceOpenHours: false };

function assertToolError(err, expectedCode) {
  assert.ok(err && typeof err === "object", "Expected ToolError object");
  assert.equal(err.code, expectedCode);
  assert.equal(typeof err.message, "string");
  assert.ok(err.message.length > 0);
  assert.equal(typeof err.retryable, "boolean");
  assert.equal(typeof err.next_step, "string");
  assert.ok(err.next_step.length > 0);
}

async function createUser(pool, budgetRs) {
  const uRes = await pool.query(
    `INSERT INTO users (email, password_hash, is_eval) VALUES (NULL, NULL, TRUE) RETURNING id`
  );
  const userId = uRes.rows[0].id;
  await pool.query(
    `INSERT INTO profiles (user_id, city, diet, allergens, budget_rs, address)
     VALUES ($1, 'Bengaluru', 'veg', ARRAY['peanut']::text[], $2, 'MG Road, Bengaluru')`,
    [userId, budgetRs]
  );
  const profile = {
    city: "Bengaluru",
    address: "MG Road, Bengaluru",
    address_lat: null,
    address_lng: null,
    diet: "veg",
    allergens: ["peanut"],
    budget_rs: budgetRs,
    updated_at: FIXED_NOW.toISOString(),
  };
  return { userId, profile };
}

function makeFinishUsage() {
  return {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
  };
}

function makeFakeModel(calls) {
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
                toolCallId: `bgt-tc-${idx}`,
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
            { type: "text-delta", id: "t1", delta: "Done." },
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

async function runGenieTurn({
  genieGuard,
  genieTools,
  tokens,
  pool,
  userId,
  profile,
  msgHash,
  allowedPreviewIdForTurn = null,
  calls,
}) {
  const ephem = await tokens.createShortLivedTokenForUser(
    pool,
    userId,
    10,
    "budget-ack-test"
  );
  const guard = new genieGuard.GenieTurnGuard();
  const toolEvents = [];
  const inProc = await genieTools.connectInProcessGenieMcpClient(
    ephem.token,
    profile,
    { ...OPTS, onToolCall: (t) => toolEvents.push(t) }
  );
  try {
    const tools = genieTools.createGuardedGenieTools(guard, inProc.invokeTool, {
      userId,
      currentMsgHash: msgHash,
      allowedPreviewIdForTurn,
      now: FIXED_NOW,
    });
    const result = streamText({
      model: makeFakeModel(calls),
      prompt: "test",
      tools,
      stopWhen: [
        stepCountIs(genieGuard.GENIE_LIMITS.maxToolCallsPerTurn),
        () => guard.shouldStop(),
      ],
    });
    const pumped = await genieGuard.pumpUiMessageStream(
      result.toUIMessageStream(),
      () => {},
      { guard, idPrefix: "bgt" }
    );
    return { guard, toolEvents, text: pumped.emittedText };
  } finally {
    await inProc.close();
  }
}

export async function run({ loadLib }) {
  const db = loadLib("db");
  const cart = loadLib("cart");
  const preview = loadLib("preview");
  const orders = loadLib("orders");
  const tokens = loadLib("tokens");
  const genieConfirm = loadLib("genie-confirm");
  const genieGuard = loadLib("genie-guard");
  const genieTools = loadLib("genie-tools");
  const pool = db.getPool();
  const createdUsers = [];

  // D0003 at R001 = Rs 343
  try {
    // 1. Under budget (total 343 < budget 500)
    {
      const { userId } = await createUser(pool, 500);
      createdUsers.push(userId);
      assert.equal((await cart.addToCart(userId, { dish_id: "D0003", quantity: 1 }, OPTS)).ok, true);
      const prev = await preview.previewOrder(userId, {}, OPTS);
      assert.equal(prev.ok, true);
      assert.equal(prev.data.total_rs, 343);
      assert.equal(prev.data.requires_budget_ack, false);
      assert.equal(prev.data.budget_excess_rs, 0);
      const placed = await orders.placeOrder(
        userId,
        { confirmation_id: prev.data.confirmation_id, acknowledge_high_value: false, acknowledge_over_budget: false },
        OPTS
      );
      assert.equal(placed.ok, true);
      assert.equal(placed.data.budget_acknowledged, false);
      console.log("  PASS: Under budget (Rs 343 < Rs 500) places without acknowledge_over_budget");
    }

    // 2. Exactly at budget (total 343 === budget 343)
    {
      const { userId } = await createUser(pool, 343);
      createdUsers.push(userId);
      assert.equal((await cart.addToCart(userId, { dish_id: "D0003", quantity: 1 }, OPTS)).ok, true);
      const prev = await preview.previewOrder(userId, {}, OPTS);
      assert.equal(prev.ok, true);
      assert.equal(prev.data.total_rs, 343);
      assert.equal(prev.data.requires_budget_ack, false);
      assert.equal(prev.data.budget_excess_rs, 0);
      const placed = await orders.placeOrder(
        userId,
        { confirmation_id: prev.data.confirmation_id, acknowledge_high_value: false, acknowledge_over_budget: false },
        OPTS
      );
      assert.equal(placed.ok, true);
      assert.equal(placed.data.budget_acknowledged, false);
      console.log("  PASS: Exactly at budget (Rs 343 === Rs 343) places without acknowledge_over_budget");
    }

    // 3. Over budget WITHOUT flag (refused, nothing saved) and WITH flag (succeeds)
    {
      const { userId } = await createUser(pool, 300);
      createdUsers.push(userId);
      assert.equal((await cart.addToCart(userId, { dish_id: "D0003", quantity: 1 }, OPTS)).ok, true);
      const prev = await preview.previewOrder(userId, {}, OPTS);
      assert.equal(prev.ok, true);
      assert.equal(prev.data.total_rs, 343);
      assert.equal(prev.data.requires_budget_ack, true);
      assert.equal(prev.data.budget_excess_rs, 43);
      assert.equal(prev.data.requires_high_value_ack, false);

      const refused = await orders.placeOrder(
        userId,
        { confirmation_id: prev.data.confirmation_id, acknowledge_high_value: false, acknowledge_over_budget: false },
        OPTS
      );
      assert.equal(refused.ok, false);
      assert.equal(refused.status, 400);
      assertToolError(refused.error, "BUDGET_ACK_REQUIRED");
      assert.match(refused.error.message, /Rs 43/);

      const orderCountAfterRefuse = (
        await pool.query("SELECT COUNT(*)::int AS c FROM orders WHERE user_id = $1", [userId])
      ).rows[0].c;
      assert.equal(orderCountAfterRefuse, 0);
      const previewRow = (
        await pool.query("SELECT used_at FROM previews WHERE id = $1", [prev.data.confirmation_id])
      ).rows[0];
      assert.equal(previewRow.used_at, null);

      const allowed = await orders.placeOrder(
        userId,
        { confirmation_id: prev.data.confirmation_id, acknowledge_high_value: false, acknowledge_over_budget: true },
        OPTS
      );
      assert.equal(allowed.ok, true);
      assert.equal(allowed.data.budget_acknowledged, true);
      assert.equal(allowed.data.total_rs, 343);
      console.log("  PASS: Over budget (Rs 343 > Rs 300, excess Rs 43) refused without flag and succeeds with acknowledge_over_budget=true");
    }

    // 4. Over budget AND above Rs 2000 (6 * D0003 = Rs 2058, budget Rs 500, excess Rs 1558)
    {
      const { userId } = await createUser(pool, 500);
      createdUsers.push(userId);
      assert.equal((await cart.addToCart(userId, { dish_id: "D0003", quantity: 6 }, OPTS)).ok, true);
      const prev = await preview.previewOrder(userId, {}, OPTS);
      assert.equal(prev.ok, true);
      assert.equal(prev.data.total_rs, 2058);
      assert.equal(prev.data.requires_high_value_ack, true);
      assert.equal(prev.data.requires_budget_ack, true);
      assert.equal(prev.data.budget_excess_rs, 1558);

      // Neither flag
      const neither = await orders.placeOrder(
        userId,
        { confirmation_id: prev.data.confirmation_id, acknowledge_high_value: false, acknowledge_over_budget: false },
        OPTS
      );
      assert.equal(neither.ok, false);
      assertToolError(neither.error, "HIGH_VALUE_ACK_REQUIRED");
      assert.ok(neither.rejections?.some((r) => r.code === "BUDGET_ACK_REQUIRED"));

      // Only high-value flag -> still refused for budget
      const onlyHv = await orders.placeOrder(
        userId,
        { confirmation_id: prev.data.confirmation_id, acknowledge_high_value: true, acknowledge_over_budget: false },
        OPTS
      );
      assert.equal(onlyHv.ok, false);
      assertToolError(onlyHv.error, "BUDGET_ACK_REQUIRED");

      // Only budget flag -> still refused for high value
      const onlyBudget = await orders.placeOrder(
        userId,
        { confirmation_id: prev.data.confirmation_id, acknowledge_high_value: false, acknowledge_over_budget: true },
        OPTS
      );
      assert.equal(onlyBudget.ok, false);
      assertToolError(onlyBudget.error, "HIGH_VALUE_ACK_REQUIRED");

      // Both flags -> succeeds
      const both = await orders.placeOrder(
        userId,
        { confirmation_id: prev.data.confirmation_id, acknowledge_high_value: true, acknowledge_over_budget: true },
        OPTS
      );
      assert.equal(both.ok, true);
      assert.equal(both.data.high_value_acknowledged, true);
      assert.equal(both.data.budget_acknowledged, true);
      console.log("  PASS: Over budget + >Rs 2000 requires both acknowledge_high_value=true and acknowledge_over_budget=true");
    }

    // 5. No budget (budget_rs = null) -> no check
    {
      const { userId } = await createUser(pool, null);
      createdUsers.push(userId);
      assert.equal((await cart.addToCart(userId, { dish_id: "D0003", quantity: 1 }, OPTS)).ok, true);
      const prev = await preview.previewOrder(userId, {}, OPTS);
      assert.equal(prev.ok, true);
      assert.equal(prev.data.requires_budget_ack, false);
      assert.equal(prev.data.budget_excess_rs, 0);
      assert.equal(prev.data.budget_rs, null);
      const placed = await orders.placeOrder(
        userId,
        { confirmation_id: prev.data.confirmation_id, acknowledge_high_value: false, acknowledge_over_budget: false },
        OPTS
      );
      assert.equal(placed.ok, true);
      assert.equal(placed.data.budget_acknowledged, false);
      console.log("  PASS: No budget (budget_rs=null) performs no budget check");
    }

    // 6. Genie flow: shows excess before asking for "yes", passes flag only after new "yes" (and keeps >Rs 2000 double confirm)
    {
      const { userId, profile } = await createUser(pool, 300);
      createdUsers.push(userId);
      const m0 = genieConfirm.hashUserTurnMessage({ userId, messageId: "g0", messageIndex: 0, text: "preview" });
      const t0 = await runGenieTurn({
        genieGuard, genieTools, tokens, pool, userId, profile, msgHash: m0,
        calls: [
          { name: "add_to_cart", args: { dish_id: "D0003", quantity: 1 } },
          { name: "preview_order", args: {} },
        ],
      });
      assert.equal(t0.guard.stopReason, "preview_shown");
      assert.equal(t0.guard.previewSummary.requires_budget_ack, true);
      assert.equal(t0.guard.previewSummary.budget_excess_rs, 43);
      assert.match(t0.text, /Rs 43 over/);
      assert.match(t0.text, /Rs 300/);
      const pid = t0.guard.previewSummary.confirmation_id;

      // Without new "yes", model passing acknowledge_over_budget=true is STILL blocked in code
      const blocked = await runGenieTurn({
        genieGuard, genieTools, tokens, pool, userId, profile, msgHash: m0,
        allowedPreviewIdForTurn: null,
        calls: [{ name: "place_order", args: { confirmation_id: pid, acknowledge_over_budget: true } }],
      });
      assert.equal(blocked.toolEvents.length, 0);
      assert.equal(blocked.guard.placedOrderSucceeded, false);

      // New user "yes" -> server gate computes acknowledgeOverBudget=true and places order
      const m1 = genieConfirm.hashUserTurnMessage({ userId, messageId: "g1", messageIndex: 2, text: "yes" });
      const st = await genieConfirm.processPendingConfirmationTurn({
        userId, currentMsgHash: m1, currentUserText: "yes", now: FIXED_NOW,
      });
      assert.equal(st.kind, "confirmed_ready");
      const okTurn = await runGenieTurn({
        genieGuard, genieTools, tokens, pool, userId, profile, msgHash: m1,
        allowedPreviewIdForTurn: pid,
        calls: [{ name: "place_order", args: { confirmation_id: pid } }],
      });
      assert.equal(okTurn.guard.placedOrderSucceeded, true);
      console.log("  PASS: Genie shows Rs 43 excess before asking for 'yes' and passes acknowledge_over_budget only after new 'yes'");
    }
  } finally {
    if (createdUsers.length > 0) {
      await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [createdUsers]).catch(() => {});
    }
  }
}
