import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { tool } from "ai";
import { z } from "zod";
import { DIETS } from "@/lib/allergens";
import { getPool } from "@/lib/db";
import {
  stampPreviewCreatedByGenie,
  verifyGeniePlaceOrderAllowed,
} from "@/lib/genie-confirm";
import {
  GENIE_ALLOWED_TOOLS,
  normalizeDishBaseName,
  verifyGenieAddToCartAllowed,
  type AddToCartSiblingDish,
  type GenieGuardOutcome,
  type GenieTurnGuard,
} from "@/lib/genie-guard";
import { createTwiggyMcpServer } from "@/lib/mcp-server";
import type { ProfileData } from "@/lib/profile";
import { CUISINES } from "@/lib/restaurants";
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

export interface GenieToolContext {
  userId?: string;
  currentMsgHash?: string | null;
  currentUserText?: string;
  allowedPreviewIdForTurn?: string | null;
  now?: Date;
}

async function loadAddToCartGateContext(
  userId: string | undefined,
  dishId: string
): Promise<{
  dishName: string;
  restaurantId: string;
  restaurantName: string;
  siblings: AddToCartSiblingDish[];
  hasExistingCartItem: boolean;
} | null> {
  const pool = getPool();
  const dishRes = await pool.query<{
    dish_id: string;
    name: string;
    restaurant_id: string;
    restaurant_name: string;
  }>(
    `SELECT d.id AS dish_id, d.name, r.id AS restaurant_id, r.name AS restaurant_name
     FROM dishes d
     JOIN restaurants r ON r.id = d.restaurant_id
     WHERE d.id = $1
     LIMIT 1`,
    [dishId]
  );
  const target = dishRes.rows[0];
  if (!target) return null;

  const base = normalizeDishBaseName(target.name);
  const sibRes = await pool.query<{
    dish_id: string;
    name: string;
    price: number;
    spice_level: number;
    prep_minutes: number;
    allergens: string[];
  }>(
    `SELECT id AS dish_id, name, price, spice_level, prep_minutes, allergens
     FROM dishes
     WHERE restaurant_id = $1
     ORDER BY name ASC, id ASC`,
    [target.restaurant_id]
  );
  const siblings = sibRes.rows.filter(
    (row) => normalizeDishBaseName(row.name) === base
  );

  let hasExistingCartItem = false;
  if (userId) {
    const cartRes = await pool.query(
      `SELECT 1
       FROM carts c
       JOIN cart_items ci ON ci.cart_id = c.id
       WHERE c.user_id = $1 AND c.status = 'active' AND ci.dish_id = $2
       LIMIT 1`,
      [userId, dishId]
    );
    hasExistingCartItem = (cartRes.rowCount ?? 0) > 0;
  }

  return {
    dishName: target.name,
    restaurantId: target.restaurant_id,
    restaurantName: target.restaurant_name,
    siblings,
    hasExistingCartItem,
  };
}

/**
 * Exposes all 8 MCP tools to Genie, wrapped in GenieTurnGuard (turn limits + stop-after-preview)
 * and the DB-backed confirmation gate for place_order.
 */
