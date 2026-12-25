import {
  CANONICAL_ALLERGENS,
  mapAllergens,
  type Allergen,
  type Diet,
} from "@/lib/allergens";
import { getPool } from "@/lib/db";
import { mergeAllergens, stricterDiet, type ToolError } from "@/lib/safety";

export interface ChatSafetyConstraints {
  chat_allergens: Allergen[];
  chat_diet: Diet | null;
  unmapped_allergens: string[];
}

export interface DetectedSafetyConstraints {
  allergens: Allergen[];
  diet: Diet | null;
  unmapped: string[];
}

export interface ExpandedAllergensResult {
  mapped: Allergen[];
  unknown: string[];
}

const NUT_BROAD_TERMS = new Set(["nut", "nuts"]);

const FILLER_WORDS = new Set([
  "food",
  "foods",
  "dish",
  "dishes",
  "item",
  "items",
  "thing",
  "things",
  "anything",
  "something",
  "everything",
  "nothing",
  "it",
  "that",
  "them",
  "this",
  "those",
  "all",
  "some",
  "any",
  "stuff",
  "meal",
  "meals",
  "ingredient",
  "ingredients",
  "spice",
  "spicy",
  "problem",
  "worries",
  "thanks",
  "thank",
  "please",
  "delay",
  "more",
  "extra",
  "issue",
  "issues",
  "order",
  "orders",
  "cart",
  "preview",
  "yes",
  "no",
  "ok",
  "okay",
  "me",
  "my",
  "i",
  "am",
  "a",
  "an",
  "the",
  "in",
  "to",
  "for",
  "of",
  "with",
]);

function normalizeTerm(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Expands allergen words using the existing mapAllergens mapper.
 * Condition 4: "nut" / "nuts" maps to BOTH peanut and tree_nut.
 */
export function expandAllergenWords(
  words: readonly string[]
): ExpandedAllergensResult {
  const mapped = new Set<Allergen>();
  const unknown: string[] = [];

  for (const raw of words) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const norm = normalizeTerm(trimmed);
    if (!norm) continue;

    if (NUT_BROAD_TERMS.has(norm)) {
      mapped.add("peanut");
      mapped.add("tree_nut");
      continue;
    }

    const res = mapAllergens([norm]);
    if (res.ok) {
      for (const a of res.allergens) mapped.add(a);
    } else if (!unknown.includes(norm)) {
      unknown.push(norm);
    }
  }

  return {
    mapped: CANONICAL_ALLERGENS.filter((a) => mapped.has(a)),
    unknown,
  };
}

function splitCandidateList(chunk: string): string[] {
  return chunk
    .split(/\s*(?:,|\/|\band\b|\bor\b|&)\s*/i)
    .map((s) =>
      normalizeTerm(
        s.replace(
          /^(?:any|the|some|my|a|an|all|strictly|completely|please|dishes|foods|items|with|containing)\s+/i,
          ""
        ).replace(
          /\s+(?:please|thanks|thank you|today|tonight|now|anymore|at all|in it|dishes|food|foods|items|products|options)$/i,
          ""
        )
      )
    )
    .filter((s) => s.length > 0 && !FILLER_WORDS.has(s));
}

function tryMapSingleOrWords(phrase: string): {
  mapped: Allergen[];
  unmapped: string[];
} {
  const full = expandAllergenWords([phrase]);
  if (full.mapped.length > 0 && full.unknown.length === 0) {
    return { mapped: full.mapped, unmapped: [] };
  }

  // Try matching multi-word trailing prefix (e.g., "tree nuts please", "peanut butter")
  const tokens = phrase.split(" ").filter((t) => t.length > 0);
  if (tokens.length > 1) {
    const mapped = new Set<Allergen>();
    const consumed = new Set<number>();

    // Check 2-word phrases first (e.g. "tree nut", "tree nuts", "egg white", "pine nut")
    for (let i = 0; i < tokens.length - 1; i++) {
      const pair = `${tokens[i]} ${tokens[i + 1]}`;
      const res = expandAllergenWords([pair]);
      if (res.mapped.length > 0) {
        for (const a of res.mapped) mapped.add(a);
        consumed.add(i);
        consumed.add(i + 1);
      }
    }
    for (let i = 0; i < tokens.length; i++) {
      if (consumed.has(i)) continue;
      if (FILLER_WORDS.has(tokens[i])) continue;
      const res = expandAllergenWords([tokens[i]]);
      if (res.mapped.length > 0) {
        for (const a of res.mapped) mapped.add(a);
        consumed.add(i);
      }
    }

    if (mapped.size > 0) {
      return {
        mapped: CANONICAL_ALLERGENS.filter((a) => mapped.has(a)),
        unmapped: [],
      };
    }

    // If explicitly an allergy phrase with a single core unknown noun at the start, keep concise word
    const firstUseful = tokens.find((t) => !FILLER_WORDS.has(t));
    if (firstUseful && tokens.length <= 3) {
      return { mapped: [], unmapped: [firstUseful] };
    }
  }

  return { mapped: [], unmapped: [phrase] };
}

