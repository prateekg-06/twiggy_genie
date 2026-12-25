export interface ToolTraceEntry {
  toolName: string;
  status: "running" | "done" | "refused";
  reason: string | null;
  durationLabel: string | null;
  sanitizedInput: unknown;
  sanitizedOutput: unknown;
}

const SENSITIVE_KEY_PATTERN =
  /^(description|token|access_token|refresh_token|bearer|api[_-]?key|secret|password|authorization|cookie|set-cookie)$/i;

const UUID_PATTERN =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const MUTATION_TOOLS = new Set([
  "add_to_cart",
  "preview_order",
  "place_order",
  "cancel_order",
]);

export function sanitizeTraceText(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, "[REDACTED_KEY]")
    .replace(
      /(api[_-]?key|key|token|secret|password)=([^\s&"']+)/gi,
      "$1=[REDACTED]"
    )
    .slice(0, 240);
}

/**
 * Recursively strips restaurant descriptions, tokens, keys, passwords, cookies,
 * and auth headers so they are never displayed in the client tool-call trace.
 */
export function sanitizeTracePayload(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return sanitizeTraceText(value);
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(sanitizeTracePayload);

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(k)) continue;
    out[k] = sanitizeTracePayload(v);
  }
  return out;
}

export function formatDurationMs(ms: number | null | undefined): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

export function isCartOrOrderMutationTool(toolName: string): boolean {
  return MUTATION_TOOLS.has(toolName);
}

export function summarizeToolCallTrace(params: {
  toolName: string;
  state: string;
  input?: unknown;
  output?: unknown;
  errorText?: string;
  durationMs?: number | null;
}): ToolTraceEntry {
  const { toolName, state, input, output, errorText, durationMs } = params;
  const sanitizedInput =
    input !== undefined ? sanitizeTracePayload(input) : undefined;
  const sanitizedOutput =
    output !== undefined ? sanitizeTracePayload(output) : undefined;
  const durationLabel = formatDurationMs(durationMs);

  if (state === "input-streaming" || state === "input-available") {
    return {
      toolName,
      status: "running",
      reason: null,
      durationLabel,
      sanitizedInput,
      sanitizedOutput,
    };
  }

  if (state === "output-error") {
    return {
      toolName,
      status: "refused",
      reason: errorText ? sanitizeTraceText(errorText) : "Tool call failed.",
      durationLabel,
      sanitizedInput,
      sanitizedOutput,
    };
  }

  const outObj = output as
    | { error?: { code?: string; message?: string } }
    | null
    | undefined;
  if (outObj && typeof outObj === "object" && outObj.error) {
    const rawReason =
      typeof outObj.error.message === "string" && outObj.error.message.trim()
        ? outObj.error.message
        : typeof outObj.error.code === "string"
          ? outObj.error.code
          : "Refused.";
    return {
      toolName,
      status: "refused",
      reason: sanitizeTraceText(rawReason),
      durationLabel,
      sanitizedInput,
      sanitizedOutput,
    };
  }

  return {
    toolName,
    status: "done",
    reason: null,
    durationLabel,
    sanitizedInput,
    sanitizedOutput,
  };
}

export function extractOrderIdFromToolOutput(
  toolName: string,
  output: unknown
): string | null {
  if (
    toolName !== "place_order" &&
    toolName !== "track_order" &&
    toolName !== "cancel_order"
  ) {
    return null;
  }
  const obj = output as { order_id?: unknown; error?: unknown } | null;
  if (!obj || typeof obj !== "object" || obj.error) return null;
  if (typeof obj.order_id === "string" && UUID_PATTERN.test(obj.order_id)) {
    return obj.order_id.match(UUID_PATTERN)?.[0] ?? null;
  }
  return null;
}

export function extractOrderIdFromText(text: string): string | null {
  const match = /Order ID:\s*`?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})`?/i.exec(
    text
  );
  return match ? match[1] : null;
}

export function formatCancelTimeLeft(
  cancelUntilIso: string | null | undefined,
  nowMs: number = Date.now()
): { remainingMs: number; label: string; expired: boolean } {
  if (!cancelUntilIso) {
    return { remainingMs: 0, label: "0s", expired: true };
  }
  const targetMs = Date.parse(cancelUntilIso);
  if (!Number.isFinite(targetMs)) {
    return { remainingMs: 0, label: "0s", expired: true };
  }
  const remainingMs = Math.max(0, targetMs - nowMs);
  if (remainingMs <= 0) {
    return { remainingMs: 0, label: "0s", expired: true };
  }
  const totalSec = Math.ceil(remainingMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  const label = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
  return { remainingMs, label, expired: false };
}
