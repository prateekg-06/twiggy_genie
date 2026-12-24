import { NextResponse, type NextRequest } from "next/server";
import {
  restaurantSearchInputSchema,
  searchRestaurants,
} from "@/lib/restaurants";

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

  const limit = parseNumberParam(sp.get("limit"), "limit");
  if (!limit.ok) {
    return NextResponse.json({ error: limit.error }, { status: 400 });
  }

  const rawInput: Record<string, unknown> = {
    city: sp.get("city") ?? undefined,
    cuisine: sp.get("cuisine") ?? undefined,
    veg: veg.value,
    price: price.value,
    rating: rating.value,
    include_closed: includeClosed.value,
    limit: limit.value,
  };

  const parsed = restaurantSearchInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0]?.message ?? "Invalid search parameters.";
    return NextResponse.json({ error: firstIssue }, { status: 400 });
  }

  try {
    const result = await searchRestaurants(parsed.data);
    return NextResponse.json(result);
  } catch {
    return NextResponse.json(
      { error: "Could not search restaurants." },
      { status: 500 }
    );
  }
}
