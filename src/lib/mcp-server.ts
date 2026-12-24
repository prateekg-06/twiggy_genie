import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { DIETS, type City, type Diet } from "@/lib/allergens";
import { getRestaurantMenu, type MenuUserContext } from "@/lib/menu";
import type { ProfileData } from "@/lib/profile";
import { searchRestaurants } from "@/lib/restaurants";
import {
  resolveEffectiveAllergens,
  stricterDiet,
  type ToolError,
} from "@/lib/safety";

export interface McpToolErrorShape {
  code: string;
  message: string;
  retryable: boolean;
  next_step: string;
}

const ALLERGEN_NOTE =
  "Dishes are filtered against profile and requested diet and listed allergens (fish matched by dish name). Listed allergens reflect dataset labels only; always verify ingredients before ordering.";

const toolErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  retryable: z.boolean(),
  next_step: z.string(),
});

const dishSummarySchema = z.object({
  dish_id: z.string(),
  name: z.string(),
  price: z.number(),
  veg_type: z.enum(["veg", "egg", "nonveg"]),
  jain_friendly: z.boolean(),
  spice_level: z.number(),
  listed_allergens: z.array(z.string()),
  prep_minutes: z.number(),
  eta_minutes: z.number(),
  warnings: z.array(z.string()),
});

const menuDishSchema = dishSummarySchema.extend({
  rating: z.number(),
});

const searchRestaurantsInputShape = {
  city: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Optional city check. Must match the authenticated user's profile city; cross-city searches are rejected."),
  cuisine: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe("Exact cuisine field match (case-insensitive). Never matches restaurant name."),
  veg: z
    .boolean()
    .optional()
    .describe("If true, require at least one veg dish at the restaurant."),
  price: z
    .number()
    .int()
    .min(1)
    .max(3)
    .optional()
    .describe("Hard maximum restaurant price_band (1 to 3). Never relaxed automatically."),
  rating: z
    .number()
    .finite()
    .min(0)
    .max(5)
    .optional()
    .describe("Minimum restaurant rating (0 to 5)."),
  max_eta: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Hard maximum delivery ETA in minutes (prep + travel at 3 min/km). Applied to both restaurant and matching dishes."),
  diet: z
    .enum(DIETS)
    .optional()
    .describe("Optional stricter diet filter. Cannot loosen the user's profile diet."),
  exclude_allergens: z
    .array(z.string().max(64))
    .max(50)
    .optional()
    .describe("Additional allergen words to exclude. Can only add to profile allergens; unknown words are rejected."),
  min_spice: z
    .number()
    .int()
    .min(0)
    .max(5)
    .optional()
    .describe("Minimum dish spice_level (0 to 5). Use 3 for spicy."),
  max_price: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Hard maximum dish price in rupees. Never relaxed automatically."),
  include_closed: z
    .boolean()
    .optional()
    .describe("If true, include closed restaurants marked can_order=false with closed_reason."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe("Maximum number of restaurants to return (1 to 50, default 20)."),
};

const searchRestaurantsOutputShape = {
  profile_enforced: z.object({
    city: z.string(),
    diet: z.enum(DIETS),
    excluded_allergens: z.array(z.string()),
    note: z.string(),
  }),
  restaurants: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      city: z.string(),
      cuisine: z.string(),
      rating: z.number(),
      open_hours: z.string(),
      is_open: z.boolean(),
      open_by_hours: z.boolean(),
      can_order: z.boolean(),
      closed_reason: z.string().nullable(),
      price_band: z.number(),
      has_veg_dish: z.boolean(),
      min_prep_minutes: z.number().nullable(),
      distance_km: z.number(),
      travel_minutes: z.number(),
      eta_minutes: z.number().nullable(),
      location_source: z.enum(["saved_address", "city_centre"]),
      assumed_speed: z.string(),
      matching_dish_ids: z.array(z.string()),
      matching_dish_count: z.number(),
      matching_dishes: z.array(dishSummarySchema),
    })
  ),
  total: z.number(),
  applied_filters: z.object({
    city: z.string(),
    cuisine: z.string().nullable(),
    veg: z.boolean().nullable(),
    price: z.number().nullable(),
    rating: z.number().nullable(),
    max_eta: z.number().nullable(),
    diet: z.enum(DIETS),
    exclude_allergens: z.array(z.string()),
    min_spice: z.number().nullable(),
    max_price: z.number().nullable(),
    include_closed: z.boolean(),
    limit: z.number(),
  }),
  eta_meta: z.object({
    location_source: z.enum(["saved_address", "city_centre"]),
    assumed_speed: z.string(),
    travel_minutes_per_km: z.number(),
    reference_point: z
      .object({
        lat: z.number(),
        lng: z.number(),
      })
      .nullable(),
  }),
  hours_meta: z.object({
    enforced: z.boolean(),
    ist_time: z.string(),
  }),
  empty_reason: z.string().nullable(),
  ask_user: z.string().nullable(),
};

