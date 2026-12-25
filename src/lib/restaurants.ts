import { z } from "zod";
import { CITIES, type City } from "@/lib/allergens";
import { getPool } from "@/lib/db";
import {
  ASSUMED_SPEED_LABEL,
  calculateEta,
  CITY_CENTRES,
  resolveEtaLocation,
  TRAVEL_MINUTES_PER_KM,
  type Coordinates,
  type LocationSource,
  type UserLocationInput,
} from "@/lib/eta";
import {
  checkRestaurantOrderable,
  getIstTimeInfo,
  isOpenHoursEnforced,
} from "@/lib/safety";

const CITY_LOOKUP = new Map<string, City>(
  CITIES.map((city) => [city.toLowerCase(), city])
);

function normalizeCityInput(value: string): City | undefined {
  return CITY_LOOKUP.get(value.trim().toLowerCase());
}

export const CUISINES = [
  "Biryani",
  "Chinese",
  "Desserts",
  "Healthy",
  "North Indian",
  "Seafood",
  "South Indian",
  "Street Food",
] as const;

const CUISINE_ALIASES: Record<string, (typeof CUISINES)[number]> = {
  biryani: "Biryani",
  biryanis: "Biryani",
  chinese: "Chinese",
  desert: "Desserts",
  deserts: "Desserts",
  dessert: "Desserts",
  desserts: "Desserts",
  sweet: "Desserts",
  sweets: "Desserts",
  healthy: "Healthy",
  "north indian": "North Indian",
  northindian: "North Indian",
  seafood: "Seafood",
  "sea food": "Seafood",
  "south indian": "South Indian",
  southindian: "South Indian",
  "street food": "Street Food",
  streetfood: "Street Food",
};

/**
 * Pure food-category labels that do not appear as dish names in the catalog.
 * Excludes "biryani" because biryani is also a real dish-name substring.
 */
const CATEGORY_ONLY_ALIASES: Record<string, (typeof CUISINES)[number]> = {
  chinese: "Chinese",
  desert: "Desserts",
  deserts: "Desserts",
  dessert: "Desserts",
  desserts: "Desserts",
  sweet: "Desserts",
  sweets: "Desserts",
  healthy: "Healthy",
  "north indian": "North Indian",
  northindian: "North Indian",
  seafood: "Seafood",
  "sea food": "Seafood",
  "south indian": "South Indian",
  southindian: "South Indian",
  "street food": "Street Food",
  streetfood: "Street Food",
};

function normalizeCategoryKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s_-]+/g, " ");
}

/** Normalizes singular/plural/spacing variants of known cuisines; leaves unknown values untouched. */
export function normalizeCuisine(raw: string): string {
  const key = normalizeCategoryKey(raw);
  return CUISINE_ALIASES[key] ?? raw.trim();
}

/** If a string is a pure food-category label (e.g. "dessert", "seafood"), returns the canonical cuisine. */
export function resolveCategoryFromDishName(raw: string): string | null {
  const key = normalizeCategoryKey(raw);
  return CATEGORY_ONLY_ALIASES[key] ?? null;
}

/**
 * Maps food categories passed in either `cuisine` or `dish_name` to canonical `cuisine`.
 * Never relaxes any safety, city, price, ETA, or explicit non-category dish filter.
 */
export function normalizeSearchCategoryFilters(filters: {
  cuisine?: string;
  dish_name?: string;
}): { cuisine?: string; dish_name?: string } {
  let cuisine = filters.cuisine ? normalizeCuisine(filters.cuisine) : undefined;
  let dishName = filters.dish_name?.trim() || undefined;

  if (dishName) {
    const mappedCategory = resolveCategoryFromDishName(dishName);
    if (mappedCategory) {
      if (!cuisine) {
        cuisine = mappedCategory;
        dishName = undefined;
      } else if (cuisine.toLowerCase() === mappedCategory.toLowerCase()) {
        dishName = undefined;
      }
    }
  }

  return { cuisine, dish_name: dishName };
}

