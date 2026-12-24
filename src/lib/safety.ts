import type { Allergen, Diet } from "@/lib/allergens";

export type VegType = "veg" | "egg" | "nonveg";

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
  warnings: string[];
}

/**
 * Higher value means stricter diet.
 * Request filters may only move toward a higher number than the user's profile diet.
 */
export const DIET_STRICTNESS: Record<Diet, number> = {
  nonveg: 0,
  eggetarian: 1,
  veg: 2,
  jain: 3,
};

const FISH_NAME_PATTERN =
  /\b(fish|fishes|salmon|tuna|cod|rohu|katla|hilsa|mackerel|sardine|sardines|pomfret|kingfish|surmai)\b/i;

const CURD_WARNING_PATTERN = /\b(biryani|rogan\s+josh)\b/i;

const DOUBTFUL_JAIN_PATTERN =
  /\b(rava\s+upma|sprouts\s+chaat|paneer\s+butter\s+masala)\b/i;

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

export function mergeAllergens(
  profileAllergens: readonly Allergen[] | null | undefined,
  requestedAllergens: readonly Allergen[] | null | undefined
): Allergen[] {
  const merged = new Set<Allergen>();
  for (const a of profileAllergens ?? []) merged.add(a);
  for (const a of requestedAllergens ?? []) merged.add(a);
  return [...merged].sort();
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
 * Shared safety check for menu filtering, add_to_cart, MCP tools, and Genie.
 * Never claims a dish is allergy-safe; only checks listed allergens and fish by name.
 */
export function checkDishSafety(
  dish: DishSafetySubject,
  constraints: SafetyConstraints
): DishSafetyResult {
  const reasons: string[] = [];

  if (constraints.diet && !dishMatchesDiet(dish, constraints.diet)) {
    reasons.push(
      constraints.diet === "jain"
        ? `Dish is not marked jain_friendly (veg_type=${dish.veg_type}, jain_friendly=${dish.jain_friendly}).`
        : `Dish breaks diet "${constraints.diet}" (veg_type=${dish.veg_type}).`
    );
  }

  const dishAllergens = new Set(dish.allergens);
  for (const allergen of constraints.allergens) {
    if (allergen === "fish") {
      if (isFishDishName(dish.name)) {
        reasons.push('Blocked due to "fish" allergy (matched by dish name).');
      }
    } else if (dishAllergens.has(allergen)) {
      reasons.push(`Blocked due to listed allergen "${allergen}".`);
    }
  }

  return {
    allowed: reasons.length === 0,
    reasons,
    warnings: getDishWarnings(dish),
  };
}
