import { NextResponse } from "next/server";
import { getPool } from "@/lib/db";

export interface RateLimitConfig {
  prefix: string;
  limit: number;
  windowSeconds: number;
}

export interface RateLimitResult {
  allowed: boolean;
  count: number;
  limit: number;
  resetAt: Date;
  retryAfterSeconds: number;
}

export const RATE_LIMITS = {
  evalToken: {
    prefix: "eval_token",
    limit: 60,
    windowSeconds: 3600,
  },
  signup: {
    prefix: "signup",
    limit: 20,
    windowSeconds: 3600,
  },
  login: {
    prefix: "login",
    limit: 30,
    windowSeconds: 900,
  },
} as const satisfies Record<string, RateLimitConfig>;

export function getClientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first.slice(0, 64);
  }
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp.slice(0, 64);
  return "unknown";
}

export async function consumeRateLimit(
  request: Request,
  config: RateLimitConfig,
  now: Date = new Date()
): Promise<RateLimitResult> {
  const ip = getClientIp(request);
  const windowMs = config.windowSeconds * 1000;
  const windowStartMs = Math.floor(now.getTime() / windowMs) * windowMs;
  const windowStart = new Date(windowStartMs);
  const resetAt = new Date(windowStartMs + windowMs);
  const retryAfterSeconds = Math.max(
    1,
    Math.ceil((resetAt.getTime() - now.getTime()) / 1000)
  );
  const key = `${config.prefix}:${ip}`;

  const pool = getPool();
  const result = await pool.query<{ count: number }>(
    `INSERT INTO rate_limits (key, window_start, count)
     VALUES ($1, $2, 1)
     ON CONFLICT (key, window_start)
     DO UPDATE SET count = rate_limits.count + 1
     RETURNING count`,
    [key, windowStart]
  );

  const count = result.rows[0]?.count ?? 1;
  return {
    allowed: count <= config.limit,
    count,
    limit: config.limit,
    resetAt,
    retryAfterSeconds,
  };
}

export function rateLimitExceededResponse(result: RateLimitResult): NextResponse {
  return NextResponse.json(
    { error: "Rate limit exceeded. Please try again later." },
    {
      status: 429,
      headers: {
        "Retry-After": String(result.retryAfterSeconds),
        "X-RateLimit-Limit": String(result.limit),
        "X-RateLimit-Reset": result.resetAt.toISOString(),
      },
    }
  );
}
