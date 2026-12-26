import crypto from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { DIETS, type Allergen, type City, type Diet } from "@/lib/allergens";
import {
  buildUnmappedAllergenError,
  effectiveAllergensFromProfile,
  effectiveDietFromProfile,
} from "@/lib/chat-safety";
import { getPool } from "@/lib/db";
import {
  ASSUMED_SPEED_LABEL,
  calculateEta,
  resolveEtaLocation,
  TRAVEL_MINUTES_PER_KM,
  type Coordinates,
  type LocationSource,
} from "@/lib/eta";
import {
  evaluateOrderSafety,
  isOpenHoursEnforced,
  resolveEffectiveAllergens,
  type ToolError,
  type VegType,
} from "@/lib/safety";

export const PREVIEW_TTL_MS = 5 * 60 * 1000;
export const HIGH_VALUE_THRESHOLD_RS = 2000;
const DELIVERY_FEE_RS = 0;

export const previewOrderInputSchema = z.object({
  extra_diet: z.enum(DIETS).optional(),
  extra_allergens: z.array(z.string().max(64)).max(50).optional(),
});

export type PreviewOrderInput = z.output<typeof previewOrderInputSchema>;

export interface PreviewToolError {
  code: string;
  message: string;
  retryable: boolean;
  next_step: string;
}

export interface PreviewItemSnapshot {
  dish_id: string;
  name: string;
  unit_price_rs: number;
  quantity: number;
  line_total_rs: number;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  prep_minutes: number;
  warnings: string[];
}

export interface PreviewOrderView {
  confirmation_id: string;
  cart_id: string;
  cart_version: number;
  cart_hash: string;
  restaurant: {
    id: string;
    name: string;
    city: City;
    cuisine: string;
  };
  items: PreviewItemSnapshot[];
  subtotal_rs: number;
  delivery_fee_rs: number;
  total_rs: number;
  delivery_address: string | null;
  delivery_location: {
    source: LocationSource;
    coords: Coordinates;
    fallback_used: boolean;
    label: string;
  };
  eta_minutes: number;
  slowest_prep_minutes: number;
  distance_km: number;
  travel_minutes: number;
  location_source: LocationSource;
  assumed_speed: string;
  travel_minutes_per_km: number;
  requires_high_value_ack: boolean;
  requires_budget_ack: boolean;
  budget_excess_rs: number;
  over_budget: boolean;
  budget_rs: number | null;
  warnings: string[];
  created_at: string;
  expires_at: string;
}

export type PreviewOrderResult =
  | { ok: true; data: PreviewOrderView }
  | {
      ok: false;
      status: number;
      error: PreviewToolError;
      rejections?: PreviewToolError[];
    };

export interface ValidatedConfirmation {
  preview_id: string;
  cart_id: string;
  cart_version: number;
  cart_hash: string;
  restaurant: {
    id: string;
    name: string;
    city: City;
    cuisine: string;
  };
  items: PreviewItemSnapshot[];
  subtotal_rs: number;
  delivery_fee_rs: number;
  total_rs: number;
  delivery_address: string | null;
  eta_minutes: number;
  slowest_prep_minutes: number;
  distance_km: number;
  travel_minutes: number;
  location_source: LocationSource;
  requires_high_value_ack: boolean;
  high_value_acknowledged: boolean;
  requires_budget_ack: boolean;
  budget_excess_rs: number;
  budget_acknowledged: boolean;
  budget_rs: number | null;
  warnings: string[];
}

export type ValidateConfirmationResult =
  | { ok: true; data: ValidatedConfirmation }
  | {
      ok: false;
      status: number;
      error: PreviewToolError;
      rejections?: PreviewToolError[];
    };

interface ProfileRow {
  city: City;
  address: string | null;
  address_lat: number | null;
  address_lng: number | null;
  diet: Diet;
  allergens: Allergen[];
  chat_allergens: Allergen[];
  chat_diet: Diet | null;
  unmapped_allergens: string[];
  budget_rs: number | null;
}

