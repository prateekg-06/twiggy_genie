import assert from "node:assert/strict";

const FIXED_NOW = new Date("2026-12-24T13:00:00+05:30");

function makeErrorStream(errorText) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "error", errorText });
      controller.close();
    },
  });
}

function makeTextStream(text) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "text-start", id: "t1" });
      controller.enqueue({ type: "text-delta", id: "t1", delta: text });
      controller.enqueue({ type: "text-end", id: "t1" });
      controller.close();
    },
  });
}

export async function run({ loadLib }) {
  const db = loadLib("db");
  const pool = db.getPool();
  const cart = loadLib("cart");
  const preview = loadLib("preview");
  const genieConfirm = loadLib("genie-confirm");
  const genieGuard = loadLib("genie-guard");
  const createdUsers = [];

  try {
    // 1. Bare "ok" / "okay" must NOT confirm an order
    for (const bare of ["ok", "OK", "ok.", "ok!", "okay", "Okay", "okay!"]) {
      assert.equal(
        genieConfirm.isExplicitAffirmative(bare),
        false,
        `Bare "${bare}" must not be treated as explicit confirmation`
      );
      assert.equal(genieConfirm.isYesOrNoMessage(bare), false);
    }

    // Also verify against a real pending Genie preview in Postgres
    const uRes = await pool.query(
      `INSERT INTO users (email, password_hash, is_eval) VALUES (NULL, NULL, TRUE) RETURNING id`
    );
    const userId = uRes.rows[0].id;
    createdUsers.push(userId);
    await pool.query(
      `INSERT INTO profiles (user_id, city, diet, allergens, budget_rs, address)
       VALUES ($1, 'Bengaluru', 'veg', '{}'::text[], 500, '12 MG Road, Bengaluru')`,
      [userId]
    );
    await cart.addToCart(
      userId,
      { dish_id: "D0003", quantity: 1 },
      { now: FIXED_NOW, enforceOpenHours: false }
    );
    const prev = await preview.previewOrder(
      userId,
      {},
      { now: FIXED_NOW, enforceOpenHours: false }
    );
    assert.equal(prev.ok, true);
    const m0 = genieConfirm.hashUserTurnMessage({
      userId,
      messageId: "ok-test-0",
      messageIndex: 0,
      text: "preview",
    });
    await genieConfirm.stampPreviewCreatedByGenie(
      userId,
      prev.data.confirmation_id,
      m0
    );

    const mOk = genieConfirm.hashUserTurnMessage({
      userId,
      messageId: "ok-test-1",
      messageIndex: 2,
      text: "okay",
    });
    const okState = await genieConfirm.processPendingConfirmationTurn({
      userId,
      currentMsgHash: mOk,
      currentUserText: "okay",
      now: FIXED_NOW,
    });
    assert.equal(okState.kind, "not_confirmed");
    console.log("  PASS: Bare 'ok'/'okay' rejected and does not confirm a real pending preview");

    // 2. "no" cancels preview -> subsequent "yes" or "no" has no pending preview (code reply, no model call)
    const mNo = genieConfirm.hashUserTurnMessage({
      userId,
      messageId: "ok-test-2",
      messageIndex: 4,
      text: "no",
    });
    const declState = await genieConfirm.processPendingConfirmationTurn({
      userId,
      currentMsgHash: mNo,
      currentUserText: "no",
      now: FIXED_NOW,
    });
    assert.equal(declState.kind, "declined");

    const mYesAfterNo = genieConfirm.hashUserTurnMessage({
      userId,
      messageId: "ok-test-3",
      messageIndex: 6,
      text: "yes",
    });
    const afterNoState = await genieConfirm.processPendingConfirmationTurn({
      userId,
      currentMsgHash: mYesAfterNo,
      currentUserText: "yes",
      now: FIXED_NOW,
    });
    assert.equal(afterNoState.kind, "none");
    assert.equal(genieConfirm.isYesOrNoMessage("yes"), true);
    assert.equal(genieConfirm.isYesOrNoMessage("no"), true);
    assert.ok(/no pending order preview/i.test(genieConfirm.NO_PENDING_PREVIEW_REPLY));
    assert.ok(/new preview/i.test(genieConfirm.NO_PENDING_PREVIEW_REPLY));
    console.log("  PASS: 'yes'/'no' after cancelled preview hits no-pending-preview code reply");

    // 3. Fallback model env default & override
    const prevFb = process.env.GEMINI_FALLBACK_MODEL;
    try {
      delete process.env.GEMINI_FALLBACK_MODEL;
      assert.equal(
        genieGuard.getGeminiFallbackModelName(),
        "gemini-3.1-flash-lite"
      );
      process.env.GEMINI_FALLBACK_MODEL = "gemini-3.5-flash";
      assert.equal(genieGuard.getGeminiFallbackModelName(), "gemini-3.5-flash");
    } finally {
      if (prevFb === undefined) delete process.env.GEMINI_FALLBACK_MODEL;
      else process.env.GEMINI_FALLBACK_MODEL = prevFb;
    }

    // 3a. 503 with NO mutating tool run -> retries ONCE with fallback model (even after read-only search)
    const cleanGuard = new genieGuard.GenieTurnGuard();
    await cleanGuard.execute("search_restaurants", { veg: true }, async () => ({
      isError: false,
      payload: { total: 2, restaurants: [] },
    }));
    assert.equal(cleanGuard.hasMutatingToolRun, false);
    const attemptsClean = [];
    const chunksClean = [];
    const fbRes = await genieGuard.runStreamWith503Fallback({
      primaryModel: "gemini-3.5-flash-lite",
      fallbackModel: "gemini-3.1-flash-lite",
      guard: cleanGuard,
      idPrefix: "fb-clean",
      startAttempt: (model) => {
        attemptsClean.push(model);
        if (model === "gemini-3.5-flash-lite") {
          const err = Object.assign(new Error("UNAVAILABLE: 503 high demand"), {
            statusCode: 503,
          });
          return {
            stream: makeErrorStream(genieGuard.formatLlmErrorMessage(err)),
            getLastError: () => err,
          };
        }
        return {
          stream: makeTextStream("Fallback model succeeded."),
          getLastError: () => null,
        };
      },
      write: (c) => chunksClean.push(c),
    });
    assert.deepEqual(attemptsClean, [
      "gemini-3.5-flash-lite",
      "gemini-3.1-flash-lite",
    ]);
    assert.equal(fbRes.retriedWithFallback, true);
    assert.equal(fbRes.usedModel, "gemini-3.1-flash-lite");
    assert.equal(fbRes.sawError, false);
    assert.equal(
      chunksClean
        .filter((c) => c.type === "text-delta")
        .map((c) => c.delta)
        .join(""),
      "Fallback model succeeded."
    );
    console.log("  PASS: 503 with no cart/order tool retries once with GEMINI_FALLBACK_MODEL");

    // 3b. 503 AFTER a mutating cart/order tool ran -> NO fallback retry (prevents double mutation)
    for (const mutTool of ["add_to_cart", "preview_order", "place_order", "cancel_order"]) {
      const mutGuard = new genieGuard.GenieTurnGuard();
      await mutGuard.execute(mutTool, { id: "x" }, async () => ({
        isError: false,
        payload:
          mutTool === "place_order"
            ? { order_id: "ord-123", status: "PLACED", total_rs: 343 }
            : {},
      }));
      assert.equal(mutGuard.hasMutatingToolRun, true);
      const mutAttempts = [];
      const mutChunks = [];
      const mutRes = await genieGuard.runStreamWith503Fallback({
        primaryModel: "gemini-3.5-flash-lite",
        fallbackModel: "gemini-3.1-flash-lite",
        guard: mutGuard,
        idPrefix: `fb-mut-${mutTool}`,
        startAttempt: (model) => {
          mutAttempts.push(model);
          const err = Object.assign(new Error("UNAVAILABLE: 503 high demand"), {
            statusCode: 503,
          });
          return {
            stream: makeErrorStream(genieGuard.formatLlmErrorMessage(err)),
            getLastError: () => err,
          };
        },
        write: (c) => mutChunks.push(c),
      });
      assert.deepEqual(
        mutAttempts,
        ["gemini-3.5-flash-lite"],
        `Must not retry with fallback after ${mutTool}`
      );
      assert.equal(mutRes.retriedWithFallback, false);
      assert.equal(mutRes.sawError, true);

      // 4. Specifically verify place_order followed by model failure STILL outputs order_id and status!
      if (mutTool === "place_order") {
        assert.equal(mutRes.emittedOrderFallback, true);
        const textOut = mutChunks
          .filter((c) => c.type === "text-delta")
          .map((c) => c.delta)
          .join("");
        assert.ok(textOut.includes("ord-123"), "Must include order_id");
        assert.ok(textOut.includes("PLACED"), "Must include order status");
      }
    }
    console.log("  PASS: 503 after add_to_cart/preview_order/place_order/cancel_order never retries; place_order still shows order ID & status");

    // 3c. Non-503 error (429) does NOT retry with fallback model
    const rlGuard = new genieGuard.GenieTurnGuard();
    const rlAttempts = [];
    const rlRes = await genieGuard.runStreamWith503Fallback({
      primaryModel: "gemini-3.5-flash-lite",
      fallbackModel: "gemini-3.1-flash-lite",
      guard: rlGuard,
      idPrefix: "fb-429",
      startAttempt: (model) => {
        rlAttempts.push(model);
        const err = Object.assign(new Error("RESOURCE_EXHAUSTED: 429"), {
          statusCode: 429,
        });
        return {
          stream: makeErrorStream(genieGuard.formatLlmErrorMessage(err)),
          getLastError: () => err,
        };
      },
      write: () => {},
    });
    assert.deepEqual(rlAttempts, ["gemini-3.5-flash-lite"]);
    assert.equal(rlRes.retriedWithFallback, false);
    console.log("  PASS: Non-503 (429) error does not retry with fallback model");
  } finally {
    if (createdUsers.length > 0) {
      await pool.query("DELETE FROM orders WHERE user_id = ANY($1::uuid[])", [
        createdUsers,
      ]).catch(() => {});
      await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [
        createdUsers,
      ]).catch(() => {});
    }
  }
}
