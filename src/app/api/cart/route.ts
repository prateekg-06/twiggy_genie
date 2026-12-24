import { NextResponse } from "next/server";
import { viewCart } from "@/lib/cart";
import { requireAuthenticatedUser } from "@/lib/request-auth";

export async function GET(request: Request) {
  const authResult = await requireAuthenticatedUser(request);
  if (!authResult.ok) {
    return NextResponse.json(
      { error: authResult.error },
      { status: authResult.status }
    );
  }

  const result = await viewCart(authResult.user.id);
  if (!result.ok) {
    return NextResponse.json(
      { error: result.error, rejections: result.rejections },
      { status: result.status }
    );
  }

  return NextResponse.json(result.data);
}