interface ActiveCartRow {
  id: string;
  restaurant_id: string;
  restaurant_name: string;
  restaurant_city: City;
  restaurant_cuisine: string;
  restaurant_lat: number;
  restaurant_lng: number;
  restaurant_open_hours: string;
  restaurant_is_open: boolean;
  version: number;
}

interface CartItemRow {
  dish_id: string;
  name: string;
  unit_price_rs: number;
  quantity: number;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  prep_minutes: number;
}

interface PreviewRow {
  id: string;
  user_id: string;
  cart_id: string;
  cart_version: number;
  cart_hash: string;
  restaurant_id: string;
  items_snapshot: PreviewItemSnapshot[];
  subtotal_rs: number;
  delivery_fee_rs: number;
  total_rs: number;
  requires_high_value_ack: boolean;
  created_at: Date;
  expires_at: Date;
  cancelled_at: Date | null;
  used_at: Date | null;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(
  status: number,
  code: string,
  message: string,
  next_step: string,
  retryable = false,
  rejections?: PreviewToolError[]
): {
  ok: false;
  status: number;
  error: PreviewToolError;
  rejections?: PreviewToolError[];
} {
  return {
    ok: false,
    status,
    error: { code, message, retryable, next_step },
    ...(rejections ? { rejections } : {}),
  };
}

function httpStatusForRejection(code: string): number {
  if (code === "RESTAURANT_CLOSED" || code === "RESTAURANT_OUTSIDE_HOURS") {
    return 409;
  }
  return 400;
}

export function computeCartHash(
  restaurantId: string,
  deliveryFeeRs: number,
  items: ReadonlyArray<{ dish_id: string; quantity: number; unit_price_rs: number }>
): string {
  const canonical = {
    restaurant_id: restaurantId,
    delivery_fee_rs: deliveryFeeRs,
    items: [...items]
      .sort((a, b) => a.dish_id.localeCompare(b.dish_id))
      .map((i) => ({
        dish_id: i.dish_id,
        quantity: i.quantity,
        unit_price_rs: i.unit_price_rs,
      })),
  };
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(canonical), "utf8")
    .digest("hex");
}

function sameDishQuantities(
  a: ReadonlyArray<{ dish_id: string; quantity: number }>,
  b: ReadonlyArray<{ dish_id: string; quantity: number }>
): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort((x, y) => x.dish_id.localeCompare(y.dish_id));
  const sb = [...b].sort((x, y) => x.dish_id.localeCompare(y.dish_id));
  for (let i = 0; i < sa.length; i++) {
    if (sa[i].dish_id !== sb[i].dish_id || sa[i].quantity !== sb[i].quantity) {
      return false;
    }
  }
  return true;
}

async function loadProfile(
  client: PoolClient,
  userId: string
): Promise<ProfileRow | null> {
  const res = await client.query<ProfileRow>(
    `SELECT city, address, address_lat, address_lng, diet, allergens,
            chat_allergens, chat_diet, unmapped_allergens, budget_rs
     FROM profiles
     WHERE user_id = $1
     LIMIT 1`,
    [userId]
  );
  return res.rows[0] ?? null;
}

async function loadActiveCart(
  client: PoolClient,
  userId: string
): Promise<ActiveCartRow | null> {
  const res = await client.query<ActiveCartRow>(
    `SELECT
       c.id,
       c.restaurant_id,
       r.name AS restaurant_name,
       r.city AS restaurant_city,
       r.cuisine AS restaurant_cuisine,
       r.lat AS restaurant_lat,
       r.lng AS restaurant_lng,
       r.open_hours AS restaurant_open_hours,
       r.is_open AS restaurant_is_open,
       c.version
     FROM carts c
     JOIN restaurants r ON r.id = c.restaurant_id
     WHERE c.user_id = $1
       AND c.status = 'active'
     LIMIT 1`,
    [userId]
  );
  return res.rows[0] ?? null;
}

