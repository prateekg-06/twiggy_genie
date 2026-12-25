import { google } from "@ai-sdk/google";
import {
  convertToModelMessages,
  createUIMessageStream,
  createUIMessageStreamResponse,
  stepCountIs,
  streamText,
  type UIMessage,
} from "ai";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { getPool } from "@/lib/db";
import {
  buildGenieSystemPrompt,
  formatLlmErrorMessage,
  GENIE_LIMITS,
  GENIE_TIMEOUTS,
  GenieTurnGuard,
  getGeminiModelName,
  pumpUiMessageStream,
  safeErrorDetails,
} from "@/lib/genie-guard";
import {
  connectInProcessGenieMcpClient,
  createGuardedGenieTools,
  type McpToolCallTiming,
} from "@/lib/genie-tools";
import { getProfileByUserId } from "@/lib/profile";
import {
  createShortLivedTokenForUser,
  revokeTokenByIdForUser,
} from "@/lib/tokens";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Module-level flag to detect serverless cold starts in Vercel logs.
let isColdStart = true;

export async function POST(request: Request) {
  const tReqStart = Date.now();
  const coldStart = isColdStart;
  isColdStart = false;
  const region = process.env.VERCEL_REGION ?? "local";

  const tAuthStart = Date.now();
  const session = await auth();
  const tAuthMs = Date.now() - tAuthStart;
  const userId = session?.user?.id;
  if (!userId) {
    return NextResponse.json(
      { error: "Authentication required." },
      { status: 401 }
    );
  }

  if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
    return NextResponse.json(
      {
        error:
          "Genie is not configured yet (missing GOOGLE_GENERATIVE_AI_API_KEY on the server).",
      },
      { status: 503 }
    );
  }

  const tProfileStart = Date.now();
  const profile = await getProfileByUserId(userId);
  const tProfileMs = Date.now() - tProfileStart;
  if (!profile) {
    return NextResponse.json(
      {
        error:
          "Complete your profile (city, diet, allergens) at /profile before chatting with Genie.",
      },
      { status: 400 }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON request body." },
      { status: 400 }
    );
  }

  const messages = (body as { messages?: UIMessage[] } | null)?.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return NextResponse.json(
      { error: "messages array is required." },
      { status: 400 }
    );
  }

  const pool = getPool();
  const tTokStart = Date.now();
  const ephemeral = await createShortLivedTokenForUser(
    pool,
    userId,
    10,
    "genie-chat"
  );
  const tTokenMs = Date.now() - tTokStart;
  const modelName = getGeminiModelName();
  const guard = new GenieTurnGuard();
  const toolTimings: McpToolCallTiming[] = [];
  const geminiSteps: Array<{
    step: number;
    stepMs: number;
    finishReason: string;
    inputTokens: number | undefined;
    outputTokens: number | undefined;
    reasoningTokens: number | undefined;
    toolCallCount: number;
  }> = [];
  let modelErrorCount = 0;

  const stream = createUIMessageStream({
    onError: (err) => {
      console.error("[genie] ui stream error:", {
        region,
        coldStart,
        model: modelName,
        ...safeErrorDetails(err),
      });
      return formatLlmErrorMessage(err);
    },
    execute: async ({ writer }) => {
      let mcpClient: Awaited<
        ReturnType<typeof connectInProcessGenieMcpClient>
      > | null = null;
      const controller = new AbortController();
      const timeoutTimer = setTimeout(() => {
        controller.abort(new Error("Genie request timed out."));
      }, GENIE_TIMEOUTS.requestTimeoutMs);
      let tConnectMs = 0;
      let tStreamMs = 0;
      let tRevokeMs = 0;
      let lastStepTime = Date.now();

      try {
        const tConnStart = Date.now();
        mcpClient = await connectInProcessGenieMcpClient(
          ephemeral.token,
          profile,
          {
            onToolCall: (timing) => toolTimings.push(timing),
          }
        );
        tConnectMs = Date.now() - tConnStart;

        const tools = createGuardedGenieTools(guard, mcpClient.invokeTool);
        const modelMessages = await convertToModelMessages(messages);

        const tStreamStart = Date.now();
        lastStepTime = tStreamStart;
        const result = streamText({
          model: google(modelName),
          system: buildGenieSystemPrompt(profile),
          messages: modelMessages,
          tools,
          maxRetries: GENIE_TIMEOUTS.maxLlmRetries,
          abortSignal: controller.signal,
          stopWhen: [
            stepCountIs(GENIE_LIMITS.maxToolCallsPerTurn),
            () => guard.shouldStop(),
          ],
          onStepFinish: (event) => {
            const now = Date.now();
            const stepMs = now - lastStepTime;
            lastStepTime = now;
            geminiSteps.push({
              step: geminiSteps.length + 1,
              stepMs,
              finishReason: String(event.finishReason ?? "unknown"),
              inputTokens: event.usage?.inputTokens,
              outputTokens: event.usage?.outputTokens,
              reasoningTokens: event.usage?.outputTokenDetails?.reasoningTokens,
              toolCallCount: Array.isArray(event.toolCalls)
                ? event.toolCalls.length
                : 0,
            });
          },
          onError: ({ error }) => {
            modelErrorCount += 1;
            // Do not log keys, tokens, cookies, or raw prompts.
            console.error("[genie] model stream error:", {
              region,
              coldStart,
              model: modelName,
              elapsedMs: Date.now() - tReqStart,
              modelErrorCount,
              ...safeErrorDetails(error),
            });
          },
        });

        const pumped = await pumpUiMessageStream(
          result.toUIMessageStream({
            onError: (err) => {
              console.error("[genie] toUIMessageStream error:", {
                region,
                coldStart,
                model: modelName,
                ...safeErrorDetails(err),
              });
              return formatLlmErrorMessage(err);
            },
          }),
          (chunk) => writer.write(chunk as Parameters<typeof writer.write>[0]),
          { guard, idPrefix: `genie-${Date.now()}` }
        );
        tStreamMs = Date.now() - tStreamStart;

        console.info("[genie] turn finished:", {
          region,
          coldStart,
          model: modelName,
          mcpTransport: "in-memory",
          tAuthMs,
          tProfileMs,
          tTokenMs,
          tMcpConnectMs: tConnectMs,
          tStreamMs,
          totalMs: Date.now() - tReqStart,
          maxRetries: GENIE_TIMEOUTS.maxLlmRetries,
          modelErrorCount,
          toolCalls: guard.toolCallCount,
          toolTimings,
          geminiSteps,
          stopReason: guard.stopReason,
          chunkCount: pumped.chunkCount,
          textChunkCount: pumped.textChunkCount,
          sawError: pumped.sawError,
        });
      } catch (err) {
        const details = safeErrorDetails(err);
        console.error("[genie] execute error:", {
          region,
          coldStart,
          model: modelName,
          mcpTransport: "in-memory",
          tAuthMs,
          tProfileMs,
          tTokenMs,
          tMcpConnectMs: tConnectMs,
          totalMs: Date.now() - tReqStart,
          modelErrorCount,
          toolTimings,
          geminiSteps,
          ...details,
        });
        writer.write({
          type: "error",
          errorText: formatLlmErrorMessage(err),
        });
      } finally {
        clearTimeout(timeoutTimer);
        if (mcpClient) {
          await mcpClient.close().catch(() => {});
        }
        const tRevStart = Date.now();
        await revokeTokenByIdForUser(userId, ephemeral.tokenId).catch(() => {});
        tRevokeMs = Date.now() - tRevStart;
        if (tRevokeMs > 1000) {
          console.info("[genie] slow token revoke:", {
            region,
            tRevokeMs,
          });
        }
      }
    },
  });

  return createUIMessageStreamResponse({ stream });
}
