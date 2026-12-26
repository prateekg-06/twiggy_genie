import { NextResponse } from "next/server";
import { placeOrder, placeOrderInputSchema } from "@/lib/orders";
import { requireAuthenticatedUser } from "@/lib/request-auth";

export async function POST(request: Request) {
  const authResult = await requireAuthenticatedUser(request);
  if (!authResult.ok) {
    return NextResponse.json(
      { error: authResult.error },
      { status: authResult.status }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      {
        error: {
          code: "INVALID_JSON",
          message: "Invalid JSON request body.",
          retryable: false,
          next_step: "Send a JSON object containing confirmation_id.",
        },
      },
      { status: 400 }
    );
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json(
      {
        error: {
          code: "INVALID_INPUT",
          message: "Request body must be a JSON object.",
          retryable: false,
          next_step: "Send a JSON object containing confirmation_id.",
        },
      },
      { status: 400 }
    );
  }

  const record = body as Record<string, unknown>;
  if (
    "user_id" in record ||
    "userId" in record ||
    "cart_id" in record ||
    "cartId" in record
  ) {
    return NextResponse.json(
      {
        error: {
          code: "FORBIDDEN_FIELD",
          message: "user_id and cart_id cannot be supplied in the request body.",
          retryable: false,
          next_step: "Omit user_id and cart_id; only confirmation_id is needed.",
        },
      },
      { status: 400 }
    );
  }

  if (
    record.confirmation_id === undefined ||
    record.confirmation_id === null ||
    (typeof record.confirmation_id === "string" &&
      record.confirmation_id.trim().length === 0)
  ) {
    return NextResponse.json(
      {
        error: {
          code: "MISSING_CONFIRMATION_ID",
          message: "confirmation_id is required to place an order.",
          retryable: false,
          next_step: "Call preview_order first and pass the returned confirmation_id.",
        },
      },
      { status: 400 }
    );
  }

  const parsed = placeOrderInputSchema.safeParse(record);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: {
          code: "INVALID_INPUT",
          message: parsed.error.issues[0]?.message ?? "Invalid place_order input.",
          retryable: false,
          next_step: "Provide confirmation_id and optional boolean acknowledge_high_value / acknowledge_over_budget.",
        },
      },
      { status: 400 }
    );
  }

  const result = await placeOrder(authResult.user.id, parsed.data);
  if (!result.ok) {
    return NextResponse.json(
      { error: result.error, rejections: result.rejections },
      { status: result.status }
    );
  }

  return NextResponse.json(result.data, { status: 201 });
}
