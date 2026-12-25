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
  checkRestaurantOrderable,
  evaluateOrderSafety,
  isOpenHoursEnforced,
  resolveEffectiveAllergens,
  type ToolError,
  type VegType,
} from "@/lib/safety";

export const MAX_ITEM_QUANTITY = 99;

export interface CartToolError {
  code: string;
  message: string;
  retryable: boolean;
  next_step: string;
}

export interface CartOptions {
  now?: Date;
  enforceOpenHours?: boolean;
}

export const cartItemMutationSchema = z.object({
  dish_id: z.string().trim().min(1, "dish_id is required.").max(32),
  quantity: z
    .number()
    .int("quantity must be a whole number.")
    .min(0, "quantity must be 0 or greater.")
    .max(MAX_ITEM_QUANTITY, `quantity cannot exceed ${MAX_ITEM_QUANTITY}.`),
  extra_diet: z.enum(DIETS).optional(),
  extra_allergens: z.array(z.string().max(64)).max(50).optional(),
});

export type CartItemMutationInput = z.output<typeof cartItemMutationSchema>;

export interface CartItemView {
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
  eta_minutes: number;
  safe: boolean;
  issues: ToolError[];
  warnings: string[];
}

export interface SavedCartSummary {
  cart_id: string;
  restaurant_id: string;
  restaurant_name: string;
  item_count: number;
  version: number;
  updated_at: string;
}

export interface CartSwitchNotice {
  from_restaurant_id: string;
  from_restaurant_name: string;
  to_restaurant_id: string;
  to_restaurant_name: string;
  reopened_saved_cart: boolean;
  message: string;
}

export interface CartRestoredNotice {
  cancelled_restaurant_id: string;
  cancelled_restaurant_name: string;
  restored_cart_id: string;
  restored_restaurant_id: string;
  restored_restaurant_name: string;
  message: string;
}

export interface CartView {
  cart: {
    cart_id: string;
    restaurant_id: string;
    restaurant_name: string;
    restaurant_city: City;
    restaurant_cuisine: string;
    is_open: boolean;
    open_by_hours: boolean;
    restaurant_orderable: boolean;
    restaurant_rejection: ToolError | null;
    version: number;
    items: CartItemView[];
    subtotal_rs: number;
    delivery_fee_rs: number;
    total_rs: number;
    over_budget: boolean;
    budget_rs: number | null;
    has_safety_issues: boolean;
    warnings: string[];
    eta_meta: {
      location_source: LocationSource;
      assumed_speed: string;
      travel_minutes_per_km: number;
      reference_point: Coordinates;
    };
  } | null;
  saved_carts: SavedCartSummary[];
  switched: CartSwitchNotice | null;
  restored: CartRestoredNotice | null;
  chat_restrictions?: {
    chat_allergens: Allergen[];
    chat_diet: Diet | null;
    unmapped_allergens: string[];
  };
}

export type CartOperationResult =
  | { ok: true; data: CartView }
  | {
      ok: false;
      status: number;
      error: CartToolError;
      rejections?: CartToolError[];
    };

interface ProfileDbRow {
  city: City;
  address_lat: number | null;
  address_lng: number | null;
  diet: Diet;
  allergens: Allergen[];
  chat_allergens: Allergen[];
  chat_diet: Diet | null;
  unmapped_allergens: string[];
  budget_rs: number | null;
}

interface DishWithRestaurantRow {
  dish_id: string;
  dish_name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  restaurant_id: string;
  restaurant_name: string;
  restaurant_city: City;
  restaurant_cuisine: string;
  restaurant_lat: number;
  restaurant_lng: number;
  restaurant_open_hours: string;
  restaurant_is_open: boolean;
}

interface ActiveCartDbRow {
  id: string;
  restaurant_id: string;
  restaurant_name: string;
  restaurant_city: City;
  restaurant_cuisine: string;
  restaurant_lat: number;
  restaurant_lng: number;
  restaurant_open_hours: string;
  restaurant_is_open: boolean;
  previous_cart_id: string | null;
  version: number;
}