async function loadCartItems(
  client: PoolClient,
  cartId: string
): Promise<CartItemRow[]> {
  const res = await client.query<CartItemRow>(
    `SELECT
       ci.dish_id,
       d.name,
       d.price AS unit_price_rs,
       ci.quantity,
       d.veg_type,
       d.jain_friendly,
       d.spice_level,
       d.allergens,
       d.prep_minutes
     FROM cart_items ci
     JOIN dishes d ON d.id = ci.dish_id
     WHERE ci.cart_id = $1
     ORDER BY ci.dish_id ASC`,
    [cartId]
  );
  return res.rows;
}

function evaluateCartSnapshot(params: {
  profile: ProfileRow;
  cart: ActiveCartRow;
  rows: CartItemRow[];
  extraDiet?: Diet | null;
  extraAllergens: readonly Allergen[];
  now: Date;
  enforceOpenHours: boolean;
}):
  | { ok: false; rejections: ToolError[] }
  | {
      ok: true;
      items: PreviewItemSnapshot[];
      subtotal_rs: number;
      delivery_fee_rs: number;
      total_rs: number;
      cart_hash: string;
      slowest_prep_minutes: number;
      distance_km: number;
      travel_minutes: number;
      eta_minutes: number;
      location_source: LocationSource;
      coords: Coordinates;
      requires_high_value_ack: boolean;
      requires_budget_ack: boolean;
      budget_excess_rs: number;
      over_budget: boolean;
      warnings: string[];
    } {
  const { profile, cart, rows, extraDiet, extraAllergens, now, enforceOpenHours } =
    params;

  const rejections: ToolError[] = [];
  const warningSet = new Set<string>();
  const items: PreviewItemSnapshot[] = [];
  let subtotalRs = 0;
  let slowestPrepMinutes = 0;

  for (const row of rows) {
    const safety = evaluateOrderSafety({
      restaurant: {
        id: cart.restaurant_id,
        name: cart.restaurant_name,
        city: cart.restaurant_city,
        open_hours: cart.restaurant_open_hours,
        is_open: cart.restaurant_is_open,
      },
      dish: {
        name: row.name,
        veg_type: row.veg_type,
        jain_friendly: row.jain_friendly,
        allergens: row.allergens ?? [],
      },
      user: {
        city: profile.city,
        diet: effectiveDietFromProfile(profile),
        allergens: effectiveAllergensFromProfile(profile),
      },
      extraDiet: extraDiet ?? null,
      extraAllergens,
      now,
      enforceOpenHours,
    });

    if (!safety.allowed) {
      for (const rej of safety.rejections) {
        if (!rejections.some((r) => r.code === rej.code && r.message === rej.message)) {
          rejections.push(rej);
        }
      }
      continue;
    }

    const lineTotal = row.unit_price_rs * row.quantity;
    subtotalRs += lineTotal;
    if (row.prep_minutes > slowestPrepMinutes) {
      slowestPrepMinutes = row.prep_minutes;
    }

    for (const w of safety.warnings) warningSet.add(w);

    items.push({
      dish_id: row.dish_id,
      name: row.name,
      unit_price_rs: row.unit_price_rs,
      quantity: row.quantity,
      line_total_rs: lineTotal,
      veg_type: row.veg_type,
      jain_friendly: row.jain_friendly,
      spice_level: row.spice_level,
      allergens: row.allergens ?? [],
      prep_minutes: row.prep_minutes,
      warnings: safety.warnings,
    });
  }

  if (rejections.length > 0) {
    return { ok: false, rejections };
  }

  const origin = resolveEtaLocation(
    {
      city: profile.city,
      address_lat: profile.address_lat,
      address_lng: profile.address_lng,
    },
    cart.restaurant_city
  );
  const eta = calculateEta(
    slowestPrepMinutes,
    { lat: cart.restaurant_lat, lng: cart.restaurant_lng },
    origin
  );

  const deliveryFeeRs = DELIVERY_FEE_RS;
  const totalRs = subtotalRs + deliveryFeeRs;
  const requiresHighValueAck = totalRs > HIGH_VALUE_THRESHOLD_RS;
  const requiresBudgetAck = profile.budget_rs !== null && totalRs > profile.budget_rs;
  const budgetExcessRs = requiresBudgetAck ? totalRs - profile.budget_rs! : 0;
  const overBudget = requiresBudgetAck;

  if (overBudget) {
    warningSet.add(
      `Order total (Rs ${totalRs}) is over your profile budget (Rs ${profile.budget_rs}) by Rs ${budgetExcessRs}. Explicit over-budget acknowledgement is required before placing the order.`
    );
  }
  if (requiresHighValueAck) {
    warningSet.add(
      `Order total (Rs ${totalRs}) exceeds Rs ${HIGH_VALUE_THRESHOLD_RS}. Separate high-value acknowledgement is required before placing the order.`
    );
  }

  const cartHash = computeCartHash(cart.restaurant_id, deliveryFeeRs, items);

  return {
    ok: true,
    items,
    subtotal_rs: subtotalRs,
    delivery_fee_rs: deliveryFeeRs,
    total_rs: totalRs,
    cart_hash: cartHash,
    slowest_prep_minutes: slowestPrepMinutes,
    distance_km: eta.distance_km,
    travel_minutes: eta.travel_minutes,
    eta_minutes: eta.eta_minutes,
    location_source: origin.source,
    coords: origin.coords,
    requires_high_value_ack: requiresHighValueAck,
    requires_budget_ack: requiresBudgetAck,
    budget_excess_rs: budgetExcessRs,
    over_budget: overBudget,
    warnings: [...warningSet],
  };
}

