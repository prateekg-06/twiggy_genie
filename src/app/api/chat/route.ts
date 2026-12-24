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
  GenieTurnGuard,
  getGeminiModelName,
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
  const ephemeral = await createShortLivedTokenForUser(
    pool,
    userId,
    10,
    "genie-chat"
  );
  const mcpUrl = new URL("/mcp", request.url).toString();
  const modelName = getGeminiModelName();
  const guard = new GenieTurnGuard();

  const stream = createUIMessageStream({
    onError: (err) => formatLlmErrorMessage(err),
    execute: async ({ writer }) => {
      let mcpClient: Awaited<ReturnType<typeof connectGenieMcpClient>> | null =
        null;

      try {
        mcpClient = await connectGenieMcpClient(mcpUrl, ephemeral.token);
        const tools = createGuardedGenieTools(guard, mcpClient.invokeTool);
        const modelMessages = await convertToModelMessages(messages);

        const result = streamText({
          model: google(modelName),
          system: buildGenieSystemPrompt(profile),
          messages: modelMessages,
          tools,
          stopWhen: [
            stepCountIs(GENIE_LIMITS.maxToolCallsPerTurn),
            () => guard.shouldStop(),
          ],
          onError: ({ error }) => {
            // Do not log keys, tokens, or raw prompts.
            console.error("[genie] stream error:", formatLlmErrorMessage(error));
          },
        });

        writer.merge(result.toUIMessageStream());
        await result.finishReason;

        if (guard.shouldStop()) {
          const summaryId = `stop-${Date.now()}`;
          writer.write({ type: "text-start", id: summaryId });
          writer.write({
            type: "text-delta",
            id: summaryId,
            delta: `\n\n${guard.buildStopSummary()}`,
          });
          writer.write({ type: "text-end", id: summaryId });
        }
      } catch (err) {
        writer.write({
          type: "error",
          errorText: formatLlmErrorMessage(err),
        });
      } finally {
        if (mcpClient) {
          await mcpClient.close().catch(() => {});
        }
        await revokeTokenByIdForUser(userId, ephemeral.tokenId).catch(() => {});
      }
    },
  });

  return createUIMessageStreamResponse({ stream });
}
