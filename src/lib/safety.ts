import { mapAllergens, type Allergen, type City, type Diet } from "@/lib/allergens";

export type VegType = "veg" | "egg" | "nonveg";

export interface ToolError {
  code:
    | "INVALID_ALLERGEN"
    | "UNMAPPED_ALLERGEN_PENDING"
    | "RESTAURANT_CLOSED"
    | "RESTAURANT_OUTSIDE_HOURS"
    | "CITY_MISMATCH"
    | "DIET_VIOLATION"
    | "ALLERGEN_BLOCKED"
    | "FISH_ALLERGY_BLOCKED";
  message: string;
  retryable: boolean;
  next_step: string;
}

export interface RestaurantSafetySubject {
  id: string;
  name: string;
  city: City;
  open_hours: string;
  is_open: boolean;
}

export interface DishSafetySubject {
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  allergens: readonly string[];
}

export interface SafetyConstraints {
  diet: Diet | null;
  allergens: readonly Allergen[];
}

export interface DishSafetyResult {
  allowed: boolean;
  reasons: string[];
  rejections: ToolError[];
  warnings: string[];
}

export interface OpenHoursCheckResult {
  open: boolean;
  ist_time: string;
  open_hours: string;
  reason: string | null;
}

export interface RestaurantOrderableResult {
  can_order: boolean;
  is_open: boolean;
  open_by_hours: boolean;
  open_hours_enforced: boolean;
  ist_time: string;
  closed_reason: string | null;
  rejection: ToolError | null;
  rejections: ToolError[];
}

export interface OrderSafetyInput {
  restaurant: RestaurantSafetySubject;
  dish?: DishSafetySubject;
  user: {
    city: City;
    diet: Diet | null;
    allergens: readonly Allergen[];
  };
  extraDiet?: Diet | null;
  extraAllergens?: readonly Allergen[];
  now?: Date;
  enforceOpenHours?: boolean;
}

export interface OrderSafetyResult {
  allowed: boolean;
  effective_diet: Diet | null;
  effective_allergens: Allergen[];
  open_by_hours: boolean;
  open_hours_enforced: boolean;
  ist_time: string;
  rejection: ToolError | null;
  rejections: ToolError[];
  warnings: string[];
}

/**
 * Higher value means stricter diet.
 * Request/chat filters may only move toward a higher number than the user's profile diet.
 */
export const DIET_STRICTNESS: Record<Diet, number> = {
  nonveg: 0,
  eggetarian: 1,
  veg: 2,
  jain: 3,
};

const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

const FISH_NAME_PATTERN =
  /\b(fish|fishes|salmon|tuna|cod|rohu|katla|hilsa|mackerel|sardine|sardines|pomfret|kingfish|surmai)\b/i;

const CURD_WARNING_PATTERN = /\b(biryani|rogan\s+josh)\b/i;

const DOUBTFUL_JAIN_PATTERN =
  /\b(rava\s+upma|sprouts\s+chaat|paneer\s+butter\s+masala)\b/i;

const OPEN_HOURS_PATTERN = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/;

/**
 * Opening hours are checked by default.
 * Only ENFORCE_OPEN_HOURS=false turns this off.
 */
