import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@/lib/auth";
import type { UserLocationInput } from "@/lib/eta";
import { getProfileByUserId } from "@/lib/profile";
import {
  restaurantSearchInputSchema,
  searchRestaurants,
} from "@/lib/restaurants";
import { resolveBearerToken } from "@/lib/tokens";

function parseBooleanParam(
  raw: string | null,
  field: string
): { ok: true; value: boolean | undefined } | { ok: false; error: string } {
  if (raw === null) return { ok: true, value: undefined };
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true") return { ok: true, value: true };
  if (normalized === "false") return { ok: true, value: false };
  return { ok: false, error: `${field} must be "true" or "false".` };
}

function parseNumberParam(
  raw: string | null,
  field: string
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  if (raw === null) return { ok: true, value: undefined };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: `${field} cannot be empty.` };
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    return { ok: false, error: `${field} must be a valid number.` };
  }
  return { ok: true, value: num };
}

export async function GET(request: NextRequest) {
  let userLocation: UserLocationInput | null = null;

  const authHeader = request.headers.get("authorization");
  if (authHeader !== null) {
    const resolved = await resolveBearerToken(authHeader);
    if (!resolved.ok) {
      return NextResponse.json(
        { error: resolved.error },
        { status: resolved.status }
      );
    }
    const profile = await getProfileByUserId(resolved.user.id);
    if (profile) {
      userLocation = {
        city: profile.city,
        address_lat: profile.address_lat,
        address_lng: profile.address_lng,
      };
    }
  } else {
    const session = await auth();
    const userId = session?.user?.id;
    if (userId) {
      const profile = await getProfileByUserId(userId);
      if (profile) {
        userLocation = {
          city: profile.city,
          address_lat: profile.address_lat,
          address_lng: profile.address_lng,
        };
      }
    }
  }

  const sp = request.nextUrl.searchParams;

  const veg = parseBooleanParam(sp.get("veg"), "veg");
  if (!veg.ok) {
    return NextResponse.json({ error: veg.error }, { status: 400 });
  }

  const includeClosed = parseBooleanParam(
    sp.get("include_closed"),
    "include_closed"
  );
  if (!includeClosed.ok) {
    return NextResponse.json({ error: includeClosed.error }, { status: 400 });
  }

  const price = parseNumberParam(sp.get("price"), "price");
  if (!price.ok) {
    return NextResponse.json({ error: price.error }, { status: 400 });
  }

  const rating = parseNumberParam(sp.get("rating"), "rating");
  if (!rating.ok) {
    return NextResponse.json({ error: rating.error }, { status: 400 });
  }

  const maxEta = parseNumberParam(sp.get("max_eta"), "max_eta");
  if (!maxEta.ok) {
    return NextResponse.json({ error: maxEta.error }, { status: 400 });
  }

  const limit = parseNumberParam(sp.get("limit"), "limit");
  if (!limit.ok) {
    return NextResponse.json({ error: limit.error }, { status: 400 });
  }

  const rawInput: Record<string, unknown> = {
    city: sp.get("city") ?? undefined,
    cuisine: sp.get("cuisine") ?? undefined,
    restaurant_name: sp.get("restaurant_name") ?? undefined,
    dish_name: sp.get("dish_name") ?? undefined,
    veg: veg.value,
    price: price.value,
    rating: rating.value,
    max_eta: maxEta.value,
    include_closed: includeClosed.value,
    limit: limit.value,
  };

  const parsed = restaurantSearchInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0]?.message ?? "Invalid search parameters.";
    return NextResponse.json({ error: firstIssue }, { status: 400 });
  }

  try {
    const result = await searchRestaurants(parsed.data, userLocation);
    return NextResponse.json(result);
  } catch {
    return NextResponse.json(
      { error: "Could not search restaurants." },
      { status: 500 }
    );
  }
}