export function createGuardedGenieTools(
  guard: GenieTurnGuard,
  invokeTool: McpToolInvoker,
  context?: GenieToolContext
) {
  return {
    search_restaurants: tool({
      description:
        `Search restaurants in the user's profile city with cuisine, restaurant_name, dish_name, veg, price_band, rating, ETA, and dish-level filters. Available cuisines: ${CUISINES.join(", ")}. Use cuisine for food categories (e.g. 'a dessert' -> cuisine='Desserts', NOT dish_name='dessert'), dish_name for specific dish names (e.g. 'chicken biryani'), and restaurant_name for a restaurant name (e.g. 'Spice House 7'). Returns compact results (at most 5 restaurants and 3 matching dishes each, plus total and matching_dish_count). If a named restaurant or dish is not found, returns total=0 with safe alternatives — never substitute silently. Use min_spice=3 for spicy. Profile + chat city, diet, and listed allergens (plus fish by name) are enforced in backend code. Never returns restaurant descriptions and never relaxes price or ETA limits automatically. Call get_menu for more dishes from a restaurant.`,
      inputSchema: z.object({
        cuisine: z
          .string()
          .optional()
          .describe(`Cuisine/category match (case-insensitive; aliases like 'dessert' normalize). Valid cuisines: ${CUISINES.join(", ")}.`),
        restaurant_name: z
          .string()
          .optional()
          .describe("Case-insensitive restaurant name search (e.g. 'Spice House 7')."),
        dish_name: z
          .string()
          .optional()
          .describe("Case-insensitive dish name search (e.g. 'biryani', 'paneer biryani')."),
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

    add_to_cart: tool({
      description:
        "Add a dish by exact dish_id to the user's active cart (ADDS to existing quantity; does NOT replace it). Use quantity=0 to remove an item. If 1 is already in cart and the user says 'make it two', pass quantity=1. Diet, listed allergens, fish by name, city, and opening hours are enforced in backend code. Switching restaurant saves the old cart. Any cart change cancels pending previews.",
      inputSchema: z.object({
        dish_id: z
          .string()
          .min(1)
          .describe("Exact dish_id (e.g. D0003). If names repeat, ask the user first."),
        quantity: z
          .number()
          .int()
          .min(0)
          .max(99)
          .describe("Quantity to ADD to the current cart count (1-99), NOT replace. Use 0 to remove."),
        extra_diet: z
          .enum(DIETS)
          .optional()
          .describe("Optional stricter diet constraint."),
        extra_allergens: z
          .array(z.string())
          .optional()
          .describe("Additional allergen words to exclude."),
      }),
      execute: async (args) => {
        const outcome = await guard.execute(
          "add_to_cart",
          args as Record<string, unknown>,
          async () => {
            if (typeof context?.currentUserText === "string") {
              const info = await loadAddToCartGateContext(
                context.userId,
                args.dish_id
              );
              if (info) {
                for (const s of info.siblings) {
                  guard.recordDishSeen(info.restaurantId, s.dish_id, s.name);
                }
                const gate = verifyGenieAddToCartAllowed({
                  userText: context.currentUserText,
                  dishId: args.dish_id,
                  dishName: info.dishName,
                  restaurantName: info.restaurantName,
                  quantity: args.quantity,
                  siblingsInRestaurant: info.siblings,
                  hasExistingCartItem: info.hasExistingCartItem,
                });
                if (!gate.ok) {
                  return {
                    isError: true,
                    payload: { error: gate.error },
                  };
                }
              }
            }
            return invokeTool("add_to_cart", args as Record<string, unknown>);
          }
        );
        return outcome.payload;
      },
    }),

    preview_order: tool({
      description:
        "Recheck the active cart and create a 5-minute single-use preview. Stops the turn immediately afterward so the user can review items, total, ETA, address, and warnings before saying yes.",
      inputSchema: z.object({
        extra_diet: z.enum(DIETS).optional(),
        extra_allergens: z.array(z.string()).optional(),
      }),
      execute: async (args) => {
        const outcome = await guard.execute(
          "preview_order",
          args as Record<string, unknown>,
          async () => {
            const res = await invokeTool(
              "preview_order",
              args as Record<string, unknown>
            );
            if (
              !res.isError &&
              context?.userId &&
              context?.currentMsgHash &&
              typeof res.payload.confirmation_id === "string"
            ) {
              await stampPreviewCreatedByGenie(
                context.userId,
                res.payload.confirmation_id,
                context.currentMsgHash
              );
            }
            return res;
          }
        );
        return outcome.payload;
      },
    }),

    place_order: tool({
      description:
        "Place an order ONLY after a NEW user message explicitly confirms the exact Genie preview (and after a separate second confirmation above Rs 2000). The model cannot confirm on the user's behalf. Never claim an order was placed unless this returns success.",
      inputSchema: z.object({
        confirmation_id: z
          .string()
          .min(1)
          .describe("confirmation_id from the pending Genie preview."),
        acknowledge_high_value: z
          .boolean()
          .optional()
          .describe("Ignored unless the user gave a separate second confirmation above Rs 2000."),
        acknowledge_over_budget: z
          .boolean()
          .optional()
          .describe("Ignored unless a new user message confirmed the preview showing the budget excess."),
        extra_diet: z.enum(DIETS).optional(),
        extra_allergens: z.array(z.string()).optional(),
      }),
      execute: async (args) => {
        const outcome = await guard.execute(
          "place_order",
          args as Record<string, unknown>,
          async () => {
            if (!context?.userId) {
              return {
                isError: true,
                payload: {
                  error: {
                    code: "USER_CONFIRMATION_REQUIRED",
                    message:
                      "Order cannot be placed without verified user confirmation context.",
                    retryable: false,
                    next_step: "Ask the user to explicitly confirm the preview.",
                  },
                },
              };
            }
            const gate = await verifyGeniePlaceOrderAllowed({
              userId: context.userId,
              confirmationId: args.confirmation_id,
              allowedPreviewIdForTurn: context.allowedPreviewIdForTurn ?? null,
              now: context.now,
            });
            if (!gate.ok) {
              return {
                isError: true,
                payload: { error: gate.error },
              };
            }
            // Use ONLY the server-verified acknowledgement flags — never trust the model.
            return invokeTool("place_order", {
              confirmation_id: gate.previewId,
              acknowledge_high_value: gate.acknowledgeHighValue,
              acknowledge_over_budget: gate.acknowledgeOverBudget,
              ...(args.extra_diet ? { extra_diet: args.extra_diet } : {}),
              ...(args.extra_allergens
                ? { extra_allergens: args.extra_allergens }
                : {}),
            });
          }
        );
        return outcome.payload;
      },
    }),

    track_order: tool({
      description: "Track the status of one of the user's orders by order_id.",
      inputSchema: z.object({
        order_id: z.string().min(1).describe("Order UUID."),
      }),
      execute: async (args) => {
        const outcome = await guard.execute(
          "track_order",
          args as Record<string, unknown>,
          () => invokeTool("track_order", args as Record<string, unknown>)
        );
        return outcome.payload;
      },
    }),

    cancel_order: tool({
      description:
        "Cancel one of the user's orders by order_id (only allowed while PLACED or ACCEPTED).",
      inputSchema: z.object({
        order_id: z.string().min(1).describe("Order UUID."),
      }),
      execute: async (args) => {
        const outcome = await guard.execute(
          "cancel_order",
          args as Record<string, unknown>,
          () => invokeTool("cancel_order", args as Record<string, unknown>)
        );
        return outcome.payload;
      },
    }),
  };
}