export const restaurantSearchInputSchema = z.object({
  city: z
    .string()
    .trim()
    .transform((val, ctx) => {
      const normalized = normalizeCityInput(val);
      if (!normalized) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `city must be one of: ${CITIES.join(", ")}.`,
        });
        return z.NEVER;
      }
      return normalized;
    })
    .optional(),
  cuisine: z
    .string()
    .trim()
    .min(1, "cuisine cannot be empty.")
    .max(64, "cuisine is too long.")
    .optional(),
  restaurant_name: z
    .string()
    .trim()
    .min(1, "restaurant_name cannot be empty.")
    .max(80, "restaurant_name is too long.")
    .optional(),
  dish_name: z
    .string()
    .trim()
    .min(1, "dish_name cannot be empty.")
    .max(80, "dish_name is too long.")
    .optional(),
  veg: z.boolean().optional(),
  price: z
    .number()
    .int("price must be a whole number (price_band 1-3).")
    .min(1, "price must be between 1 and 3.")
    .max(3, "price must be between 1 and 3.")
    .optional(),
  rating: z
    .number()
    .finite("rating must be a valid number.")
    .min(0, "rating must be between 0 and 5.")
    .max(5, "rating must be between 0 and 5.")
    .optional(),
  max_eta: z
    .number()
    .int("max_eta must be a whole number in minutes.")
    .min(1, "max_eta must be at least 1 minute.")
    .optional(),
  include_closed: z.boolean().default(false),
  limit: z
    .number()
    .int("limit must be a whole number.")
    .min(1, "limit must be at least 1.")
    .max(120, "limit cannot exceed 120.")
    .default(50),
});

export type RestaurantSearchInput = z.output<typeof restaurantSearchInputSchema>;

export interface RestaurantSearchOptions {
  now?: Date;
  enforceOpenHours?: boolean;
}

export interface RestaurantSearchItem {
  id: string;
  name: string;
  city: City;
  cuisine: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  open_by_hours: boolean;
  can_order: boolean;
  closed_reason: string | null;
  price_band: number;
  has_veg_dish: boolean;
  min_prep_minutes: number | null;
  distance_km: number;
  travel_minutes: number;
  eta_minutes: number | null;
  location_source: LocationSource;
  assumed_speed: string;
}

export interface RestaurantSearchResult {
  restaurants: RestaurantSearchItem[];
  total: number;
  filters: {
    city: City | null;
    cuisine: string | null;
    restaurant_name: string | null;
    dish_name: string | null;
    veg: boolean | null;
    price: number | null;
    rating: number | null;
    max_eta: number | null;
    include_closed: boolean;
    limit: number;
  };
  eta_meta: {
    location_source: LocationSource;
    assumed_speed: string;
    travel_minutes_per_km: number;
    reference_point: Coordinates | null;
  };
  hours_meta: {
    enforced: boolean;
    ist_time: string;
  };
  empty_reason: string | null;
}

interface RestaurantRow {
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
  has_veg_dish: boolean;
  min_prep_minutes: number | null;
}

function describeFilters(input: RestaurantSearchInput, istTime: string): string {
  const parts: string[] = [];
  if (input.city) parts.push(`city="${input.city}"`);
  if (input.cuisine) parts.push(`cuisine="${input.cuisine}"`);
  if (input.restaurant_name) parts.push(`restaurant_name~="${input.restaurant_name}"`);
  if (input.dish_name) parts.push(`dish_name~="${input.dish_name}"`);
  if (input.veg === true) parts.push("veg=true");
  if (input.price !== undefined) parts.push(`price_band<=${input.price}`);
  if (input.rating !== undefined) parts.push(`rating>=${input.rating}`);
  if (input.max_eta !== undefined) parts.push(`max_eta<=${input.max_eta}`);
  if (!input.include_closed) parts.push(`open_now(${istTime} IST)`);
  return parts.length > 0 ? parts.join(", ") : "no filters";
}

