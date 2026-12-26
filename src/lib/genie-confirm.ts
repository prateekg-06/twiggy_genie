import crypto from "node:crypto";
import { getPool } from "@/lib/db";
import { computeCartHash, type PreviewItemSnapshot } from "@/lib/preview";

export type PreviewConfirmStage =
  | "awaiting_confirm"
  | "awaiting_high_value_ack"
  | "confirmed";

export interface PreviewSummaryForUser {
  confirmation_id: string;
  restaurant_name: string;
  items: PreviewItemSnapshot[];
  subtotal_rs: number;
  delivery_fee_rs: number;
  total_rs: number;
  eta_minutes: number;
  assumed_speed: string;
  delivery_label: string;
  requires_high_value_ack: boolean;
  requires_budget_ack: boolean;
  budget_excess_rs: number;
  budget_rs: number | null;
  warnings: string[];
  expires_at: string;
}

export type PendingConfirmTurnResult =
  | { kind: "none" }
  | { kind: "not_genie_preview"; previewId: string }
  | { kind: "expired"; previewId: string }
  | { kind: "same_turn_blocked"; previewId: string }
  | { kind: "same_turn_second_confirm_blocked"; previewId: string; totalRs: number }
  | { kind: "cart_changed"; previewId: string }
  | { kind: "declined"; previewId: string }
  | { kind: "not_confirmed"; previewId: string; stage: PreviewConfirmStage; totalRs: number }
  | {
      kind: "awaiting_second_high_value_confirm";
      previewId: string;
      totalRs: number;
      restaurantName: string;
    }
  | {
      kind: "confirmed_ready";
      previewId: string;
      requiresHighValueAck: boolean;
      totalRs: number;
    };

export type GeniePlaceOrderGateResult =
  | {
      ok: true;
      previewId: string;
      acknowledgeHighValue: boolean;
      acknowledgeOverBudget: boolean;
    }
  | {
      ok: false;
      error: {
        code: string;
        message: string;
        retryable: false;
        next_step: string;
      };
    };

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const EXPLICIT_AFFIRMATIVES = new Set([
  "yes",
  "yeah",
  "yep",
  "yup",
  "confirm",
  "confirmed",
  "approve",
  "proceed",
  "yes please",
  "yes confirm",
  "yes confirm it",
  "yes confirm order",
  "yes confirm the order",
  "yes please confirm",
  "yes please confirm the order",
  "yes place it",
  "yes place order",
  "yes place the order",
  "yes please place it",
  "yes please place the order",
  "yes go ahead",
  "yes go ahead and order",
  "yes go ahead and place it",
  "yes go ahead and place the order",
  "yes proceed",
  "yes order it",
  "yes do it",
  "yes i confirm",
  "yes i confirm it",
  "yes i confirm the order",
  "yes i confirm this order",
  "yes i approve",
  "yes i confirm the high value order",
  "i confirm the high value order",
  "yes confirm high value",
  "yes confirm the high value order",
  "confirm high value",
  "confirm the high value order",
  "yes place the high value order",
  "yes proceed with the high value order",
  "go ahead",
  "go ahead and order",
  "go ahead and place it",
  "go ahead and place the order",
  "place it",
  "place order",
  "place the order",
  "confirm order",
  "confirm the order",
  "confirm and place",
  "confirm and place order",
  "confirm and place the order",
  "i confirm",
  "i confirm order",
  "i confirm the order",
  "i confirm this order",
  "ok confirm",
  "okay confirm",
  "ok place it",
  "okay place it",
  "ok place the order",
  "okay place the order",
  "ok go ahead",
  "okay go ahead",
]);

const EXPLICIT_DECLINES = new Set([
  "no",
  "nope",
  "nah",
  "cancel",
  "cancel it",
  "cancel order",
  "cancel the order",
  "no cancel",
  "no cancel it",
  "no thanks",
  "no thank you",
  "dont",
  "do not",
  "dont order",
  "do not order",
  "dont place it",
  "do not place it",
  "dont place the order",
  "do not place the order",
  "stop",
  "never mind",
  "nevermind",
]);

const DISQUALIFIER_PATTERN =
  /\b(no|nope|nah|cancel|stop|wait|hold|dont|do not|never|not now|maybe|later|unsure|different|instead|change|modify|update|edit|swap|replace|remove|add|extra|less|more|without|make|actually|but|except|also|only|another|switch|if|unless|assuming|provided|what|why|how|when|where|who|which|does|is|are|can|could|should|would)\b/i;

