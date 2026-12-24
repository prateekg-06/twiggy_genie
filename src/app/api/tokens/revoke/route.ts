import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { resolveBearerToken, revokeTokenByIdForUser } from "@/lib/tokens";

const revokeByIdSchema = z.object({
  token_id: z.string().uuid("token_id must be a valid UUID."),
});

export async function POST(request: Request) {
  const authHeader = request.headers.get("authorization");

  // Path 1: Caller revokes the bearer token presented in the Authorization header.
  if (authHeader !== null) {
    const resolved = await resolveBearerToken(authHeader);
    if (!resolved.ok) {
      return NextResponse.json(
        { error: resolved.error },
        { status: resolved.status }
      );
    }

    const revoked = await revokeTokenByIdForUser(
      resolved.user.id,
      resolved.user.tokenId
    );
    if (!revoked) {
      return NextResponse.json(
        { error: "Token already revoked." },
        { status: 404 }
      );
    }

    return NextResponse.json({ revoked: true });
  }

  // Path 2: Logged-in web user revokes one of their own tokens by token_id.
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) {
    return NextResponse.json(
      { error: "Missing bearer token." },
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

  const parsed = revokeByIdSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Invalid input." },
      { status: 400 }
    );
  }

  const revoked = await revokeTokenByIdForUser(userId, parsed.data.token_id);
  if (!revoked) {
    return NextResponse.json(
      { error: "Token not found or already revoked." },
      { status: 404 }
    );
  }

  return NextResponse.json({ revoked: true });
}
