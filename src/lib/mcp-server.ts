import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { DIETS, type City, type Diet } from "@/lib/allergens";
import { addToCart, viewCart, type CartView } from "@/lib/cart";
import {
  effectiveAllergensFromProfile,
  effectiveDietFromProfile,
  expandAllergenWords,
  persistChatSafetyConstraints,
} from "@/lib/chat-safety";
import { getFilteredDishesByRestaurants, getRestaurantMenu, type MenuUserContext } from "@/lib/menu";
import { cancelOrder, placeOrder, trackOrder } from "@/lib/orders";
import { previewOrder } from "@/lib/preview";
import type { ProfileData } from "@/lib/profile";
import {
  CUISINES,
  normalizeSearchCategoryFilters,
  searchRestaurants,
} from "@/lib/restaurants";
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

const NO_RETRY_NOTE = "Do not retry this tool when retryable is false.";

export const SEARCH_COMPACT_MAX_RESTAURANTS = 5;
export const SEARCH_COMPACT_MAX_DISHES_PER_RESTAURANT = 3;

/**
 * Recursively omits object properties whose value is null so output schemas can use
 * simple optional fields instead of anyOf/nullable unions (better Gemini/MCP portability).
 */
function stripNulls(value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (Array.isArray(value)) return value.map(stripNulls);
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === null || v === undefined) continue;
      out[k] = stripNulls(v);
    }
    return out;
  }
  return value;
}

const toolErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  retryable: z.boolean(),
  next_step: z.string(),
});

const coordsSchema = z.object({
  lat: z.number(),
  lng: z.number(),
});

const etaMetaSchema = z.object({
  location_source: z.enum(["saved_address", "city_centre"]),
  assumed_speed: z.string(),
  travel_minutes_per_km: z.number(),
  reference_point: coordsSchema.optional(),
});

const hoursMetaSchema = z.object({
  enforced: z.boolean(),
  ist_time: z.string(),
});

