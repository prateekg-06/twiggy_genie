import { NextResponse } from "next/server";
import { z } from "zod";
import { getPool } from "@/lib/db";
import { hashPassword } from "@/lib/password";
import {
  consumeRateLimit,
  RATE_LIMITS,
  rateLimitExceededResponse,
} from "@/lib/rate-limit";

const signupSchema = z.object({
  email: z.string().trim().toLowerCase().email("Enter a valid email address.").max(254),
  password: z
    .string()
    .min(8, "Password must be at least 8 characters.")
    .refine(
      (val) => Buffer.byteLength(val, "utf8") <= 72,
      "Password must be at most 72 bytes."
    ),
});

interface CreatedUserRow {
  id: string;
  email: string;
  created_at: Date;
}

export async function POST(request: Request) {
  try {
    const limit = await consumeRateLimit(request, RATE_LIMITS.signup);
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

  const parsed = signupSchema.safeParse(body);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0]?.message ?? "Invalid input.";
    return NextResponse.json({ error: firstIssue }, { status: 400 });
  }

  const { email, password } = parsed.data;
  const passwordHash = await hashPassword(password);

  try {
    const pool = getPool();
    const result = await pool.query<CreatedUserRow>(
      `INSERT INTO users (email, password_hash, is_eval)
       VALUES ($1, $2, FALSE)
       RETURNING id, email, created_at`,
      [email, passwordHash]
    );

    const user = result.rows[0];
    return NextResponse.json(
      {
        user: {
          id: user.id,
          email: user.email,
          createdAt: user.created_at.toISOString(),
        },
      },
      { status: 201 }
    );
  } catch (err: unknown) {
    const pgErr = err as { code?: string };
    if (pgErr?.code === "23505") {
      return NextResponse.json(
        { error: "An account with this email already exists." },
        { status: 409 }
      );
    }
    return NextResponse.json(
      { error: "Could not create account. Please try again." },
      { status: 500 }
    );
  }
}
