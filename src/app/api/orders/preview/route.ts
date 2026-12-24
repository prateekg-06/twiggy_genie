import { NextResponse } from "next/server";
import { previewOrder, previewOrderInputSchema } from "@/lib/preview";
import { requireAuthenticatedUser } from "@/lib/request-auth";

export async function POST(request: Request) {
  const authResult = await requireAuthenticatedUser(request);
  if (!authResult.ok) {
    return NextResponse.json(
      { error: authResult.error },
      { status: authResult.status }
    );
  }

  let body: Record<string, unknown> = {};
  const rawText = await request.text();
  if (rawText.trim().length > 0) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      return NextResponse.json(
        {
          error: {
            code: "INVALID_JSON",
            message: "Invalid JSON request body.",
            retryable: false,
            next_step: "Send an empty body or a valid JSON object.",
          },
        },
        { status: 400 }
      );
    }
    if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
      return NextResponse.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "Request body must be a JSON object.",
            retryable: false,
            next_step: "Send an empty body or a valid JSON object.",
          },
        },
        { status: 400 }
      );
    }
    body = parsedJson as Record<string, unknown>;
  }

  if (
    "user_id" in body ||
    "userId" in body ||
    "cart_id" in body ||
    "cartId" in body
  ) {
    return NextResponse.json(
      {
        error: {
          code: "FORBIDDEN_FIELD",
          message: "user_id and cart_id cannot be supplied in the request body.",
          retryable: false,
          next_step: "Omit user_id and cart_id; the authenticated user's active cart is used automatically.",
        },
      },
      { status: 400 }
    );
  }

  const parsed = previewOrderInputSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: {
          code: "INVALID_INPUT",
          message: parsed.error.issues[0]?.message ?? "Invalid preview input.",
          retryable: false,
          next_step: "Provide valid optional extra_diet and extra_allergens fields.",
        },
      },
      { status: 400 }
    );
  }

  const result = await previewOrder(authResult.user.id, parsed.data);
  if (!result.ok) {
    return NextResponse.json(
      { error: result.error, rejections: result.rejections },
      { status: result.status }
    );
  }

  return NextResponse.json(result.data, { status: 201 });
}
