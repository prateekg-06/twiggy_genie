export const CITIES = [
  "Bengaluru",
  "Chennai",
  "Delhi",
  "Hyderabad",
  "Mumbai",
  "Pune",
] as const;

export type City = (typeof CITIES)[number];

export const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;

export type Diet = (typeof DIETS)[number];

export const CANONICAL_ALLERGENS = [
  "dairy",
  "egg",
  "fish",
  "gluten",
  "peanut",
  "shellfish",
  "soy",
  "tree_nut",
] as const;

export type Allergen = (typeof CANONICAL_ALLERGENS)[number];

const ALLERGEN_SYNONYMS: Record<string, Allergen> = {
  // dairy
  dairy: "dairy",
  milk: "dairy",
  lactose: "dairy",
  curd: "dairy",
  yogurt: "dairy",
  yoghurt: "dairy",
  cheese: "dairy",
  paneer: "dairy",
  butter: "dairy",
  ghee: "dairy",
  cream: "dairy",
  whey: "dairy",
  casein: "dairy",

  // egg
  egg: "egg",
  eggs: "egg",
  "egg white": "egg",
  "egg yolk": "egg",

  // fish (dataset has no fish allergen label; blocked by name in safety checks)
  fish: "fish",
  fishes: "fish",
  salmon: "fish",
  tuna: "fish",
  cod: "fish",
  rohu: "fish",
  katla: "fish",
  hilsa: "fish",
  mackerel: "fish",
  sardine: "fish",
  sardines: "fish",
  pomfret: "fish",
  kingfish: "fish",
  surmai: "fish",

  // gluten
  gluten: "gluten",
  wheat: "gluten",
  maida: "gluten",
  atta: "gluten",
  barley: "gluten",
  rye: "gluten",
  semolina: "gluten",
  rava: "gluten",
  sooji: "gluten",

  // peanut
  peanut: "peanut",
  peanuts: "peanut",
  groundnut: "peanut",
  groundnuts: "peanut",

  // shellfish
  shellfish: "shellfish",
  prawn: "shellfish",
  prawns: "shellfish",
  shrimp: "shellfish",
  shrimps: "shellfish",
  crab: "shellfish",
  crabs: "shellfish",
  lobster: "shellfish",
  lobsters: "shellfish",
  mussel: "shellfish",
  mussels: "shellfish",
  oyster: "shellfish",
  oysters: "shellfish",
  clam: "shellfish",
  clams: "shellfish",
  squid: "shellfish",
  calamari: "shellfish",

  // soy
  soy: "soy",
  soya: "soy",
  soybean: "soy",
  soybeans: "soy",
  tofu: "soy",
  edamame: "soy",

  // tree_nut
  "tree nut": "tree_nut",
  "tree nuts": "tree_nut",
  treenut: "tree_nut",
  treenuts: "tree_nut",
  almond: "tree_nut",
  almonds: "tree_nut",
  cashew: "tree_nut",
  cashews: "tree_nut",
  walnut: "tree_nut",
  walnuts: "tree_nut",
  pistachio: "tree_nut",
  pistachios: "tree_nut",
  hazelnut: "tree_nut",
  hazelnuts: "tree_nut",
  pecan: "tree_nut",
  pecans: "tree_nut",
  macadamia: "tree_nut",
  "brazil nut": "tree_nut",
  "pine nut": "tree_nut",
};

function normalizeAllergenToken(raw: string): string {
  return raw.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
}

export type MapAllergensResult =
  | { ok: true; allergens: Allergen[] }
  | { ok: false; unknown: string[] };

export function mapAllergens(words: readonly string[]): MapAllergensResult {
  const mapped = new Set<Allergen>();
  const unknown: string[] = [];

  for (const raw of words) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = normalizeAllergenToken(trimmed);
    const canonical = ALLERGEN_SYNONYMS[key];
    if (!canonical) {
      unknown.push(trimmed);
    } else {
      mapped.add(canonical);
    }
  }

  if (unknown.length > 0) {
    return { ok: false, unknown };
  }

  return {
    ok: true,
    allergens: CANONICAL_ALLERGENS.filter((a) => mapped.has(a)),
  };
}
