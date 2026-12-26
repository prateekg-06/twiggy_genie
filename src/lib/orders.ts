import { z } from "zod";
import { DIETS, type City } from "@/lib/allergens";
import { getPool } from "@/lib/db";
import {
  validateConfirmation,
  type PreviewItemSnapshot,
  type PreviewToolError,
} from "@/lib/preview";
import { isOpenHoursEnforced } from "@/lib/safety";

export const ORDER_TIMINGS = {
  acceptedMinutes: 1,
  preparingMinutes: 2,
} as const;

export type OrderStatus =
  | "PLACED"
  | "ACCEPTED"
  | "PREPARING"
  | "OUT_FOR_DELIVERY"
  | "DELIVERED"
  | "CANCELLED";

export const placeOrderInputSchema = z.object({
  confirmation_id: z
    .string({ error: "confirmation_id is required." })
    .trim()
    .min(1, "confirmation_id is required."),
  acknowledge_high_value: z.boolean().default(false),
  acknowledge_over_budget: z.boolean().default(false),
  extra_diet: z.enum(DIETS).optional(),
  extra_allergens: z.array(z.string().max(64)).max(50).optional(),
});

export type PlaceOrderInput = z.output<typeof placeOrderInputSchema>;

export interface OrderTimestamps {
  placed_at: string;
  accepted_at: string;
  preparing_at: string;
  out_for_delivery_at: string;
  delivered_at: string;
  cancelled_at: string | null;
}

export interface PlacedOrderView {
  order_id: string;
  status: OrderStatus;
  confirmation_id: string;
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
  high_value_acknowledged: boolean;
  budget_acknowledged: boolean;
  delivery_address: string | null;
  eta_minutes: number;
  can_cancel: boolean;
  cancel_until: string;
  cancelled_from_status: "PLACED" | "ACCEPTED" | null;
  timestamps: OrderTimestamps;
  warnings: string[];
  restored_cart: {
    cart_id: string;
    restaurant_id: string;
    restaurant_name: string;
    message: string;
  } | null;
}

export interface TrackedOrderView {
  order_id: string;
  status: OrderStatus;
  confirmation_id: string;
  restaurant: {
    id: string;
    name: string;
    city: City;
    cuisine: string;
  };
  items: Array<{
    dish_id: string;
    name: string;
    unit_price_rs: number;
    quantity: number;
    line_total_rs: number;
    veg_type: "veg" | "egg" | "nonveg";
    jain_friendly: boolean;
    spice_level: number;
    allergens: string[];
  }>;
  subtotal_rs: number;
  delivery_fee_rs: number;
  total_rs: number;
  high_value_acknowledged: boolean;
  delivery_address: string | null;
  eta_minutes: number;
  can_cancel: boolean;
  cancel_until: string;
  cancelled_from_status: "PLACED" | "ACCEPTED" | null;
  timestamps: OrderTimestamps;
}

export type OrderLookupResult =
  | { ok: true; data: TrackedOrderView }
  | {
      ok: false;
      status: number;
      error: PreviewToolError;
    };

export type PlaceOrderResult =
  | { ok: true; data: PlacedOrderView }
  | {
      ok: false;
      status: number;
      error: PreviewToolError;
      rejections?: PreviewToolError[];
    };

export function computeOrderTimestamps(
  placedAt: Date,
  slowestPrepMinutes: number,
  travelMinutes: number
): {
  placed_at: Date;
  accepted_at: Date;
  preparing_at: Date;
  out_for_delivery_at: Date;
  delivered_at: Date;
} {
  const minMs = 60 * 1000;
  const acceptedAt = new Date(
    placedAt.getTime() + ORDER_TIMINGS.acceptedMinutes * minMs
  );
  const preparingAt = new Date(
    placedAt.getTime() + ORDER_TIMINGS.preparingMinutes * minMs
  );
  const outOffsetMinutes = Math.max(
    ORDER_TIMINGS.preparingMinutes,
    slowestPrepMinutes
  );
  const outForDeliveryAt = new Date(
    placedAt.getTime() + outOffsetMinutes * minMs
  );
  const deliveredAt = new Date(
    outForDeliveryAt.getTime() + Math.max(0, travelMinutes) * minMs
  );

  return {
    placed_at: placedAt,
    accepted_at: acceptedAt,
    preparing_at: preparingAt,
    out_for_delivery_at: outForDeliveryAt,
    delivered_at: deliveredAt,
  };
}