interface CartItemDbRow {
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

interface SavedCartDbRow {
  cart_id: string;
  restaurant_id: string;
  restaurant_name: string;
  item_count: number;
  version: number;
  updated_at: Date;
}

function fail(
  status: number,
  code: string,
  message: string,
  next_step: string,
  retryable = false,
  rejections?: CartToolError[]
): CartOperationResult {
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

async function lockUserRow(client: PoolClient, userId: string): Promise<boolean> {
  const res = await client.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [
    userId,
  ]);
  return res.rowCount === 1;
}

async function loadProfile(
  client: PoolClient,
  userId: string
): Promise<ProfileDbRow | null> {
  const res = await client.query<ProfileDbRow>(
    `SELECT city, address_lat, address_lng, diet, allergens,
            chat_allergens, chat_diet, unmapped_allergens, budget_rs
     FROM profiles
     WHERE user_id = $1
     LIMIT 1`,
    [userId]
  );
  return res.rows[0] ?? null;
}

async function cancelPreviewsForCart(
  client: PoolClient,
  userId: string,
  cartId: string
): Promise<void> {
  await client.query(
    `UPDATE previews
     SET cancelled_at = now()
     WHERE user_id = $1
       AND cart_id = $2
       AND used_at IS NULL
       AND cancelled_at IS NULL`,
    [userId, cartId]
  );
}

async function loadSavedCartSummaries(
  client: PoolClient,
  userId: string
): Promise<SavedCartSummary[]> {
  const res = await client.query<SavedCartDbRow>(
    `SELECT
       c.id AS cart_id,
       c.restaurant_id,
       r.name AS restaurant_name,
       COUNT(ci.dish_id)::int AS item_count,
       c.version,
       c.updated_at
     FROM carts c
     JOIN restaurants r ON r.id = c.restaurant_id
     LEFT JOIN cart_items ci ON ci.cart_id = c.id
     WHERE c.user_id = $1
       AND c.status = 'saved'
     GROUP BY c.id, c.restaurant_id, r.name, c.version, c.updated_at
     ORDER BY c.updated_at DESC`,
    [userId]
  );

  return res.rows.map((row) => ({
    cart_id: row.cart_id,
    restaurant_id: row.restaurant_id,
    restaurant_name: row.restaurant_name,
    item_count: row.item_count,
    version: row.version,
    updated_at: row.updated_at.toISOString(),
  }));
}

async function buildRecheckedCartView(
  client: PoolClient,
  userId: string,
  profile: ProfileDbRow | null,
  options: {
    now: Date;
    enforceOpenHours: boolean;
    switched?: CartSwitchNotice | null;
    restored?: CartRestoredNotice | null;
    extraDiet?: Diet | null;
    extraAllergens?: readonly Allergen[];
  }
): Promise<CartView> {
  const savedCarts = await loadSavedCartSummaries(client, userId);

  const activeRes = await client.query<ActiveCartDbRow>(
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
       c.previous_cart_id,
       c.version
     FROM carts c
     JOIN restaurants r ON r.id = c.restaurant_id
     WHERE c.user_id = $1
       AND c.status = 'active'
     LIMIT 1`,
    [userId]
  );

  const chatRestrictions = profile
    ? {
        chat_allergens: profile.chat_allergens ?? [],
        chat_diet: profile.chat_diet ?? null,
        unmapped_allergens: profile.unmapped_allergens ?? [],
      }
    : undefined;

  const active = activeRes.rows[0];
  if (!active) {
    return {
      cart: null,
      saved_carts: savedCarts,
      switched: options.switched ?? null,
      restored: options.restored ?? null,
      ...(chatRestrictions ? { chat_restrictions: chatRestrictions } : {}),
    };
  }

  const itemsRes = await client.query<CartItemDbRow>(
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
     ORDER BY d.name ASC, ci.dish_id ASC`,
    [active.id]
  );

  const origin = resolveEtaLocation(
    profile
      ? {
          city: profile.city,
          address_lat: profile.address_lat,
          address_lng: profile.address_lng,
        }
      : null,
    active.restaurant_city
  );

  const restOrderable = checkRestaurantOrderable(
    {
      id: active.restaurant_id,
      name: active.restaurant_name,
      city: active.restaurant_city,
      open_hours: active.restaurant_open_hours,
      is_open: active.restaurant_is_open,
    },
    {
      userCity: profile?.city ?? null,
      now: options.now,
      enforceOpenHours: options.enforceOpenHours,
    }
  );

  const warningSet = new Set<string>();
  const items: CartItemView[] = [];
  let subtotalRs = 0;
  let anyItemUnsafe = false;

  for (const row of itemsRes.rows) {
    const lineTotal = row.unit_price_rs * row.quantity;
    subtotalRs += lineTotal;

    const eta = calculateEta(
      row.prep_minutes,
      { lat: active.restaurant_lat, lng: active.restaurant_lng },
      origin
    );

    let safe = restOrderable.can_order;
    let issues: ToolError[] = [];
    let itemWarnings: string[] = [];

    if (profile) {
      const safety = evaluateOrderSafety({
        restaurant: {
          id: active.restaurant_id,
          name: active.restaurant_name,
          city: active.restaurant_city,
          open_hours: active.restaurant_open_hours,
          is_open: active.restaurant_is_open,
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
        extraDiet: options.extraDiet ?? null,
        extraAllergens: options.extraAllergens ?? [],
        now: options.now,
        enforceOpenHours: options.enforceOpenHours,
      });
      safe = safety.allowed;
      issues = safety.rejections;
      itemWarnings = safety.warnings;
    } else if (!restOrderable.can_order) {
      issues = restOrderable.rejections;
    }

    if (!safe) anyItemUnsafe = true;
    for (const w of itemWarnings) warningSet.add(w);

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
      eta_minutes: eta.eta_minutes,
      safe,
      issues,
      warnings: itemWarnings,
    });
  }