function buildWhereClause(input: RestaurantSearchInput): {
  whereSql: string;
  params: unknown[];
} {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (input.city) {
    params.push(input.city);
    clauses.push(`r.city = $${params.length}`);
  }

  // Always match the cuisine field, never the restaurant name.
  if (input.cuisine) {
    params.push(input.cuisine);
    clauses.push(`LOWER(r.cuisine) = LOWER($${params.length})`);
  }

  if (input.restaurant_name) {
    params.push(`%${input.restaurant_name}%`);
    clauses.push(`r.name ILIKE $${params.length}`);
  }

  if (input.dish_name) {
    params.push(`%${input.dish_name}%`);
    clauses.push(
      `EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = r.id AND d.name ILIKE $${params.length})`
    );
  }

  if (input.veg === true) {
    clauses.push(
      `EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = r.id AND d.veg_type = 'veg')`
    );
  }

  if (input.price !== undefined) {
    params.push(input.price);
    clauses.push(`r.price_band <= $${params.length}`);
  }

  if (input.rating !== undefined) {
    params.push(input.rating);
    clauses.push(`r.rating >= $${params.length}`);
  }

  return {
    whereSql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
    params,
  };
}

function enrichRow(
  row: RestaurantRow,
  userLocation: UserLocationInput | null | undefined,
  now: Date,
  enforceOpenHours: boolean
): RestaurantSearchItem {
  const origin = resolveEtaLocation(userLocation, row.city);
  const orderable = checkRestaurantOrderable(
    {
      id: row.id,
      name: row.name,
      city: row.city,
      open_hours: row.open_hours,
      is_open: row.is_open,
    },
    { now, enforceOpenHours }
  );

  if (row.min_prep_minutes === null) {
    return {
      id: row.id,
      name: row.name,
      city: row.city,
      cuisine: row.cuisine,
      lat: row.lat,
      lng: row.lng,
      rating: Number(row.rating),
      open_hours: row.open_hours,
      is_open: row.is_open,
      open_by_hours: orderable.open_by_hours,
      can_order: orderable.can_order,
      closed_reason: orderable.closed_reason,
      price_band: row.price_band,
      has_veg_dish: row.has_veg_dish,
      min_prep_minutes: null,
      distance_km: 0,
      travel_minutes: 0,
      eta_minutes: null,
      location_source: origin.source,
      assumed_speed: ASSUMED_SPEED_LABEL,
    };
  }

  const eta = calculateEta(
    row.min_prep_minutes,
    { lat: row.lat, lng: row.lng },
    origin
  );

  return {
    id: row.id,
    name: row.name,
    city: row.city,
    cuisine: row.cuisine,
    lat: row.lat,
    lng: row.lng,
    rating: Number(row.rating),
    open_hours: row.open_hours,
    is_open: row.is_open,
    open_by_hours: orderable.open_by_hours,
    can_order: orderable.can_order,
    closed_reason: orderable.closed_reason,
    price_band: row.price_band,
    has_veg_dish: row.has_veg_dish,
    min_prep_minutes: eta.prep_minutes,
    distance_km: eta.distance_km,
    travel_minutes: eta.travel_minutes,
    eta_minutes: eta.eta_minutes,
    location_source: eta.location_source,
    assumed_speed: eta.assumed_speed,
  };
}

/**
 * Shared restaurant search for API routes, MCP search_restaurants, and Genie.
 * Never selects or returns restaurant descriptions.
 */