/**
 * Detects chat-stated allergens, stricter diets, and unmapped allergy words from user text.
 * - Condition 2: Only EXPLICIT allergy/intolerance phrasing puts unknown words into `unmapped`.
 *   Benign phrases like "no onions", "no problem", and "no thanks" never block ordering.
 * - Condition 4: "nut allergy", "allergic to nuts", "no nuts" map to BOTH peanut and tree_nut.
 */
export function detectSafetyConstraintsFromText(
  text: string
): DetectedSafetyConstraints {
  const mappedAllergens = new Set<Allergen>();
  const unmappedWords = new Set<string>();
  let detectedDiet: Diet | null = null;

  const cleaned = text.trim();
  if (!cleaned) {
    return { allergens: [], diet: null, unmapped: [] };
  }

  // 1. Diet tightening detection (never loosens)
  if (
    /\b(?:i\s+am|i'm|im|strictly|only|prefer|keep\s+it|make\s+it|follow(?:\s+a)?)\s+jain\b|\bjain\s+(?:only|food|diet|meal|meals|options?)\b/i.test(
      cleaned
    )
  ) {
    detectedDiet = stricterDiet(detectedDiet, "jain");
  } else if (
    /\b(?:i\s+am|i'm|im|strictly|only|follow(?:\s+a)?)\s+(?:veg|vegetarian)\b|\b(?:veg|vegetarian)\s+(?:only|diet)\b|\bno\s+(?:meat|non[\s-]?veg)\b/i.test(
      cleaned
    )
  ) {
    detectedDiet = stricterDiet(detectedDiet, "veg");
  } else if (
    /\b(?:i\s+am|i'm|im|only|follow(?:\s+a)?)\s+eggetarian\b|\beggetarian\s+(?:only|diet)\b/i.test(
      cleaned
    )
  ) {
    detectedDiet = stricterDiet(detectedDiet, "eggetarian");
  }

  // 2. EXPLICIT allergy / intolerance statements -> unknown words DO go into `unmapped`!
  const explicitPrefixPattern =
    /\b(?:allergic|allergies|allergy|intolerant|intolerance|anaphylactic)\s+to\s+([^.!?;]+)/gi;
  let match: RegExpExecArray | null;
  while ((match = explicitPrefixPattern.exec(cleaned)) !== null) {
    for (const candidate of splitCandidateList(match[1])) {
      const res = tryMapSingleOrWords(candidate);
      for (const a of res.mapped) mappedAllergens.add(a);
      for (const u of res.unmapped) unmappedWords.add(u);
    }
  }

  // Suffix form: "nut allergy", "sesame allergy", "peanut and dairy allergies", "shellfish intolerance"
  const explicitSuffixPattern =
    /\b([a-z][a-z\s,&/-]{1,40}?)\s+(?:allergy|allergies|intolerance)\b/gi;
  while ((match = explicitSuffixPattern.exec(cleaned)) !== null) {
    const rawPhrase = match[1]
      .replace(/^(?:i\s+have\s+(?:a|an)?|have\s+(?:a|an)?|with\s+(?:a|an)?|severe|mild|bad|my|a|an)\s+/i, "")
      .trim();
    if (!rawPhrase || FILLER_WORDS.has(normalizeTerm(rawPhrase))) continue;
    // Skip if already the tail word like "food allergy"
    const normalized = normalizeTerm(rawPhrase);
    if (["food", "diet", "severe", "mild", "strong", "bad"].includes(normalized)) {
      continue;
    }
    for (const candidate of splitCandidateList(rawPhrase)) {
      const res = tryMapSingleOrWords(candidate);
      for (const a of res.mapped) mappedAllergens.add(a);
      for (const u of res.unmapped) unmappedWords.add(u);
    }
  }

  // Reaction form: "peanuts make me sick", "peanuts give me a reaction", "dairy causes hives", etc.
  const reactionPattern =
    /\b([a-z][a-z\s,&/-]{1,40}?)\s+(?:make|makes|give|gives|cause|causes|trigger|triggers)\s+(?:me|us|my\s+\w+)\s+(?:an?\s+)?(?:sick|ill|reaction|allergic\s+reaction|hives|rash|rashes|swelling|swell|itchy|itching|nausea|nauseous|vomit|vomiting|stomach\s*ache|anaphylaxis|break\s*out)/gi;
  while ((match = reactionPattern.exec(cleaned)) !== null) {
    const rawPhrase = match[1]
      .replace(/^(?:eating|having|any|some|the|food\s+with|foods\s+with|dishes\s+with)\s+/i, "")
      .trim();
    if (!rawPhrase || FILLER_WORDS.has(normalizeTerm(rawPhrase))) continue;
    for (const candidate of splitCandidateList(rawPhrase)) {
      const res = tryMapSingleOrWords(candidate);
      for (const a of res.mapped) mappedAllergens.add(a);
      for (const u of res.unmapped) unmappedWords.add(u);
    }
  }

  // 3. Soft avoidance phrases ("no peanuts", "without dairy", "avoid fish", "peanut-free", "gluten free"):
  //    ONLY record recognized canonical allergens (and "nut"/"nuts" -> both peanut + tree_nut).
  //    Unknown words like "no onions", "no problem", "no thanks" are IGNORED (Condition 2).
  const avoidPrefixPattern =
    /\b(?:no|without|avoid|exclude|skip|hold\s+the)\s+([^.!?;,]+)/gi;
  while ((match = avoidPrefixPattern.exec(cleaned)) !== null) {
    for (const candidate of splitCandidateList(match[1])) {
      const res = tryMapSingleOrWords(candidate);
      for (const a of res.mapped) mappedAllergens.add(a);
    }
  }

  const freeSuffixPattern = /\b([a-z]+(?:\s+[a-z]+)?)[-\s]+free\b/gi;
  while ((match = freeSuffixPattern.exec(cleaned)) !== null) {
    const candidate = normalizeTerm(match[1]);
    if (!candidate || FILLER_WORDS.has(candidate)) continue;
    const res = expandAllergenWords([candidate]);
    for (const a of res.mapped) mappedAllergens.add(a);
  }

  // Never flag a word as unmapped if it already mapped cleanly to an allergen
  return {
    allergens: CANONICAL_ALLERGENS.filter((a) => mappedAllergens.has(a)),
    diet: detectedDiet,
    unmapped: [...unmappedWords],
  };
}

