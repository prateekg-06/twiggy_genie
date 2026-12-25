import { z } from "zod";
import {
  CANONICAL_ALLERGENS,
  DIETS,
  mapAllergens,
  type Allergen,
  type City,
  type Diet,
} from "@/lib/allergens";
import { getPool } from "@/lib/db";
import {
  ASSUMED_SPEED_LABEL,
  calculateEta,
  resolveEtaLocation,
  TRAVEL_MINUTES_PER_KM,
  type Coordinates,
  type LocationSource,
  type UserLocationInput,
} from "@/lib/eta";
import {
  checkDishSafety,
  checkRestaurantOrderable,
  mergeAllergens,
  stricterDiet,
  type ToolError,
  type VegType,
} from "@/lib/safety";

export const menuFilterInputSchema = z
  .object({
    diet: z
      .enum(DIETS, {
        error: `diet must be one of: ${DIETS.join(", ")}.`,
      })
      .optional(),
    exclude_allergens: z
      .array(z.string().max(64))
      .max(50, "Too many allergen entries.")
      .default([]),
    min_spice: z
      .number()
      .int("min_spice must be a whole number between 0 and 5.")
      .min(0, "min_spice must be between 0 and 5.")
      .max(5, "min_spice must be between 0 and 5.")
      .optional(),
    max_price: z
      .number()
      .int("max_price must be a whole number in rupees.")
      .positive("max_price must be greater than 0.")
      .optional(),
    max_eta: z
      .number()
      .int("max_eta must be a whole number in minutes.")
      .positive("max_eta must be at least 1 minute.")
      .optional(),
  })
  .superRefine((data, ctx) => {
    const mapped = mapAllergens(data.exclude_allergens);
    if (!mapped.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["exclude_allergens"],
        message: `Unrecognized allergen(s): ${mapped.unknown.join(", ")}. Allowed categories: ${CANONICAL_ALLERGENS.join(", ")}.`,
      });
    }
  })
  .transform((data) => {
    const mapped = mapAllergens(data.exclude_allergens);
    return {
      diet: data.diet,
      exclude_allergens: mapped.ok ? mapped.allergens : ([] as Allergen[]),
      min_spice: data.min_spice,
      max_price: data.max_price,
      max_eta: data.max_eta,
    };
  });

export type MenuFilterInput = z.output<typeof menuFilterInputSchema>;

export interface MenuUserContext {
  diet: Diet;
  allergens: readonly Allergen[];
  location: UserLocationInput;
}

export interface GetMenuOptions {
  now?: Date;
  enforceOpenHours?: boolean;
}

export interface MenuDishItem {
  dish_id: string;
  name: string;
  price: number;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  prep_minutes: number;
  rating: number;
  eta_minutes: number;
  warnings: string[];
}

export interface MenuRestaurantInfo {
  id: string;
  name: string;
  city: City;
  cuisine: string;
  rating: number;
  open_hours: string;
  is_open: boolean;
  open_by_hours: boolean;
  can_order: boolean;
  price_band: number;
  closed_reason: string | null;
  rejection: ToolError | null;
}

export type GetMenuResult =
  | { found: false }
  | {
      found: true;
      restaurant: MenuRestaurantInfo;
      applied_filters: {
        diet: Diet | null;
        profile_diet: Diet | null;
        requested_diet: Diet | null;
        exclude_allergens: Allergen[];
        profile_allergens: Allergen[];
        requested_exclude_allergens: Allergen[];
        min_spice: number | null;
        max_price: number | null;
        max_eta: number | null;
      };
      eta_meta: {
        location_source: LocationSource;
        assumed_speed: string;
        travel_minutes_per_km: number;
        reference_point: Coordinates;
      };
      hours_meta: {
        enforced: boolean;
        ist_time: string;
      };
      dishes: MenuDishItem[];
      total: number;
      empty_reason: string | null;
    };

