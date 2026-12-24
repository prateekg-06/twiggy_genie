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

const CITY_LOOKUP = new Map<string, City>(
  CITIES.map((city) => [city.toLowerCase(), city])
);

function normalizeCityInput(value: string): City | undefined {
  return CITY_LOOKUP.get(value.trim().toLowerCase());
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
  can_order: boolean;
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

function describeFilters(input: RestaurantSearchInput): string {
  const parts: string[] = [];
  if (input.city) parts.push(`city="${input.city}"`);
  if (input.cuisine) parts.push(`cuisine="${input.cuisine}"`);
  if (input.veg === true) parts.push("veg=true");
  if (input.price !== undefined) parts.push(`price_band<=${input.price}`);
  if (input.rating !== undefined) parts.push(`rating>=${input.rating}`);
  if (input.max_eta !== undefined) parts.push(`max_eta<=${input.max_eta}`);
  if (!input.include_closed) parts.push("is_open=true");
  return parts.length > 0 ? parts.join(", ") : "no filters";
}

function buildWhereClause(
  input: RestaurantSearchInput,
  includeClosedOverride: boolean
): { whereSql: string; params: unknown[] } {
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

  if (!includeClosedOverride) {
    clauses.push(`r.is_open = TRUE`);
  }

  return {
    whereSql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
    params,
  };
}

function enrichRow(
  row: RestaurantRow,
  userLocation: UserLocationInput | null | undefined
): RestaurantSearchItem {
  const origin = resolveEtaLocation(userLocation, row.city);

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
      can_order: row.is_open,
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
    can_order: row.is_open,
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
  input: RestaurantSearchInput,
  userLocation?: UserLocationInput | null
): Promise<RestaurantSearchResult> {
  const pool = getPool();
  const { whereSql, params } = buildWhereClause(input, input.include_closed);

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

  const enrichedAll = rowsResult.rows.map((row) => enrichRow(row, userLocation));
  const filtered =
    input.max_eta !== undefined
      ? enrichedAll.filter(
          (item) => item.eta_minutes !== null && item.eta_minutes <= input.max_eta!
        )
      : enrichedAll;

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
    const filterSummary = describeFilters(input);
    const fastestAvailable = enrichedAll
      .map((item) => item.eta_minutes)
      .filter((v): v is number => v !== null)
      .sort((a, b) => a - b)[0];

    if (input.max_eta !== undefined && enrichedAll.length > 0 && fastestAvailable !== undefined) {
      emptyReason = `No restaurants matched ${filterSummary}. Fastest matching open restaurant ETA is ${fastestAvailable} min (assumed ${ASSUMED_SPEED_LABEL}).`;
    } else if (!input.include_closed) {
      const closedCheck = buildWhereClause(input, true);
      const closedRes = await pool.query<RestaurantRow>(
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
         ${closedCheck.whereSql}`,
        closedCheck.params
      );
      const closedEnriched = closedRes.rows
        .map((row) => enrichRow(row, userLocation))
        .filter((item) =>
          input.max_eta !== undefined
            ? item.eta_minutes !== null && item.eta_minutes <= input.max_eta!
            : true
        );
      if (closedEnriched.length > 0) {
        emptyReason = `No open restaurants matched ${filterSummary}. ${closedEnriched.length} matching restaurant(s) are currently closed and cannot take orders.`;
      } else {
        emptyReason = `No restaurants matched ${filterSummary}.`;
      }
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
    empty_reason: emptyReason,
  };
}
