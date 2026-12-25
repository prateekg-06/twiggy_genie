import { z } from "zod";
import { getPool } from "@/lib/db";
import {
  CANONICAL_ALLERGENS,
  CITIES,
  DIETS,
  mapAllergens,
  type Allergen,
  type City,
  type Diet,
} from "@/lib/allergens";

export interface ProfileData {
  city: City;
  address: string | null;
  address_lat: number | null;
  address_lng: number | null;
  diet: Diet;
  allergens: Allergen[];
  chat_allergens: Allergen[];
  chat_diet: Diet | null;
  unmapped_allergens: string[];
  budget_rs: number | null;
  updated_at: string;
}

interface ProfileRow {
  city: City;
  address: string | null;
  address_lat: number | null;
  address_lng: number | null;
  diet: Diet;
  allergens: Allergen[];
  chat_allergens: Allergen[];
  chat_diet: Diet | null;
  unmapped_allergens: string[];
  budget_rs: number | null;
  updated_at: Date;
}

const optionalTrimmedString = z
  .string()
  .max(500)
  .nullable()
  .optional()
  .transform((val) => {
    if (val === null || val === undefined) return null;
    const trimmed = val.trim();
    return trimmed.length === 0 ? null : trimmed;
  });

const optionalLatSchema = z
  .number()
  .finite()
  .min(-90, "Latitude must be between -90 and 90.")
  .max(90, "Latitude must be between -90 and 90.")
  .nullable()
  .optional()
  .transform((val) => (val === undefined ? null : val));

const optionalLngSchema = z
  .number()
  .finite()
  .min(-180, "Longitude must be between -180 and 180.")
  .max(180, "Longitude must be between -180 and 180.")
  .nullable()
  .optional()
  .transform((val) => (val === undefined ? null : val));

const optionalBudgetSchema = z
  .number()
  .finite()
  .int("Budget must be a whole number in rupees.")
  .positive("Budget must be greater than 0.")
  .nullable()
  .optional()
  .transform((val) => (val === undefined ? null : val));

export const profileInputSchema = z
  .object({
    city: z.enum(CITIES, {
      error: `City must be one of: ${CITIES.join(", ")}.`,
    }),
    address: optionalTrimmedString,
    address_lat: optionalLatSchema,
    address_lng: optionalLngSchema,
    diet: z.enum(DIETS, {
      error: `Diet must be one of: ${DIETS.join(", ")}.`,
    }),
    allergens: z
      .array(z.string().max(64))
      .max(50, "Too many allergen entries.")
      .default([]),
    budget_rs: optionalBudgetSchema,
  })
  .superRefine((data, ctx) => {
    const hasLat = data.address_lat !== null;
    const hasLng = data.address_lng !== null;
    if (hasLat !== hasLng) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["address_lat"],
        message: "Provide both latitude and longitude, or leave both empty.",
      });
    }

    const mapped = mapAllergens(data.allergens);
    if (!mapped.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["allergens"],
        message: `Unrecognized allergen(s): ${mapped.unknown.join(", ")}. Allowed categories: ${CANONICAL_ALLERGENS.join(", ")}.`,
      });
    }
  })
  .transform((data) => {
    const mapped = mapAllergens(data.allergens);
    return {
      city: data.city,
      address: data.address,
      address_lat: data.address_lat,
      address_lng: data.address_lng,
      diet: data.diet,
      allergens: mapped.ok ? mapped.allergens : [],
      budget_rs: data.budget_rs,
    };
  });

export type ValidatedProfileInput = z.output<typeof profileInputSchema>;

function toProfileData(row: ProfileRow): ProfileData {
  return {
    city: row.city,
    address: row.address,
    address_lat: row.address_lat,
    address_lng: row.address_lng,
    diet: row.diet,
    allergens: row.allergens ?? [],
    chat_allergens: row.chat_allergens ?? [],
    chat_diet: row.chat_diet ?? null,
    unmapped_allergens: row.unmapped_allergens ?? [],
    budget_rs: row.budget_rs,
    updated_at: row.updated_at.toISOString(),
  };
}

export async function getProfileByUserId(
  userId: string
): Promise<ProfileData | null> {
  const pool = getPool();
  const result = await pool.query<ProfileRow>(
    `SELECT city, address, address_lat, address_lng, diet, allergens,
            chat_allergens, chat_diet, unmapped_allergens, budget_rs, updated_at
     FROM profiles
     WHERE user_id = $1
     LIMIT 1`,
    [userId]
  );

  const row = result.rows[0];
  return row ? toProfileData(row) : null;
}

export async function upsertProfileForUserId(
  userId: string,
  input: ValidatedProfileInput
): Promise<ProfileData> {
  const pool = getPool();
  // Never overwrite chat_allergens, chat_diet, or unmapped_allergens when saving /profile.
  const result = await pool.query<ProfileRow>(
    `INSERT INTO profiles (
       user_id, city, address, address_lat, address_lng, diet, allergens, budget_rs, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
     ON CONFLICT (user_id) DO UPDATE SET
       city        = EXCLUDED.city,
       address     = EXCLUDED.address,
       address_lat = EXCLUDED.address_lat,
       address_lng = EXCLUDED.address_lng,
       diet        = EXCLUDED.diet,
       allergens   = EXCLUDED.allergens,
       budget_rs   = EXCLUDED.budget_rs,
       updated_at  = now()
     RETURNING city, address, address_lat, address_lng, diet, allergens,
               chat_allergens, chat_diet, unmapped_allergens, budget_rs, updated_at`,
    [
      userId,
      input.city,
      input.address,
      input.address_lat,
      input.address_lng,
      input.diet,
      input.allergens,
      input.budget_rs,
    ]
  );

  return toProfileData(result.rows[0]);
}