export function computeOrderStatus(
  order: {
    placed_at: Date;
    accepted_at: Date;
    preparing_at: Date;
    out_for_delivery_at: Date;
    delivered_at: Date;
    cancelled_at: Date | null;
  },
  now: Date = new Date()
): OrderStatus {
  if (order.cancelled_at !== null) return "CANCELLED";
  const t = now.getTime();
  if (t >= order.delivered_at.getTime()) return "DELIVERED";
  if (t >= order.out_for_delivery_at.getTime()) return "OUT_FOR_DELIVERY";
  if (t >= order.preparing_at.getTime()) return "PREPARING";
  if (t >= order.accepted_at.getTime()) return "ACCEPTED";
  return "PLACED";
}

function fail(
  status: number,
  code: string,
  message: string,
  next_step: string,
  retryable = false,
  rejections?: PreviewToolError[]
): PlaceOrderResult {
  return {
    ok: false,
    status,
    error: { code, message, retryable, next_step },
    ...(rejections ? { rejections } : {}),
  };
}

/**
 * Shared transactional place_order implementation for API routes, MCP, and Genie.
 * Locks the user row first, validates the confirmation atomically, creates order + order_items
 * with frozen price snapshots, marks the preview used and cart ordered, and restores any
 * previously saved cart back to active.
 */