  if (profile && (profile.unmapped_allergens ?? []).length > 0) {
    const err = buildUnmappedAllergenError(profile.unmapped_allergens);
    warningSet.add(err.message);
  }
  const deliveryFeeRs = 0;
  const totalRs = subtotalRs + deliveryFeeRs;
  const budgetRs = profile?.budget_rs ?? null;
  const overBudget = budgetRs !== null && totalRs > budgetRs;
  if (overBudget) {
    warningSet.add(
      `Cart total (Rs ${totalRs}) is over your profile budget (Rs ${budgetRs}).`
    );
  }
  if (totalRs > 2000) {
    warningSet.add(
      `Cart total (Rs ${totalRs}) exceeds Rs 2000 and will require a separate high-value acknowledgement before ordering.`
    );
  }

  return {
    cart: {
      cart_id: active.id,
      restaurant_id: active.restaurant_id,
      restaurant_name: active.restaurant_name,
      restaurant_city: active.restaurant_city,
      restaurant_cuisine: active.restaurant_cuisine,
      is_open: active.restaurant_is_open,
      open_by_hours: restOrderable.open_by_hours,
      restaurant_orderable: restOrderable.can_order,
      restaurant_rejection: restOrderable.rejection,
      version: active.version,
      items,
      subtotal_rs: subtotalRs,
      delivery_fee_rs: deliveryFeeRs,
      total_rs: totalRs,
      over_budget: overBudget,
      budget_rs: budgetRs,
      has_safety_issues:
      !restOrderable.can_order ||
      anyItemUnsafe ||
      (profile ? (profile.unmapped_allergens ?? []).length > 0 : false),
      warnings: [...warningSet],
      eta_meta: {
        location_source: origin.source,
        assumed_speed: ASSUMED_SPEED_LABEL,
        travel_minutes_per_km: TRAVEL_MINUTES_PER_KM,
        reference_point: origin.coords,
      },
    },
    saved_carts: savedCarts,
    switched: options.switched ?? null,
    restored: options.restored ?? null,
    ...(chatRestrictions ? { chat_restrictions: chatRestrictions } : {}),
  };
}

