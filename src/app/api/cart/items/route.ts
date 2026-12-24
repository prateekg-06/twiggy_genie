import { NextResponse } from "next/server";
import {
  addToCart,
  cartItemMutationSchema,
  setCartItemQuantity,
} from "@/lib/cart";
import { requireAuthenticatedUser } from "@/lib/request-auth";

async function handleMutation(request: Request, mode: "add" | "set") {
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
          next_step: "Send a valid JSON object with dish_id and quantity.",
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
          next_step: "Send a JSON object with dish_id and quantity.",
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
          next_step: "Omit user_id and cart_id; the authenticated user's active cart is used automatically.",
        },
      },
      { status: 400 }
    );
  }

  const rawPayload =
    mode === "add" && record.quantity === undefined
      ? { ...record, quantity: 1 }
      : record;

  const parsed = cartItemMutationSchema.safeParse(rawPayload);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: {
          code: "INVALID_INPUT",
          message: parsed.error.issues[0]?.message ?? "Invalid cart item input.",
          retryable: false,
          next_step: "Provide a valid dish_id and whole-number quantity (0-99).",
        },
      },
      { status: 400 }
    );
  }

  const result =
    mode === "add"
      ? await addToCart(authResult.user.id, parsed.data)
      : await setCartItemQuantity(authResult.user.id, parsed.data);

  if (!result.ok) {
    return NextResponse.json(
      { error: result.error, rejections: result.rejections },
      { status: result.status }
    );
  }

  return NextResponse.json(result.data);
}

export async function POST(request: Request) {
  return handleMutation(request, "add");
}

export async function PATCH(request: Request) {
  return handleMutation(request, "set");
}