const getMenuInputShape = {
  restaurant_id: z
    .string()
    .trim()
    .min(1)
    .max(32)
    .describe("Restaurant ID (for example R001). Must be in the authenticated user's profile city."),
  diet: z
    .enum(DIETS)
    .optional()
    .describe("Optional stricter diet filter. Cannot loosen the user's profile diet."),
  exclude_allergens: z
    .array(z.string().max(64))
    .max(50)
    .optional()
    .describe("Additional allergen words to exclude. Can only add to profile allergens; unknown words are rejected."),
  min_spice: z
    .number()
    .int()
    .min(0)
    .max(5)
    .optional()
    .describe("Minimum dish spice_level (0 to 5). Use 3 for spicy."),
  max_price: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Hard maximum dish price in rupees. Never relaxed automatically."),
  max_eta: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Hard maximum dish ETA in minutes (dish prep_minutes + travel). Never relaxed automatically."),
};

const getMenuOutputShape = {
  profile_enforced: z.object({
    city: z.string(),
    diet: z.enum(DIETS),
    excluded_allergens: z.array(z.string()),
    note: z.string(),
  }),
  restaurant: z.object({
    id: z.string(),
    name: z.string(),
    city: z.string(),
    cuisine: z.string(),
    rating: z.number(),
    open_hours: z.string(),
    is_open: z.boolean(),
    open_by_hours: z.boolean(),
    can_order: z.boolean(),
    price_band: z.number(),
    closed_reason: z.string().nullable(),
    rejection: toolErrorSchema.nullable(),
  }),
  applied_filters: z.object({
    diet: z.enum(DIETS).nullable(),
    profile_diet: z.enum(DIETS).nullable(),
    requested_diet: z.enum(DIETS).nullable(),
    exclude_allergens: z.array(z.string()),
    profile_allergens: z.array(z.string()),
    requested_exclude_allergens: z.array(z.string()),
    min_spice: z.number().nullable(),
    max_price: z.number().nullable(),
    max_eta: z.number().nullable(),
  }),
  eta_meta: z.object({
    location_source: z.enum(["saved_address", "city_centre"]),
    assumed_speed: z.string(),
    travel_minutes_per_km: z.number(),
    reference_point: z.object({
      lat: z.number(),
      lng: z.number(),
    }),
  }),
  hours_meta: z.object({
    enforced: z.boolean(),
    ist_time: z.string(),
  }),
  dishes: z.array(menuDishSchema),
  total: z.number(),
  empty_reason: z.string().nullable(),
  ask_user: z.string().nullable(),
};

function toolErrorResponse(error: McpToolErrorShape | ToolError) {
  const payload = {
    error: {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      next_step: error.next_step,
    },
  };
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
  };
}

function toolOkResponse<T extends Record<string, unknown>>(payload: T) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function buildMenuUserContext(profile: ProfileData): MenuUserContext {
  return {
    diet: profile.diet,
    allergens: profile.allergens ?? [],
    location: {
      city: profile.city,
      address_lat: profile.address_lat,
      address_lng: profile.address_lng,
    },
  };
}