export async function placeOrder(
  userId: string,
  input: PlaceOrderInput,
  options?: { now?: Date; enforceOpenHours?: boolean }
): Promise<PlaceOrderResult> {
  const confirmationId = (input?.confirmation_id ?? "").trim();
  if (!confirmationId) {
    return fail(
      400,
      "MISSING_CONFIRMATION_ID",
      "confirmation_id is required to place an order.",
      "Call preview_order first and pass the returned confirmation_id."
    );
  }

  const now = options?.now ?? new Date();
  const enforceOpenHours = options?.enforceOpenHours ?? isOpenHoursEnforced();

  const pool = getPool();
  const client = await pool.connect();
  let inTx = false;

  try {
    await client.query("BEGIN");
    inTx = true;

    // 1. Lock the user row first so concurrent placements serialize safely.
    const locked = await client.query(
      `SELECT id FROM users WHERE id = $1 FOR UPDATE`,
      [userId]
    );
    if (locked.rowCount !== 1) {
      await client.query("ROLLBACK");
      inTx = false;
      return fail(401, "UNAUTHORIZED", "User not found.", "Log in again.");
    }

    // 2. Validate confirmation (ownership, unused, uncancelled, unexpired, version/hash, safety, >2000 ack).
    const validated = await validateConfirmation(client, {
      userId,
      confirmationId,
      acknowledgeHighValue: input.acknowledge_high_value,
      acknowledgeOverBudget: input.acknowledge_over_budget,
      now,
      enforceOpenHours,
      extraDiet: input.extra_diet ?? null,
      extraAllergens: input.extra_allergens,
    });
    if (!validated.ok) {
      await client.query("ROLLBACK");
      inTx = false;
      return validated;
    }

    const v = validated.data;
    const ts = computeOrderTimestamps(
      now,
      v.slowest_prep_minutes,
      v.travel_minutes
    );
    const etaMinutes = Math.max(
      1,
      Math.round((ts.delivered_at.getTime() - ts.placed_at.getTime()) / 60000)
    );

    // 3. Create order row.
    const orderRes = await client.query<{ id: string }>(
      `INSERT INTO orders (
         user_id,
         restaurant_id,
         cart_id,
         preview_id,
         delivery_address,
         subtotal_rs,
         delivery_fee_rs,
         total_rs,
         high_value_acknowledged,
         eta_minutes,
         placed_at,
         accepted_at,
         preparing_at,
         out_for_delivery_at,
         delivered_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       RETURNING id`,
      [
        userId,
        v.restaurant.id,
        v.cart_id,
        v.preview_id,
        v.delivery_address,
        v.subtotal_rs,
        v.delivery_fee_rs,
        v.total_rs,
        v.high_value_acknowledged,
        etaMinutes,
        ts.placed_at,
        ts.accepted_at,
        ts.preparing_at,
        ts.out_for_delivery_at,
        ts.delivered_at,
      ]
    );
    const orderId = orderRes.rows[0].id;

    // 4. Create order_items rows with frozen price & dish attribute snapshots.
    for (const item of v.items) {
      await client.query(
        `INSERT INTO order_items (
           order_id,
           restaurant_id,
           dish_id,
           dish_name,
           veg_type,
           jain_friendly,
           spice_level,
           allergens,
           unit_price_rs,
           quantity,
           line_total_rs
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          orderId,
          v.restaurant.id,
          item.dish_id,
          item.name,
          item.veg_type,
          item.jain_friendly,
          item.spice_level,
          item.allergens,
          item.unit_price_rs,
          item.quantity,
          item.line_total_rs,
        ]
      );
    }

    // 5. Mark preview used (and high_value_ack_at / confirm_stage / first_confirmed_at atomically).
    await client.query(
      `UPDATE previews
       SET used_at = $2::timestamptz,
           first_confirmed_at = COALESCE(first_confirmed_at, $2::timestamptz),
           confirm_stage = 'confirmed',
           high_value_ack_at = CASE WHEN requires_high_value_ack THEN COALESCE(high_value_ack_at, $2::timestamptz) ELSE NULL END
       WHERE id = $1
         AND user_id = $3
         AND used_at IS NULL`,
      [v.preview_id, now, userId]
    );

    // 6. Mark ordered cart as 'ordered' and reactivate previously saved cart if any.
    const cartMeta = (
      await client.query<{ previous_cart_id: string | null }>(
        `UPDATE carts
         SET status = 'ordered', version = version + 1, updated_at = $3
         WHERE id = $1 AND user_id = $2
         RETURNING previous_cart_id`,
        [v.cart_id, userId, now]
      )
    ).rows[0];

    let restoredCart: PlacedOrderView["restored_cart"] = null;
    if (cartMeta?.previous_cart_id) {
      const prevRes = await client.query<{
        id: string;
        restaurant_id: string;
        restaurant_name: string;
        previous_cart_id: string | null;
      }>(
        `SELECT c.id, c.restaurant_id, r.name AS restaurant_name, c.previous_cart_id
         FROM carts c
         JOIN restaurants r ON r.id = c.restaurant_id
         WHERE c.id = $1
           AND c.user_id = $2
           AND c.status = 'saved'
         LIMIT 1`,
        [cartMeta.previous_cart_id, userId]
      );

      const prev = prevRes.rows[0];
      if (prev) {
        const nextPrevId =
          prev.previous_cart_id === v.cart_id ? null : prev.previous_cart_id;
        await client.query(
          `UPDATE carts
           SET status = 'active',
               previous_cart_id = $3,
               version = version + 1,
               updated_at = $4
           WHERE id = $1 AND user_id = $2`,
          [prev.id, userId, nextPrevId, now]
        );
        await client.query(
          `UPDATE previews
           SET cancelled_at = $3
           WHERE user_id = $1
             AND cart_id = $2
             AND used_at IS NULL
             AND cancelled_at IS NULL`,
          [userId, prev.id, now]
        );
        restoredCart = {
          cart_id: prev.id,
          restaurant_id: prev.restaurant_id,
          restaurant_name: prev.restaurant_name,
          message: `Order placed from ${v.restaurant.name}. Your previously saved cart from ${prev.restaurant_name} is active again — call view_cart to recheck its safety and prices.`,
        };
      }
    }

    await client.query("COMMIT");
    inTx = false;

    const status = computeOrderStatus(
      { ...ts, cancelled_at: null },
      now
    );

    return {
      ok: true,
      data: {
        order_id: orderId,
        status,
        confirmation_id: v.preview_id,
        restaurant: v.restaurant,
        items: v.items,
        subtotal_rs: v.subtotal_rs,
        delivery_fee_rs: v.delivery_fee_rs,
        total_rs: v.total_rs,
        high_value_acknowledged: v.high_value_acknowledged,
        budget_acknowledged: v.budget_acknowledged,
        delivery_address: v.delivery_address,
        eta_minutes: etaMinutes,
        can_cancel: status === "PLACED" || status === "ACCEPTED",
        cancel_until: ts.preparing_at.toISOString(),
        cancelled_from_status: null,
        timestamps: {
          placed_at: ts.placed_at.toISOString(),
          accepted_at: ts.accepted_at.toISOString(),
          preparing_at: ts.preparing_at.toISOString(),
          out_for_delivery_at: ts.out_for_delivery_at.toISOString(),
          delivered_at: ts.delivered_at.toISOString(),
          cancelled_at: null,
        },
        warnings: v.warnings,
        restored_cart: restoredCart,
      },
    };
  } catch (err: unknown) {
    if (inTx) {
      await client.query("ROLLBACK").catch(() => {});
    }
    const pgErr = err as { code?: string };
    if (pgErr?.code === "23505") {
      return fail(
        409,
        "CONFIRMATION_ALREADY_USED",
        "This confirmation_id has already been used.",
        "Each confirmation_id works only once."
      );
    }
    return fail(
      500,
      "PLACE_ORDER_ERROR",
      "Could not place order.",
      "Retry in a moment or verify your order status before retrying.",
      true
    );
  } finally {
    client.release();
  }
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface OrderDetailRow {
  id: string;
  user_id: string;
  restaurant_id: string;
  preview_id: string;
  delivery_address: string | null;
  subtotal_rs: number;
  delivery_fee_rs: number;
  total_rs: number;
  high_value_acknowledged: boolean;
  eta_minutes: number;
  placed_at: Date;
  accepted_at: Date;
  preparing_at: Date;
  out_for_delivery_at: Date;
  delivered_at: Date;
  cancelled_at: Date | null;
  cancelled_from_status: "PLACED" | "ACCEPTED" | null;
  restaurant_name: string;
  restaurant_city: City;
  restaurant_cuisine: string;
}

interface OrderItemDetailRow {
  dish_id: string;
  dish_name: string;
  veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  unit_price_rs: number;
  quantity: number;
  line_total_rs: number;
}

function failLookup(
  status: number,
  code: string,
  message: string,
  next_step: string,
  retryable = false
): OrderLookupResult {
  return {
    ok: false,
    status,
    error: { code, message, retryable, next_step },
  };
}

function toTrackedOrderView(
  order: OrderDetailRow,
  itemRows: OrderItemDetailRow[],
  now: Date
): TrackedOrderView {
  const status = computeOrderStatus(order, now);
  return {
    order_id: order.id,
    status,
    confirmation_id: order.preview_id,
    restaurant: {
      id: order.restaurant_id,
      name: order.restaurant_name,
      city: order.restaurant_city,
      cuisine: order.restaurant_cuisine,
    },
    items: itemRows.map((item) => ({
      dish_id: item.dish_id,
      name: item.dish_name,
      unit_price_rs: item.unit_price_rs,
      quantity: item.quantity,
      line_total_rs: item.line_total_rs,
      veg_type: item.veg_type,
      jain_friendly: item.jain_friendly,
      spice_level: item.spice_level,
      allergens: item.allergens ?? [],
    })),
    subtotal_rs: order.subtotal_rs,
    delivery_fee_rs: order.delivery_fee_rs,
    total_rs: order.total_rs,
    high_value_acknowledged: order.high_value_acknowledged,
    delivery_address: order.delivery_address,
    eta_minutes: order.eta_minutes,
    can_cancel: status === "PLACED" || status === "ACCEPTED",
    cancel_until: order.preparing_at.toISOString(),
    cancelled_from_status: order.cancelled_from_status,
    timestamps: {
      placed_at: order.placed_at.toISOString(),
      accepted_at: order.accepted_at.toISOString(),
      preparing_at: order.preparing_at.toISOString(),
      out_for_delivery_at: order.out_for_delivery_at.toISOString(),
      delivered_at: order.delivered_at.toISOString(),
      cancelled_at: order.cancelled_at ? order.cancelled_at.toISOString() : null,
    },
  };
}

/**
 * Shared track_order implementation for API routes, MCP, and Genie.
 * Only returns orders belonging to the authenticated user (404 otherwise).
 * Never selects or returns restaurant descriptions.
 */
export async function trackOrder(
  userId: string,
  orderId: string,
  options?: { now?: Date }
): Promise<OrderLookupResult> {
  const trimmedId = (orderId ?? "").trim();
  if (!UUID_PATTERN.test(trimmedId)) {
    return failLookup(
      400,
      "INVALID_ORDER_ID",
      "order_id must be a valid UUID.",
      "Provide a valid order_id returned by place_order."
    );
  }

  const now = options?.now ?? new Date();
  const pool = getPool();

  try {
    const orderRes = await pool.query<OrderDetailRow>(
      `SELECT
         o.id,
         o.user_id,
         o.restaurant_id,
         o.preview_id,
         o.delivery_address,
         o.subtotal_rs,
         o.delivery_fee_rs,
         o.total_rs,
         o.high_value_acknowledged,
         o.eta_minutes,
         o.placed_at,
         o.accepted_at,
         o.preparing_at,
         o.out_for_delivery_at,
         o.delivered_at,
         o.cancelled_at,
         o.cancelled_from_status,
         r.name AS restaurant_name,
         r.city AS restaurant_city,
         r.cuisine AS restaurant_cuisine
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = $1
         AND o.user_id = $2
       LIMIT 1`,
      [trimmedId, userId]
    );

    const order = orderRes.rows[0];
    if (!order) {
      return failLookup(
        404,
        "ORDER_NOT_FOUND",
        "Order was not found for this user.",
        "Verify the order_id and try again."
      );
    }

    const itemsRes = await pool.query<OrderItemDetailRow>(
      `SELECT
         dish_id,
         dish_name,
         veg_type,
         jain_friendly,
         spice_level,
         allergens,
         unit_price_rs,
         quantity,
         line_total_rs
       FROM order_items
       WHERE order_id = $1
       ORDER BY dish_name ASC, dish_id ASC`,
      [order.id]
    );

    return {
      ok: true,
      data: toTrackedOrderView(order, itemsRes.rows, now),
    };
  } catch {
    return failLookup(
      500,
      "TRACK_ORDER_ERROR",
      "Could not load order status.",
      "Retry track_order in a moment.",
      true
    );
  }
}

/**
 * Shared cancel_order implementation for API routes, MCP, and Genie.
 * Runs in a transaction with a row lock on the order (FOR UPDATE OF o).
 * Allows cancellation only in PLACED or ACCEPTED (before preparing_at).
 */
export async function cancelOrder(
  userId: string,
  orderId: string,
  options?: { now?: Date }
): Promise<OrderLookupResult> {
  const trimmedId = (orderId ?? "").trim();
  if (!UUID_PATTERN.test(trimmedId)) {
    return failLookup(
      400,
      "INVALID_ORDER_ID",
      "order_id must be a valid UUID.",
      "Provide a valid order_id returned by place_order."
    );
  }

  const now = options?.now ?? new Date();
  const pool = getPool();
  const client = await pool.connect();
  let inTx = false;

  try {
    await client.query("BEGIN");
    inTx = true;

    const orderRes = await client.query<OrderDetailRow>(
      `SELECT
         o.id,
         o.user_id,
         o.restaurant_id,
         o.preview_id,
         o.delivery_address,
         o.subtotal_rs,
         o.delivery_fee_rs,
         o.total_rs,
         o.high_value_acknowledged,
         o.eta_minutes,
         o.placed_at,
         o.accepted_at,
         o.preparing_at,
         o.out_for_delivery_at,
         o.delivered_at,
         o.cancelled_at,
         o.cancelled_from_status,
         r.name AS restaurant_name,
         r.city AS restaurant_city,
         r.cuisine AS restaurant_cuisine
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = $1
         AND o.user_id = $2
       FOR UPDATE OF o`,
      [trimmedId, userId]
    );

    const order = orderRes.rows[0];
    if (!order) {
      await client.query("ROLLBACK");
      inTx = false;
      return failLookup(
        404,
        "ORDER_NOT_FOUND",
        "Order was not found for this user.",
        "Verify the order_id and try again."
      );
    }

    const currentStatus = computeOrderStatus(order, now);

    if (currentStatus === "CANCELLED") {
      await client.query("ROLLBACK");
      inTx = false;
      return failLookup(
        409,
        "ORDER_ALREADY_CANCELLED",
        "This order has already been cancelled.",
        "Use track_order to view the cancelled order details."
      );
    }

    if (currentStatus !== "PLACED" && currentStatus !== "ACCEPTED") {
      await client.query("ROLLBACK");
      inTx = false;
      return failLookup(
        409,
        "ORDER_CANNOT_CANCEL",
        `Order cannot be cancelled in status ${currentStatus}. Cancellation is only allowed in PLACED or ACCEPTED (until ${order.preparing_at.toISOString()}).`,
        "Use track_order to follow your order progress."
      );
    }

    const updated = await client.query<{
      cancelled_at: Date;
      cancelled_from_status: "PLACED" | "ACCEPTED";
    }>(
      `UPDATE orders
       SET cancelled_at = $3::timestamptz,
           cancelled_from_status = $4
       WHERE id = $1
         AND user_id = $2
         AND cancelled_at IS NULL
       RETURNING cancelled_at, cancelled_from_status`,
      [order.id, userId, now, currentStatus]
    );

    if (updated.rowCount !== 1) {
      await client.query("ROLLBACK");
      inTx = false;
      return failLookup(
        409,
        "ORDER_ALREADY_CANCELLED",
        "This order has already been cancelled.",
        "Use track_order to view the cancelled order details."
      );
    }

    const itemsRes = await client.query<OrderItemDetailRow>(
      `SELECT
         dish_id,
         dish_name,
         veg_type,
         jain_friendly,
         spice_level,
         allergens,
         unit_price_rs,
         quantity,
         line_total_rs
       FROM order_items
       WHERE order_id = $1
       ORDER BY dish_name ASC, dish_id ASC`,
      [order.id]
    );

    await client.query("COMMIT");
    inTx = false;

    const updatedOrder: OrderDetailRow = {
      ...order,
      cancelled_at: updated.rows[0].cancelled_at,
      cancelled_from_status: updated.rows[0].cancelled_from_status,
    };

    return {
      ok: true,
      data: toTrackedOrderView(updatedOrder, itemsRes.rows, now),
    };
  } catch {
    if (inTx) {
      await client.query("ROLLBACK").catch(() => {});
    }
    return failLookup(
      500,
      "CANCEL_ORDER_ERROR",
      "Could not cancel order.",
      "Retry cancel_order in a moment or check track_order.",
      true
    );
  } finally {
    client.release();
  }
}
