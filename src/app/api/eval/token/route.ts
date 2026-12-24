import { NextResponse } from "next/server";
import { z } from "zod";
import { CANONICAL_ALLERGENS, CITIES, DIETS, mapAllergens } from "@/lib/allergens";
import { getPool } from "@/lib/db";
import {
  consumeRateLimit,
  RATE_LIMITS,
  rateLimitExceededResponse,
} from "@/lib/rate-limit";
import { createTokenForUser } from "@/lib/tokens";

const evalTokenInputSchema = z
  .object({
    diet: z.enum(DIETS, {
      error: `diet must be one of: ${DIETS.join(", ")}.`,
    }),
    allergens: z
      .array(z.string().max(64))
      .max(50, "Too many allergen entries.")
      .default([]),
    city: z.enum(CITIES, {
      error: `city must be one of: ${CITIES.join(", ")}.`,
    }),
    budget: z
      .number()
      .finite()
      .int("budget must be a whole number in rupees.")
      .positive("budget must be greater than 0.")
      .nullable()
      .optional()
      .transform((val) => (val === undefined ? null : val)),
  })
  .superRefine((data, ctx) => {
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
      diet: data.diet,
      allergens: mapped.ok ? mapped.allergens : [],
      city: data.city,
      budget_rs: data.budget,
    };
  });

export async function POST(request: Request) {
  try {
    const limit = await consumeRateLimit(request, RATE_LIMITS.evalToken);
    if (!limit.allowed) {
      return rateLimitExceededResponse(limit);
    }
  } catch {
    return NextResponse.json(
      { error: "Could not verify rate limit. Please try again." },
      { status: 500 }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON request body." },
      { status: 400 }
    );
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json(
      { error: "Request body must be a JSON object." },
      { status: 400 }
    );
  }

  const parsed = evalTokenInputSchema.safeParse(body);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0]?.message ?? "Invalid input.";
    return NextResponse.json({ error: firstIssue }, { status: 400 });
  }

  const { diet, allergens, city, budget_rs } = parsed.data;
  const pool = getPool();
  const client = await pool.connect();

  let inTx = false;
  try {
    await client.query("BEGIN");
    inTx = true;

    const userResult = await client.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, is_eval)
       VALUES (NULL, NULL, TRUE)
       RETURNING id`
    );
    const userId = userResult.rows[0].id;

    await client.query(
      `INSERT INTO profiles (user_id, city, diet, allergens, budget_rs)
       VALUES ($1, $2, $3, $4, $5)`,
      [userId, city, diet, allergens, budget_rs]
    );

    const { token } = await createTokenForUser(client, userId, "eval");

    await client.query("COMMIT");
    inTx = false;

    return NextResponse.json({ token }, { status: 201 });
  } catch {
    if (inTx) {
      await client.query("ROLLBACK").catch(() => {});
    }
    return NextResponse.json(
      { error: "Could not create eval token." },
      { status: 500 }
    );
  } finally {
    client.release();
  }
}