export function isOpenHoursEnforced(): boolean {
  return (process.env.ENFORCE_OPEN_HOURS ?? "").trim().toLowerCase() !== "false";
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function getIstTimeInfo(now: Date = new Date()): {
  minutes: number;
  label: string;
} {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const hours = ist.getUTCHours();
  const mins = ist.getUTCMinutes();
  return {
    minutes: hours * 60 + mins,
    label: `${pad2(hours)}:${pad2(mins)}`,
  };
}

/**
 * Evaluates whether `now` falls inside `openHours` in IST using half-open [open, close).
 * Correctly handles overnight ranges such as 18:00-02:00.
 * Boundaries:
 *   10:00-23:00 -> 09:59 closed, 10:00 open, 22:59 open, 23:00 closed
 *   18:00-02:00 -> 17:59 closed, 18:00 open, 01:59 open, 02:00 closed
 */
export function checkOpenHoursIst(
  openHours: string,
  now: Date = new Date()
): OpenHoursCheckResult {
  const { minutes, label: istTime } = getIstTimeInfo(now);
  const match = OPEN_HOURS_PATTERN.exec(openHours.trim());
  if (!match) {
    return {
      open: false,
      ist_time: istTime,
      open_hours: openHours,
      reason: `Restaurant has invalid opening hours "${openHours}".`,
    };
  }

  const openH = Number(match[1]);
  const openM = Number(match[2]);
  const closeH = Number(match[3]);
  const closeM = Number(match[4]);

  if (openH > 23 || closeH > 23 || openM > 59 || closeM > 59) {
    return {
      open: false,
      ist_time: istTime,
      open_hours: openHours,
      reason: `Restaurant has invalid opening hours "${openHours}".`,
    };
  }

  const openMin = openH * 60 + openM;
  const closeMin = closeH * 60 + closeM;

  let isOpenNow: boolean;
  if (openMin === closeMin) {
    isOpenNow = true;
  } else if (openMin < closeMin) {
    isOpenNow = minutes >= openMin && minutes < closeMin;
  } else {
    // Overnight window crossing midnight, e.g. 18:00-02:00
    isOpenNow = minutes >= openMin || minutes < closeMin;
  }

  return {
    open: isOpenNow,
    ist_time: istTime,
    open_hours: openHours,
    reason: isOpenNow
      ? null
      : `Restaurant is closed right now (opening hours ${openHours} IST; current IST time is ${istTime}).`,
  };
}

export function stricterDiet(
  profileDiet: Diet | null | undefined,
  requestedDiet: Diet | null | undefined
): Diet | null {
  if (!profileDiet && !requestedDiet) return null;
  if (!profileDiet) return requestedDiet ?? null;
  if (!requestedDiet) return profileDiet;
  return DIET_STRICTNESS[requestedDiet] >= DIET_STRICTNESS[profileDiet]
    ? requestedDiet
    : profileDiet;
}

/**
 * Combines profile allergens with chat/request allergens.
 * Chat/request allergens can only be added, never removed from profile ones.
 */
export function mergeAllergens(
  profileAllergens: readonly Allergen[] | null | undefined,
  requestedAllergens: readonly Allergen[] | null | undefined
): Allergen[] {
  const merged = new Set<Allergen>();
  for (const a of profileAllergens ?? []) merged.add(a);
  for (const a of requestedAllergens ?? []) merged.add(a);
  return [...merged].sort();
}

export function resolveEffectiveAllergens(
  profileAllergens: readonly Allergen[] | null | undefined,
  extraAllergenWords: readonly string[] | null | undefined
): { ok: true; allergens: Allergen[] } | { ok: false; error: ToolError } {
  if (!extraAllergenWords || extraAllergenWords.length === 0) {
    return { ok: true, allergens: mergeAllergens(profileAllergens, []) };
  }

  const mapped = mapAllergens(extraAllergenWords);
  if (!mapped.ok) {
    return {
      ok: false,
      error: {
        code: "INVALID_ALLERGEN",
        message: `Unrecognized allergen(s): ${mapped.unknown.join(", ")}.`,
        retryable: false,
        next_step:
          "Use known allergen categories: dairy, egg, fish, gluten, peanut, shellfish, soy, tree_nut.",
      },
    };
  }

  return {
    ok: true,
    allergens: mergeAllergens(profileAllergens, mapped.allergens),
  };
}

export function isFishDishName(dishName: string): boolean {
  return FISH_NAME_PATTERN.test(dishName);
}

export function dishMatchesDiet(
  dish: Pick<DishSafetySubject, "veg_type" | "jain_friendly">,
  diet: Diet
): boolean {
  switch (diet) {
    case "nonveg":
      return true;
    case "eggetarian":
      return dish.veg_type === "veg" || dish.veg_type === "egg";
    case "veg":
      return dish.veg_type === "veg";
    case "jain":
      return dish.veg_type === "veg" && dish.jain_friendly === true;
  }
}

export function getDishWarnings(
  dish: Pick<DishSafetySubject, "name" | "jain_friendly">
): string[] {
  const warnings: string[] = [];

  if (CURD_WARNING_PATTERN.test(dish.name)) {
    warnings.push(
      "May contain curd (biryani and Rogan Josh often use curd in marinades or gravies)."
    );
  }

  if (dish.jain_friendly && DOUBTFUL_JAIN_PATTERN.test(dish.name)) {
    warnings.push(
      "Doubtful Jain label: verify preparation and ingredients before ordering."
    );
  }

  return warnings;
}

/**
 * Checks restaurant orderability: is_open flag, optional user city match, and IST opening hours.
 */
export function checkRestaurantOrderable(
  restaurant: RestaurantSafetySubject,
  options?: {
    userCity?: City | null;
    now?: Date;
    enforceOpenHours?: boolean;
  }
): RestaurantOrderableResult {
  const now = options?.now ?? new Date();
  const enforceOpenHours = options?.enforceOpenHours ?? isOpenHoursEnforced();
  const hoursCheck = checkOpenHoursIst(restaurant.open_hours, now);
  const rejections: ToolError[] = [];

  if (!restaurant.is_open) {
    rejections.push({
      code: "RESTAURANT_CLOSED",
      message: `${restaurant.name} (${restaurant.id}) is currently marked closed and cannot take orders.`,
      retryable: false,
      next_step: "Choose an open restaurant or try again later.",
    });
  }

  if (options?.userCity && options.userCity !== restaurant.city) {
    rejections.push({
      code: "CITY_MISMATCH",
      message: `${restaurant.name} (${restaurant.id}) is in ${restaurant.city}, which does not match your city (${options.userCity}).`,
      retryable: false,
      next_step: "Choose a restaurant in your city or update your city in your profile.",
    });
  }

  if (enforceOpenHours && !hoursCheck.open) {
    rejections.push({
      code: "RESTAURANT_OUTSIDE_HOURS",
      message:
        hoursCheck.reason ??
        `${restaurant.name} (${restaurant.id}) is outside opening hours (${restaurant.open_hours} IST; current IST time is ${hoursCheck.ist_time}).`,
      retryable: false,
      next_step: `Choose a restaurant currently open at ${hoursCheck.ist_time} IST or order during ${restaurant.open_hours} IST.`,
    });
  }

  const closedRejection =
    rejections.find((r) => r.code === "RESTAURANT_CLOSED") ??
    rejections.find((r) => r.code === "RESTAURANT_OUTSIDE_HOURS") ??
    null;

  return {
    can_order: rejections.length === 0,
    is_open: restaurant.is_open,
    open_by_hours: hoursCheck.open,
    open_hours_enforced: enforceOpenHours,
    ist_time: hoursCheck.ist_time,
    closed_reason: closedRejection ? closedRejection.message : null,
    rejection: rejections[0] ?? null,
    rejections,
  };
}

/**
 * Shared dish safety check for menu filtering and order validation.
 * Never claims a dish is allergy-safe; only checks listed allergens and fish by name.
 */
export function checkDishSafety(
  dish: DishSafetySubject,
  constraints: SafetyConstraints
): DishSafetyResult {
  const rejections: ToolError[] = [];

  if (constraints.diet && !dishMatchesDiet(dish, constraints.diet)) {
    rejections.push({
      code: "DIET_VIOLATION",
      message:
        constraints.diet === "jain"
          ? `Dish "${dish.name}" is not marked jain_friendly (veg_type=${dish.veg_type}, jain_friendly=${dish.jain_friendly}).`
          : `Dish "${dish.name}" breaks diet "${constraints.diet}" (veg_type=${dish.veg_type}).`,
      retryable: false,
      next_step: `Choose a dish compatible with the "${constraints.diet}" diet.`,
    });
  }

  const dishAllergens = new Set(dish.allergens);
  for (const allergen of constraints.allergens) {
    if (allergen === "fish") {
      if (isFishDishName(dish.name)) {
        rejections.push({
          code: "FISH_ALLERGY_BLOCKED",
          message: `Dish "${dish.name}" is blocked due to "fish" allergy (matched by dish name; dataset has no fish allergen label).`,
          retryable: false,
          next_step: "Choose a dish without fish in its name.",
        });
      }
    } else if (dishAllergens.has(allergen)) {
      rejections.push({
        code: "ALLERGEN_BLOCKED",
        message: `Dish "${dish.name}" is blocked due to listed allergen "${allergen}".`,
        retryable: false,
        next_step: `Choose a dish that does not list "${allergen}" in its allergens.`,
      });
    }
  }

  return {
    allowed: rejections.length === 0,
    reasons: rejections.map((r) => r.message),
    rejections,
    warnings: getDishWarnings(dish),
  };
}

/**
 * Unified backend safety gate to be called by add_to_cart, preview_order, and place_order.
 * Checks: restaurant is_open, user city, IST opening hours (unless ENFORCE_OPEN_HOURS=false),
 * diet (never loosened), listed allergens (never removed), and fish by name.
 */
export function evaluateOrderSafety(input: OrderSafetyInput): OrderSafetyResult {
  const effectiveDiet = stricterDiet(input.user.diet, input.extraDiet ?? null);
  const effectiveAllergens = mergeAllergens(
    input.user.allergens,
    input.extraAllergens ?? []
  );

  const restCheck = checkRestaurantOrderable(input.restaurant, {
    userCity: input.user.city,
    now: input.now,
    enforceOpenHours: input.enforceOpenHours,
  });

  const rejections: ToolError[] = [...restCheck.rejections];
  let warnings: string[] = [];

  if (input.dish) {
    const dishCheck = checkDishSafety(input.dish, {
      diet: effectiveDiet,
      allergens: effectiveAllergens,
    });
    rejections.push(...dishCheck.rejections);
    warnings = dishCheck.warnings;
  }

  return {
    allowed: rejections.length === 0,
    effective_diet: effectiveDiet,
    effective_allergens: effectiveAllergens,
    open_by_hours: restCheck.open_by_hours,
    open_hours_enforced: restCheck.open_hours_enforced,
    ist_time: restCheck.ist_time,
    rejection: rejections[0] ?? null,
    rejections,
    warnings,
  };
}
