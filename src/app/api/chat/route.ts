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
import {
  buildUnmappedAllergenError,
  detectSafetyConstraintsFromText,
  effectiveAllergensFromProfile,
  effectiveDietFromProfile,
  persistChatSafetyConstraints,
} from "@/lib/chat-safety";
import { getPool } from "@/lib/db";
import {
  hashUserTurnMessage,
  isYesOrNoMessage,
  NO_PENDING_PREVIEW_REPLY,
  processPendingConfirmationTurn,
  type PendingConfirmTurnResult,
} from "@/lib/genie-confirm";
import {
  buildGenieSystemPrompt,
  formatLlmErrorMessage,
  formatPlacedOrderFallbackForUser,
  GENIE_LIMITS,
  GENIE_TIMEOUTS,
  GenieTurnGuard,
  getGeminiFallbackModelName,
  getGeminiModelName,
  runStreamWith503Fallback,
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

function extractTextFromUIMessage(message: UIMessage): string {
  const parts = Array.isArray(message.parts) ? message.parts : [];
  return parts
    .filter((p): p is { type: "text"; text: string } => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n")
    .trim();
}

function createSingleTextStreamResponse(text: string) {
  const id = `genie-confirm-${Date.now()}`;
  const stream = createUIMessageStream({
    execute: async ({ writer }) => {
      writer.write({ type: "text-start", id });
      writer.write({ type: "text-delta", id, delta: text });
      writer.write({ type: "text-end", id });
    },
  });
  return createUIMessageStreamResponse({ stream });
}

function buildConfirmationContextNote(state: PendingConfirmTurnResult): string | null {
  switch (state.kind) {
    case "confirmed_ready":
      return `Server verification: The user explicitly confirmed pending Genie preview ${state.previewId} (total Rs ${state.totalRs}${state.requiresHighValueAck ? ", including separate second high-value confirmation" : ""}) in this NEW message. You may call place_order with confirmation_id "${state.previewId}".`;
    case "not_genie_preview":
      return "Server notice: There is an open preview that was created outside Genie (via REST or MCP). Genie CANNOT confirm it from chat. If the user wants to order in chat, call preview_order first to show a fresh preview here.";
    case "expired":
      return "Server notice: The user's previous preview expired (5-minute limit). Call preview_order again if they still want to order.";
    case "cart_changed":
      return "Server notice: The user's cart changed since the previous preview. Call preview_order again before placing any order.";
    case "same_turn_blocked":
    case "same_turn_second_confirm_blocked":
      return "Server notice: A confirmation requires a NEW user message. Do not call place_order.";
    case "not_confirmed":
      return `Server notice: The user has a pending preview (total Rs ${state.totalRs}, stage ${state.stage}) that they have NOT explicitly confirmed in this message. Do not call place_order.`;
    default:
      return null;
  }
}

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
  let profile = await getProfileByUserId(userId);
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

  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx === -1) {
    return NextResponse.json(
      { error: "At least one user message is required." },
      { status: 400 }
    );
  }
  const lastUserMessage = messages[lastUserIdx];
  const lastUserText = extractTextFromUIMessage(lastUserMessage);

  // Detect and persist chat-stated allergies, stricter diet, and explicit unrecognised allergy words
  // BEFORE confirmation handling or calling the model (add-only / tighten-only).
  const detectedSafety = detectSafetyConstraintsFromText(lastUserText);
  if (
    detectedSafety.allergens.length > 0 ||
    detectedSafety.diet !== null ||
    detectedSafety.unmapped.length > 0
  ) {
    const updatedSafety = await persistChatSafetyConstraints(userId, detectedSafety);
    profile = {
      ...profile,
      chat_allergens: updatedSafety.chat_allergens,
      chat_diet: updatedSafety.chat_diet,
      unmapped_allergens: updatedSafety.unmapped_allergens,
    };
  }

  const safetyNotes: string[] = [];
  if (profile.unmapped_allergens.length > 0) {
    const err = buildUnmappedAllergenError(profile.unmapped_allergens);
    safetyNotes.push(
      `Server safety block: ${err.message} ${err.next_step} Do not attempt to add items or place orders; explain this clearly to the user and ask them to resolve it.`
    );
  }
  if (profile.chat_allergens.length > 0 || profile.chat_diet !== null) {
    safetyNotes.push(
      `Active server-enforced chat restrictions: effective diet=${effectiveDietFromProfile(profile)}, effective allergens=[${effectiveAllergensFromProfile(profile).join(", ") || "none"}]. You cannot remove these.`
    );
  }

  const currentMsgHash = hashUserTurnMessage({
    userId,
    messageId: lastUserMessage.id || `msg-${lastUserIdx}`,
    messageIndex: lastUserIdx,
    text: lastUserText,
  });

  // Code decides confirmation state in Postgres before the LLM runs.
  const confirmState = await processPendingConfirmationTurn({
    userId,
    currentMsgHash,
    currentUserText: lastUserText,
  });

  if (confirmState.kind === "none" && isYesOrNoMessage(lastUserText)) {
    return createSingleTextStreamResponse(NO_PENDING_PREVIEW_REPLY);
  }

  if (confirmState.kind === "awaiting_second_high_value_confirm") {
    const budgetNote =
      profile.budget_rs !== null && confirmState.totalRs > profile.budget_rs
        ? ` (and **Rs ${confirmState.totalRs - profile.budget_rs} over** your Rs ${profile.budget_rs} profile budget)`
        : "";
    return createSingleTextStreamResponse(
      `Thanks — I recorded your first confirmation for **${confirmState.restaurantName}**.\n\nBecause the total is **Rs ${confirmState.totalRs}** (above Rs 2000)${budgetNote}, please send a separate second confirmation replying "yes" to acknowledge the high-value order. I have **not** placed the order yet.`
    );
  }

  if (confirmState.kind === "declined") {
    return createSingleTextStreamResponse(
      "Okay, I cancelled that pending order preview and did **not** place any order. Let me know if you want to change items or start a different order."
    );
  }

  const allowedPreviewIdForTurn =
    confirmState.kind === "confirmed_ready" ? confirmState.previewId : null;
  const confirmNote = buildConfirmationContextNote(confirmState);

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
  const fallbackModelName = getGeminiFallbackModelName();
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
            onToolCall: (timing) => {
              toolTimings.push(timing);
              // Emit only safe metadata (tool name, ms, error flag) for the visible tool trace.
              writer.write({
                type: "data-tool-timing",
                data: {
                  name: timing.name,
                  ms: timing.ms,
                  isError: timing.isError,
                  index: toolTimings.length - 1,
                },
              } as Parameters<typeof writer.write>[0]);
            },
          }
        );
        tConnectMs = Date.now() - tConnStart;

        const tools = createGuardedGenieTools(guard, mcpClient.invokeTool, {
          userId,
          currentMsgHash,
          currentUserText: lastUserText,
          allowedPreviewIdForTurn,
        });
        const modelMessages = await convertToModelMessages(messages);
        const systemParts = [buildGenieSystemPrompt(profile)];
        if (safetyNotes.length > 0) systemParts.push(safetyNotes.join("\n"));
        if (confirmNote) systemParts.push(confirmNote);
        const systemPrompt = systemParts.join("\n\n");

        const tStreamStart = Date.now();
        lastStepTime = tStreamStart;

        const pumped = await runStreamWith503Fallback({
          primaryModel: modelName,
          fallbackModel: fallbackModelName,
          guard,
          idPrefix: `genie-${Date.now()}`,
          onFallback: ({ primaryModel, fallbackModel, error }) => {
            console.warn("[genie] 503 overload, retrying once with fallback model:", {
              region,
              coldStart,
              primaryModel,
              fallbackModel,
              ...safeErrorDetails(error),
            });
          },
          startAttempt: (attemptModel) => {
            let lastErr: unknown = null;
            const result = streamText({
              model: google(attemptModel),
              system: systemPrompt,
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
                  reasoningTokens:
                    event.usage?.outputTokenDetails?.reasoningTokens,
                  toolCallCount: Array.isArray(event.toolCalls)
                    ? event.toolCalls.length
                    : 0,
                });
              },
              onError: ({ error }) => {
                lastErr = error;
                modelErrorCount += 1;
                // Do not log keys, tokens, cookies, or raw prompts.
                console.error("[genie] model stream error:", {
                  region,
                  coldStart,
                  model: attemptModel,
                  elapsedMs: Date.now() - tReqStart,
                  modelErrorCount,
                  ...safeErrorDetails(error),
                });
              },
            });

            const stream = result.toUIMessageStream({
              onError: (err) => {
                lastErr = err;
                console.error("[genie] toUIMessageStream error:", {
                  region,
                  coldStart,
                  model: attemptModel,
                  ...safeErrorDetails(err),
                });
                return formatLlmErrorMessage(err);
              },
            });

            return { stream, getLastError: () => lastErr };
          },
          write: (chunk) => writer.write(chunk as Parameters<typeof writer.write>[0]),
        });
        tStreamMs = Date.now() - tStreamStart;

        console.info("[genie] turn finished:", {
          region,
          coldStart,
          model: modelName,
          usedModel: pumped.usedModel,
          retriedWithFallback: pumped.retriedWithFallback,
          emittedOrderFallback: pumped.emittedOrderFallback,
          hasMutatingToolRun: guard.hasMutatingToolRun,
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
          hasMutatingToolRun: guard.hasMutatingToolRun,
          toolTimings,
          geminiSteps,
          ...details,
        });
        if (guard.placedOrderSummary) {
          const id = `genie-order-recovery-${Date.now()}`;
          writer.write({ type: "text-start", id });
          writer.write({
            type: "text-delta",
            id,
            delta: formatPlacedOrderFallbackForUser(guard.placedOrderSummary),
          });
          writer.write({ type: "text-end", id });
        }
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