interface RestaurantMenuRow {
  id: string;
  name: string;
  city: City;
  cuisine: string;
  lat: number;
  lng: number;
  rating: string | number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

interface DishRow {
  id: string;
  name: string;
  price: number;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  prep_minutes: number;
  rating: string | number;
}

function describeAppliedFilters(
  diet: Diet | null,
  allergens: readonly Allergen[],
  input: MenuFilterInput
): string {
  const parts: string[] = [];
  if (diet) parts.push(`diet="${diet}"`);
  if (allergens.length > 0) parts.push(`exclude_allergens=[${allergens.join(", ")}]`);
  if (input.min_spice !== undefined) parts.push(`min_spice>=${input.min_spice}`);
  if (input.max_price !== undefined) parts.push(`max_price<=${input.max_price}`);
  if (input.max_eta !== undefined) parts.push(`max_eta<=${input.max_eta}`);
  return parts.length > 0 ? parts.join(", ") : "no filters";
}

/**
 * Shared menu retrieval and filtering for API routes, MCP get_menu, and Genie.
 * Never selects or returns restaurant descriptions.
 * Always enforces profile diet and allergens; request filters can only make them stricter.
 */
export async function getRestaurantMenu(
  restaurantId: string,
  input: MenuFilterInput,
  userContext?: MenuUserContext | null,
  options?: GetMenuOptions
): Promise<GetMenuResult> {
  const trimmedId = restaurantId.trim();
  if (!trimmedId) return { found: false };

  const pool = getPool();
  const restResult = await pool.query<RestaurantMenuRow>(
    `SELECT id, name, city, cuisine, lat, lng, rating, open_hours, is_open, price_band
     FROM restaurants
     WHERE id = $1
     LIMIT 1`,
    [trimmedId]
  );

  const restaurant = restResult.rows[0];
  if (!restaurant) {
    return { found: false };
  }

  const orderable = checkRestaurantOrderable(
    {
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      open_hours: restaurant.open_hours,
      is_open: restaurant.is_open,
    },
    {
      now: options?.now,
      enforceOpenHours: options?.enforceOpenHours,
    }
  );

  const dishResult = await pool.query<DishRow>(
    `SELECT id, name, price, veg_type, jain_friendly, spice_level, allergens, prep_minutes, rating
     FROM dishes
     WHERE restaurant_id = $1
     ORDER BY name ASC, id ASC`,
    [restaurant.id]
  );

  const origin = resolveEtaLocation(userContext?.location ?? null, restaurant.city);
  const profileDiet = userContext?.diet ?? null;
  const profileAllergens = userContext?.allergens ? [...userContext.allergens].sort() : [];

  const effectiveDiet = stricterDiet(profileDiet, input.diet ?? null);
  const effectiveAllergens = mergeAllergens(profileAllergens, input.exclude_allergens);

  const restaurantCoords: Coordinates = {
    lat: restaurant.lat,
    lng: restaurant.lng,
  };

  const dishes: MenuDishItem[] = [];
  for (const row of dishResult.rows) {
    const listedAllergens = row.allergens ?? [];
    const safety = checkDishSafety(
      {
        name: row.name,
        veg_type: row.veg_type,
        jain_friendly: row.jain_friendly,
        allergens: listedAllergens,
      },
      {
        diet: effectiveDiet,
        allergens: effectiveAllergens,
      }
    );
    if (!safety.allowed) continue;

    if (input.min_spice !== undefined && row.spice_level < input.min_spice) {
      continue;
    }
    if (input.max_price !== undefined && row.price > input.max_price) {
      continue;
    }

    const eta = calculateEta(row.prep_minutes, restaurantCoords, origin);
    if (input.max_eta !== undefined && eta.eta_minutes > input.max_eta) {
      continue;
    }

    dishes.push({
      dish_id: row.id,
      name: row.name,
      price: row.price,
      veg_type: row.veg_type,
      jain_friendly: row.jain_friendly,
      spice_level: row.spice_level,
      allergens: listedAllergens,
      prep_minutes: row.prep_minutes,
      rating: Number(row.rating),
      eta_minutes: eta.eta_minutes,
      warnings: safety.warnings,
    });
  }

  let emptyReason: string | null = null;
  if (dishes.length === 0) {
    const summary = describeAppliedFilters(effectiveDiet, effectiveAllergens, input);
    emptyReason = `No dishes at ${restaurant.name} (${restaurant.id}) matched ${summary}.`;
  }

  return {
    found: true,
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      rating: Number(restaurant.rating),
      open_hours: restaurant.open_hours,
      is_open: restaurant.is_open,
      open_by_hours: orderable.open_by_hours,
      can_order: orderable.can_order,
      price_band: restaurant.price_band,
      closed_reason: orderable.closed_reason,
      rejection: orderable.rejection,
    },
    applied_filters: {
      diet: effectiveDiet,
      profile_diet: profileDiet,
      requested_diet: input.diet ?? null,
      exclude_allergens: effectiveAllergens,
      profile_allergens: profileAllergens,
      requested_exclude_allergens: input.exclude_allergens,
      min_spice: input.min_spice ?? null,
      max_price: input.max_price ?? null,
      max_eta: input.max_eta ?? null,
    },
    eta_meta: {
      location_source: origin.source,
      assumed_speed: ASSUMED_SPEED_LABEL,
      travel_minutes_per_km: TRAVEL_MINUTES_PER_KM,
      reference_point: origin.coords,
    },
    hours_meta: {
      enforced: orderable.open_hours_enforced,
      ist_time: orderable.ist_time,
    },
    dishes,
    total: dishes.length,
    empty_reason: emptyReason,
  };
}