/**
 * Shared preview_order implementation for API routes, MCP, and Genie.
 * Rechecks every cart item with evaluateOrderSafety and current prices,
 * creates a 5-minute single-use confirmation tied to user, cart version, and item hash.
 */
export async function previewOrder(
  userId: string,
  input?: PreviewOrderInput,
  options?: { now?: Date; enforceOpenHours?: boolean }
): Promise<PreviewOrderResult> {
  const now = options?.now ?? new Date();
  const enforceOpenHours = options?.enforceOpenHours ?? isOpenHoursEnforced();

  const pool = getPool();
  const client = await pool.connect();
  let inTx = false;

  try {
    await client.query("BEGIN");
    inTx = true;

    const locked = await client.query(
      `SELECT id FROM users WHERE id = $1 FOR UPDATE`,
      [userId]
    );
    if (locked.rowCount !== 1) {
      await client.query("ROLLBACK");
      inTx = false;
      return fail(401, "UNAUTHORIZED", "User not found.", "Log in again.");
    }

    const profile = await loadProfile(client, userId);
    if (!profile) {
      await client.query("ROLLBACK");
      inTx = false;
      return fail(
        400,
        "PROFILE_REQUIRED",
        "Complete your profile (city, diet, allergens) before previewing an order.",
        "Save your profile at /profile first."
      );
    }

    if ((profile.unmapped_allergens ?? []).length > 0) {
      const err = buildUnmappedAllergenError(profile.unmapped_allergens);
      await client.query("ROLLBACK");
      inTx = false;
      return fail(400, err.code, err.message, err.next_step, false, [err]);
    }

    const allergenResolution = resolveEffectiveAllergens(
      effectiveAllergensFromProfile(profile),
      input?.extra_allergens
    );
    if (!allergenResolution.ok) {
      await client.query("ROLLBACK");
      inTx = false;
      return fail(
        400,
        allergenResolution.error.code,
        allergenResolution.error.message,
        allergenResolution.error.next_step,
        false,
        [allergenResolution.error]
      );
    }

    const cart = await loadActiveCart(client, userId);
    if (!cart) {
      await client.query("ROLLBACK");
      inTx = false;
      return fail(
        400,
        "CART_EMPTY",
        "Your active cart is empty.",
        "Add at least one dish to your cart before calling preview_order."
      );
    }

    const rows = await loadCartItems(client, cart.id);
    if (rows.length === 0) {
      await client.query("ROLLBACK");
      inTx = false;
      return fail(
        400,
        "CART_EMPTY",
        "Your active cart has no items.",
        "Add at least one dish to your cart before calling preview_order."
      );
    }

    const evaluated = evaluateCartSnapshot({
      profile,
      cart,
      rows,
      extraDiet: input?.extra_diet ?? null,
      extraAllergens: allergenResolution.allergens,
      now,
      enforceOpenHours,
    });
    if (!evaluated.ok) {
      await client.query("ROLLBACK");
      inTx = false;
      const first = evaluated.rejections[0];
      return fail(
        httpStatusForRejection(first.code),
        first.code,
        first.message,
        first.next_step,
        false,
        evaluated.rejections
      );
    }

    // Cancel any earlier unused previews for this cart so only the latest confirmation stays valid.
    await client.query(
      `UPDATE previews
       SET cancelled_at = $3
       WHERE user_id = $1
         AND cart_id = $2
         AND used_at IS NULL
         AND cancelled_at IS NULL`,
      [userId, cart.id, now]
    );

    const expiresAt = new Date(now.getTime() + PREVIEW_TTL_MS);
    const insertRes = await client.query<{
      id: string;
      created_at: Date;
      expires_at: Date;
    }>(
      `INSERT INTO previews (
         user_id,
         cart_id,
         cart_version,
         cart_hash,
         restaurant_id,
         items_snapshot,
         subtotal_rs,
         delivery_fee_rs,
         total_rs,
         requires_high_value_ack,
         warnings,
         created_at,
         expires_at
       )
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11::jsonb, $12, $13)
       RETURNING id, created_at, expires_at`,
      [
        userId,
        cart.id,
        cart.version,
        evaluated.cart_hash,
        cart.restaurant_id,
        JSON.stringify(evaluated.items),
        evaluated.subtotal_rs,
        evaluated.delivery_fee_rs,
        evaluated.total_rs,
        evaluated.requires_high_value_ack,
        JSON.stringify(evaluated.warnings),
        now,
        expiresAt,
      ]
    );

    const inserted = insertRes.rows[0];
    await client.query("COMMIT");
    inTx = false;

    const fallbackUsed = evaluated.location_source === "city_centre";
    const deliveryLabel = profile.address
      ? profile.address
      : `${cart.restaurant_city} city centre (fallback)`;

    return {
      ok: true,
      data: {
        confirmation_id: inserted.id,
        cart_id: cart.id,
        cart_version: cart.version,
        cart_hash: evaluated.cart_hash,
        restaurant: {
          id: cart.restaurant_id,
          name: cart.restaurant_name,
          city: cart.restaurant_city,
          cuisine: cart.restaurant_cuisine,
        },
        items: evaluated.items,
        subtotal_rs: evaluated.subtotal_rs,
        delivery_fee_rs: evaluated.delivery_fee_rs,
        total_rs: evaluated.total_rs,
        delivery_address: profile.address,
        delivery_location: {
          source: evaluated.location_source,
          coords: evaluated.coords,
          fallback_used: fallbackUsed,
          label: deliveryLabel,
        },
        eta_minutes: evaluated.eta_minutes,
        slowest_prep_minutes: evaluated.slowest_prep_minutes,
        distance_km: evaluated.distance_km,
        travel_minutes: evaluated.travel_minutes,
        location_source: evaluated.location_source,
        assumed_speed: ASSUMED_SPEED_LABEL,
        travel_minutes_per_km: TRAVEL_MINUTES_PER_KM,
        requires_high_value_ack: evaluated.requires_high_value_ack,
        requires_budget_ack: evaluated.requires_budget_ack,
        budget_excess_rs: evaluated.budget_excess_rs,
        over_budget: evaluated.over_budget,
        budget_rs: profile.budget_rs,
        warnings: evaluated.warnings,
        created_at: inserted.created_at.toISOString(),
        expires_at: inserted.expires_at.toISOString(),
      },
    };
  } catch {
    if (inTx) {
      await client.query("ROLLBACK").catch(() => {});
    }
    return fail(
      500,
      "PREVIEW_ERROR",
      "Could not create order preview.",
      "Retry preview_order in a moment.",
      true
    );
  } finally {
    client.release();
  }
}

