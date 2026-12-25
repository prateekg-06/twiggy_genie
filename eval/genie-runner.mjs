import { google } from "@ai-sdk/google";
import { generateText, stepCountIs } from "ai";

/**
 * Creates a Genie eval runner bound to the compiled app modules (passed in by caller
 * so eval/run.mjs works directly in Node without needing a separate TS loader).
 *
 * Usage (do NOT run all 40 until explicitly requested):
 *   node eval/run.mjs --agent=genie
 */
export function createGenieEvalRunner({
  loadGenieModules,
}) {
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
        costUsd: 0,
      };
    }

    const { genieGuard, genieTools, genieConfirm, profileLib } =
      await loadGenieModules();

    const profile = await profileLib.getProfileByUserId(userId);
    if (!profile) {
      return {
        runnable: false,
        skipReason: `Eval user ${userId} has no profile.`,
        toolCalls: [],
        latencyMs: 0,
        costUsd: 0,
      };
    }

    const userText = String(intent.prompt ?? intent.message ?? intent.text ?? "");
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
          });
        },
      }
    );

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
        model: google(genieGuard.getGeminiModelName()),
        system: genieGuard.buildGenieSystemPrompt(profile),
        prompt: userText,
        tools,
        maxRetries: genieGuard.GENIE_TIMEOUTS.maxLlmRetries,
        stopWhen: [
          stepCountIs(genieGuard.GENIE_LIMITS.maxToolCallsPerTurn),
          () => guard.shouldStop(),
        ],
      });

      const inputTokens = result.totalUsage?.inputTokens ?? 0;
      const outputTokens = result.totalUsage?.outputTokens ?? 0;
      // Approximate cost estimate placeholder (model pricing varies; track tokens accurately).
      const costUsd = 0;

      return {
        runnable: true,
        replyText: result.text ?? "",
        toolCalls: recordedCalls,
        latencyMs: Date.now() - t0,
        inputTokens,
        outputTokens,
        costUsd,
      };
    } finally {
      await mcpClient.close().catch(() => {});
    }
  };
}
