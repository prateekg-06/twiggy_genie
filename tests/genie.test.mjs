import assert from "node:assert/strict";
import crypto from "node:crypto";
import { stepCountIs, streamText } from "ai";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";

function makeFinishUsage() {
  return {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
  };
}

function makeToolCallModel(calls) {
  let step = 0;
  return new MockLanguageModelV4({
    doStream: async () => {
      if (step < calls.length) {
        const call = calls[step++];
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: "tool-call",
                toolCallId: `tc-${step}`,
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
            { type: "text-delta", id: "t1", delta: "Finished." },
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

export async function run({ loadLib }) {
  const genieGuard = loadLib("genie-guard");
  const genieTools = loadLib("genie-tools");
  const tokens = loadLib("tokens");
  const db = loadLib("db");
  const pool = db.getPool();

  // 1. Default model reads GEMINI_MODEL with gemini-3.5-flash-lite fallback
  const prevModel = process.env.GEMINI_MODEL;
  try {
    delete process.env.GEMINI_MODEL;
    assert.equal(genieGuard.getGeminiModelName(), "gemini-3.5-flash-lite");
    process.env.GEMINI_MODEL = "gemini-3.6-flash";
    assert.equal(genieGuard.getGeminiModelName(), "gemini-3.6-flash");
  } finally {
    if (prevModel === undefined) delete process.env.GEMINI_MODEL;
    else process.env.GEMINI_MODEL = prevModel;
  }
  console.log("  PASS: GEMINI_MODEL defaults to gemini-3.5-flash-lite and respects override");

  // 2. All 8 required tools exposed
  const dummyGuard = new genieGuard.GenieTurnGuard();
  const toolSet = genieTools.createGuardedGenieTools(dummyGuard, async () => ({
    isError: false,
    payload: {},
  }));
  assert.deepEqual(Object.keys(toolSet).sort(), [
    "add_to_cart",
    "cancel_order",
    "get_menu",
    "place_order",
    "preview_order",
    "search_restaurants",
    "track_order",
    "view_cart",
  ]);
  console.log("  PASS: Genie exposes all 8 required tools");

  // 3. Max 8 tool calls per turn (fake model tries 10 distinct calls)
  let capExecutions = 0;
  const capGuard = new genieGuard.GenieTurnGuard();
  const capTools = genieTools.createGuardedGenieTools(capGuard, async () => {
    capExecutions += 1;
    return { isError: false, payload: { total: 2, restaurants: [] } };
  });
  const capCalls = Array.from({ length: 10 }, (_, i) => ({
    name: "search_restaurants",
    args: { min_spice: 1, limit: i + 1 },
  }));
  const capStream = streamText({
    model: makeToolCallModel(capCalls),
    prompt: "find food",
    tools: capTools,
    stopWhen: [
      stepCountIs(12),
      () => capGuard.shouldStop(),
    ],
  });
  await capStream.text;
  // Also ensure a 9th direct call hits the guard cleanly
  const extraCall = await capGuard.execute("view_cart", {}, async () => {
    capExecutions += 1;
    return { isError: false, payload: {} };
  });
  assert.equal(capExecutions, 8);
  assert.equal(capGuard.toolCallCount, 8);
  assert.equal(capGuard.stopReason, "max_tool_calls");
  assert.equal(extraCall.isError, true);
  assert.equal(extraCall.payload.error.code, "TURN_LIMIT_REACHED");
  const capSummary = capGuard.buildStopSummary();
  assert.ok(/Done:/i.test(capSummary) && /Not done:/i.test(capSummary) && /\?/.test(capSummary));
  console.log("  PASS: 8 tool-call cap enforced with fake model; stop summary states done, not done, and one question");

  // 4. 1 retry only if retryable
  let retryExecutions = 0;
  const retryGuard = new genieGuard.GenieTurnGuard();
  const retryInvoke = async () => {
    retryExecutions += 1;
    return {
      isError: true,
      payload: {
        error: {
          code: "TEMP_ERROR",
          message: "Temporary failure",
          retryable: true,
          next_step: "Retry once.",
        },
      },
    };
  };
  const r1 = await retryGuard.execute("get_menu", { restaurant_id: "R001" }, retryInvoke);
  const r2 = await retryGuard.execute("get_menu", { restaurant_id: "R001" }, retryInvoke);
  const r3 = await retryGuard.execute("get_menu", { restaurant_id: "R001" }, retryInvoke);
  assert.equal(retryExecutions, 2);
  assert.equal(r1.isError, true);
  assert.equal(r2.isError, true);
  assert.equal(r3.isError, true);
  assert.equal(r3.payload.error.code, "RETRY_LIMIT_REACHED");
  assert.equal(retryGuard.stopReason, "max_retries");
  console.log("  PASS: Retryable failure allows exactly 1 retry (2 total executions); 3rd blocked");

  // 5. Never repeat identical failed non-retryable call
  let nonRetryExecutions = 0;
  const nonRetryGuard = new genieGuard.GenieTurnGuard();
  const nonRetryInvoke = async () => {
    nonRetryExecutions += 1;
    return {
      isError: true,
      payload: {
        error: {
          code: "RESTAURANT_NOT_FOUND",
          message: "Missing",
          retryable: false,
          next_step: "Ask user.",
        },
      },
    };
  };
  const nr1 = await nonRetryGuard.execute("get_menu", { restaurant_id: "R999" }, nonRetryInvoke);
  const nr2 = await nonRetryGuard.execute("get_menu", { restaurant_id: "R999" }, nonRetryInvoke);
  assert.equal(nonRetryExecutions, 1);
  assert.equal(nr1.isError, true);
  assert.equal(nr2.isError, true);
  assert.equal(nr2.payload.error.code, "DUPLICATE_FAILED_CALL");
  console.log("  PASS: Identical failed non-retryable call is never repeated");

  // 6. Stop after 2 empty searches
  let emptyExecutions = 0;
  const emptyGuard = new genieGuard.GenieTurnGuard();
  const emptyTools = genieTools.createGuardedGenieTools(emptyGuard, async () => {
    emptyExecutions += 1;
    return { isError: false, payload: { total: 0, restaurants: [] } };
  });
  const emptyStream = streamText({
    model: makeToolCallModel([
      { name: "search_restaurants", args: { cuisine: "Martian" } },
      { name: "search_restaurants", args: { cuisine: "Lunar" } },
      { name: "search_restaurants", args: { cuisine: "Solar" } },
    ]),
    prompt: "find martian food",
    tools: emptyTools,
    stopWhen: [
      stepCountIs(8),
      () => emptyGuard.shouldStop(),
    ],
  });
  await emptyStream.text;
  assert.equal(emptyExecutions, 2);
  assert.equal(emptyGuard.emptySearchCount, 2);
  assert.equal(emptyGuard.stopReason, "max_empty_searches");
  const emptySummary = emptyGuard.buildStopSummary();
  assert.ok(/2 empty searches/i.test(emptySummary) && /\?/.test(emptySummary));
  console.log("  PASS: Stops after 2 empty searches (3rd never executed) with summary and question");

  // 7. Error formatting (429, 503, timeout), safeErrorDetails redaction & system prompt hygiene
  const rlMsg = genieGuard.formatLlmErrorMessage(
    Object.assign(new Error("RESOURCE_EXHAUSTED: 429 quota exceeded key=FAKE_SECRET"), {
      statusCode: 429,
    })
  );
  assert.ok(/rate-limited|429/i.test(rlMsg));
  assert.ok(!rlMsg.includes("FAKE_SECRET"));

  const overloadedMsg = genieGuard.formatLlmErrorMessage(
    Object.assign(new Error("UNAVAILABLE: 503 high demand AIzaFAKEKEY1234567890"), {
      statusCode: 503,
    })
  );
  assert.ok(/overloaded|503/i.test(overloadedMsg));
  assert.ok(!overloadedMsg.includes("AIzaFAKEKEY"));

  const timeoutMsg = genieGuard.formatLlmErrorMessage(
    Object.assign(new Error("This operation was aborted"), { name: "AbortError" })
  );
  assert.ok(/timed out|too long/i.test(timeoutMsg));

  const safeLog = genieGuard.safeErrorDetails(
    Object.assign(
      new Error("fail Bearer super_secret_tok key=myKey123 AIzaAbCdEfGhIjKlMnOp"),
      { statusCode: 503 }
    )
  );
  assert.equal(safeLog.statusCode, 503);
  assert.ok(!safeLog.message.includes("super_secret_tok"));
  assert.ok(!safeLog.message.includes("myKey123"));
  assert.ok(!safeLog.message.includes("AIzaAbCdEf"));

  const sysPrompt = genieGuard.buildGenieSystemPrompt({
    city: "Bengaluru",
    address: null,
    address_lat: null,
    address_lng: null,
    diet: "veg",
    allergens: ["peanut"],
    budget_rs: 400,
    updated_at: new Date().toISOString(),
  });
  assert.ok(sysPrompt.includes("listed_allergens"));
  assert.ok(/never describe any dish as allergy-safe/i.test(sysPrompt));
  assert.ok(/one (short )?clarifying question/i.test(sysPrompt));
  assert.ok(/dish names .* instead of internal dish IDs/i.test(sysPrompt));
  assert.ok(/share the exact same name/i.test(sysPrompt));
  console.log("  PASS: Error formatters (429/503/timeout) and safeErrorDetails hide secrets; system prompt hides dish IDs except duplicates");

  // 8. Empty-reply fallback & error stream handling via pumpUiMessageStream
  const emptyModel = new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: makeFinishUsage(),
          },
        ],
      }),
    }),
  });
  const emptyReplyResult = streamText({
    model: emptyModel,
    prompt: "Find spicy vegetarian options under 300",
  });
  const emptyChunks = [];
  const emptyPump = await genieGuard.pumpUiMessageStream(
    emptyReplyResult.toUIMessageStream(),
    (chunk) => emptyChunks.push(chunk),
    { idPrefix: "empty-test" }
  );
  assert.equal(emptyPump.sawNonEmptyText, true);
  assert.equal(emptyPump.sawError, false);
  const emptyCombined = emptyChunks
    .filter((c) => c.type === "text-delta")
    .map((c) => c.delta)
    .join("");
  assert.ok(emptyCombined.trim().length > 0, "Empty model reply must emit non-empty fallback text");

  // Whitespace-only reply also triggers fallback
  const wsStream = new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "text-start", id: "ws1" });
      controller.enqueue({ type: "text-delta", id: "ws1", delta: "   \n " });
      controller.enqueue({ type: "text-end", id: "ws1" });
      controller.close();
    },
  });
  const wsChunks = [];
  const wsPump = await genieGuard.pumpUiMessageStream(wsStream, (c) => wsChunks.push(c), {
    idPrefix: "ws-test",
  });
  assert.equal(wsPump.sawNonEmptyText, true);
  assert.ok(wsChunks.some((c) => c.type === "text-delta" && /did not return/i.test(c.delta ?? "")));

  // Error model emits safe error chunk and does not add bogus empty-reply fallback
  const errModel = new MockLanguageModelV4({
    doStream: async () => {
      throw Object.assign(new Error("UNAVAILABLE: 503 high demand key=SECRET_ERR_KEY"), {
        statusCode: 503,
      });
    },
  });
  const errResult = streamText({
    model: errModel,
    prompt: "Find spicy vegetarian options under 300",
    maxRetries: 0,
  });
  const errChunks = [];
  const errPump = await genieGuard.pumpUiMessageStream(
    errResult.toUIMessageStream({
      onError: (err) => genieGuard.formatLlmErrorMessage(err),
    }),
    (chunk) => errChunks.push(chunk),
    { idPrefix: "err-test" }
  );
  assert.equal(errPump.sawError, true);
  const errChunk = errChunks.find((c) => c.type === "error");
  assert.ok(errChunk && /overloaded|503/i.test(errChunk.errorText ?? ""));
  assert.ok(!(errChunk.errorText ?? "").includes("SECRET_ERR_KEY"));

  // Normal reply passes through without appending fallback
  const okStream = new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "text-start", id: "ok1" });
      controller.enqueue({ type: "text-delta", id: "ok1", delta: "Here are 5 spicy dishes." });
      controller.enqueue({ type: "text-end", id: "ok1" });
      controller.close();
    },
  });
  const okChunks = [];
  const okPump = await genieGuard.pumpUiMessageStream(okStream, (c) => okChunks.push(c), {
    idPrefix: "ok-test",
  });
  assert.equal(okPump.sawNonEmptyText, true);
  assert.equal(
    okChunks.filter((c) => c.type === "text-delta").map((c) => c.delta).join(""),
    "Here are 5 spicy dishes."
  );

  // Stop-limit summary appended when guard stops
  const stopChunks = [];
  await genieGuard.pumpUiMessageStream(
    new ReadableStream({ start(c) { c.close(); } }),
    (c) => stopChunks.push(c),
    { guard: emptyGuard, idPrefix: "stop-test" }
  );
  const stopText = stopChunks
    .filter((c) => c.type === "text-delta")
    .map((c) => c.delta)
    .join("");
  assert.ok(/2 empty searches/i.test(stopText));
  console.log("  PASS: Empty-reply fallback, whitespace-only fallback, 503 error stream, normal pass-through, and stop summary");

  // 9. Short-lived ephemeral token lifecycle + in-process MCP client (valid, revoked, invalid, timing)
  let userId = null;
  try {
    const uRes = await pool.query(
      `INSERT INTO users (email, password_hash, is_eval) VALUES (NULL, NULL, TRUE) RETURNING id`
    );
    userId = uRes.rows[0].id;
    const testProfile = {
      city: "Bengaluru",
      address: null,
      address_lat: null,
      address_lng: null,
      diet: "veg",
      allergens: ["peanut"],
      budget_rs: 300,
      updated_at: new Date().toISOString(),
    };
    await pool.query(
      `INSERT INTO profiles (user_id, city, diet, allergens, budget_rs)
       VALUES ($1, 'Bengaluru', 'veg', ARRAY['peanut']::text[], 300)`,
      [userId]
    );

    const ephem = await tokens.createShortLivedTokenForUser(pool, userId, 10, "genie-test");
    const expectedHash = crypto.createHash("sha256").update(ephem.token, "utf8").digest("hex");
    const row = (
      await pool.query(
        "SELECT token_hash, created_at, expires_at, revoked_at FROM tokens WHERE id = $1",
        [ephem.tokenId]
      )
    ).rows[0];
    const lifetimeMin = (row.expires_at.getTime() - row.created_at.getTime()) / 60000;
    assert.equal(row.token_hash, expectedHash);
    assert.notEqual(row.token_hash, ephem.token);
    assert.ok(lifetimeMin >= 9.9 && lifetimeMin <= 10.1, `Expected ~10 min, got ${lifetimeMin}`);
    assert.equal(row.revoked_at, null);

    // Invalid token rejected before connecting
    await assert.rejects(
      () => genieTools.connectInProcessGenieMcpClient("invalid-token", testProfile),
      /Invalid token/i
    );

    // Valid token connects in-process, calls compact search_restaurants, records timing
    const timings = [];
    const inProc = await genieTools.connectInProcessGenieMcpClient(
      ephem.token,
      testProfile,
      {
        enforceOpenHours: false,
        onToolCall: (t) => timings.push(t),
      }
    );
    try {
      const sr = await inProc.invokeTool("search_restaurants", {
        veg: true,
        min_spice: 3,
        max_price: 300,
      });
      assert.equal(sr.isError, false);
      assert.ok(sr.payload.total > 5);
      assert.ok(sr.payload.restaurants.length <= 5);
      assert.ok(sr.payload.restaurants.every((r) => r.matching_dishes.length <= 3));
      assert.equal(timings.length, 1);
      assert.equal(timings[0].name, "search_restaurants");
      assert.equal(typeof timings[0].ms, "number");
      assert.equal(timings[0].isError, false);
    } finally {
      await inProc.close();
    }

    const revoked = await tokens.revokeTokenByIdForUser(userId, ephem.tokenId);
    assert.equal(revoked, true);
    const afterRow = (
      await pool.query("SELECT revoked_at FROM tokens WHERE id = $1", [ephem.tokenId])
    ).rows[0];
    assert.ok(afterRow.revoked_at !== null);

    // Revoked token rejected
    await assert.rejects(
      () => genieTools.connectInProcessGenieMcpClient(ephem.token, testProfile),
      /Token revoked/i
    );
    console.log("  PASS: In-process MCP validates token (rejects invalid/revoked), returns compact search, and records tool timings");
  } finally {
    if (userId) {
      await pool.query("DELETE FROM users WHERE id = $1", [userId]);
    }
  }
}