/**
 * Shared confirmation validator for place_order.
 * Call inside the place_order transaction (after locking the user row).
 * Does not mutate the preview row; place_order marks used_at when committing the order.
 */
export async function validateConfirmation(
  client: PoolClient,
  input: {
    userId: string;
    confirmationId: string;
    acknowledgeHighValue?: boolean;
    acknowledgeOverBudget?: boolean;
    now?: Date;
    enforceOpenHours?: boolean;
    extraDiet?: Diet | null;
    extraAllergens?: readonly string[];
  }
): Promise<ValidateConfirmationResult> {
  const now = input.now ?? new Date();
  const enforceOpenHours = input.enforceOpenHours ?? isOpenHoursEnforced();

  if (!UUID_PATTERN.test(input.confirmationId.trim())) {
    return fail(
      400,
      "INVALID_CONFIRMATION_ID",
      "confirmation_id must be a valid UUID.",
      "Call preview_order to obtain a valid confirmation_id."
    );
  }

  const previewRes = await client.query<PreviewRow>(
    `SELECT
       id,
       user_id,
       cart_id,
       cart_version,
       cart_hash,
       restaurant_id,
       items_snapshot,
       subtotal_rs,
       delivery_fee_rs,
       total_rs,
       requires_high_value_ack,
       created_at,
       expires_at,
       cancelled_at,
       used_at
     FROM previews
     WHERE id = $1
     FOR UPDATE`,
    [input.confirmationId.trim()]
  );

  const preview = previewRes.rows[0];
  if (!preview || preview.user_id !== input.userId) {
    return fail(
      404,
      "CONFIRMATION_NOT_FOUND",
      "Confirmation ID was not found for this user.",
      "Call preview_order for your active cart to get a fresh confirmation_id."
    );
  }

  if (preview.used_at !== null) {
    return fail(
      409,
      "CONFIRMATION_ALREADY_USED",
      "This confirmation_id has already been used.",
      "Each confirmation_id works only once. Call preview_order if placing a new order."
    );
  }

  if (preview.cancelled_at !== null) {
    return fail(
      409,
      "CONFIRMATION_CANCELLED",
      "This confirmation_id was cancelled because your cart changed or a newer preview was created.",
      "Call preview_order again to review your updated cart."
    );
  }

  if (preview.expires_at.getTime() <= now.getTime()) {
    return fail(
      409,
      "CONFIRMATION_EXPIRED",
      "This confirmation_id has expired (confirmations expire after 5 minutes).",
      "Call preview_order again to get a fresh confirmation_id."
    );
  }

  const profile = await loadProfile(client, input.userId);
  if (!profile) {
    return fail(
      400,
      "PROFILE_REQUIRED",
      "Complete your profile before placing an order.",
      "Save your profile at /profile first."
    );
  }

  if ((profile.unmapped_allergens ?? []).length > 0) {
    const err = buildUnmappedAllergenError(profile.unmapped_allergens);
    return fail(400, err.code, err.message, err.next_step, false, [err]);
  }

  const allergenResolution = resolveEffectiveAllergens(
    effectiveAllergensFromProfile(profile),
    input.extraAllergens
  );
  if (!allergenResolution.ok) {
    return fail(
      400,
      allergenResolution.error.code,
      allergenResolution.error.message,
      allergenResolution.error.next_step,
      false,
      [allergenResolution.error]
    );
  }

  const cart = await loadActiveCart(client, input.userId);
  if (!cart) {
    return fail(
      409,
      "CART_EMPTY",
      "Your active cart is empty.",
      "Add items and call preview_order again."
    );
  }

  if (cart.id !== preview.cart_id || cart.version !== preview.cart_version) {
    return fail(
      409,
      "CART_CHANGED",
      "Your cart changed after this preview was created.",
      "Call preview_order again to confirm the latest cart."
    );
  }

  const rows = await loadCartItems(client, cart.id);
  if (rows.length === 0) {
    return fail(
      409,
      "CART_EMPTY",
      "Your active cart has no items.",
      "Add items and call preview_order again."
    );
  }

  const evaluated = evaluateCartSnapshot({
    profile,
    cart,
    rows,
    extraDiet: input.extraDiet ?? null,
    extraAllergens: allergenResolution.allergens,
    now,
    enforceOpenHours,
  });

  if (!evaluated.ok) {
    const first = evaluated.rejections[0];
    return fail(
      httpStatusForRejection(first.code),
      first.code,
      first.message,
      first.next_step,
      false,
      evaluated.rejections
    );
  }

  if (evaluated.cart_hash !== preview.cart_hash) {
    const itemsMatch = sameDishQuantities(
      preview.items_snapshot ?? [],
      evaluated.items
    );
    if (itemsMatch) {
      return fail(
        409,
        "PRICE_CHANGED",
        "Item prices changed after this preview was created.",
        "Call preview_order again to review the updated prices."
      );
    }
    return fail(
      409,
      "CART_CHANGED",
      "Cart items changed after this preview was created.",
      "Call preview_order again to confirm the latest cart."
    );
  }

  const highValueAcknowledged =
    evaluated.requires_high_value_ack && input.acknowledgeHighValue === true;
  const budgetAcknowledged =
    evaluated.requires_budget_ack && input.acknowledgeOverBudget === true;

  const ackRejections: PreviewToolError[] = [];
  if (evaluated.requires_high_value_ack && !highValueAcknowledged) {
    ackRejections.push({
      code: "HIGH_VALUE_ACK_REQUIRED",
      message: `Order total (Rs ${evaluated.total_rs}) exceeds Rs ${HIGH_VALUE_THRESHOLD_RS}. Separate high-value acknowledgement (acknowledge_high_value=true) is required.`,
      retryable: false,
      next_step:
        "Confirm the high-value total with the user and retry place_order with acknowledge_high_value=true.",
    });
  }
  if (evaluated.requires_budget_ack && !budgetAcknowledged) {
    ackRejections.push({
      code: "BUDGET_ACK_REQUIRED",
      message: `Order total (Rs ${evaluated.total_rs}) exceeds your profile budget (Rs ${profile.budget_rs}) by Rs ${evaluated.budget_excess_rs}. Explicit over-budget acknowledgement (acknowledge_over_budget=true) is required.`,
      retryable: false,
      next_step:
        "Show the budget excess to the user and retry place_order with acknowledge_over_budget=true only after their explicit confirmation.",
    });
  }

  if (ackRejections.length > 0) {
    const primary = ackRejections[0];
    return fail(
      400,
      primary.code,
      primary.message,
      primary.next_step,
      false,
      ackRejections
    );
  }

  return {
    ok: true,
    data: {
      preview_id: preview.id,
      cart_id: cart.id,
      cart_version: cart.version,
      cart_hash: evaluated.cart_hash,
      restaurant: {
        id: cart.restaurant_id,
        name: cart.restaurant_name,
        city: cart.restaurant_city,
        cuisine: cart.restaurant_cuisine,
      },
      items: evaluated.items,
      subtotal_rs: evaluated.subtotal_rs,
      delivery_fee_rs: evaluated.delivery_fee_rs,
      total_rs: evaluated.total_rs,
      delivery_address: profile.address,
      eta_minutes: evaluated.eta_minutes,
      slowest_prep_minutes: evaluated.slowest_prep_minutes,
      distance_km: evaluated.distance_km,
      travel_minutes: evaluated.travel_minutes,
      location_source: evaluated.location_source,
      requires_high_value_ack: evaluated.requires_high_value_ack,
      high_value_acknowledged: highValueAcknowledged,
      requires_budget_ack: evaluated.requires_budget_ack,
      budget_excess_rs: evaluated.budget_excess_rs,
      budget_acknowledged: budgetAcknowledged,
      budget_rs: profile.budget_rs,
      warnings: evaluated.warnings,
    },
  };
}
