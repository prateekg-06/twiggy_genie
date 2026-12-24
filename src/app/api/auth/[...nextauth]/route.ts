import { NextResponse, type NextRequest } from "next/server";
import { handlers } from "@/lib/auth";
import {
  consumeRateLimit,
  RATE_LIMITS,
  rateLimitExceededResponse,
} from "@/lib/rate-limit";

export const { GET } = handlers;

export async function POST(request: NextRequest) {
  if (request.nextUrl.pathname.endsWith("/callback/credentials")) {
    try {
      const limit = await consumeRateLimit(request, RATE_LIMITS.login);
      if (!limit.allowed) {
        return rateLimitExceededResponse(limit);
      }
    } catch {
      return NextResponse.json(
        { error: "Could not verify rate limit. Please try again." },
        { status: 500 }
      );
    }
  }

  return handlers.POST(request);
}