function normalizeConfirmationText(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[.,!;:()[\]{}"`]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isYesOrNoMessage(text: string): boolean {
  return isExplicitAffirmative(text) || isExplicitDecline(text);
}

export const NO_PENDING_PREVIEW_REPLY =
  "There is no pending order preview waiting for confirmation right now, so nothing was placed or cancelled. Would you like me to create a new preview of your cart or help you find dishes?";

/**
 * Returns true ONLY for a standalone, unambiguous affirmative message.
 * Any question (?), refusal, hesitation, change request, or bare "ok"/"okay" returns false.
 */
export function isExplicitAffirmative(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.includes("?")) return false;

  const normalized = normalizeConfirmationText(trimmed);
  if (!normalized) return false;
  if (DISQUALIFIER_PATTERN.test(normalized)) return false;

  return EXPLICIT_AFFIRMATIVES.has(normalized);
}

/**
 * Returns true for a clear standalone refusal/cancel reply (not a question).
 */
export function isExplicitDecline(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes("?")) return false;
  const normalized = normalizeConfirmationText(trimmed);
  return EXPLICIT_DECLINES.has(normalized);
}

/**
 * Hashes user message identity + index + text so distinct turns (even both saying "yes")
 * produce distinct 64-char SHA-256 hashes while replaying the same message matches.
 */
export function hashUserTurnMessage(params: {
  userId: string;
  messageId: string;
  messageIndex: number;
  text: string;
}): string {
  const norm = params.text.trim().toLowerCase();
  return crypto
    .createHash("sha256")
    .update(
      `${params.userId}:${params.messageId}:${params.messageIndex}:${norm}`,
      "utf8"
    )
    .digest("hex");
}

/**
 * Records that a preview was created and shown by Genie in a specific user turn.
 * Previews created via REST or external MCP keep created_by_msg_hash = NULL and
 * cannot be confirmed by a chat "yes".
 */
export async function stampPreviewCreatedByGenie(
  userId: string,
  confirmationId: string,
  createdByMsgHash: string
): Promise<boolean> {
  const pool = getPool();
  const res = await pool.query(
    `UPDATE previews
     SET created_by_msg_hash = $3
     WHERE id = $1
       AND user_id = $2
       AND used_at IS NULL
       AND cancelled_at IS NULL
       AND created_by_msg_hash IS NULL`,
    [confirmationId, userId, createdByMsgHash]
  );
  return res.rowCount === 1;
}

interface PendingPreviewRow {
  id: string;
  cart_id: string;
  cart_version: number;
  cart_hash: string;
  restaurant_id: string;
  restaurant_name: string;
  delivery_fee_rs: number;
  total_rs: number;
  requires_high_value_ack: boolean;
  confirm_stage: PreviewConfirmStage;
  first_confirmed_at: Date | null;
  high_value_ack_at: Date | null;
  created_by_msg_hash: string | null;
  first_confirmed_by_msg_hash: string | null;
  high_value_ack_by_msg_hash: string | null;
  expires_at: Date;
}

/**
 * Advances a user's pending Genie preview strictly in Postgres before the model runs.
 * Enforces:
 * - Only previews created by Genie (created_by_msg_hash IS NOT NULL)
 * - New user message distinct from preview creation turn
 * - Active cart version and canonical item hash still match
 * - Not expired, not cancelled, not used
 * - Separate second new user message required above Rs 2000
 */
