import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@/lib/auth";
import {
  effectiveAllergensFromProfile,
  effectiveDietFromProfile,
} from "@/lib/chat-safety";
import {
  getRestaurantMenu,
  menuFilterInputSchema,
  type MenuUserContext,
} from "@/lib/menu";
import { getProfileByUserId } from "@/lib/profile";
import { resolveBearerToken } from "@/lib/tokens";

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

function parseAllergenList(rawParams: string[]): string[] {
  const words: string[] = [];
  for (const raw of rawParams) {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (trimmed) words.push(trimmed);
    }
  }
  return words;
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  let userContext: MenuUserContext | null = null;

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
      userContext = {
        diet: effectiveDietFromProfile(profile),
        allergens: effectiveAllergensFromProfile(profile),
        location: {
          city: profile.city,
          address_lat: profile.address_lat,
          address_lng: profile.address_lng,
        },
      };
    }
  } else {
    const session = await auth();
    const userId = session?.user?.id;
    if (userId) {
      const profile = await getProfileByUserId(userId);
      if (profile) {
        userContext = {
          diet: effectiveDietFromProfile(profile),
          allergens: effectiveAllergensFromProfile(profile),
          location: {
            city: profile.city,
            address_lat: profile.address_lat,
            address_lng: profile.address_lng,
          },
        };
      }
    }
  }

  const sp = request.nextUrl.searchParams;

  const minSpice = parseNumberParam(sp.get("min_spice"), "min_spice");
  if (!minSpice.ok) {
    return NextResponse.json({ error: minSpice.error }, { status: 400 });
  }

  const maxPrice = parseNumberParam(sp.get("max_price"), "max_price");
  if (!maxPrice.ok) {
    return NextResponse.json({ error: maxPrice.error }, { status: 400 });
  }

  const maxEta = parseNumberParam(sp.get("max_eta"), "max_eta");
  if (!maxEta.ok) {
    return NextResponse.json({ error: maxEta.error }, { status: 400 });
  }

  const excludeAllergens = parseAllergenList(sp.getAll("exclude_allergens"));
  const dietRaw = sp.get("diet");

  const parsed = menuFilterInputSchema.safeParse({
    diet: dietRaw !== null ? dietRaw.trim().toLowerCase() : undefined,
    exclude_allergens: excludeAllergens,
    min_spice: minSpice.value,
    max_price: maxPrice.value,
    max_eta: maxEta.value,
  });

  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0]?.message ?? "Invalid menu filters.";
    return NextResponse.json({ error: firstIssue }, { status: 400 });
  }

  const { id } = await context.params;
  try {
    const result = await getRestaurantMenu(id, parsed.data, userContext);
    if (!result.found) {
      return NextResponse.json(
        { error: `Restaurant "${id}" not found.` },
        { status: 404 }
      );
    }
    return NextResponse.json(result);
  } catch {
    return NextResponse.json(
      { error: "Could not load menu." },
      { status: 500 }
    );
  }
}