export async function searchRestaurants(
  rawInput: RestaurantSearchInput,
  userLocation?: UserLocationInput | null,
  options?: RestaurantSearchOptions
): Promise<RestaurantSearchResult> {
  const normalizedCats = normalizeSearchCategoryFilters({
    cuisine: rawInput.cuisine,
    dish_name: rawInput.dish_name,
  });
  const input: RestaurantSearchInput = {
    ...rawInput,
    cuisine: normalizedCats.cuisine,
    dish_name: normalizedCats.dish_name,
  };
  const now = options?.now ?? new Date();
  const enforceOpenHours = options?.enforceOpenHours ?? isOpenHoursEnforced();
  const { label: istTime } = getIstTimeInfo(now);

  const pool = getPool();
  const { whereSql, params } = buildWhereClause(input);

  const rowsResult = await pool.query<RestaurantRow>(
    `SELECT
       r.id,
       r.name,
       r.city,
       r.cuisine,
       r.lat,
       r.lng,
       r.rating,
       r.open_hours,
       r.is_open,
       r.price_band,
       EXISTS (
         SELECT 1
         FROM dishes d
         WHERE d.restaurant_id = r.id
           AND d.veg_type = 'veg'
       ) AS has_veg_dish,
       (
         SELECT MIN(d.prep_minutes)::int
         FROM dishes d
         WHERE d.restaurant_id = r.id
       ) AS min_prep_minutes
     FROM restaurants r
     ${whereSql}
     ORDER BY r.is_open DESC, r.rating DESC, r.id ASC`,
    params
  );

  const enrichedAll = rowsResult.rows.map((row) =>
    enrichRow(row, userLocation, now, enforceOpenHours)
  );
  // Show orderable restaurants first when closed restaurants are included.
  enrichedAll.sort((a, b) => {
    if (a.can_order !== b.can_order) return a.can_order ? -1 : 1;
    if (a.rating !== b.rating) return b.rating - a.rating;
    return a.id.localeCompare(b.id);
  });

  const matchingEta =
    input.max_eta !== undefined
      ? enrichedAll.filter(
          (item) => item.eta_minutes !== null && item.eta_minutes <= input.max_eta!
        )
      : enrichedAll;

  const openMatchingBase = enrichedAll.filter((item) => item.can_order);
  const filtered = input.include_closed
    ? matchingEta
    : matchingEta.filter((item) => item.can_order);

  const total = filtered.length;
  const restaurants = filtered.slice(0, input.limit);

  const effectiveCity = input.city ?? userLocation?.city ?? null;
  let etaMetaSource: LocationSource = "city_centre";
  let etaMetaPoint: Coordinates | null = null;
  if (effectiveCity) {
    const resolved = resolveEtaLocation(userLocation, effectiveCity);
    etaMetaSource = resolved.source;
    etaMetaPoint = resolved.coords;
  } else if (
    userLocation &&
    userLocation.address_lat !== null &&
    userLocation.address_lng !== null
  ) {
    etaMetaSource = "saved_address";
    etaMetaPoint = {
      lat: userLocation.address_lat,
      lng: userLocation.address_lng,
    };
  } else if (input.city) {
    etaMetaPoint = CITY_CENTRES[input.city];
  }

  let emptyReason: string | null = null;
  if (total === 0) {
    const filterSummary = describeFilters(input, istTime);
    const fastestAvailable = openMatchingBase
      .map((item) => item.eta_minutes)
      .filter((v): v is number => v !== null)
      .sort((a, b) => a - b)[0];

    if (
      input.max_eta !== undefined &&
      openMatchingBase.length > 0 &&
      fastestAvailable !== undefined
    ) {
      emptyReason = `No restaurants matched ${filterSummary}. Fastest matching open restaurant ETA is ${fastestAvailable} min (assumed ${ASSUMED_SPEED_LABEL}).`;
    } else if (!input.include_closed && matchingEta.length > 0) {
      const closedByFlag = matchingEta.filter((item) => !item.is_open).length;
      const closedByHours = matchingEta.filter(
        (item) => item.is_open && !item.open_by_hours
      ).length;
      const parts: string[] = [];
      if (closedByFlag > 0) parts.push(`${closedByFlag} marked closed`);
      if (closedByHours > 0)
        parts.push(`${closedByHours} outside opening hours at ${istTime} IST`);
      emptyReason = `No open restaurants matched ${filterSummary}. ${matchingEta.length} matching restaurant(s) cannot take orders (${parts.join(", ")}).`;
    } else {
      emptyReason = `No restaurants matched ${filterSummary}.`;
    }
  }

  return {
    restaurants,
    total,
    filters: {
      city: input.city ?? null,
      cuisine: input.cuisine ?? null,
      restaurant_name: input.restaurant_name ?? null,
      dish_name: input.dish_name ?? null,
      veg: input.veg ?? null,
      price: input.price ?? null,
      rating: input.rating ?? null,
      max_eta: input.max_eta ?? null,
      include_closed: input.include_closed,
      limit: input.limit,
    },
    eta_meta: {
      location_source: etaMetaSource,
      assumed_speed: ASSUMED_SPEED_LABEL,
      travel_minutes_per_km: TRAVEL_MINUTES_PER_KM,
      reference_point: etaMetaPoint,
    },
    hours_meta: {
      enforced: enforceOpenHours,
      ist_time: istTime,
    },
    empty_reason: emptyReason,
  };
}
