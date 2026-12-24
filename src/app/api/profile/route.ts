import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import {
  getProfileByUserId,
  profileInputSchema,
  upsertProfileForUserId,
} from "@/lib/profile";

export async function GET() {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) {
    return NextResponse.json(
      { error: "Authentication required." },
      { status: 401 }
    );
  }

  try {
    const profile = await getProfileByUserId(userId);
    return NextResponse.json({ profile });
  } catch {
    return NextResponse.json(
      { error: "Could not load profile." },
      { status: 500 }
    );
  }
}

export async function PUT(request: Request) {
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

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json(
      { error: "Request body must be a JSON object." },
      { status: 400 }
    );
  }

  // Reject attempts to supply a target user id; the user id comes only from the session.
  const record = body as Record<string, unknown>;
  if ("user_id" in record || "userId" in record) {
    return NextResponse.json(
      { error: "user_id cannot be supplied in the request body." },
      { status: 400 }
    );
  }

  const parsed = profileInputSchema.safeParse(body);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0]?.message ?? "Invalid profile input.";
    return NextResponse.json(
      {
        error: firstIssue,
        issues: parsed.error.issues.map((issue) => ({
          field: issue.path.join("."),
          message: issue.message,
        })),
      },
      { status: 400 }
    );
  }

  try {
    const profile = await upsertProfileForUserId(userId, parsed.data);
    return NextResponse.json({ profile });
  } catch {
    return NextResponse.json(
      { error: "Could not save profile." },
      { status: 500 }
    );
  }
}