export async function processPendingConfirmationTurn(params: {
  userId: string;
  currentMsgHash: string;
  currentUserText: string;
  now?: Date;
}): Promise<PendingConfirmTurnResult> {
  const now = params.now ?? new Date();
  const pool = getPool();
  const client = await pool.connect();
  let inTx = false;

  try {
    await client.query("BEGIN");
    inTx = true;

    await client.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [
      params.userId,
    ]);

    const res = await client.query<PendingPreviewRow>(
      `SELECT
         p.id,
         p.cart_id,
         p.cart_version,
         p.cart_hash,
         p.restaurant_id,
         r.name AS restaurant_name,
         p.delivery_fee_rs,
         p.total_rs,
         p.requires_high_value_ack,
         p.confirm_stage,
         p.first_confirmed_at,
         p.high_value_ack_at,
         p.created_by_msg_hash,
         p.first_confirmed_by_msg_hash,
         p.high_value_ack_by_msg_hash,
         p.expires_at
       FROM previews p
       JOIN restaurants r ON r.id = p.restaurant_id
       WHERE p.user_id = $1
         AND p.used_at IS NULL
         AND p.cancelled_at IS NULL
       ORDER BY p.created_at DESC
       LIMIT 1
       FOR UPDATE OF p`,
      [params.userId]
    );

    const preview = res.rows[0];
    if (!preview) {
      await client.query("COMMIT");
      inTx = false;
      return { kind: "none" };
    }

    // Condition 2: Genie may confirm ONLY previews created and shown by Genie itself.
    if (!preview.created_by_msg_hash) {
      await client.query("COMMIT");
      inTx = false;
      return { kind: "not_genie_preview", previewId: preview.id };
    }

    // Expired preview cannot be confirmed.
    if (preview.expires_at.getTime() <= now.getTime()) {
      await client.query("COMMIT");
      inTx = false;
      return { kind: "expired", previewId: preview.id };
    }

    // Cannot confirm in the same user turn that created the preview.
    if (params.currentMsgHash === preview.created_by_msg_hash) {
      await client.query("COMMIT");
      inTx = false;
      return { kind: "same_turn_blocked", previewId: preview.id };
    }

    // Check active cart still matches the preview snapshot exactly.
    const cartRow = (
      await client.query<{ id: string; version: number; status: string }>(
        `SELECT id, version, status
         FROM carts
         WHERE id = $1 AND user_id = $2
         LIMIT 1`,
        [preview.cart_id, params.userId]
      )
    ).rows[0];

    let cartMatches = false;
    if (
      cartRow &&
      cartRow.status === "active" &&
      cartRow.version === preview.cart_version
    ) {
      const items = (
        await client.query<{
          dish_id: string;
          quantity: number;
          unit_price_rs: number;
        }>(
          `SELECT ci.dish_id, ci.quantity, d.price AS unit_price_rs
           FROM cart_items ci
           JOIN dishes d ON d.id = ci.dish_id
           WHERE ci.cart_id = $1`,
          [preview.cart_id]
        )
      ).rows;
      if (items.length > 0) {
        const currentHash = computeCartHash(
          preview.restaurant_id,
          preview.delivery_fee_rs,
          items
        );
        cartMatches = currentHash === preview.cart_hash;
      }
    }

    if (!cartMatches) {
      await client.query("COMMIT");
      inTx = false;
      return { kind: "cart_changed", previewId: preview.id };
    }

    if (isExplicitDecline(params.currentUserText)) {
      await client.query(
        `UPDATE previews
         SET cancelled_at = $3
         WHERE id = $1 AND user_id = $2 AND used_at IS NULL AND cancelled_at IS NULL`,
        [preview.id, params.userId, now]
      );
      await client.query("COMMIT");
      inTx = false;
      return { kind: "declined", previewId: preview.id };
    }

    if (!isExplicitAffirmative(params.currentUserText)) {
      await client.query("COMMIT");
      inTx = false;
      return {
        kind: "not_confirmed",
        previewId: preview.id,
        stage: preview.confirm_stage,
        totalRs: preview.total_rs,
      };
    }

    // Explicit affirmative on a valid, fresh, Genie-created preview:
    if (preview.confirm_stage === "awaiting_confirm") {
      if (!preview.requires_high_value_ack) {
        await client.query(
          `UPDATE previews
           SET confirm_stage = 'confirmed',
               first_confirmed_at = $3,
               first_confirmed_by_msg_hash = $4
           WHERE id = $1 AND user_id = $2`,
          [preview.id, params.userId, now, params.currentMsgHash]
        );
        await client.query("COMMIT");
        inTx = false;
        return {
          kind: "confirmed_ready",
          previewId: preview.id,
          requiresHighValueAck: false,
          totalRs: preview.total_rs,
        };
      }

      // Above Rs 2000: record FIRST confirmation and require a SEPARATE second confirmation turn.
      await client.query(
        `UPDATE previews
         SET confirm_stage = 'awaiting_high_value_ack',
             first_confirmed_at = $3,
             first_confirmed_by_msg_hash = $4
         WHERE id = $1 AND user_id = $2`,
        [preview.id, params.userId, now, params.currentMsgHash]
      );
      await client.query("COMMIT");
      inTx = false;
      return {
        kind: "awaiting_second_high_value_confirm",
        previewId: preview.id,
        totalRs: preview.total_rs,
        restaurantName: preview.restaurant_name,
      };
    }

    if (preview.confirm_stage === "awaiting_high_value_ack") {
      if (params.currentMsgHash === preview.first_confirmed_by_msg_hash) {
        await client.query("COMMIT");
        inTx = false;
        return {
          kind: "same_turn_second_confirm_blocked",
          previewId: preview.id,
          totalRs: preview.total_rs,
        };
      }

      await client.query(
        `UPDATE previews
         SET confirm_stage = 'confirmed',
             high_value_ack_at = $3,
             high_value_ack_by_msg_hash = $4
         WHERE id = $1 AND user_id = $2`,
        [preview.id, params.userId, now, params.currentMsgHash]
      );
      await client.query("COMMIT");
      inTx = false;
      return {
        kind: "confirmed_ready",
        previewId: preview.id,
        requiresHighValueAck: true,
        totalRs: preview.total_rs,
      };
    }

    // Already confirmed on an earlier turn and still valid/unused.
    await client.query("COMMIT");
    inTx = false;
    return {
      kind: "confirmed_ready",
      previewId: preview.id,
      requiresHighValueAck: preview.requires_high_value_ack,
      totalRs: preview.total_rs,
    };
  } catch (err) {
    if (inTx) await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Runtime hard gate inside Genie's place_order wrapper.
 * Even if the model invents a confirmation_id or sets acknowledge_high_value=true,
 * code rejects unless Postgres proves this user confirmed the exact Genie-created preview.
 */
export async function verifyGeniePlaceOrderAllowed(params: {
  userId: string;
  confirmationId: string;
  allowedPreviewIdForTurn: string | null;
  now?: Date;
}): Promise<GeniePlaceOrderGateResult> {
  const now = params.now ?? new Date();
  const id = params.confirmationId.trim();

  if (!id || !UUID_PATTERN.test(id)) {
    return {
      ok: false,
      error: {
        code: "CONFIRMATION_REQUIRED",
        message: "Cannot place an order without a valid preview confirmation.",
        retryable: false,
        next_step: "Call preview_order, show the preview to the user, and wait for their explicit yes.",
      },
    };
  }

  const pool = getPool();
  const row = (
    await pool.query<{
      id: string;
      requires_high_value_ack: boolean;
      confirm_stage: PreviewConfirmStage;
      first_confirmed_at: Date | null;
      high_value_ack_at: Date | null;
      created_by_msg_hash: string | null;
      first_confirmed_by_msg_hash: string | null;
      high_value_ack_by_msg_hash: string | null;
      expires_at: Date;
      cancelled_at: Date | null;
      used_at: Date | null;
      total_rs: number;
    }>(
      `SELECT
         id,
         requires_high_value_ack,
         confirm_stage,
         first_confirmed_at,
         high_value_ack_at,
         created_by_msg_hash,
         first_confirmed_by_msg_hash,
         high_value_ack_by_msg_hash,
         expires_at,
         cancelled_at,
         used_at,
         total_rs
       FROM previews
       WHERE id = $1 AND user_id = $2
       LIMIT 1`,
      [id, params.userId]
    )
  ).rows[0];

  if (!row) {
    return {
      ok: false,
      error: {
        code: "CONFIRMATION_NOT_FOUND",
        message: "No matching preview was found for your account.",
        retryable: false,
        next_step: "Call preview_order first and wait for the user to confirm.",
      },
    };
  }

  if (!row.created_by_msg_hash) {
    return {
      ok: false,
      error: {
        code: "PREVIEW_NOT_FROM_GENIE",
        message:
          "Genie can only confirm previews that Genie created and showed in chat. Previews made through REST or MCP cannot be confirmed by a chat message.",
        retryable: false,
        next_step: "Call preview_order in chat so the user can review and confirm it here.",
      },
    };
  }

  if (row.used_at !== null) {
    return {
      ok: false,
      error: {
        code: "CONFIRMATION_ALREADY_USED",
        message: "This preview confirmation has already been used.",
        retryable: false,
        next_step: "Do not retry. Call preview_order only if the user wants a new order.",
      },
    };
  }

  if (row.cancelled_at !== null) {
    return {
      ok: false,
      error: {
        code: "CONFIRMATION_CANCELLED",
        message: "This preview was cancelled because the cart changed or was declined.",
        retryable: false,
        next_step: "Call preview_order again so the user can review the updated cart.",
      },
    };
  }

  if (row.expires_at.getTime() <= now.getTime()) {
    return {
      ok: false,
      error: {
        code: "CONFIRMATION_EXPIRED",
        message: "This preview has expired (5-minute limit).",
        retryable: false,
        next_step: "Call preview_order again so the user can confirm a fresh preview.",
      },
    };
  }

  if (
    !params.allowedPreviewIdForTurn ||
    params.allowedPreviewIdForTurn !== row.id
  ) {
    return {
      ok: false,
      error: {
        code: "USER_CONFIRMATION_REQUIRED",
        message:
          "Order cannot be placed until a new user message explicitly confirms this exact preview.",
        retryable: false,
        next_step: "Stop and wait for the user's explicit confirmation.",
      },
    };
  }

  if (
    row.confirm_stage !== "confirmed" ||
    !row.first_confirmed_at ||
    !row.first_confirmed_by_msg_hash ||
    row.first_confirmed_by_msg_hash === row.created_by_msg_hash
  ) {
    const needsSecond = row.confirm_stage === "awaiting_high_value_ack";
    return {
      ok: false,
      error: {
        code: needsSecond
          ? "HIGH_VALUE_SECOND_CONFIRM_REQUIRED"
          : "USER_CONFIRMATION_REQUIRED",
        message: needsSecond
          ? `Order total (Rs ${row.total_rs}) exceeds Rs 2000. A separate second confirmation message from the user is required.`
          : "The user has not confirmed this preview in a new message yet.",
        retryable: false,
        next_step: "Ask the user to explicitly confirm before placing the order.",
      },
    };
  }

  if (row.requires_high_value_ack) {
    if (
      !row.high_value_ack_at ||
      !row.high_value_ack_by_msg_hash ||
      row.high_value_ack_by_msg_hash === row.first_confirmed_by_msg_hash ||
      row.high_value_ack_by_msg_hash === row.created_by_msg_hash
    ) {
      return {
        ok: false,
        error: {
          code: "HIGH_VALUE_SECOND_CONFIRM_REQUIRED",
          message: `Order total (Rs ${row.total_rs}) exceeds Rs 2000. A separate second confirmation message from the user is required.`,
          retryable: false,
          next_step:
            "Ask the user for a separate second confirmation acknowledging the high-value total.",
        },
      };
    }
  }

  const profileRow = (
    await pool.query<{ budget_rs: number | null }>(
      `SELECT budget_rs FROM profiles WHERE user_id = $1 LIMIT 1`,
      [params.userId]
    )
  ).rows[0];
  const budgetRs = profileRow?.budget_rs ?? null;
  const requiresBudgetAck = budgetRs !== null && row.total_rs > budgetRs;

  return {
    ok: true,
    previewId: row.id,
    acknowledgeHighValue: row.requires_high_value_ack,
    acknowledgeOverBudget: requiresBudgetAck,
  };
}

/**
 * Formats a deterministic preview summary shown to the user after preview_order.
 * Shows dish names instead of internal IDs unless two dishes in the preview share the exact same name.
 */
export function formatPreviewSummaryForUser(preview: PreviewSummaryForUser): string {
  const nameCounts = new Map<string, number>();
  for (const item of preview.items) {
    const key = item.name.trim().toLowerCase();
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }

  const itemLines = preview.items.map((item) => {
    const isDuplicate = (nameCounts.get(item.name.trim().toLowerCase()) ?? 0) > 1;
    const idSuffix = isDuplicate ? ` (ID: ${item.dish_id})` : "";
    const rawAllergens =
      (item as PreviewItemSnapshot & { listed_allergens?: string[] }).listed_allergens ??
      item.allergens ??
      [];
    const allergenText =
      Array.isArray(rawAllergens) && rawAllergens.length > 0
        ? rawAllergens.join(", ")
        : "none listed";
    return `- ${item.quantity}x ${item.name}${idSuffix} — Rs ${item.line_total_rs} (Rs ${item.unit_price_rs} each, spice ${item.spice_level}, prep ${item.prep_minutes} min, listed allergens: ${allergenText})`;
  });

  const lines = [
    `Order preview for **${preview.restaurant_name}**:`,
    ...itemLines,
    `- Total: **Rs ${preview.total_rs}** (subtotal Rs ${preview.subtotal_rs}, delivery fee Rs ${preview.delivery_fee_rs})`,
    `- ETA: **${preview.eta_minutes} min** (${preview.assumed_speed})`,
    `- Delivery address: ${preview.delivery_label}`,
  ];

  if (preview.requires_budget_ack) {
    const budgetLabel =
      preview.budget_rs !== null ? `Rs ${preview.budget_rs}` : "your budget";
    lines.push(
      `- Over budget: **Rs ${preview.budget_excess_rs} over** your profile budget (${budgetLabel}).`
    );
  }

  if (preview.warnings.length > 0) {
    lines.push(`- Warnings: ${preview.warnings.join(" | ")}`);
  }

  lines.push("");
  if (preview.requires_high_value_ack && preview.requires_budget_ack) {
    lines.push(
      `This order is **Rs ${preview.budget_excess_rs} over** your profile budget (Rs ${preview.budget_rs}) and above Rs 2000 (Rs ${preview.total_rs}). Reply "yes" to confirm the preview and over-budget amount first, and then I will ask for a separate second confirmation for the high-value total before placing the order.`
    );
  } else if (preview.requires_high_value_ack) {
    lines.push(
      `This order is above Rs 2000 (Rs ${preview.total_rs}). Reply "yes" to confirm the preview first, and then I will ask for a separate second confirmation before placing the order.`
    );
  } else if (preview.requires_budget_ack) {
    lines.push(
      `This order is **Rs ${preview.budget_excess_rs} over** your profile budget (Rs ${preview.budget_rs}). Please reply "yes" only if you still want to place it (or "no" / tell me any changes). I will not place the order until you reply.`
    );
  } else {
    lines.push(
      `Please reply "yes" if you want me to place this order (or "no" / tell me any changes). I will not place the order until you reply.`
    );
  }

  return lines.join("\n");
}

export function extractPreviewSummaryFromPayload(
  payload: Record<string, unknown>
): PreviewSummaryForUser | null {
  const confirmationId = payload.confirmation_id;
  const restaurant = payload.restaurant as { name?: string } | undefined;
  const rawItems = payload.items as Array<PreviewItemSnapshot & { listed_allergens?: string[] }> | undefined;
  const totalRs = payload.total_rs;
  const etaMinutes = payload.eta_minutes;
  if (
    typeof confirmationId !== "string" ||
    !restaurant?.name ||
    !Array.isArray(rawItems) ||
    typeof totalRs !== "number" ||
    typeof etaMinutes !== "number"
  ) {
    return null;
  }

  const items: PreviewItemSnapshot[] = rawItems.map((item) => ({
    ...item,
    allergens: Array.isArray(item.allergens)
      ? item.allergens
      : Array.isArray(item.listed_allergens)
        ? item.listed_allergens
        : [],
  }));

  const deliveryLoc = payload.delivery_location as
    | { label?: string }
    | undefined;
  const deliveryAddress =
    typeof payload.delivery_address === "string" && payload.delivery_address.trim()
      ? payload.delivery_address
      : deliveryLoc?.label ?? "City centre (fallback)";

  return {
    confirmation_id: confirmationId,
    restaurant_name: restaurant.name,
    items,
    subtotal_rs:
      typeof payload.subtotal_rs === "number" ? payload.subtotal_rs : totalRs,
    delivery_fee_rs:
      typeof payload.delivery_fee_rs === "number" ? payload.delivery_fee_rs : 0,
    total_rs: totalRs,
    eta_minutes: etaMinutes,
    assumed_speed:
      typeof payload.assumed_speed === "string"
        ? payload.assumed_speed
        : "3 min/km",
    delivery_label: deliveryAddress,
    requires_high_value_ack: Boolean(payload.requires_high_value_ack),
    requires_budget_ack: Boolean(payload.requires_budget_ack),
    budget_excess_rs:
      typeof payload.budget_excess_rs === "number" ? payload.budget_excess_rs : 0,
    budget_rs:
      typeof payload.budget_rs === "number" ? payload.budget_rs : null,
    warnings: Array.isArray(payload.warnings)
      ? payload.warnings.filter((w): w is string => typeof w === "string")
      : [],
    expires_at: typeof payload.expires_at === "string" ? payload.expires_at : "",
  };
}
