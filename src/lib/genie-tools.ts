import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { tool } from "ai";
import { z } from "zod";
import { DIETS } from "@/lib/allergens";
import {
  GENIE_ALLOWED_TOOLS,
  type GenieGuardOutcome,
  type GenieTurnGuard,
} from "@/lib/genie-guard";
import { createTwiggyMcpServer } from "@/lib/mcp-server";
import type { ProfileData } from "@/lib/profile";
import { resolveBearerToken } from "@/lib/tokens";

export interface McpToolCallTiming {
  name: string;
  ms: number;
  isError: boolean;
  total?: number;
}

export type McpToolInvoker = (
  toolName: (typeof GENIE_ALLOWED_TOOLS)[number],
  args: Record<string, unknown>
) => Promise<GenieGuardOutcome>;

function parseMcpToolResult(raw: unknown): GenieGuardOutcome {
  const res = raw as {
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    content?: Array<{ type?: string; text?: string }>;
  };

  if (res?.isError) {
    const text = res.content?.find((c) => c.type === "text")?.text;
    let payload: Record<string, unknown> = {};
    if (text) {
      try {
        payload = JSON.parse(text) as Record<string, unknown>;
      } catch {
        payload = {
          error: {
            code: "TOOL_ERROR",
            message: text,
            retryable: false,
            next_step: "Explain the error and ask the user one question.",
          },
        };
      }
    }
    return { isError: true, payload };
  }

  if (res?.structuredContent && typeof res.structuredContent === "object") {
    return { isError: false, payload: res.structuredContent };
  }

  const text = res?.content?.find((c) => c.type === "text")?.text;
  if (text) {
    try {
      return {
        isError: false,
        payload: JSON.parse(text) as Record<string, unknown>,
      };
    } catch {
      return { isError: false, payload: { text } };
    }
  }

  return { isError: false, payload: {} };
}

/**
 * Connects a short-lived MCP client to our remote /mcp endpoint using a server-side token.
 * The token is never returned, logged, or passed to the model or browser.
 */
