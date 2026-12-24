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
  connectGenieMcpClient,
  createGuardedGenieTools,
} from "@/lib/genie-tools";
import { getProfileByUserId } from "@/lib/profile";
import {
  createShortLivedTokenForUser,
  revokeTokenByIdForUser,
} from "@/lib/tokens";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: Request) {
  const session = await auth();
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

  const profile = await getProfileByUserId(userId);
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
  const tStart = Date.now();
  const ephemeral = await createShortLivedTokenForUser(
    pool,
    userId,
    10,
    "genie-chat"
  );
  const tTokenMs = Date.now() - tStart;
  const mcpUrlObj = new URL("/mcp", request.url);
  const mcpUrl = mcpUrlObj.toString();
  const modelName = getGeminiModelName();
  const guard = new GenieTurnGuard();

  const stream = createUIMessageStream({
    onError: (err) => {
      console.error("[genie] ui stream error:", safeErrorDetails(err));
      return formatLlmErrorMessage(err);
    },
    execute: async ({ writer }) => {
      let mcpClient: Awaited<ReturnType<typeof connectGenieMcpClient>> | null =
        null;
      const controller = new AbortController();
      const timeoutTimer = setTimeout(() => {
        controller.abort(new Error("Genie request timed out."));
      }, GENIE_TIMEOUTS.requestTimeoutMs);
      let tConnectMs = 0;
      let tStreamMs = 0;

      try {
        const tConnStart = Date.now();
        mcpClient = await connectGenieMcpClient(mcpUrl, ephemeral.token);
        tConnectMs = Date.now() - tConnStart;

        const tools = createGuardedGenieTools(guard, mcpClient.invokeTool);
        const modelMessages = await convertToModelMessages(messages);

        const tStreamStart = Date.now();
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
          onError: ({ error }) => {
            // Do not log keys, tokens, cookies, or raw prompts.
            console.error("[genie] model stream error:", {
              model: modelName,
              mcpOrigin: mcpUrlObj.origin,
              ...safeErrorDetails(error),
            });
          },
        });

        const pumped = await pumpUiMessageStream(
          result.toUIMessageStream({
            onError: (err) => {
              console.error("[genie] toUIMessageStream error:", {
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
          model: modelName,
          tTokenMs,
          tConnectMs,
          tStreamMs,
          totalMs: Date.now() - tStart,
          toolCalls: guard.toolCallCount,
          stopReason: guard.stopReason,
          chunkCount: pumped.chunkCount,
          textChunkCount: pumped.textChunkCount,
          sawError: pumped.sawError,
        });
      } catch (err) {
        const details = safeErrorDetails(err);
        console.error("[genie] execute error:", {
          model: modelName,
          mcpOrigin: mcpUrlObj.origin,
          tTokenMs,
          tConnectMs,
          totalMs: Date.now() - tStart,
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
        await revokeTokenByIdForUser(userId, ephemeral.tokenId).catch(() => {});
      }
    },
  });

  return createUIMessageStreamResponse({ stream });
}
