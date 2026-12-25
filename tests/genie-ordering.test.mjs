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
                toolCallId: `ord-tc-${idx}`,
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

async function createEvalUser(pool, city = "Bengaluru", diet = "veg", allergens = []) {
  const uRes = await pool.query(
    `INSERT INTO users (email, password_hash, is_eval) VALUES (NULL, NULL, TRUE) RETURNING id`
  );
  const userId = uRes.rows[0].id;
  await pool.query(
    `INSERT INTO profiles (user_id, city, diet, allergens, budget_rs, address)
     VALUES ($1, $2, $3, $4::text[], 500, '12 MG Road, Bengaluru')`,
    [userId, city, diet, allergens]
  );
  const profile = {
    city,
    address: "12 MG Road, Bengaluru",
    address_lat: null,
    address_lng: null,
    diet,
    allergens,
    budget_rs: 500,
    updated_at: FIXED_NOW.toISOString(),
  };
  return { userId, profile };
}

async function runFakeTurn({
  genieGuard,
  genieTools,
  tokens,
  pool,
  userId,
  profile,
  msgHash,
  allowedPreviewIdForTurn = null,
  calls,
  now = FIXED_NOW,
}) {
  const ephem = await tokens.createShortLivedTokenForUser(pool, userId, 10, "genie-ord-test");
  const guard = new genieGuard.GenieTurnGuard();
  const toolEvents = [];
  const inProc = await genieTools.connectInProcessGenieMcpClient(ephem.token, profile, {
    now,
    enforceOpenHours: false,
    onToolCall: (t) => toolEvents.push(t),
  });
  try {
    const tools = genieTools.createGuardedGenieTools(guard, inProc.invokeTool, {
      userId,
      currentMsgHash: msgHash,
      allowedPreviewIdForTurn,
      now,
    });
    const result = streamText({
      model: makeFakeModel(calls),
      prompt: "test turn",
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
      { guard, idPrefix: "ord-test" }
    );
    const text = chunks
      .filter((c) => c.type === "text-delta")
      .map((c) => c.delta)
      .join("");
    return { guard, toolEvents, text, pumped };
  } finally {
    await inProc.close();
    await tokens.revokeTokenByIdForUser(userId, ephem.tokenId).catch(() => {});
  }
}

export async function run({ loadLib }) {
  const db = loadLib("db");
  const pool = db.getPool();
  const tokens = loadLib("tokens");
  const preview = loadLib("preview");
  const cart = loadLib("cart");
  const genieConfirm = loadLib("genie-confirm");
  const genieGuard = loadLib("genie-guard");
  const genieTools = loadLib("genie-tools");
  const createdUsers = [];

  try {
    // 0. Affirmative & decline classifier unit checks
    assert.equal(genieConfirm.isExplicitAffirmative("yes"), true);
    assert.equal(genieConfirm.isExplicitAffirmative("Yes, place the order!"), true);
    assert.equal(genieConfirm.isExplicitAffirmative("no"), false);
    assert.equal(genieConfirm.isExplicitAffirmative("yes, wait how much is it?"), false);
    assert.equal(genieConfirm.isExplicitAffirmative("yes but make it 2"), false);
    assert.equal(genieConfirm.isExplicitAffirmative("does it have dairy?"), false);
    assert.equal(genieConfirm.isExplicitAffirmative("order D0003 yes"), false);
    assert.equal(genieConfirm.isExplicitDecline("no"), true);
    assert.equal(genieConfirm.isExplicitDecline("cancel"), true);
    assert.equal(genieConfirm.isExplicitDecline("no?"), false);
    console.log("  PASS: Strict affirmative/decline checks reject 'no', questions, and changes");

    // 1. Place without yes -> blocked, 0 orders
    {
      const { userId, profile } = await createEvalUser(pool);
      createdUsers.push(userId);
      const m0 = genieConfirm.hashUserTurnMessage({ userId, messageId: "m0", messageIndex: 0, text: "add D0003 and preview" });
      const turn1 = await runFakeTurn({
        genieGuard, genieTools, tokens, pool, userId, profile, msgHash: m0,
        calls: [
          { name: "add_to_cart", args: { dish_id: "D0003", quantity: 1 } },
          { name: "preview_order", args: {} },
        ],
      });
      assert.equal(turn1.guard.stopReason, "preview_shown");
      assert.ok(turn1.text.includes("Rava Upma") && turn1.text.includes("Rs 343") && turn1.text.includes("12 MG Road"));
      assert.ok(!turn1.text.includes("D0003"), "Unique dish preview summary should not print internal dish_id");
      const previewId = turn1.guard.previewSummary.confirmation_id;

      // Next message is ambiguous / not yes
      const m1 = genieConfirm.hashUserTurnMessage({ userId, messageId: "m1", messageIndex: 2, text: "sounds nice" });
      const state1 = await genieConfirm.processPendingConfirmationTurn({
        userId, currentMsgHash: m1, currentUserText: "sounds nice", now: FIXED_NOW,
      });
      assert.equal(state1.kind, "not_confirmed");

      const turn2 = await runFakeTurn({
        genieGuard, genieTools, tokens, pool, userId, profile, msgHash: m1,
        allowedPreviewIdForTurn: null,
        calls: [{ name: "place_order", args: { confirmation_id: previewId } }],
      });
      assert.equal(turn2.toolEvents.length, 0, "Blocked place_order must never reach MCP");
      assert.ok(turn2.guard.actionsDone.some((a) => a.includes("USER_CONFIRMATION_REQUIRED")));
      assert.equal(turn2.guard.placedOrderSucceeded, false);
      const c = (await pool.query("SELECT COUNT(*)::int AS c FROM orders WHERE user_id = $1", [userId])).rows[0].c;
      assert.equal(c, 0);
      console.log("  PASS: place_order without 'yes' is blocked (0 orders)");
    }

    // 2. "yes" in the SAME turn as preview_order -> stopped after preview, place_order blocked
    {
      const { userId, profile } = await createEvalUser(pool);
      createdUsers.push(userId);
      const m0 = genieConfirm.hashUserTurnMessage({ userId, messageId: "same0", messageIndex: 0, text: "order D0003 now yes" });
      const turn = await runFakeTurn({
        genieGuard, genieTools, tokens, pool, userId, profile, msgHash: m0,
        calls: [
          { name: "add_to_cart", args: { dish_id: "D0003", quantity: 1 } },
          { name: "preview_order", args: {} },
          { name: "place_order", args: { confirmation_id: "00000000-0000-0000-0000-000000000000" } },
        ],
      });
      assert.equal(turn.guard.stopReason, "preview_shown");
      assert.equal(turn.toolEvents.some((t) => t.name === "place_order"), false);
      const previewId = turn.guard.previewSummary.confirmation_id;

      // Replaying the exact same message hash cannot confirm either
      const sameState = await genieConfirm.processPendingConfirmationTurn({
        userId, currentMsgHash: m0, currentUserText: "yes", now: FIXED_NOW,
      });
      assert.equal(sameState.kind, "same_turn_blocked");
      const gate = await genieConfirm.verifyGeniePlaceOrderAllowed({
        userId, confirmationId: previewId, allowedPreviewIdForTurn: previewId, now: FIXED_NOW,
      });
      assert.equal(gate.ok, false);
      assert.equal(gate.error.code, "USER_CONFIRMATION_REQUIRED");
      const c = (await pool.query("SELECT COUNT(*)::int AS c FROM orders WHERE user_id = $1", [userId])).rows[0].c;
      assert.equal(c, 0);
      console.log("  PASS: 'yes' in the same turn as preview_order stops and cannot confirm");
    }

    // 3. "no" cancels preview; question / change do NOT confirm
    {
      const { userId, profile } = await createEvalUser(pool);
      createdUsers.push(userId);
      const m0 = genieConfirm.hashUserTurnMessage({ userId, messageId: "no0", messageIndex: 0, text: "preview D0003" });
      const turn1 = await runFakeTurn({
        genieGuard, genieTools, tokens, pool, userId, profile, msgHash: m0,
        calls: [
          { name: "add_to_cart", args: { dish_id: "D0003", quantity: 1 } },
          { name: "preview_order", args: {} },
        ],
      });
      const previewId = turn1.guard.previewSummary.confirmation_id;

      const mq = genieConfirm.hashUserTurnMessage({ userId, messageId: "noq", messageIndex: 2, text: "does it have dairy?" });
      const qState = await genieConfirm.processPendingConfirmationTurn({
        userId, currentMsgHash: mq, currentUserText: "does it have dairy?", now: FIXED_NOW,
      });
      assert.equal(qState.kind, "not_confirmed");

      const mchg = genieConfirm.hashUserTurnMessage({ userId, messageId: "nochg", messageIndex: 4, text: "yes, change it to 2" });
      const chgState = await genieConfirm.processPendingConfirmationTurn({
        userId, currentMsgHash: mchg, currentUserText: "yes, change it to 2", now: FIXED_NOW,
      });
      assert.equal(chgState.kind, "not_confirmed");

      const mno = genieConfirm.hashUserTurnMessage({ userId, messageId: "no1", messageIndex: 6, text: "no" });
      const noState = await genieConfirm.processPendingConfirmationTurn({
        userId, currentMsgHash: mno, currentUserText: "no", now: FIXED_NOW,
      });
      assert.equal(noState.kind, "declined");

      const gate = await genieConfirm.verifyGeniePlaceOrderAllowed({
        userId, confirmationId: previewId, allowedPreviewIdForTurn: previewId, now: FIXED_NOW,
      });
      assert.equal(gate.ok, false);
      assert.equal(gate.error.code, "CONFIRMATION_CANCELLED");
      console.log("  PASS: Question and change do not confirm; 'no' cancels pending preview");
    }

    // 4. Changed cart after preview -> blocked
    {
      const { userId, profile } = await createEvalUser(pool);
      createdUsers.push(userId);
      const m0 = genieConfirm.hashUserTurnMessage({ userId, messageId: "cc0", messageIndex: 0, text: "preview D0003" });
      const turn1 = await runFakeTurn({
        genieGuard, genieTools, tokens, pool, userId, profile, msgHash: m0,
        calls: [
          { name: "add_to_cart", args: { dish_id: "D0003", quantity: 1 } },
          { name: "preview_order", args: {} },
        ],
      });
      const previewId = turn1.guard.previewSummary.confirmation_id;

      // Cart changes out-of-band (cancels preview)
      await cart.addToCart(userId, { dish_id: "D0004", quantity: 1 }, { now: FIXED_NOW, enforceOpenHours: false });

      const m1 = genieConfirm.hashUserTurnMessage({ userId, messageId: "cc1", messageIndex: 2, text: "yes" });
      const st = await genieConfirm.processPendingConfirmationTurn({
        userId, currentMsgHash: m1, currentUserText: "yes", now: FIXED_NOW,
      });
      assert.equal(st.kind, "none");
      const gate = await genieConfirm.verifyGeniePlaceOrderAllowed({
        userId, confirmationId: previewId, allowedPreviewIdForTurn: previewId, now: FIXED_NOW,
      });
      assert.equal(gate.ok, false);
      assert.equal(gate.error.code, "CONFIRMATION_CANCELLED");
      console.log("  PASS: Changed cart cancels preview and blocks place_order");
    }

    // 5. Expired preview (5 min, fixed clock) -> blocked
    {
      const { userId, profile } = await createEvalUser(pool);
      createdUsers.push(userId);
      const m0 = genieConfirm.hashUserTurnMessage({ userId, messageId: "exp0", messageIndex: 0, text: "preview D0003" });
      const turn1 = await runFakeTurn({
        genieGuard, genieTools, tokens, pool, userId, profile, msgHash: m0,
        calls: [
          { name: "add_to_cart", args: { dish_id: "D0003", quantity: 1 } },
          { name: "preview_order", args: {} },
        ],
        now: FIXED_NOW,
      });
      const previewId = turn1.guard.previewSummary.confirmation_id;
      const later = new Date(FIXED_NOW.getTime() + 5 * 60 * 1000);
      const m1 = genieConfirm.hashUserTurnMessage({ userId, messageId: "exp1", messageIndex: 2, text: "yes" });
      const st = await genieConfirm.processPendingConfirmationTurn({
        userId, currentMsgHash: m1, currentUserText: "yes", now: later,
      });
      assert.equal(st.kind, "expired");
      const gate = await genieConfirm.verifyGeniePlaceOrderAllowed({
        userId, confirmationId: previewId, allowedPreviewIdForTurn: previewId, now: later,
      });
      assert.equal(gate.ok, false);
      assert.equal(gate.error.code, "CONFIRMATION_EXPIRED");
      console.log("  PASS: Expired preview (5m fixed clock) blocks confirmation and place_order");
    }

    // 6. Condition 2: preview created through REST/MCP (no created_by_msg_hash) CANNOT be confirmed by chat "yes"
    {
      const { userId, profile } = await createEvalUser(pool);
      createdUsers.push(userId);
      await cart.addToCart(userId, { dish_id: "D0003", quantity: 1 }, { now: FIXED_NOW, enforceOpenHours: false });
      const restPrev = await preview.previewOrder(userId, {}, { now: FIXED_NOW, enforceOpenHours: false });
      assert.equal(restPrev.ok, true);
      const restPreviewId = restPrev.data.confirmation_id;

      const m1 = genieConfirm.hashUserTurnMessage({ userId, messageId: "ext1", messageIndex: 0, text: "yes" });
      const st = await genieConfirm.processPendingConfirmationTurn({
        userId, currentMsgHash: m1, currentUserText: "yes", now: FIXED_NOW,
      });
      assert.equal(st.kind, "not_genie_preview");

      const turn = await runFakeTurn({
        genieGuard, genieTools, tokens, pool, userId, profile, msgHash: m1,
        allowedPreviewIdForTurn: restPreviewId,
        calls: [{ name: "place_order", args: { confirmation_id: restPreviewId } }],
      });
      assert.equal(turn.toolEvents.length, 0, "Blocked REST/MCP preview must never reach MCP place_order");
      assert.ok(turn.guard.actionsDone.some((a) => a.includes("PREVIEW_NOT_FROM_GENIE")));
      assert.equal(turn.guard.placedOrderSucceeded, false);
      const gate = await genieConfirm.verifyGeniePlaceOrderAllowed({
        userId, confirmationId: restPreviewId, allowedPreviewIdForTurn: restPreviewId, now: FIXED_NOW,
      });
      assert.equal(gate.ok, false);
      assert.equal(gate.error.code, "PREVIEW_NOT_FROM_GENIE");
      const c = (await pool.query("SELECT COUNT(*)::int AS c FROM orders WHERE user_id = $1", [userId])).rows[0].c;
      assert.equal(c, 0);
      console.log("  PASS: REST/MCP preview cannot be confirmed by chat 'yes' (PREVIEW_NOT_FROM_GENIE)");
    }

    // 7. > Rs 2000 double confirmation (6 * D0003 = Rs 2058)
    {
      const { userId, profile } = await createEvalUser(pool);
      createdUsers.push(userId);
      const m0 = genieConfirm.hashUserTurnMessage({ userId, messageId: "hv0", messageIndex: 0, text: "order 6 rava upma" });
      const turn0 = await runFakeTurn({
        genieGuard, genieTools, tokens, pool, userId, profile, msgHash: m0,
        calls: [
          { name: "add_to_cart", args: { dish_id: "D0003", quantity: 6 } },
          { name: "preview_order", args: {} },
        ],
      });
      assert.equal(turn0.guard.stopReason, "preview_shown");
      assert.equal(turn0.guard.previewSummary.total_rs, 2058);
      assert.equal(turn0.guard.previewSummary.requires_high_value_ack, true);
      assert.ok(/second confirmation/i.test(turn0.text));
      const previewId = turn0.guard.previewSummary.confirmation_id;

      // First "yes" -> awaiting_second_high_value_confirm (NOT allowed yet even if model passes acknowledge_high_value=true!)
      const m1 = genieConfirm.hashUserTurnMessage({ userId, messageId: "hv1", messageIndex: 2, text: "yes" });
      const st1 = await genieConfirm.processPendingConfirmationTurn({
        userId, currentMsgHash: m1, currentUserText: "yes", now: FIXED_NOW,
      });
      assert.equal(st1.kind, "awaiting_second_high_value_confirm");

      const blockedTurn = await runFakeTurn({
        genieGuard, genieTools, tokens, pool, userId, profile, msgHash: m1,
        allowedPreviewIdForTurn: previewId,
        calls: [{ name: "place_order", args: { confirmation_id: previewId, acknowledge_high_value: true } }],
      });
      assert.equal(blockedTurn.toolEvents.length, 0, "Unacknowledged >Rs 2000 must never reach MCP place_order");
      assert.ok(blockedTurn.guard.actionsDone.some((a) => a.includes("HIGH_VALUE_SECOND_CONFIRM_REQUIRED")));
      assert.equal(blockedTurn.guard.placedOrderSucceeded, false);

      // Replaying first "yes" message hash is blocked
      const replay = await genieConfirm.processPendingConfirmationTurn({
        userId, currentMsgHash: m1, currentUserText: "yes", now: FIXED_NOW,
      });
      assert.equal(replay.kind, "same_turn_second_confirm_blocked");

      // Second NEW "yes" unlocks confirmed_ready and places order with high_value_acknowledged=true
      const m2 = genieConfirm.hashUserTurnMessage({ userId, messageId: "hv2", messageIndex: 4, text: "yes" });
      const st2 = await genieConfirm.processPendingConfirmationTurn({
        userId, currentMsgHash: m2, currentUserText: "yes", now: FIXED_NOW,
      });
      assert.equal(st2.kind, "confirmed_ready");
      assert.equal(st2.requiresHighValueAck, true);

      const finalTurn = await runFakeTurn({
        genieGuard, genieTools, tokens, pool, userId, profile, msgHash: m2,
        allowedPreviewIdForTurn: previewId,
        calls: [{ name: "place_order", args: { confirmation_id: previewId, acknowledge_high_value: true } }],
      });
      assert.equal(finalTurn.guard.placedOrderSucceeded, true);
      const orderRow = (
        await pool.query("SELECT total_rs, high_value_acknowledged FROM orders WHERE user_id = $1", [userId])
      ).rows[0];
      assert.equal(orderRow.total_rs, 2058);
      assert.equal(orderRow.high_value_acknowledged, true);
      console.log("  PASS: >Rs 2000 requires separate second confirmation before acknowledge_high_value=true");
    }

    // 8. Successful <= Rs 2000 order + track_order + cancel_order
    {
      const { userId, profile } = await createEvalUser(pool);
      createdUsers.push(userId);
      const m0 = genieConfirm.hashUserTurnMessage({ userId, messageId: "ok0", messageIndex: 0, text: "add D0003 and preview" });
      const turn0 = await runFakeTurn({
        genieGuard, genieTools, tokens, pool, userId, profile, msgHash: m0,
        calls: [
          { name: "add_to_cart", args: { dish_id: "D0003", quantity: 1 } },
          { name: "preview_order", args: {} },
        ],
      });
      const previewId = turn0.guard.previewSummary.confirmation_id;

      const m1 = genieConfirm.hashUserTurnMessage({ userId, messageId: "ok1", messageIndex: 2, text: "yes" });
      const st1 = await genieConfirm.processPendingConfirmationTurn({
        userId, currentMsgHash: m1, currentUserText: "yes", now: FIXED_NOW,
      });
      assert.equal(st1.kind, "confirmed_ready");
      assert.equal(st1.requiresHighValueAck, false);

      const turn1 = await runFakeTurn({
        genieGuard, genieTools, tokens, pool, userId, profile, msgHash: m1,
        allowedPreviewIdForTurn: previewId,
        calls: [{ name: "place_order", args: { confirmation_id: previewId } }],
      });
      assert.equal(turn1.guard.placedOrderSucceeded, true);
      const orderRow = (
        await pool.query("SELECT id, total_rs, high_value_acknowledged FROM orders WHERE user_id = $1", [userId])
      ).rows[0];
      assert.equal(orderRow.total_rs, 343);
      assert.equal(orderRow.high_value_acknowledged, false);

      const turn2 = await runFakeTurn({
        genieGuard, genieTools, tokens, pool, userId, profile, msgHash: m1,
        calls: [
          { name: "track_order", args: { order_id: orderRow.id } },
          { name: "cancel_order", args: { order_id: orderRow.id } },
        ],
      });
      assert.equal(turn2.toolEvents[0].name, "track_order");
      assert.equal(turn2.toolEvents[0].isError, false);
      assert.equal(turn2.toolEvents[1].name, "cancel_order");
      assert.equal(turn2.toolEvents[1].isError, false);
      console.log("  PASS: Full Genie order flow succeeded (add -> preview stop -> new yes -> place -> track -> cancel)");
    }
  } finally {
    if (createdUsers.length > 0) {
      await pool.query("DELETE FROM orders WHERE user_id = ANY($1::uuid[])", [createdUsers]).catch(() => {});
      await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [createdUsers]).catch(() => {});
    }
  }
}