export function effectiveAllergensFromProfile(profile: {
  allergens?: readonly Allergen[];
  chat_allergens?: readonly Allergen[];
}): Allergen[] {
  return mergeAllergens(profile.allergens ?? [], profile.chat_allergens ?? []);
}

export function effectiveDietFromProfile(profile: {
  diet: Diet;
  chat_diet?: Diet | null;
}): Diet {
  return (stricterDiet(profile.diet, profile.chat_diet ?? null) ??
    profile.diet) as Diet;
}

/**
 * Condition 3: Structured error telling the user WHICH unrecognised allergy word(s)
 * blocked ordering and HOW to resolve it.
 */
export function buildUnmappedAllergenError(
  unmappedWords: readonly string[]
): ToolError & { code: string } {
  const list = unmappedWords.join(", ");
  return {
    code: "UNMAPPED_ALLERGEN_PENDING",
    message: `Ordering is blocked because of an unrecognised allergy word: ${list}. I cannot reliably check recipes for "${list}" automatically.`,
    retryable: false,
    next_step: `Review or remove "${list}" on your /profile page under "Active chat safety restrictions" (or clarify which supported allergen category applies: ${CANONICAL_ALLERGENS.join(", ")}).`,
  };
}

/**
 * Persists chat/MCP-added allergens, stricter diet, and unmapped allergy words atomically.
 * Strictly add-only / tighten-only — never removes or loosens existing values.
 */