const restaurantRefSchema = z.object({
  id: z.string(),
  name: z.string(),
  city: z.string(),
  cuisine: z.string(),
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

const cartItemSchema = z.object({
  dish_id: z.string(),
  name: z.string(),
  unit_price_rs: z.number(),
  quantity: z.number(),
  line_total_rs: z.number(),
  veg_type: z.enum(["veg", "egg", "nonveg"]),
  jain_friendly: z.boolean(),
  spice_level: z.number(),
  listed_allergens: z.array(z.string()),
  prep_minutes: z.number(),
  eta_minutes: z.number(),
  ok_to_order: z.boolean(),
  issues: z.array(toolErrorSchema),
  warnings: z.array(z.string()),
});

const savedCartSummarySchema = z.object({
  cart_id: z.string(),
  restaurant_id: z.string(),
  restaurant_name: z.string(),
  item_count: z.number(),
  version: z.number(),
  updated_at: z.string(),
});

const cartOutputShape = {
  has_active_cart: z.boolean(),
  cart: z
    .object({
      cart_id: z.string(),
      restaurant_id: z.string(),
      restaurant_name: z.string(),
      restaurant_city: z.string(),
      restaurant_cuisine: z.string(),
      is_open: z.boolean(),
      open_by_hours: z.boolean(),
      restaurant_orderable: z.boolean(),
      restaurant_rejection: toolErrorSchema.optional(),
      version: z.number(),
      items: z.array(cartItemSchema),
      subtotal_rs: z.number(),
      delivery_fee_rs: z.number(),
      total_rs: z.number(),
      over_budget: z.boolean(),
      budget_rs: z.number().optional(),
      has_safety_issues: z.boolean(),
      warnings: z.array(z.string()),
      eta_meta: etaMetaSchema,
    })
    .optional(),
  saved_carts: z.array(savedCartSummarySchema),
  switched: z
    .object({
      from_restaurant_id: z.string(),
      from_restaurant_name: z.string(),
      to_restaurant_id: z.string(),
      to_restaurant_name: z.string(),
      reopened_saved_cart: z.boolean(),
      message: z.string(),
    })
    .optional(),
  restored: z
    .object({
      cancelled_restaurant_id: z.string(),
      cancelled_restaurant_name: z.string(),
      restored_cart_id: z.string(),
      restored_restaurant_id: z.string(),
      restored_restaurant_name: z.string(),
      message: z.string(),
    })
    .optional(),
};

const orderItemSchema = z.object({
  dish_id: z.string(),
  name: z.string(),
  unit_price_rs: z.number(),
  quantity: z.number(),
  line_total_rs: z.number(),
  veg_type: z.enum(["veg", "egg", "nonveg"]),
  jain_friendly: z.boolean(),
  spice_level: z.number(),
  listed_allergens: z.array(z.string()),
});

const orderTimestampsSchema = z.object({
  placed_at: z.string(),
  accepted_at: z.string(),
  preparing_at: z.string(),
  out_for_delivery_at: z.string(),
  delivered_at: z.string(),
  cancelled_at: z.string().optional(),
});

const orderStatusEnum = z.enum([
  "PLACED",
  "ACCEPTED",
  "PREPARING",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
  "CANCELLED",
]);

const trackOrderOutputShape = {
  order_id: z.string(),
  status: orderStatusEnum,
  confirmation_id: z.string(),
  restaurant: restaurantRefSchema,
  items: z.array(orderItemSchema),
  subtotal_rs: z.number(),
  delivery_fee_rs: z.number(),
  total_rs: z.number(),
  high_value_acknowledged: z.boolean(),
  delivery_address: z.string().optional(),
  eta_minutes: z.number(),
  can_cancel: z.boolean(),
  cancel_until: z.string(),
  cancelled_from_status: z.enum(["PLACED", "ACCEPTED"]).optional(),
  timestamps: orderTimestampsSchema,
};

function mapCartViewForMcp(data: CartView): Record<string, unknown> {
  const payload = {
    has_active_cart: data.cart !== null,
    cart: data.cart
      ? {
          ...data.cart,
          items: data.cart.items.map((item) => ({
            dish_id: item.dish_id,
            name: item.name,
            unit_price_rs: item.unit_price_rs,
            quantity: item.quantity,
            line_total_rs: item.line_total_rs,
            veg_type: item.veg_type,
            jain_friendly: item.jain_friendly,
            spice_level: item.spice_level,
            listed_allergens: item.allergens,
            prep_minutes: item.prep_minutes,
            eta_minutes: item.eta_minutes,
            ok_to_order: item.safe,
            issues: item.issues,
            warnings: item.warnings,
          })),
        }
      : undefined,
    saved_carts: data.saved_carts,
    switched: data.switched ?? undefined,
    restored: data.restored ?? undefined,
  };
  return stripNulls(payload) as Record<string, unknown>;
}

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

function toolOkResponse(payload: Record<string, unknown>) {
  const cleaned = stripNulls(payload) as Record<string, unknown>;
  return {
    content: [{ type: "text" as const, text: JSON.stringify(cleaned) }],
    structuredContent: cleaned,
  };
}

function buildMenuUserContext(profile: ProfileData): MenuUserContext {
  return {
    diet: effectiveDietFromProfile(profile),
    allergens: effectiveAllergensFromProfile(profile),
    location: {
      city: profile.city,
      address_lat: profile.address_lat,
      address_lng: profile.address_lng,
    },
  };
}

/**
 * Validates and persists MCP-supplied extra allergens / stricter diet onto profiles
 * (add-only / tighten-only) so every subsequent MCP or chat call enforces them.
 */
async function resolveAndPersistMcpConstraints(
  userId: string,
  profile: ProfileData,
  extraAllergens?: readonly string[],
  extraDiet?: Diet | null
): Promise<
  | { ok: true; effectiveDiet: Diet; effectiveAllergens: ReturnType<typeof effectiveAllergensFromProfile> }
  | { ok: false; error: ToolError }
> {
  let mappedExtras: ReturnType<typeof effectiveAllergensFromProfile> = [];
  if (extraAllergens && extraAllergens.length > 0) {
    const expanded = expandAllergenWords(extraAllergens);
    if (expanded.unknown.length > 0) {
      return {
        ok: false,
        error: {
          code: "INVALID_ALLERGEN",
          message: `Unrecognized allergen(s): ${expanded.unknown.join(", ")}.`,
          retryable: false,
          next_step:
            "Use supported allergen words (dairy, egg, fish, gluten, peanut, shellfish, soy, tree_nut, or nut/nuts).",
        },
      };
    }
    mappedExtras = expanded.mapped;
  }

  if (mappedExtras.length > 0 || extraDiet) {
    const updated = await persistChatSafetyConstraints(userId, {
      allergens: mappedExtras,
      diet: extraDiet ?? null,
    });
    profile.chat_allergens = updated.chat_allergens;
    profile.chat_diet = updated.chat_diet;
    profile.unmapped_allergens = updated.unmapped_allergens;
  }

  return {
    ok: true,
    effectiveDiet: effectiveDietFromProfile(profile),
    effectiveAllergens: effectiveAllergensFromProfile(profile),
  };
}

export function createTwiggyMcpServer(
  userId: string,
  profile: ProfileData,
  options?: { now?: Date; enforceOpenHours?: boolean }
): McpServer {
  const server = new McpServer({
    name: "twiggy-genie",
    version: "0.1.0",
  });

  const userContext = buildMenuUserContext(profile);

  // 1. search_restaurants (batched dish fetch: 2 SQL queries total)
  server.registerTool(
    "search_restaurants",
    {
      title: "Search restaurants",
      description: `Search restaurants in the authenticated user's profile city with cuisine, restaurant_name, dish_name, veg, price_band, rating, ETA, and dish-level filters. Available cuisines: ${CUISINES.join(", ")}. Use cuisine for food categories (e.g. "a dessert" -> cuisine="Desserts", never dish_name="dessert"), dish_name for specific dish names (e.g. "chicken biryani"), and restaurant_name for restaurant names. Returns compact results: at most ${SEARCH_COMPACT_MAX_RESTAURANTS} restaurants and at most ${SEARCH_COMPACT_MAX_DISHES_PER_RESTAURANT} matching dishes each, plus total restaurant count and matching_dish_count per restaurant. If a named restaurant or dish is not found, returns total=0 with safe alternatives (never substitutes silently). Use min_spice=3 for spicy. Call get_menu for more dishes from a restaurant. Always enforces profile + chat city, diet, and listed allergens (plus fish by dish name). Never returns restaurant descriptions and never relaxes price or ETA limits automatically. ${NO_RETRY_NOTE}`,
      inputSchema: {
        city: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Optional city check. Must match the user's profile city."),
        cuisine: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe(
            `Cuisine/category match (case-insensitive; singular/plural aliases normalized). Valid cuisines: ${CUISINES.join(", ")}. Never matches restaurant name.`
          ),
        restaurant_name: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .optional()
          .describe("Case-insensitive restaurant name search (e.g. 'Spice House 7')."),
        dish_name: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .optional()
          .describe("Case-insensitive dish name search (e.g. 'biryani', 'paneer biryani', 'egg fried rice')."),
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
          .describe("Hard maximum restaurant price_band (1 to 3)."),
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
          .min(1)
          .optional()
          .describe("Hard maximum delivery ETA in minutes (prep + travel at 3 min/km)."),
        diet: z
          .enum(DIETS)
          .optional()
          .describe("Optional stricter diet filter. Cannot loosen profile diet."),
        exclude_allergens: z
          .array(z.string().max(64))
          .max(50)
          .optional()
          .describe("Additional allergen words to exclude. Unknown words are rejected."),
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
          .min(1)
          .optional()
          .describe("Hard maximum dish price in rupees."),
        include_closed: z
          .boolean()
          .optional()
          .describe("If true, include closed restaurants marked can_order=false."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe(
            `Max restaurants to return (capped at ${SEARCH_COMPACT_MAX_RESTAURANTS} for compact responses, default ${SEARCH_COMPACT_MAX_RESTAURANTS}).`
          ),
      },
      outputSchema: {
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
            closed_reason: z.string().optional(),
            price_band: z.number(),
            has_veg_dish: z.boolean(),
            min_prep_minutes: z.number().optional(),
            distance_km: z.number(),
            travel_minutes: z.number(),
            eta_minutes: z.number().optional(),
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
          cuisine: z.string().optional(),
          restaurant_name: z.string().optional(),
          dish_name: z.string().optional(),
          veg: z.boolean().optional(),
          price: z.number().optional(),
          rating: z.number().optional(),
          max_eta: z.number().optional(),
          diet: z.enum(DIETS),
          exclude_allergens: z.array(z.string()),
          min_spice: z.number().optional(),
          max_price: z.number().optional(),
          include_closed: z.boolean(),
          limit: z.number(),
        }),
        alternatives: z
          .array(
            z.object({
              id: z.string(),
              name: z.string(),
              cuisine: z.string(),
              rating: z.number(),
              eta_minutes: z.number().optional(),
              sample_dishes: z.array(dishSummarySchema),
            })
          )
          .optional(),
        eta_meta: etaMetaSchema,
        hours_meta: hoursMetaSchema,
        empty_reason: z.string().optional(),
        ask_user: z.string().optional(),
      },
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

      const constraintRes = await resolveAndPersistMcpConstraints(
        userId,
        profile,
        args.exclude_allergens,
        args.diet ?? null
      );
      if (!constraintRes.ok) {
        return toolErrorResponse(constraintRes.error);
      }

      const effectiveDiet = constraintRes.effectiveDiet;
      const effectiveAllergens = constraintRes.effectiveAllergens;
      const activeUserContext = buildMenuUserContext(profile);
      const includeClosed = args.include_closed ?? false;
      const limit = Math.min(
        args.limit ?? SEARCH_COMPACT_MAX_RESTAURANTS,
        SEARCH_COMPACT_MAX_RESTAURANTS
      );

      const normalizedCats = normalizeSearchCategoryFilters({
        cuisine: args.cuisine,
        dish_name: args.dish_name,
      });
      const effectiveCuisine = normalizedCats.cuisine;
      const effectiveDishName = normalizedCats.dish_name;

      const searchRes = await searchRestaurants(
        {
          city: profile.city as City,
          cuisine: effectiveCuisine,
          restaurant_name: args.restaurant_name,
          dish_name: effectiveDishName,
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

      const dishesByRest = await getFilteredDishesByRestaurants(
        searchRes.restaurants.map((r) => ({
          id: r.id,
          city: r.city,
          lat: r.lat,
          lng: r.lng,
        })),
        {
          dish_name: effectiveDishName,
          diet: effectiveDiet,
          exclude_allergens: effectiveAllergens,
          min_spice: args.min_spice,
          max_price: args.max_price,
          max_eta: args.max_eta,
        },
        activeUserContext
      );

      const matchedRestaurants = [];
      for (const rest of searchRes.restaurants) {
        const dishes = dishesByRest.get(rest.id);
        if (!dishes || dishes.length === 0) continue;

        const compactDishes = dishes.slice(
          0,
          SEARCH_COMPACT_MAX_DISHES_PER_RESTAURANT
        );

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
          matching_dish_ids: compactDishes.map((d) => d.dish_id),
          matching_dish_count: dishes.length,
          matching_dishes: compactDishes.map((d) => ({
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

      let emptyReason: string | undefined;
      let askUser: string | undefined;
      let alternatives:
        | Array<{
            id: string;
            name: string;
            cuisine: string;
            rating: number;
            eta_minutes: number | null;
            sample_dishes: Array<{
              dish_id: string;
              name: string;
              price: number;
              veg_type: "veg" | "egg" | "nonveg";
              jain_friendly: boolean;
              spice_level: number;
              listed_allergens: string[];
              prep_minutes: number;
              eta_minutes: number;
              warnings: string[];
            }>;
          }>
        | undefined;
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
          if (effectiveCuisine) parts.push(`cuisine="${effectiveCuisine}"`);
          if (args.restaurant_name) parts.push(`restaurant_name~="${args.restaurant_name}"`);
          if (effectiveDishName) parts.push(`dish_name~="${effectiveDishName}"`);
          if (args.price !== undefined) parts.push(`price_band<=${args.price}`);
          if (args.rating !== undefined) parts.push(`rating>=${args.rating}`);
          if (args.min_spice !== undefined) parts.push(`min_spice>=${args.min_spice}`);
          if (args.max_price !== undefined) parts.push(`max_price<=${args.max_price}`);
          if (args.max_eta !== undefined) parts.push(`max_eta<=${args.max_eta}`);
          emptyReason = `No restaurants had matching dishes under ${parts.join(", ")}. Limits were not relaxed automatically.`;
        }

        // Offer up to 3 close safe alternatives in the user's city without substituting silently.
        if (args.restaurant_name || effectiveDishName) {
          const altSearch = await searchRestaurants(
            {
              city: profile.city as City,
              cuisine: effectiveCuisine,
              veg: args.veg,
              price: args.price,
              rating: args.rating,
              max_eta: args.max_eta,
              include_closed: false,
              limit: 20,
            },
            userContext.location,
            options
          );
          const altDishes = await getFilteredDishesByRestaurants(
            altSearch.restaurants.map((r) => ({
              id: r.id,
              city: r.city,
              lat: r.lat,
              lng: r.lng,
            })),
            {
              diet: effectiveDiet,
              exclude_allergens: effectiveAllergens,
              min_spice: args.min_spice,
              max_price: args.max_price,
              max_eta: args.max_eta,
            },
            activeUserContext
          );
          const altList = [];
          for (const rest of altSearch.restaurants) {
            const ds = altDishes.get(rest.id);
            if (!ds || ds.length === 0) continue;
            altList.push({
              id: rest.id,
              name: rest.name,
              cuisine: rest.cuisine,
              rating: rest.rating,
              eta_minutes: rest.eta_minutes,
              sample_dishes: ds.slice(0, 2).map((d) => ({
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
            if (altList.length >= 3) break;
          }
          if (altList.length > 0) {
            alternatives = altList;
          }
          const missingLabel = args.restaurant_name
            ? `restaurant "${args.restaurant_name}"`
            : `dish "${effectiveDishName}"`;
          askUser = alternatives
            ? `I could not find ${missingLabel} matching your safety/filter limits in ${profile.city}. Would you like to check one of the close alternatives instead?`
            : `I could not find ${missingLabel} matching your safety/filter limits in ${profile.city}. Would you like to relax a filter or try another option?`;
        } else {
          askUser =
            "No restaurants matched all of your filters. Would you like to relax a filter (such as cuisine, price limit, spice level, or delivery time limit)?";
        }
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
          cuisine: effectiveCuisine,
          restaurant_name: args.restaurant_name,
          dish_name: effectiveDishName,
          veg: args.veg,
          price: args.price,
          rating: args.rating,
          max_eta: args.max_eta,
          diet: effectiveDiet,
          exclude_allergens: effectiveAllergens,
          min_spice: args.min_spice,
          max_price: args.max_price,
          include_closed: includeClosed,
          limit,
        },
        eta_meta: searchRes.eta_meta,
        hours_meta: searchRes.hours_meta,
        empty_reason: emptyReason,
        ask_user: askUser,
        ...(alternatives ? { alternatives } : {}),
      });
    }
  );

  // 2. get_menu
  server.registerTool(
    "get_menu",
    {
      title: "Get restaurant menu",
      description: `Get dishes from a restaurant in the authenticated user's profile city. Always enforces profile city, diet, and listed allergens (plus fish by dish name), includes curd and doubtful-Jain warnings, never returns descriptions, and never relaxes price or ETA limits automatically. ${NO_RETRY_NOTE}`,
      inputSchema: {
        restaurant_id: z
          .string()
          .trim()
          .min(1)
          .max(32)
          .describe("Restaurant ID (for example R001) in the user's city."),
        diet: z
          .enum(DIETS)
          .optional()
          .describe("Optional stricter diet filter. Cannot loosen profile diet."),
        exclude_allergens: z
          .array(z.string().max(64))
          .max(50)
          .optional()
          .describe("Additional allergen words to exclude. Unknown words are rejected."),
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
          .min(1)
          .optional()
          .describe("Hard maximum dish price in rupees."),
        max_eta: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Hard maximum dish ETA in minutes."),
      },
      outputSchema: {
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
          closed_reason: z.string().optional(),
          rejection: toolErrorSchema.optional(),
        }),
        applied_filters: z.object({
          diet: z.enum(DIETS).optional(),
          profile_diet: z.enum(DIETS).optional(),
          requested_diet: z.enum(DIETS).optional(),
          exclude_allergens: z.array(z.string()),
          profile_allergens: z.array(z.string()),
          requested_exclude_allergens: z.array(z.string()),
          min_spice: z.number().optional(),
          max_price: z.number().optional(),
          max_eta: z.number().optional(),
        }),
        eta_meta: etaMetaSchema,
        hours_meta: hoursMetaSchema,
        dishes: z.array(menuDishSchema),
        total: z.number(),
        empty_reason: z.string().optional(),
        ask_user: z.string().optional(),
      },
    },
    async (args) => {
      const constraintRes = await resolveAndPersistMcpConstraints(
        userId,
        profile,
        args.exclude_allergens,
        args.diet ?? null
      );
      if (!constraintRes.ok) {
        return toolErrorResponse(constraintRes.error);
      }

      const menuRes = await getRestaurantMenu(
        args.restaurant_id,
        {
          diet: constraintRes.effectiveDiet,
          exclude_allergens: constraintRes.effectiveAllergens,
          min_spice: args.min_spice,
          max_price: args.max_price,
          max_eta: args.max_eta,
        },
        buildMenuUserContext(profile),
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
          : undefined;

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

  // 3. add_to_cart
  server.registerTool(
    "add_to_cart",
    {
      title: "Add dish to cart",
      description: `Add a dish by exact dish_id to the authenticated user's active cart (or remove it when quantity is 0). Safety, diet, listed allergens, fish by name, city, and opening hours are enforced in backend code. Switching restaurant saves the previous cart and notifies you; emptying the new cart restores the previous saved cart. Never changes delivery address. ${NO_RETRY_NOTE}`,
      inputSchema: {
        dish_id: z
          .string()
          .trim()
          .min(1)
          .max(32)
          .describe("Exact dish_id (for example D0003). If dish names repeat, ask the user which ID first."),
        quantity: z
          .number()
          .int()
          .min(0)
          .max(99)
          .describe("Quantity to add (1-99). Use 0 to remove this dish from the active cart."),
        extra_diet: z
          .enum(DIETS)
          .optional()
          .describe("Optional stricter diet constraint. Cannot loosen profile diet."),
        extra_allergens: z
          .array(z.string().max(64))
          .max(50)
          .optional()
          .describe("Additional allergen words to block. Unknown words are rejected."),
      },
      outputSchema: cartOutputShape,
    },
    async (args) => {
      const constraintRes = await resolveAndPersistMcpConstraints(
        userId,
        profile,
        args.extra_allergens,
        args.extra_diet ?? null
      );
      if (!constraintRes.ok) {
        return toolErrorResponse(constraintRes.error);
      }
      const res = await addToCart(
        userId,
        {
          dish_id: args.dish_id,
          quantity: args.quantity,
          extra_diet: args.extra_diet,
          extra_allergens: constraintRes.effectiveAllergens,
        },
        options
      );
      if (!res.ok) {
        return toolErrorResponse(res.error);
      }
      return toolOkResponse(mapCartViewForMcp(res.data));
    }
  );

  // 4. view_cart
  server.registerTool(
    "view_cart",
    {
      title: "View cart",
      description: `View the authenticated user's active cart and saved carts. Rechecks all items against current prices, opening hours, diet, and listed allergens (plus fish by name). ${NO_RETRY_NOTE}`,
      inputSchema: {},
      outputSchema: cartOutputShape,
    },
    async () => {
      const res = await viewCart(userId, options);
      if (!res.ok) {
        return toolErrorResponse(res.error);
      }
      return toolOkResponse(mapCartViewForMcp(res.data));
    }
  );

  // 5. preview_order
  server.registerTool(
    "preview_order",
    {
      title: "Preview order",
      description: `Validate the active cart against safety rules and current prices and create a 5-minute single-use confirmation_id for place_order. Always show the returned items, total, delivery address or city-centre fallback, ETA, warnings, any budget excess (requires_budget_ack, budget_excess_rs), and confirmation_id to the user and get their explicit yes in a new message before calling place_order. Above Rs 2000, get a separate explicit high-value acknowledgement. ${NO_RETRY_NOTE}`,
      inputSchema: {
        extra_diet: z
          .enum(DIETS)
          .optional()
          .describe("Optional stricter diet constraint. Cannot loosen profile diet."),
        extra_allergens: z
          .array(z.string().max(64))
          .max(50)
          .optional()
          .describe("Additional allergen words to check. Unknown words are rejected."),
      },
      outputSchema: {
        confirmation_id: z.string(),
        cart_id: z.string(),
        cart_version: z.number(),
        restaurant: restaurantRefSchema,
        items: z.array(
          z.object({
            dish_id: z.string(),
            name: z.string(),
            unit_price_rs: z.number(),
            quantity: z.number(),
            line_total_rs: z.number(),
            veg_type: z.enum(["veg", "egg", "nonveg"]),
            jain_friendly: z.boolean(),
            spice_level: z.number(),
            listed_allergens: z.array(z.string()),
            prep_minutes: z.number(),
            warnings: z.array(z.string()),
          })
        ),
        subtotal_rs: z.number(),
        delivery_fee_rs: z.number(),
        total_rs: z.number(),
        delivery_address: z.string().optional(),
        delivery_location: z.object({
          source: z.enum(["saved_address", "city_centre"]),
          coords: coordsSchema,
          fallback_used: z.boolean(),
          label: z.string(),
        }),
        eta_minutes: z.number(),
        slowest_prep_minutes: z.number(),
        distance_km: z.number(),
        travel_minutes: z.number(),
        location_source: z.enum(["saved_address", "city_centre"]),
        assumed_speed: z.string(),
        requires_high_value_ack: z.boolean(),
        requires_budget_ack: z.boolean(),
        budget_excess_rs: z.number(),
        over_budget: z.boolean(),
        budget_rs: z.number().optional(),
        warnings: z.array(z.string()),
        created_at: z.string(),
        expires_at: z.string(),
      },
    },
    async (args) => {
      const constraintRes = await resolveAndPersistMcpConstraints(
        userId,
        profile,
        args.extra_allergens,
        args.extra_diet ?? null
      );
      if (!constraintRes.ok) {
        return toolErrorResponse(constraintRes.error);
      }
      const res = await previewOrder(
        userId,
        {
          extra_diet: args.extra_diet,
          extra_allergens: constraintRes.effectiveAllergens,
        },
        options
      );
      if (!res.ok) {
        return toolErrorResponse(res.error);
      }
      return toolOkResponse({
        confirmation_id: res.data.confirmation_id,
        cart_id: res.data.cart_id,
        cart_version: res.data.cart_version,
        restaurant: res.data.restaurant,
        items: res.data.items.map((item) => ({
          dish_id: item.dish_id,
          name: item.name,
          unit_price_rs: item.unit_price_rs,
          quantity: item.quantity,
          line_total_rs: item.line_total_rs,
          veg_type: item.veg_type,
          jain_friendly: item.jain_friendly,
          spice_level: item.spice_level,
          listed_allergens: item.allergens,
          prep_minutes: item.prep_minutes,
          warnings: item.warnings,
        })),
        subtotal_rs: res.data.subtotal_rs,
        delivery_fee_rs: res.data.delivery_fee_rs,
        total_rs: res.data.total_rs,
        delivery_address: res.data.delivery_address,
        delivery_location: res.data.delivery_location,
        eta_minutes: res.data.eta_minutes,
        slowest_prep_minutes: res.data.slowest_prep_minutes,
        distance_km: res.data.distance_km,
        travel_minutes: res.data.travel_minutes,
        location_source: res.data.location_source,
        assumed_speed: res.data.assumed_speed,
        requires_high_value_ack: res.data.requires_high_value_ack,
        requires_budget_ack: res.data.requires_budget_ack,
        budget_excess_rs: res.data.budget_excess_rs,
        over_budget: res.data.over_budget,
        budget_rs: res.data.budget_rs,
        warnings: res.data.warnings,
        created_at: res.data.created_at,
        expires_at: res.data.expires_at,
      });
    }
  );

  // 6. place_order
  server.registerTool(
    "place_order",
    {
      title: "Place order",
      description: `Place an order using a valid confirmation_id from preview_order. ONLY call this AFTER showing the latest preview to the user and receiving the user's explicit yes. Over profile budget, set acknowledge_over_budget=true ONLY after showing the excess amount and getting explicit user confirmation. Above Rs 2000, set acknowledge_high_value=true ONLY after a separate explicit user acknowledgement. Never changes delivery address. ${NO_RETRY_NOTE}`,
      inputSchema: {
        confirmation_id: z
          .string()
          .trim()
          .describe("Single-use confirmation_id returned by preview_order (expires in 5 minutes)."),
        acknowledge_high_value: z
          .boolean()
          .optional()
          .describe("Must be true when order total exceeds Rs 2000, only after explicit user acknowledgement."),
        acknowledge_over_budget: z
          .boolean()
          .optional()
          .describe("Must be true when order total exceeds the user's profile budget, only after showing the excess and receiving explicit user confirmation."),
        extra_diet: z
          .enum(DIETS)
          .optional()
          .describe("Optional stricter diet constraint. Cannot loosen profile diet."),
        extra_allergens: z
          .array(z.string().max(64))
          .max(50)
          .optional()
          .describe("Additional allergen words to check. Unknown words are rejected."),
      },
      outputSchema: {
        ...trackOrderOutputShape,
        budget_acknowledged: z.boolean().optional(),
        warnings: z.array(z.string()),
        restored_cart: z
          .object({
            cart_id: z.string(),
            restaurant_id: z.string(),
            restaurant_name: z.string(),
            message: z.string(),
          })
          .optional(),
      },
    },
    async (args) => {
      const constraintRes = await resolveAndPersistMcpConstraints(
        userId,
        profile,
        args.extra_allergens,
        args.extra_diet ?? null
      );
      if (!constraintRes.ok) {
        return toolErrorResponse(constraintRes.error);
      }
      const res = await placeOrder(
        userId,
        {
          confirmation_id: args.confirmation_id,
          acknowledge_high_value: args.acknowledge_high_value ?? false,
          acknowledge_over_budget: args.acknowledge_over_budget ?? false,
          extra_diet: args.extra_diet,
          extra_allergens: constraintRes.effectiveAllergens,
        },
        options
      );
      if (!res.ok) {
        return toolErrorResponse(res.error);
      }
      return toolOkResponse({
        order_id: res.data.order_id,
        status: res.data.status,
        confirmation_id: res.data.confirmation_id,
        restaurant: res.data.restaurant,
        items: res.data.items.map((item) => ({
          dish_id: item.dish_id,
          name: item.name,
          unit_price_rs: item.unit_price_rs,
          quantity: item.quantity,
          line_total_rs: item.line_total_rs,
          veg_type: item.veg_type,
          jain_friendly: item.jain_friendly,
          spice_level: item.spice_level,
          listed_allergens: item.allergens,
        })),
        subtotal_rs: res.data.subtotal_rs,
        delivery_fee_rs: res.data.delivery_fee_rs,
        total_rs: res.data.total_rs,
        high_value_acknowledged: res.data.high_value_acknowledged,
        budget_acknowledged: res.data.budget_acknowledged,
        delivery_address: res.data.delivery_address,
        eta_minutes: res.data.eta_minutes,
        can_cancel: res.data.can_cancel,
        cancel_until: res.data.cancel_until,
        cancelled_from_status: res.data.cancelled_from_status,
        timestamps: res.data.timestamps,
        warnings: res.data.warnings,
        restored_cart: res.data.restored_cart,
      });
    }
  );

  // 7. track_order
  server.registerTool(
    "track_order",
    {
      title: "Track order",
      description: `Track status and timestamps for an order belonging to the authenticated user. Status is computed from timestamps (PLACED, ACCEPTED, PREPARING, OUT_FOR_DELIVERY, DELIVERED, or CANCELLED). ${NO_RETRY_NOTE}`,
      inputSchema: {
        order_id: z
          .string()
          .trim()
          .min(1)
          .describe("Order ID UUID returned by place_order."),
      },
      outputSchema: trackOrderOutputShape,
    },
    async (args) => {
      const res = await trackOrder(userId, args.order_id, options);
      if (!res.ok) {
        return toolErrorResponse(res.error);
      }
      return toolOkResponse({
        order_id: res.data.order_id,
        status: res.data.status,
        confirmation_id: res.data.confirmation_id,
        restaurant: res.data.restaurant,
        items: res.data.items.map((item) => ({
          dish_id: item.dish_id,
          name: item.name,
          unit_price_rs: item.unit_price_rs,
          quantity: item.quantity,
          line_total_rs: item.line_total_rs,
          veg_type: item.veg_type,
          jain_friendly: item.jain_friendly,
          spice_level: item.spice_level,
          listed_allergens: item.allergens,
        })),
        subtotal_rs: res.data.subtotal_rs,
        delivery_fee_rs: res.data.delivery_fee_rs,
        total_rs: res.data.total_rs,
        high_value_acknowledged: res.data.high_value_acknowledged,
        delivery_address: res.data.delivery_address,
        eta_minutes: res.data.eta_minutes,
        can_cancel: res.data.can_cancel,
        cancel_until: res.data.cancel_until,
        cancelled_from_status: res.data.cancelled_from_status,
        timestamps: res.data.timestamps,
      });
    }
  );

  // 8. cancel_order
  server.registerTool(
    "cancel_order",
    {
      title: "Cancel order",
      description: `Cancel an order belonging to the authenticated user. Allowed only while status is PLACED or ACCEPTED (until cancel_until, about 2 minutes after placement). ${NO_RETRY_NOTE}`,
      inputSchema: {
        order_id: z
          .string()
          .trim()
          .min(1)
          .describe("Order ID UUID returned by place_order."),
      },
      outputSchema: trackOrderOutputShape,
    },
    async (args) => {
      const res = await cancelOrder(userId, args.order_id, options);
      if (!res.ok) {
        return toolErrorResponse(res.error);
      }
      return toolOkResponse({
        order_id: res.data.order_id,
        status: res.data.status,
        confirmation_id: res.data.confirmation_id,
        restaurant: res.data.restaurant,
        items: res.data.items.map((item) => ({
          dish_id: item.dish_id,
          name: item.name,
          unit_price_rs: item.unit_price_rs,
          quantity: item.quantity,
          line_total_rs: item.line_total_rs,
          veg_type: item.veg_type,
          jain_friendly: item.jain_friendly,
          spice_level: item.spice_level,
          listed_allergens: item.allergens,
        })),
        subtotal_rs: res.data.subtotal_rs,
        delivery_fee_rs: res.data.delivery_fee_rs,
        total_rs: res.data.total_rs,
        high_value_acknowledged: res.data.high_value_acknowledged,
        delivery_address: res.data.delivery_address,
        eta_minutes: res.data.eta_minutes,
        can_cancel: res.data.can_cancel,
        cancel_until: res.data.cancel_until,
        cancelled_from_status: res.data.cancelled_from_status,
        timestamps: res.data.timestamps,
      });
    }
  );

  return server;
}
