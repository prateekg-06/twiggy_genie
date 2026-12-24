import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { NextResponse } from "next/server";
import { createTwiggyMcpServer } from "@/lib/mcp-server";
import { getProfileByUserId } from "@/lib/profile";
import { resolveBearerToken } from "@/lib/tokens";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function authenticateMcpRequest(request: Request) {
  const resolved = await resolveBearerToken(request.headers.get("authorization"));
  if (!resolved.ok) {
    return {
      ok: false as const,
      response: NextResponse.json(
        {
          error: {
            code: "UNAUTHORIZED",
            message: resolved.error,
            retryable: false,
            next_step: "Send a valid, non-expired, non-revoked Authorization: Bearer <token> header.",
          },
        },
        { status: 401 }
      ),
    };
  }

  const profile = await getProfileByUserId(resolved.user.id);
  if (!profile) {
    return {
      ok: false as const,
      response: NextResponse.json(
        {
          error: {
            code: "PROFILE_REQUIRED",
            message: "Complete your profile (city, diet, allergens) before using MCP tools.",
            retryable: false,
            next_step: "Save your profile at /profile or use POST /api/eval/token to create an eval profile.",
          },
        },
        { status: 400 }
      ),
    };
  }

  return { ok: true as const, userId: resolved.user.id, profile };
}

export async function POST(request: Request) {
  const authResult = await authenticateMcpRequest(request);
  if (!authResult.ok) {
    return authResult.response;
  }

  const server = createTwiggyMcpServer(authResult.userId, authResult.profile);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } catch {
    return NextResponse.json(
      {
        error: {
          code: "MCP_SERVER_ERROR",
          message: "Could not handle MCP request.",
          retryable: true,
          next_step: "Retry the MCP request in a moment.",
        },
      },
      { status: 500 }
    );
  } finally {
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
}

export async function GET(request: Request) {
  const authResult = await authenticateMcpRequest(request);
  if (!authResult.ok) {
    return authResult.response;
  }

  return NextResponse.json(
    {
      error: {
        code: "METHOD_NOT_ALLOWED",
        message: "This MCP endpoint runs in stateless Streamable HTTP mode. Use POST /mcp.",
        retryable: false,
        next_step: "Send MCP JSON-RPC requests using HTTP POST to /mcp.",
      },
    },
    { status: 405, headers: { Allow: "POST" } }
  );
}

export async function DELETE(request: Request) {
  const authResult = await authenticateMcpRequest(request);
  if (!authResult.ok) {
    return authResult.response;
  }

  return NextResponse.json(
    {
      error: {
        code: "METHOD_NOT_ALLOWED",
        message: "This MCP endpoint is stateless and has no sessions to delete.",
        retryable: false,
        next_step: "Use HTTP POST to /mcp.",
      },
    },
    { status: 405, headers: { Allow: "POST" } }
  );
}
