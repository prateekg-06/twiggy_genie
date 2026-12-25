import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { removeUserChatSafetyConstraint } from "@/lib/chat-safety";
import { getProfileByUserId } from "@/lib/profile";

const removeSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("allergen"), value: z.string().trim().min(1).max(64) }),
  z.object({ type: z.literal("diet") }),
  z.object({ type: z.literal("unmapped"), value: z.string().trim().min(1).max(64) }),
  z.object({ type: z.literal("all") }),
]);

/**
 * Session-only endpoint so the user (never the model or MCP token) can view and remove
 * chat-added allergies, chat diet, and unrecognised allergy words on /profile.
 * Does not modify saved profiles.allergens or profiles.diet.
 */
export async function DELETE(request: Request) {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) {
    return NextResponse.json(
      { error: "Authentication required." },
      { status: 401 }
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

  const parsed = removeSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid chat restriction removal request." },
      { status: 400 }
    );
  }

  try {
    await removeUserChatSafetyConstraint(userId, parsed.data);
    const profile = await getProfileByUserId(userId);
    return NextResponse.json({ profile });
  } catch {
    return NextResponse.json(
      { error: "Could not update chat safety restrictions." },
      { status: 500 }
    );
  }
}