export function createTwiggyMcpServer(
  profile: ProfileData,
  options?: { now?: Date; enforceOpenHours?: boolean }
): McpServer {
  const server = new McpServer({
    name: "twiggy-genie",
    version: "0.1.0",
  });

  const userContext = buildMenuUserContext(profile);

  server.registerTool(
    "search_restaurants",
    {
      title: "Search restaurants",
      description:
        "Search restaurants in the authenticated user's profile city with cuisine, veg, price_band, rating, ETA, and dish-level filters. Always enforces profile city, diet, and listed allergens (plus fish by dish name) and returns matching dish_ids. Never returns restaurant descriptions and never relaxes price or ETA limits automatically.",
      inputSchema: searchRestaurantsInputShape,
      outputSchema: searchRestaurantsOutputShape,
    },
    async (args) => {
      if (
        args.city !== undefined &&
        args.city.trim().toLowerCase() !== profile.city.toLowerCase()
      ) {
        return toolErrorResponse({
          code: "CITY_MISMATCH",
          message: `Cannot search "${args.city}". Your profile city is ${profile.city}.`,
          retryable: false,
          next_step: `Search within ${profile.city} or update your city in your profile.`,
        });
      }

      const allergenRes = resolveEffectiveAllergens(
        profile.allergens,
        args.exclude_allergens
      );
      if (!allergenRes.ok) {
        return toolErrorResponse(allergenRes.error);
      }

      const effectiveDiet = (stricterDiet(profile.diet, args.diet ?? null) ??
        profile.diet) as Diet;
      const effectiveAllergens = allergenRes.allergens;
      const includeClosed = args.include_closed ?? false;
      const limit = args.limit ?? 20;

      const searchRes = await searchRestaurants(
        {
          city: profile.city as City,
          cuisine: args.cuisine,
          veg: args.veg,
          price: args.price,
          rating: args.rating,
          max_eta: args.max_eta,
          include_closed: includeClosed,
          limit: 120,
        },
        userContext.location,
        options
      );

      const matchedRestaurants = [];
      for (const rest of searchRes.restaurants) {
        const menuRes = await getRestaurantMenu(
          rest.id,
          {
            diet: effectiveDiet,
            exclude_allergens: effectiveAllergens,
            min_spice: args.min_spice,
            max_price: args.max_price,
            max_eta: args.max_eta,
          },
          userContext,
          options
        );
        if (!menuRes.found || menuRes.total === 0) {
          continue;
        }

        matchedRestaurants.push({
          id: rest.id,
          name: rest.name,
          city: rest.city,
          cuisine: rest.cuisine,
          rating: rest.rating,
          open_hours: rest.open_hours,
          is_open: rest.is_open,
          open_by_hours: rest.open_by_hours,
          can_order: rest.can_order,
          closed_reason: rest.closed_reason,
          price_band: rest.price_band,
          has_veg_dish: rest.has_veg_dish,
          min_prep_minutes: rest.min_prep_minutes,
          distance_km: rest.distance_km,
          travel_minutes: rest.travel_minutes,
          eta_minutes: rest.eta_minutes,
          location_source: rest.location_source,
          assumed_speed: rest.assumed_speed,
          matching_dish_ids: menuRes.dishes.map((d) => d.dish_id),
          matching_dish_count: menuRes.total,
          matching_dishes: menuRes.dishes.map((d) => ({
            dish_id: d.dish_id,
            name: d.name,
            price: d.price,
            veg_type: d.veg_type,
            jain_friendly: d.jain_friendly,
            spice_level: d.spice_level,
            listed_allergens: d.allergens,
            prep_minutes: d.prep_minutes,
            eta_minutes: d.eta_minutes,
            warnings: d.warnings,
          })),
        });
      }

      const total = matchedRestaurants.length;
      const sliced = matchedRestaurants.slice(0, limit);

      let emptyReason: string | null = null;
      let askUser: string | null = null;
      if (total === 0) {
        if (searchRes.empty_reason) {
          emptyReason = searchRes.empty_reason;
        } else {
          const parts: string[] = [
            `city="${profile.city}"`,
            `diet="${effectiveDiet}"`,
          ];
          if (effectiveAllergens.length > 0) {
            parts.push(`exclude_allergens=[${effectiveAllergens.join(", ")}]`);
          }
          if (args.cuisine) parts.push(`cuisine="${args.cuisine}"`);
          if (args.price !== undefined) parts.push(`price_band<=${args.price}`);
          if (args.rating !== undefined) parts.push(`rating>=${args.rating}`);
          if (args.min_spice !== undefined) parts.push(`min_spice>=${args.min_spice}`);
          if (args.max_price !== undefined) parts.push(`max_price<=${args.max_price}`);
          if (args.max_eta !== undefined) parts.push(`max_eta<=${args.max_eta}`);
          emptyReason = `No restaurants had matching dishes under ${parts.join(", ")}. Limits were not relaxed automatically.`;
        }
        askUser =
          "No restaurants matched all of your filters. Would you like to relax a filter (such as cuisine, price limit, spice level, or delivery time limit)?";
      }

      return toolOkResponse({
        profile_enforced: {
          city: profile.city,
          diet: effectiveDiet,
          excluded_allergens: effectiveAllergens,
          note: ALLERGEN_NOTE,
        },
        restaurants: sliced,
        total,
        applied_filters: {
          city: profile.city,
          cuisine: args.cuisine ?? null,
          veg: args.veg ?? null,
          price: args.price ?? null,
          rating: args.rating ?? null,
          max_eta: args.max_eta ?? null,
          diet: effectiveDiet,
          exclude_allergens: effectiveAllergens,
          min_spice: args.min_spice ?? null,
          max_price: args.max_price ?? null,
          include_closed: includeClosed,
          limit,
        },
        eta_meta: searchRes.eta_meta,
        hours_meta: searchRes.hours_meta,
        empty_reason: emptyReason,
        ask_user: askUser,
      });
    }
  );

  server.registerTool(
    "get_menu",
    {
      title: "Get restaurant menu",
      description:
        "Get dishes from a restaurant in the authenticated user's profile city. Always enforces profile city, diet, and listed allergens (plus fish by dish name), includes curd and doubtful-Jain warnings, never returns descriptions, and never relaxes price or ETA limits automatically.",
      inputSchema: getMenuInputShape,
      outputSchema: getMenuOutputShape,
    },
    async (args) => {
      const allergenRes = resolveEffectiveAllergens(
        profile.allergens,
        args.exclude_allergens
      );
      if (!allergenRes.ok) {
        return toolErrorResponse(allergenRes.error);
      }

      const menuRes = await getRestaurantMenu(
        args.restaurant_id,
        {
          diet: args.diet,
          exclude_allergens: allergenRes.allergens,
          min_spice: args.min_spice,
          max_price: args.max_price,
          max_eta: args.max_eta,
        },
        userContext,
        options
      );

      if (!menuRes.found) {
        return toolErrorResponse({
          code: "RESTAURANT_NOT_FOUND",
          message: `Restaurant "${args.restaurant_id}" was not found.`,
          retryable: false,
          next_step: "Call search_restaurants to find a valid restaurant ID in your city.",
        });
      }

      if (menuRes.restaurant.city !== profile.city) {
        return toolErrorResponse({
          code: "CITY_MISMATCH",
          message: `${menuRes.restaurant.name} (${menuRes.restaurant.id}) is in ${menuRes.restaurant.city}, which does not match your profile city (${profile.city}).`,
          retryable: false,
          next_step: `Choose a restaurant in ${profile.city} or update your city in your profile.`,
        });
      }

      const askUser =
        menuRes.total === 0
          ? "No dishes matched all of your filters. Would you like to adjust a filter (such as price limit, spice level, or delivery time limit)?"
          : null;

      return toolOkResponse({
        profile_enforced: {
          city: profile.city,
          diet: (menuRes.applied_filters.diet ?? profile.diet) as Diet,
          excluded_allergens: menuRes.applied_filters.exclude_allergens,
          note: ALLERGEN_NOTE,
        },
        restaurant: menuRes.restaurant,
        applied_filters: menuRes.applied_filters,
        eta_meta: menuRes.eta_meta,
        hours_meta: menuRes.hours_meta,
        dishes: menuRes.dishes.map((d) => ({
          dish_id: d.dish_id,
          name: d.name,
          price: d.price,
          veg_type: d.veg_type,
          jain_friendly: d.jain_friendly,
          spice_level: d.spice_level,
          listed_allergens: d.allergens,
          prep_minutes: d.prep_minutes,
          rating: d.rating,
          eta_minutes: d.eta_minutes,
          warnings: d.warnings,
        })),
        total: menuRes.total,
        empty_reason: menuRes.empty_reason,
        ask_user: askUser,
      });
    }
  );

  return server;
}