export async function connectGenieMcpClient(
  mcpUrl: string,
  bearerToken: string
): Promise<{
  invokeTool: McpToolInvoker;
  close: () => Promise<void>;
}> {
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${bearerToken}`,
      },
    },
  });

  const client = new Client({
    name: "twiggy-genie-web-agent",
    version: "0.1.0",
  });

  await client.connect(transport);

  return {
    async invokeTool(toolName, args) {
      const result = await client.callTool({
        name: toolName,
        arguments: args,
      });
      return parseMcpToolResult(result);
    },
    async close() {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
    },
  };
}

/**
 * Connects Genie directly to our McpServer over InMemoryTransport after verifying
 * the short-lived bearer token with resolveBearerToken.
 * Avoids an extra serverless cold start, public loopback TLS hop, and per-tool DB token lookup
 * while keeping the exact same MCP protocol, tool schemas, auth validation, and safety checks.
 */
export async function connectInProcessGenieMcpClient(
  bearerToken: string,
  profile: ProfileData,
  options?: {
    now?: Date;
    enforceOpenHours?: boolean;
    onToolCall?: (timing: McpToolCallTiming) => void;
  }
): Promise<{
  invokeTool: McpToolInvoker;
  close: () => Promise<void>;
}> {
  const resolved = await resolveBearerToken(
    `Bearer ${bearerToken}`,
    options?.now
  );
  if (!resolved.ok) {
    throw new Error(`MCP token authentication failed: ${resolved.error}`);
  }

  const server = createTwiggyMcpServer(resolved.user.id, profile, {
    now: options?.now,
    enforceOpenHours: options?.enforceOpenHours,
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();

  const client = new Client({
    name: "twiggy-genie-web-agent",
    version: "0.1.0",
  });

  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  return {
    async invokeTool(toolName, args) {
      const t0 = Date.now();
      const result = await client.callTool({
        name: toolName,
        arguments: args,
      });
      const parsed = parseMcpToolResult(result);
      const totalVal =
        typeof parsed.payload.total === "number"
          ? parsed.payload.total
          : undefined;
      options?.onToolCall?.({
        name: toolName,
        ms: Date.now() - t0,
        isError: parsed.isError,
        total: totalVal,
      });
      return parsed;
    },
    async close() {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
      await clientTransport.close().catch(() => {});
      await serverTransport.close().catch(() => {});
    },
  };
}

/**
 * Exposes ONLY search_restaurants, get_menu, and view_cart to Genie in this step,
 * each wrapped in GenieTurnGuard to enforce turn limits in backend code.
 */
export function createGuardedGenieTools(
  guard: GenieTurnGuard,
  invokeTool: McpToolInvoker
) {
  return {
    search_restaurants: tool({
      description:
        "Search restaurants in the user's profile city with cuisine, veg, price_band, rating, ETA, and dish-level filters. Returns compact results (at most 5 restaurants and 3 matching dishes each, plus total and matching_dish_count). Use min_spice=3 for spicy. Profile city, diet, and listed allergens (plus fish by name) are enforced in backend code. Never returns restaurant descriptions and never relaxes price or ETA limits automatically. Call get_menu for more dishes from a restaurant.",
      inputSchema: z.object({
        cuisine: z
          .string()
          .optional()
          .describe("Exact cuisine field match (case-insensitive)."),
        veg: z
          .boolean()
          .optional()
          .describe("If true, require at least one veg dish."),
        price: z
          .number()
          .int()
          .min(1)
          .max(3)
          .optional()
          .describe("Hard max restaurant price_band (1-3)."),
        rating: z
          .number()
          .min(0)
          .max(5)
          .optional()
          .describe("Minimum restaurant rating (0-5)."),
        max_eta: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Hard max delivery ETA in minutes."),
        diet: z
          .enum(DIETS)
          .optional()
          .describe("Optional stricter diet filter."),
        exclude_allergens: z
          .array(z.string())
          .optional()
          .describe("Additional allergen words to exclude."),
        min_spice: z
          .number()
          .int()
          .min(0)
          .max(5)
          .optional()
          .describe("Minimum dish spice_level (0-5; 3+ for spicy)."),
        max_price: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Hard max dish price in rupees."),
        include_closed: z
          .boolean()
          .optional()
          .describe("If true, include closed restaurants marked can_order=false."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Max restaurants to return (capped at 5 for compact results, default 5)."),
      }),
      execute: async (args) => {
        const outcome = await guard.execute(
          "search_restaurants",
          args as Record<string, unknown>,
          () => invokeTool("search_restaurants", args as Record<string, unknown>)
        );
        return outcome.payload;
      },
    }),

    get_menu: tool({
      description:
        "Get dishes from a restaurant in the user's profile city. Enforces profile city, diet, and listed allergens (plus fish by name), includes curd and doubtful-Jain warnings, and never returns descriptions.",
      inputSchema: z.object({
        restaurant_id: z
          .string()
          .describe("Restaurant ID (for example R001) in the user's city."),
        diet: z
          .enum(DIETS)
          .optional()
          .describe("Optional stricter diet filter."),
        exclude_allergens: z
          .array(z.string())
          .optional()
          .describe("Additional allergen words to exclude."),
        min_spice: z
          .number()
          .int()
          .min(0)
          .max(5)
          .optional()
          .describe("Minimum dish spice_level (0-5; 3+ for spicy)."),
        max_price: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Hard max dish price in rupees."),
        max_eta: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Hard max dish ETA in minutes."),
      }),
      execute: async (args) => {
        const outcome = await guard.execute(
          "get_menu",
          args as Record<string, unknown>,
          () => invokeTool("get_menu", args as Record<string, unknown>)
        );
        return outcome.payload;
      },
    }),

    view_cart: tool({
      description:
        "View the user's active cart and saved carts, rechecking all items against current prices, opening hours, diet, and listed allergens.",
      inputSchema: z.object({}),
      execute: async (args) => {
        const outcome = await guard.execute(
          "view_cart",
          args as Record<string, unknown>,
          () => invokeTool("view_cart", args as Record<string, unknown>)
        );
        return outcome.payload;
      },
    }),
  };
}
