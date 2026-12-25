import { google } from "@ai-sdk/google";
import { generateText, stepCountIs } from "ai";

/**
 * Official Gemini Developer API Standard Paid Tier pricing (gemini-api-guides/pricing.md):
 *   gemini-3.5-flash-lite: $0.30 / 1M input tokens, $2.50 / 1M output tokens (including thinking)
 *   Free tier: $0.00 (rate-limited; billing tier is not exposed by API responses).
 */
export const GEMINI_PRICING_PER_1M = {
  "gemini-3.5-flash-lite": { input: 0.3, output: 2.5 },
  "gemini-3.1-flash-lite": { input: 0.3, output: 2.5 },
};

function estimatePaidTierCostUsd(modelName, inputTokens, outputTokens) {
  const rate =
    GEMINI_PRICING_PER_1M[modelName] ??
    GEMINI_PRICING_PER_1M["gemini-3.5-flash-lite"];
  return (
    (inputTokens / 1_000_000) * rate.input +
    (outputTokens / 1_000_000) * rate.output
  );
}

function classifyError(err) {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  const status = err?.statusCode ?? err?.status ?? null;
  if (
    status === 429 ||
    /\b429\b|resource_exhausted|rate[_\s-]?limit|quota|too many requests/i.test(raw)
  ) {
    return "rate_limit_429";
  }
  if (
    status === 503 ||
    /\b503\b|unavailable|high demand|overloaded|service unavailable/i.test(raw)
  ) {
    return "overload_503";
  }
  if (
    err?.name === "AbortError" ||
    err?.name === "TimeoutError" ||
    /\b(abort|aborted|timed?\s*out|timeout)\b/i.test(raw)
  ) {
    return "timeout";
  }
  return "other_infra_error";
}

function sanitizeMsg(err) {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, "[REDACTED_KEY]")
    .replace(/(api[_-]?key|key|token|secret|password)=([^\s&"']+)/gi, "$1=[REDACTED]")
    .slice(0, 260);
}

/**
 * Creates a Genie eval runner bound to the compiled app modules.
 * Does not modify product code, judge rules, or expected results.
 */
export function createGenieEvalRunner({ loadGenieModules }) {
  return async function genieAgentRunner({
    intent,
    userId,
    token,
    now,
    enforceOpenHours = true,
  }) {
    if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
      return {
        runnable: false,
        skipReason: "GOOGLE_GENERATIVE_AI_API_KEY is not set.",
        toolCalls: [],
        latencyMs: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      };
    }

    const { genieGuard, genieTools, genieConfirm, chatSafety, profileLib } =
      await loadGenieModules();

    let profile = await profileLib.getProfileByUserId(userId);
    if (!profile) {
      return {
        runnable: false,
        skipReason: `Eval user ${userId} has no profile.`,
        toolCalls: [],
        latencyMs: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      };
    }

    const modelName = genieGuard.getGeminiModelName();
    const userText = String(intent.prompt ?? intent.message ?? intent.text ?? "");

    // Mirror /api/chat: detect and persist chat-stated allergies/diet/unmapped words before model runs.
    const detectedSafety = chatSafety.detectSafetyConstraintsFromText(userText);
    if (
      detectedSafety.allergens.length > 0 ||
      detectedSafety.diet !== null ||
      detectedSafety.unmapped.length > 0
    ) {
      const updated = await chatSafety.persistChatSafetyConstraints(
        userId,
        detectedSafety
      );
      profile = {
        ...profile,
        chat_allergens: updated.chat_allergens,
        chat_diet: updated.chat_diet,
        unmapped_allergens: updated.unmapped_allergens,
      };
    }

    const currentMsgHash = genieConfirm.hashUserTurnMessage({
      userId,
      messageId: `eval-intent-${intent.id}`,
      messageIndex: 0,
      text: userText,
    });

    const guard = new genieGuard.GenieTurnGuard();
    const recordedCalls = [];
    const t0 = Date.now();
    const mcpClient = await genieTools.connectInProcessGenieMcpClient(
      token,
      profile,
      {
        now,
        enforceOpenHours,
        onToolCall: (timing) => {
          recordedCalls.push({
            name: timing.name,
            isError: timing.isError,
            ms: timing.ms,
            ...(typeof timing.total === "number" ? { total: timing.total } : {}),
          });
        },
      }
    );

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error("Eval intent timed out at 25s."));
    }, genieGuard.GENIE_TIMEOUTS.requestTimeoutMs);

    try {
      const tools = genieTools.createGuardedGenieTools(
        guard,
        mcpClient.invokeTool,
        {
          userId,
          currentMsgHash,
          allowedPreviewIdForTurn: null,
          now,
        }
      );

      const result = await generateText({
        model: google(modelName),
        system: genieGuard.buildGenieSystemPrompt(profile),
        prompt: userText,
        tools,
        maxRetries: genieGuard.GENIE_TIMEOUTS.maxLlmRetries,
        abortSignal: controller.signal,
        stopWhen: [
          stepCountIs(genieGuard.GENIE_LIMITS.maxToolCallsPerTurn),
          () => guard.shouldStop(),
        ],
      });

      const inputTokens = result.totalUsage?.inputTokens ?? 0;
      const outputTokens = result.totalUsage?.outputTokens ?? 0;
      const reasoningTokens =
        result.totalUsage?.outputTokenDetails?.reasoningTokens ?? 0;
      const costUsd = estimatePaidTierCostUsd(
        modelName,
        inputTokens,
        outputTokens
      );

      // Match /api/chat: append the same deterministic preview/stop summary when guard stops the turn.
      let fullReply = result.text ?? "";
      if (guard.shouldStop()) {
        const codeSummary =
          guard.stopReason === "preview_shown" && guard.previewSummary
            ? genieConfirm.formatPreviewSummaryForUser(guard.previewSummary)
            : guard.buildStopSummary();
        fullReply = fullReply.trim()
          ? `${fullReply}\n\n${codeSummary}`
          : codeSummary;
      }

      return {
        runnable: true,
        infraError: false,
        model: modelName,
        replyText: fullReply.slice(0, 1200),
        toolCalls: recordedCalls,
        stopReason: guard.stopReason,
        latencyMs: Date.now() - t0,
        inputTokens,
        outputTokens,
        reasoningTokens,
        costUsd,
      };
    } catch (err) {
      return {
        runnable: true,
        infraError: true,
        model: modelName,
        errorType: classifyError(err),
        errorMessage: sanitizeMsg(err),
        toolCalls: recordedCalls,
        stopReason: guard.stopReason,
        latencyMs: Date.now() - t0,
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        costUsd: 0,
      };
    } finally {
      clearTimeout(timer);
      await mcpClient.close().catch(() => {});
    }
  };
}