async function removeDishFromActiveCartTx(
  client: PoolClient,
  userId: string,
  dishId: string,
  profile: ProfileDbRow | null,
  options: { now: Date; enforceOpenHours: boolean }
): Promise<CartOperationResult> {
  const activeRes = await client.query<{
    id: string;
    restaurant_id: string;
    restaurant_name: string;
    previous_cart_id: string | null;
  }>(
    `SELECT c.id, c.restaurant_id, r.name AS restaurant_name, c.previous_cart_id
     FROM carts c
     JOIN restaurants r ON r.id = c.restaurant_id
     WHERE c.user_id = $1
       AND c.status = 'active'
     LIMIT 1`,
    [userId]
  );

  const active = activeRes.rows[0];
  if (!active) {
    return fail(
      404,
      "CART_EMPTY",
      "You have no active cart to remove items from.",
      "Add a dish before removing items."
    );
  }

  const deleted = await client.query(
    `DELETE FROM cart_items
     WHERE cart_id = $1
       AND dish_id = $2`,
    [active.id, dishId]
  );

  if (deleted.rowCount !== 1) {
    return fail(
      404,
      "ITEM_NOT_IN_CART",
      `Dish "${dishId}" is not in your active cart.`,
      "Call view_cart to see the dish_ids currently in your cart."
    );
  }

  await cancelPreviewsForCart(client, userId, active.id);

  const remainingRes = await client.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM cart_items WHERE cart_id = $1`,
    [active.id]
  );
  const remaining = remainingRes.rows[0]?.cnt ?? 0;

  let restoredNotice: CartRestoredNotice | null = null;

  if (remaining > 0) {
    await client.query(
      `UPDATE carts
       SET version = version + 1, updated_at = now()
       WHERE id = $1 AND user_id = $2`,
      [active.id, userId]
    );
  } else {
    // Emptying the active cart cancels it and restores the previous saved cart if one exists.
    await client.query(
      `UPDATE carts
       SET status = 'cancelled', version = version + 1, updated_at = now()
       WHERE id = $1 AND user_id = $2`,
      [active.id, userId]
    );

    if (active.previous_cart_id) {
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
        [active.previous_cart_id, userId]
      );

      const prev = prevRes.rows[0];
      if (prev) {
        const nextPrevId =
          prev.previous_cart_id === active.id ? null : prev.previous_cart_id;
        await client.query(
          `UPDATE carts
           SET status = 'active',
               previous_cart_id = $3,
               version = version + 1,
               updated_at = now()
           WHERE id = $1 AND user_id = $2`,
          [prev.id, userId, nextPrevId]
        );
        await cancelPreviewsForCart(client, userId, prev.id);

        restoredNotice = {
          cancelled_restaurant_id: active.restaurant_id,
          cancelled_restaurant_name: active.restaurant_name,
          restored_cart_id: prev.id,
          restored_restaurant_id: prev.restaurant_id,
          restored_restaurant_name: prev.restaurant_name,
          message: `Emptied and cancelled your cart from ${active.restaurant_name}. Restored your saved cart from ${prev.restaurant_name} and rechecked its safety and prices.`,
        };
      }
    }
  }

  const data = await buildRecheckedCartView(client, userId, profile, {
    now: options.now,
    enforceOpenHours: options.enforceOpenHours,
    restored: restoredNotice,
  });

  return { ok: true, data };
}

async function mutateCartItem(
  userId: string,
  input: CartItemMutationInput,
  mode: "add" | "set",
  options?: CartOptions
): Promise<CartOperationResult> {
  const now = options?.now ?? new Date();
  const enforceOpenHours = options?.enforceOpenHours ?? isOpenHoursEnforced();

  const pool = getPool();
  const client = await pool.connect();
  let inTx = false;

  try {
    await client.query("BEGIN");
    inTx = true;

    const locked = await lockUserRow(client, userId);
    if (!locked) {
      await client.query("ROLLBACK");
      inTx = false;
      return fail(401, "UNAUTHORIZED", "User not found.", "Log in again.");
    }

    const profile = await loadProfile(client, userId);

    // quantity === 0 removes the item from the user's active cart (and restores previous saved cart if emptied)
    if (input.quantity === 0) {
      const removed = await removeDishFromActiveCartTx(
        client,
        userId,
        input.dish_id,
        profile,
        { now, enforceOpenHours }
      );
      if (!removed.ok) {
        await client.query("ROLLBACK");
        inTx = false;
        return removed;
      }
      await client.query("COMMIT");
      inTx = false;
      return removed;
    }

    if (!profile) {
      await client.query("ROLLBACK");
      inTx = false;
      return fail(
        400,
        "PROFILE_REQUIRED",
        "Complete your profile (city, diet, allergens) before adding items to your cart.",
        "Save your profile at /profile before ordering."
      );
    }

    // Condition 2 & 3: block adding new items while an explicit unrecognised allergy word is pending.
    if ((profile.unmapped_allergens ?? []).length > 0) {
      const err = buildUnmappedAllergenError(profile.unmapped_allergens);
      await client.query("ROLLBACK");
      inTx = false;
      return fail(400, err.code, err.message, err.next_step, false, [err]);
    }

    const baseAllergens = effectiveAllergensFromProfile(profile);
    const allergenResolution = resolveEffectiveAllergens(
      baseAllergens,
      input.extra_allergens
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

    const dishRes = await client.query<DishWithRestaurantRow>(
      `SELECT
         d.id AS dish_id,
         d.name AS dish_name,
         d.veg_type,
         d.jain_friendly,
         d.spice_level,
         d.allergens,
         d.price,
         d.prep_minutes,
         r.id AS restaurant_id,
         r.name AS restaurant_name,
         r.city AS restaurant_city,
         r.cuisine AS restaurant_cuisine,
         r.lat AS restaurant_lat,
         r.lng AS restaurant_lng,
         r.open_hours AS restaurant_open_hours,
         r.is_open AS restaurant_is_open
       FROM dishes d
       JOIN restaurants r ON r.id = d.restaurant_id
       WHERE d.id = $1
       LIMIT 1`,
      [input.dish_id]
    );

    const dish = dishRes.rows[0];
    if (!dish) {
      await client.query("ROLLBACK");
      inTx = false;
      return fail(
        404,
        "DISH_NOT_FOUND",
        `Dish "${input.dish_id}" was not found.`,
        "Use get_menu to get a valid dish_id."
      );
    }

    // Call unified safety gate for every added/updated dish.
    const safety = evaluateOrderSafety({
      restaurant: {
        id: dish.restaurant_id,
        name: dish.restaurant_name,
        city: dish.restaurant_city,
        open_hours: dish.restaurant_open_hours,
        is_open: dish.restaurant_is_open,
      },
      dish: {
        name: dish.dish_name,
        veg_type: dish.veg_type,
        jain_friendly: dish.jain_friendly,
        allergens: dish.allergens ?? [],
      },
      user: {
        city: profile.city,
        diet: effectiveDietFromProfile(profile),
        allergens: baseAllergens,
      },
      extraDiet: input.extra_diet ?? null,
      extraAllergens: allergenResolution.allergens,
      now,
      enforceOpenHours,
    });

    if (!safety.allowed && safety.rejection) {
      await client.query("ROLLBACK");
      inTx = false;
      return fail(
        httpStatusForRejection(safety.rejection.code),
        safety.rejection.code,
        safety.rejection.message,
        safety.rejection.next_step,
        false,
        safety.rejections
      );
    }

    // Find current active cart for this user.
    const activeRes = await client.query<{
      id: string;
      restaurant_id: string;
      restaurant_name: string;
      version: number;
    }>(
      `SELECT c.id, c.restaurant_id, r.name AS restaurant_name, c.version
       FROM carts c
       JOIN restaurants r ON r.id = c.restaurant_id
       WHERE c.user_id = $1
         AND c.status = 'active'
       LIMIT 1`,
      [userId]
    );

    let targetCartId: string;
    let isBrandNewCart = false;
    let switchedNotice: CartSwitchNotice | null = null;
    const currentActive = activeRes.rows[0];

    if (currentActive && currentActive.restaurant_id === dish.restaurant_id) {
      targetCartId = currentActive.id;
    } else {
      let prevCartId: string | null = null;
      if (currentActive) {
        // Save the old active cart and cancel any active preview on it.
        await cancelPreviewsForCart(client, userId, currentActive.id);
        await client.query(
          `UPDATE carts
           SET status = 'saved', version = version + 1, updated_at = now()
           WHERE id = $1 AND user_id = $2`,
          [currentActive.id, userId]
        );
        prevCartId = currentActive.id;
      }

      // Check if a saved cart already exists for the target restaurant.
      const savedRes = await client.query<{ id: string }>(
        `SELECT id
         FROM carts
         WHERE user_id = $1
           AND restaurant_id = $2
           AND status = 'saved'
         LIMIT 1`,
        [userId, dish.restaurant_id]
      );

      if (savedRes.rows[0]) {
        targetCartId = savedRes.rows[0].id;
        await client.query(
          `UPDATE carts
           SET status = 'active',
               previous_cart_id = $3,
               version = version + 1,
               updated_at = now()
           WHERE id = $1 AND user_id = $2`,
          [targetCartId, userId, prevCartId]
        );
        await cancelPreviewsForCart(client, userId, targetCartId);

        if (currentActive) {
          switchedNotice = {
            from_restaurant_id: currentActive.restaurant_id,
            from_restaurant_name: currentActive.restaurant_name,
            to_restaurant_id: dish.restaurant_id,
            to_restaurant_name: dish.restaurant_name,
            reopened_saved_cart: true,
            message: `Saved your cart from ${currentActive.restaurant_name} and reopened your saved cart from ${dish.restaurant_name}.`,
          };
        }
      } else {
        const createdRes = await client.query<{ id: string }>(
          `INSERT INTO carts (user_id, restaurant_id, status, previous_cart_id, version, created_at, updated_at)
           VALUES ($1, $2, 'active', $3, 1, now(), now())
           RETURNING id`,
          [userId, dish.restaurant_id, prevCartId]
        );
        targetCartId = createdRes.rows[0].id;
        isBrandNewCart = true;

        if (currentActive) {
          switchedNotice = {
            from_restaurant_id: currentActive.restaurant_id,
            from_restaurant_name: currentActive.restaurant_name,
            to_restaurant_id: dish.restaurant_id,
            to_restaurant_name: dish.restaurant_name,
            reopened_saved_cart: false,
            message: `Saved your cart from ${currentActive.restaurant_name} and started a new cart for ${dish.restaurant_name}.`,
          };
        }
      }
    }

    if (mode === "add") {
      const existingItem = await client.query<{ quantity: number }>(
        `SELECT quantity FROM cart_items WHERE cart_id = $1 AND dish_id = $2`,
        [targetCartId, dish.dish_id]
      );
      const nextQty = (existingItem.rows[0]?.quantity ?? 0) + input.quantity;
      if (nextQty > MAX_ITEM_QUANTITY) {
        await client.query("ROLLBACK");
        inTx = false;
        return fail(
          400,
          "QUANTITY_LIMIT_EXCEEDED",
          `Quantity for "${dish.dish_name}" (${dish.dish_id}) cannot exceed ${MAX_ITEM_QUANTITY}.`,
          `Choose a smaller quantity (current: ${existingItem.rows[0]?.quantity ?? 0}).`
        );
      }

      await client.query(
        `INSERT INTO cart_items (cart_id, restaurant_id, dish_id, quantity, added_at, updated_at)
         VALUES ($1, $2, $3, $4, now(), now())
         ON CONFLICT (cart_id, dish_id) DO UPDATE SET
           quantity = cart_items.quantity + EXCLUDED.quantity,
           updated_at = now()`,
        [targetCartId, dish.restaurant_id, dish.dish_id, input.quantity]
      );
    } else {
      await client.query(
        `INSERT INTO cart_items (cart_id, restaurant_id, dish_id, quantity, added_at, updated_at)
         VALUES ($1, $2, $3, $4, now(), now())
         ON CONFLICT (cart_id, dish_id) DO UPDATE SET
           quantity = EXCLUDED.quantity,
           updated_at = now()`,
        [targetCartId, dish.restaurant_id, dish.dish_id, input.quantity]
      );
    }

    if (!isBrandNewCart && !switchedNotice) {
      await client.query(
        `UPDATE carts
         SET version = version + 1, updated_at = now()
         WHERE id = $1 AND user_id = $2`,
        [targetCartId, userId]
      );
    }

    await cancelPreviewsForCart(client, userId, targetCartId);

    const data = await buildRecheckedCartView(client, userId, profile, {
      now,
      enforceOpenHours,
      switched: switchedNotice,
      extraDiet: input.extra_diet ?? null,
      extraAllergens: allergenResolution.allergens,
    });

    await client.query("COMMIT");
    inTx = false;
    return { ok: true, data };
  } catch {
    if (inTx) {
      await client.query("ROLLBACK").catch(() => {});
    }
    return fail(
      500,
      "CART_ERROR",
      "Could not update cart.",
      "Retry the request in a moment.",
      true
    );
  } finally {
    client.release();
  }
}

export async function addToCart(
  userId: string,
  input: CartItemMutationInput,
  options?: CartOptions
): Promise<CartOperationResult> {
  return mutateCartItem(userId, input, "add", options);
}

export async function setCartItemQuantity(
  userId: string,
  input: CartItemMutationInput,
  options?: CartOptions
): Promise<CartOperationResult> {
  return mutateCartItem(userId, input, "set", options);
}

export async function viewCart(
  userId: string,
  options?: CartOptions
): Promise<CartOperationResult> {
  const now = options?.now ?? new Date();
  const enforceOpenHours = options?.enforceOpenHours ?? isOpenHoursEnforced();

  const pool = getPool();
  const client = await pool.connect();
  try {
    const profile = await loadProfile(client, userId);
    const data = await buildRecheckedCartView(client, userId, profile, {
      now,
      enforceOpenHours,
    });
    return { ok: true, data };
  } catch {
    return fail(
      500,
      "CART_ERROR",
      "Could not load cart.",
      "Retry the request in a moment.",
      true
    );
  } finally {
    client.release();
  }
}