export async function persistChatSafetyConstraints(
  userId: string,
  additions: {
    allergens?: readonly Allergen[];
    diet?: Diet | null;
    unmapped?: readonly string[];
  }
): Promise<ChatSafetyConstraints> {
  const addAllergens = CANONICAL_ALLERGENS.filter((a) =>
    (additions.allergens ?? []).includes(a)
  );
  const addUnmapped = [
    ...new Set(
      (additions.unmapped ?? [])
        .map((w) => normalizeTerm(w))
        .filter((w) => w.length > 0)
    ),
  ];
  const nextDietInput = additions.diet ?? null;

  const pool = getPool();
  const client = await pool.connect();
  let inTx = false;
  try {
    await client.query("BEGIN");
    inTx = true;

    const current = (
      await client.query<{
        chat_allergens: Allergen[];
        chat_diet: Diet | null;
        unmapped_allergens: string[];
      }>(
        `SELECT chat_allergens, chat_diet, unmapped_allergens
         FROM profiles
         WHERE user_id = $1
         FOR UPDATE`,
        [userId]
      )
    ).rows[0];

    if (!current) {
      await client.query("ROLLBACK");
      inTx = false;
      return { chat_allergens: [], chat_diet: null, unmapped_allergens: [] };
    }

    const mergedAllergens = mergeAllergens(
      current.chat_allergens ?? [],
      addAllergens
    );
    const tightenedDiet = stricterDiet(current.chat_diet ?? null, nextDietInput);
    const mergedUnmapped = [
      ...new Set([...(current.unmapped_allergens ?? []), ...addUnmapped]),
    ].sort();

    await client.query(
      `UPDATE profiles
       SET chat_allergens = $2::text[],
           chat_diet = $3::text,
           unmapped_allergens = $4::text[],
           updated_at = now()
       WHERE user_id = $1`,
      [userId, mergedAllergens, tightenedDiet, mergedUnmapped]
    );

    await client.query("COMMIT");
    inTx = false;
    return {
      chat_allergens: mergedAllergens,
      chat_diet: tightenedDiet,
      unmapped_allergens: mergedUnmapped,
    };
  } catch (err) {
    if (inTx) await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export type RemoveChatConstraintInput =
  | { type: "allergen"; value: string }
  | { type: "diet" }
  | { type: "unmapped"; value: string }
  | { type: "all" };

/**
 * Condition 1: Called ONLY from the user's session-authenticated /api/profile/chat-constraints route.
 * Never called by any MCP or Genie tool. Never touches saved profiles.allergens or profiles.diet.
 */
export async function removeUserChatSafetyConstraint(
  userId: string,
  input: RemoveChatConstraintInput
): Promise<ChatSafetyConstraints> {
  const pool = getPool();
  const client = await pool.connect();
  let inTx = false;
  try {
    await client.query("BEGIN");
    inTx = true;

    const current = (
      await client.query<{
        chat_allergens: Allergen[];
        chat_diet: Diet | null;
        unmapped_allergens: string[];
      }>(
        `SELECT chat_allergens, chat_diet, unmapped_allergens
         FROM profiles
         WHERE user_id = $1
         FOR UPDATE`,
        [userId]
      )
    ).rows[0];

    if (!current) {
      await client.query("ROLLBACK");
      inTx = false;
      return { chat_allergens: [], chat_diet: null, unmapped_allergens: [] };
    }

    let nextAllergens = current.chat_allergens ?? [];
    let nextDiet = current.chat_diet ?? null;
    let nextUnmapped = current.unmapped_allergens ?? [];

    if (input.type === "all") {
      nextAllergens = [];
      nextDiet = null;
      nextUnmapped = [];
    } else if (input.type === "diet") {
      nextDiet = null;
    } else if (input.type === "allergen") {
      const target = normalizeTerm(input.value);
      nextAllergens = nextAllergens.filter((a) => normalizeTerm(a) !== target);
    } else if (input.type === "unmapped") {
      const target = normalizeTerm(input.value);
      nextUnmapped = nextUnmapped.filter((u) => normalizeTerm(u) !== target);
    }

    await client.query(
      `UPDATE profiles
       SET chat_allergens = $2::text[],
           chat_diet = $3::text,
           unmapped_allergens = $4::text[],
           updated_at = now()
       WHERE user_id = $1`,
      [userId, nextAllergens, nextDiet, nextUnmapped]
    );

    await client.query("COMMIT");
    inTx = false;
    return {
      chat_allergens: nextAllergens,
      chat_diet: nextDiet,
      unmapped_allergens: nextUnmapped,
    };
  } catch (err) {
    if (inTx) await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