interface BatchedDishRow extends DishRow {
  restaurant_id: string;
}

/**
 * Batched dish filter for search_restaurants so all candidate restaurants are checked
 * in a single SQL query instead of one menu query per restaurant.
 * Always enforces profile diet and allergens; request filters can only make them stricter.
 */
export async function getFilteredDishesByRestaurants(
  restaurants: ReadonlyArray<{
    id: string;
    city: City;
    lat: number;
    lng: number;
  }>,
  input: MenuFilterInput & { dish_name?: string },
  userContext?: MenuUserContext | null
): Promise<Map<string, MenuDishItem[]>> {
  const resultMap = new Map<string, MenuDishItem[]>();
  if (restaurants.length === 0) return resultMap;

  const restById = new Map(restaurants.map((r) => [r.id, r]));
  const ids = restaurants.map((r) => r.id);
  const dishNeedle = input.dish_name?.trim().toLowerCase() ?? "";

  const pool = getPool();
  const dishResult = await pool.query<BatchedDishRow>(
    dishNeedle
      ? `SELECT restaurant_id, id, name, price, veg_type, jain_friendly, spice_level, allergens, prep_minutes, rating
         FROM dishes
         WHERE restaurant_id = ANY($1::text[])
           AND name ILIKE $2
         ORDER BY restaurant_id ASC, name ASC, id ASC`
      : `SELECT restaurant_id, id, name, price, veg_type, jain_friendly, spice_level, allergens, prep_minutes, rating
         FROM dishes
         WHERE restaurant_id = ANY($1::text[])
         ORDER BY restaurant_id ASC, name ASC, id ASC`,
    dishNeedle ? [ids, `%${dishNeedle}%`] : [ids]
  );

  const profileDiet = userContext?.diet ?? null;
  const profileAllergens = userContext?.allergens
    ? [...userContext.allergens].sort()
    : [];
  const effectiveDiet = stricterDiet(profileDiet, input.diet ?? null);
  const effectiveAllergens = mergeAllergens(
    profileAllergens,
    input.exclude_allergens
  );

  const originCache = new Map<string, ReturnType<typeof resolveEtaLocation>>();

  for (const row of dishResult.rows) {
    const rest = restById.get(row.restaurant_id);
    if (!rest) continue;

    const listedAllergens = row.allergens ?? [];
    const safety = checkDishSafety(
      {
        name: row.name,
        veg_type: row.veg_type,
        jain_friendly: row.jain_friendly,
        allergens: listedAllergens,
      },
      {
        diet: effectiveDiet,
        allergens: effectiveAllergens,
      }
    );
    if (!safety.allowed) continue;

    if (input.min_spice !== undefined && row.spice_level < input.min_spice) {
      continue;
    }
    if (input.max_price !== undefined && row.price > input.max_price) {
      continue;
    }

    let origin = originCache.get(rest.city);
    if (!origin) {
      origin = resolveEtaLocation(userContext?.location ?? null, rest.city);
      originCache.set(rest.city, origin);
    }

    const eta = calculateEta(
      row.prep_minutes,
      { lat: rest.lat, lng: rest.lng },
      origin
    );
    if (input.max_eta !== undefined && eta.eta_minutes > input.max_eta) {
      continue;
    }

    let list = resultMap.get(row.restaurant_id);
    if (!list) {
      list = [];
      resultMap.set(row.restaurant_id, list);
    }
    list.push({
      dish_id: row.id,
      name: row.name,
      price: row.price,
      veg_type: row.veg_type,
      jain_friendly: row.jain_friendly,
      spice_level: row.spice_level,
      allergens: listedAllergens,
      prep_minutes: row.prep_minutes,
      rating: Number(row.rating),
      eta_minutes: eta.eta_minutes,
      warnings: safety.warnings,
    });
  }

  return resultMap;
}
