import { auth } from "@/lib/auth";
import { resolveBearerToken } from "@/lib/tokens";

export interface AuthToolError {
  code: "UNAUTHORIZED";
  message: string;
  retryable: false;
  next_step: string;
}

export type RequestAuthResult =
  | {
      ok: true;
      user: {
        id: string;
        source: "bearer" | "session";
      };
    }
  | {
      ok: false;
      status: 401;
      error: AuthToolError;
    };

/**
 * Resolves the authenticated user strictly from either Authorization: Bearer <token>
 * or the Auth.js session cookie. Never trusts caller-supplied user IDs.
 */
export async function requireAuthenticatedUser(
  request: Request
): Promise<RequestAuthResult> {
  const authHeader = request.headers.get("authorization");
  if (authHeader !== null) {
    const resolved = await resolveBearerToken(authHeader);
    if (!resolved.ok) {
      return {
        ok: false,
        status: 401,
        error: {
          code: "UNAUTHORIZED",
          message: resolved.error,
          retryable: false,
          next_step: "Provide a valid, non-expired, non-revoked bearer token.",
        },
      };
    }
    return {
      ok: true,
      user: {
        id: resolved.user.id,
        source: "bearer",
      },
    };
  }

  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) {
    return {
      ok: false,
      status: 401,
      error: {
        code: "UNAUTHORIZED",
        message: "Authentication required.",
        retryable: false,
        next_step: "Log in or send an Authorization: Bearer <token> header.",
      },
    };
  }

  return {
    ok: true,
    user: {
      id: userId,
      source: "session",
    },
  };
}
