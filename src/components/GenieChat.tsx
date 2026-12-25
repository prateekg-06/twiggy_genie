"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, getToolName, isToolUIPart } from "ai";
import {
  extractOrderIdFromText,
  extractOrderIdFromToolOutput,
  formatCancelTimeLeft,
  isCartOrOrderMutationTool,
  summarizeToolCallTrace,
} from "@/lib/chat-ui-helpers";

const transport = new DefaultChatTransport({ api: "/api/chat" });

interface GenieChatProps {
  city: string;
  diet: string;
  allergens: string[];
  budgetRs: number | null;
}

interface CartItemData {
  dish_id: string;
  name: string;
  unit_price_rs: number;
  quantity: number;
  line_total_rs: number;
  warnings: string[];
  issues: Array<{ code: string; message: string }>;
}

interface SavedCartData {
  cart_id: string;
  restaurant_id: string;
  restaurant_name: string;
  item_count: number;
}

interface CartResponseData {
  cart: {
    cart_id: string;
    restaurant_id: string;
    restaurant_name: string;
    restaurant_cuisine: string;
    restaurant_orderable: boolean;
    restaurant_rejection: { message: string } | null;
    items: CartItemData[];
    subtotal_rs: number;
    delivery_fee_rs: number;
    total_rs: number;
    over_budget: boolean;
    budget_rs: number | null;
    warnings: string[];
  } | null;
  saved_carts: SavedCartData[];
  chat_restrictions?: {
    chat_allergens: string[];
    chat_diet: string | null;
    unmapped_allergens: string[];
  };
}

interface OrderResponseData {
  order_id: string;
  status: string;
  restaurant: { name: string };
  total_rs: number;
  eta_minutes: number;
  can_cancel: boolean;
  cancel_until: string;
  delivery_address: string | null;
}

const FINAL_ORDER_STATUSES = new Set(["DELIVERED", "CANCELLED"]);

export function GenieChat({ city, diet, allergens, budgetRs }: GenieChatProps) {
  const [input, setInput] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const [cartData, setCartData] = useState<CartResponseData | null>(null);
  const [cartLoading, setCartLoading] = useState(true);
  const [cartError, setCartError] = useState<string | null>(null);

  const [activeOrderId, setActiveOrderId] = useState<string | null>(null);
  const [orderData, setOrderData] = useState<OrderResponseData | null>(null);
  const [orderError, setOrderError] = useState<string | null>(null);
  const [cancellingOrder, setCancellingOrder] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const prevStatusRef = useRef<string>("ready");
  const lastRefreshedToolKeyRef = useRef<string>("");

  const { messages, sendMessage, status, error, stop } = useChat({
    transport,
  });

  const isLoading = status === "submitted" || status === "streaming";
  const lastMessage = messages.length > 0 ? messages[messages.length - 1] : null;
  const waitingForAssistantBubble =
    isLoading && (!lastMessage || lastMessage.role === "user");
  const displayError = error?.message || localError;

  const refreshCart = useCallback(async () => {
    setCartError(null);
    try {
      const res = await fetch("/api/cart", { cache: "no-store" });
      if (!res.ok) {
        setCartError("Could not refresh cart.");
        return;
      }
      const data = (await res.json()) as CartResponseData;
      setCartData(data);
    } catch {
      setCartError("Could not refresh cart.");
    } finally {
      setCartLoading(false);
    }
  }, []);

  const refreshOrder = useCallback(async (orderId: string) => {
    setOrderError(null);
    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(orderId)}`, {
        cache: "no-store",
      });
      if (!res.ok) {
        setOrderError("Could not load order status.");
        return;
      }
      const data = (await res.json()) as OrderResponseData;
      setOrderData(data);
    } catch {
      setOrderError("Could not load order status.");
    }
  }, []);

  // Load cart from server on mount.
  useEffect(() => {
    void refreshCart();
  }, [refreshCart]);

  // Detect finished cart/order tool calls and placed/tracked order IDs.
  useEffect(() => {
    let latestOrderId: string | null = null;
    const completedMutationKeys: string[] = [];

    for (const msg of messages) {
      if (msg.role !== "assistant") continue;
      for (let i = 0; i < msg.parts.length; i++) {
        const part = msg.parts[i];
        if (isToolUIPart(part)) {
          const tName = getToolName(part);
          if (part.state === "output-available") {
            const foundId = extractOrderIdFromToolOutput(tName, part.output);
            if (foundId) latestOrderId = foundId;
            if (
              isCartOrOrderMutationTool(tName) ||
              tName === "view_cart"
            ) {
              completedMutationKeys.push(
                `${msg.id}:${part.toolCallId ?? i}:${tName}`
              );
            }
          }
        } else if (part.type === "text" && part.text) {
          const fromRecovery = extractOrderIdFromText(part.text);
          if (fromRecovery) latestOrderId = fromRecovery;
        }
      }
    }

    if (latestOrderId && latestOrderId !== activeOrderId) {
      setActiveOrderId(latestOrderId);
      void refreshOrder(latestOrderId);
    }

    const latestKey = completedMutationKeys.join("|");
    if (latestKey && latestKey !== lastRefreshedToolKeyRef.current) {
      lastRefreshedToolKeyRef.current = latestKey;
      void refreshCart();
      if (latestOrderId ?? activeOrderId) {
        void refreshOrder((latestOrderId ?? activeOrderId) as string);
      }
    }
  }, [messages, activeOrderId, refreshCart, refreshOrder]);

  // Also refresh cart & active order once each assistant turn finishes.
  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = status;
    if ((prev === "submitted" || prev === "streaming") && status === "ready") {
      void refreshCart();
      if (activeOrderId) {
        void refreshOrder(activeOrderId);
      }
    }
  }, [status, activeOrderId, refreshCart, refreshOrder]);

  // Tick every second while an order is cancellable so the countdown stays live.
  useEffect(() => {
    if (!orderData || !orderData.can_cancel) return;
    if (FINAL_ORDER_STATUSES.has(orderData.status)) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [orderData]);

  // Poll server order status every 10s while order is active.
  useEffect(() => {
    if (!activeOrderId) return;
    if (orderData && FINAL_ORDER_STATUSES.has(orderData.status)) return;
    const timer = setInterval(() => {
      void refreshOrder(activeOrderId);
    }, 10_000);
    return () => clearInterval(timer);
  }, [activeOrderId, orderData, refreshOrder]);

  const cancelCountdown = useMemo(
    () => formatCancelTimeLeft(orderData?.cancel_until, nowMs),
    [orderData?.cancel_until, nowMs]
  );

  const canClickCancel = Boolean(
    orderData &&
      orderData.can_cancel &&
      !cancelCountdown.expired &&
      !FINAL_ORDER_STATUSES.has(orderData.status) &&
      !cancellingOrder
  );

  async function handleCancelOrder() {
    if (!orderData || !canClickCancel) return;
    setCancellingOrder(true);
    setOrderError(null);
    try {
      const res = await fetch(
        `/api/orders/${encodeURIComponent(orderData.order_id)}/cancel`,
        { method: "POST" }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg =
          data?.error?.message || "Could not cancel the order right now.";
        setOrderError(msg);
      } else {
        setOrderData(data as OrderResponseData);
      }
      await refreshOrder(orderData.order_id);
      await refreshCart();
    } catch {
      setOrderError("Could not reach the server to cancel the order.");
    } finally {
      setCancellingOrder(false);
    }
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = input.trim();
    if (!trimmed || isLoading) return;
    setInput("");
    setLocalError(null);
    try {
      await sendMessage({ text: trimmed });
    } catch {
      setLocalError("Could not send your message to Genie. Please try again.");
    }
  }

  return (
    <main className="genie-page">
      <style>{`
        .genie-page {
          max-width: 1080px;
          margin: 1rem auto;
          padding: 0 0.75rem 2rem;
        }
        .genie-layout {
          display: grid;
          gap: 1rem;
          grid-template-columns: 1fr;
        }
        .genie-sidebar {
          display: grid;
          gap: 0.75rem;
          align-content: start;
          order: -1;
        }
        .genie-chat-col {
          min-width: 0;
        }
        @media (min-width: 820px) {
          .genie-page {
            margin: 1.5rem auto;
            padding: 0 1rem 2rem;
          }
          .genie-layout {
            grid-template-columns: minmax(0, 1fr) 320px;
            align-items: start;
          }
          .genie-sidebar {
            order: 1;
            position: sticky;
            top: 1rem;
          }
        }
      `}</style>

      <header
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "baseline",
          flexWrap: "wrap",
          gap: "0.75rem",
          marginBottom: "0.75rem",
        }}
      >
        <div>
          <h1 style={{ margin: 0, fontSize: "1.5rem" }}>Genie</h1>
          <p style={{ margin: "0.2rem 0 0", color: "#555", fontSize: "0.88rem" }}>
            {city} · {diet}
            {allergens.length > 0 ? ` · allergens: ${allergens.join(", ")}` : ""}
            {budgetRs !== null ? ` · budget: Rs ${budgetRs}` : ""}
          </p>
        </div>
        <nav style={{ display: "flex", gap: "1rem", fontSize: "0.9rem" }}>
          <Link href="/profile">Profile</Link>
          <Link href="/">Home</Link>
        </nav>
      </header>

      <p style={{ fontSize: "0.83rem", color: "#666", marginTop: 0, marginBottom: "0.9rem" }}>
        Every order requires your explicit confirmation (twice above Rs 2000). Listed allergens reflect dataset labels only.
      </p>

      <div className="genie-layout">
        <div className="genie-chat-col">
          <section
            aria-label="Conversation"
            style={{
              border: "1px solid #ddd",
              borderRadius: 8,
              padding: "0.85rem",
              minHeight: 300,
              maxHeight: 560,
              overflowY: "auto",
              display: "grid",
              gap: "0.85rem",
              alignContent: "start",
              marginBottom: "0.75rem",
              background: "#fafafa",
            }}
          >
            {messages.length === 0 ? (
              <p style={{ color: "#666", margin: 0, fontSize: "0.92rem" }}>
                Ask Genie for food suggestions (for example: &ldquo;Find spicy vegetarian options under 300&rdquo;).
              </p>
            ) : null}

            {messages.map((message, messageIdx) => {
              const isLast = messageIdx === messages.length - 1;
              const hasNonEmptyText = message.parts.some(
                (part) => part.type === "text" && part.text.trim().length > 0
              );
              const showThinking =
                message.role === "assistant" &&
                isLast &&
                isLoading &&
                !hasNonEmptyText;
              const showEmptyFallback =
                message.role === "assistant" &&
                !(isLast && isLoading) &&
                !hasNonEmptyText &&
                !(isLast && displayError);

              // Collect safe server-sent tool timings (no tokens, keys, or descriptions).
              const timingQueue = new Map<string, number[]>();
              for (const part of message.parts) {
                if (
                  part.type === "data-tool-timing" &&
                  "data" in part &&
                  part.data &&
                  typeof part.data === "object"
                ) {
                  const d = part.data as { name?: unknown; ms?: unknown };
                  if (typeof d.name === "string" && typeof d.ms === "number") {
                    const list = timingQueue.get(d.name) ?? [];
                    list.push(d.ms);
                    timingQueue.set(d.name, list);
                  }
                }
              }
              const timingCursor = new Map<string, number>();

              return (
                <article
                  key={message.id}
                  style={{
                    padding: "0.75rem",
                    borderRadius: 6,
                    background: message.role === "user" ? "#e8f0fe" : "#fff",
                    border: "1px solid #e0e0e0",
                    display: "grid",
                    gap: "0.5rem",
                    overflowWrap: "anywhere",
                  }}
                >
                  <strong
                    style={{
                      fontSize: "0.78rem",
                      textTransform: "uppercase",
                      color: "#444",
                    }}
                  >
                    {message.role === "user" ? "You" : "Genie"}
                  </strong>

                  {message.parts.map((part, idx) => {
                    if (part.type === "text") {
                      if (!part.text.trim()) return null;
                      return (
                        <p
                          key={idx}
                          style={{
                            margin: 0,
                            whiteSpace: "pre-wrap",
                            lineHeight: 1.5,
                            fontSize: "0.94rem",
                          }}
                        >
                          {part.text}
                        </p>
                      );
                    }

                    if (isToolUIPart(part)) {
                      const toolName = getToolName(part);
                      const timings = timingQueue.get(toolName) ?? [];
                      const cursor = timingCursor.get(toolName) ?? 0;
                      const durationMs =
                        part.state !== "input-streaming" &&
                        part.state !== "input-available" &&
                        cursor < timings.length
                          ? timings[cursor]
                          : null;
                      if (durationMs !== null) {
                        timingCursor.set(toolName, cursor + 1);
                      }

                      const trace = summarizeToolCallTrace({
                        toolName,
                        state: part.state,
                        input: "input" in part ? part.input : undefined,
                        output: "output" in part ? part.output : undefined,
                        errorText:
                          "errorText" in part ? part.errorText : undefined,
                        durationMs,
                      });

                      const badgeColors =
                        trace.status === "done"
                          ? { bg: "#e6f4ea", fg: "#137333", bd: "#b7dfc2" }
                          : trace.status === "refused"
                            ? { bg: "#fce8e6", fg: "#b3261e", bd: "#f2b8b5" }
                            : { bg: "#f1f3f4", fg: "#444", bd: "#d4d4d8" };

                      return (
                        <details
                          key={part.toolCallId ?? idx}
                          style={{
                            fontSize: "0.82rem",
                            background: "#f8f9fa",
                            border: "1px solid #d4d4d8",
                            borderRadius: 4,
                            padding: "0.4rem 0.55rem",
                          }}
                        >
                          <summary
                            style={{
                              cursor: "pointer",
                              display: "flex",
                              flexWrap: "wrap",
                              alignItems: "center",
                              gap: "0.4rem",
                              listStyle: "none",
                            }}
                          >
                            <code style={{ fontWeight: 600 }}>{trace.toolName}</code>
                            <span
                              style={{
                                fontSize: "0.74rem",
                                padding: "0.1rem 0.45rem",
                                borderRadius: 999,
                                background: badgeColors.bg,
                                color: badgeColors.fg,
                                border: `1px solid ${badgeColors.bd}`,
                              }}
                            >
                              {trace.status === "refused" && trace.reason
                                ? `refused: ${trace.reason}`
                                : trace.status}
                            </span>
                            {trace.durationLabel ? (
                              <span style={{ color: "#666", fontSize: "0.75rem" }}>
                                {trace.durationLabel}
                              </span>
                            ) : null}
                          </summary>
                          <div
                            style={{
                              marginTop: "0.4rem",
                              display: "grid",
                              gap: "0.35rem",
                            }}
                          >
                            {trace.sanitizedInput !== undefined ? (
                              <pre
                                style={{
                                  margin: 0,
                                  overflowX: "auto",
                                  fontSize: "0.74rem",
                                }}
                              >
                                Input: {JSON.stringify(trace.sanitizedInput, null, 2)}
                              </pre>
                            ) : null}
                            {trace.sanitizedOutput !== undefined ? (
                              <pre
                                style={{
                                  margin: 0,
                                  overflowX: "auto",
                                  maxHeight: 200,
                                  fontSize: "0.74rem",
                                }}
                              >
                                Output: {JSON.stringify(trace.sanitizedOutput, null, 2)}
                              </pre>
                            ) : null}
                          </div>
                        </details>
                      );
                    }

                    return null;
                  })}

                  {showThinking ? (
                    <p
                      role="status"
                      aria-live="polite"
                      style={{ margin: 0, color: "#666", fontStyle: "italic" }}
                    >
                      Genie is thinking...
                    </p>
                  ) : null}

                  {showEmptyFallback ? (
                    <p role="alert" style={{ margin: 0, color: "crimson" }}>
                      Genie did not return a reply. Please try again.
                    </p>
                  ) : null}
                </article>
              );
            })}

            {waitingForAssistantBubble ? (
              <article
                role="status"
                aria-live="polite"
                style={{
                  padding: "0.75rem",
                  borderRadius: 6,
                  background: "#fff",
                  border: "1px solid #e0e0e0",
                  display: "grid",
                  gap: "0.5rem",
                }}
              >
                <strong
                  style={{
                    fontSize: "0.78rem",
                    textTransform: "uppercase",
                    color: "#444",
                  }}
                >
                  Genie
                </strong>
                <p style={{ margin: 0, color: "#666", fontStyle: "italic" }}>
                  Genie is thinking...
                </p>
              </article>
            ) : null}
          </section>

          {displayError ? (
            <p role="alert" style={{ color: "crimson", marginTop: 0, fontSize: "0.9rem" }}>
              {displayError}
            </p>
          ) : null}

          <form
            onSubmit={handleSubmit}
            style={{ display: "flex", gap: "0.5rem" }}
          >
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Ask Genie to find dishes or order..."
              disabled={isLoading}
              style={{
                flex: 1,
                minWidth: 0,
                minHeight: 42,
                padding: "0.55rem 0.75rem",
                borderRadius: 6,
                border: "1px solid #ccc",
                fontSize: "0.95rem",
              }}
            />
            {isLoading ? (
              <button
                type="button"
                onClick={() => stop()}
                style={{ minHeight: 42, padding: "0 1rem" }}
              >
                Stop
              </button>
            ) : (
              <button
                type="submit"
                disabled={!input.trim()}
                style={{ minHeight: 42, padding: "0 1rem" }}
              >
                Send
              </button>
            )}
          </form>
        </div>

        <aside className="genie-sidebar" aria-label="Live cart and order status">
          {orderData ? (
            <section
              aria-label="Latest order"
              style={{
                border: "1px solid #c6dafc",
                borderRadius: 8,
                padding: "0.85rem",
                background: "#f4f8ff",
                display: "grid",
                gap: "0.45rem",
                fontSize: "0.88rem",
              }}
            >
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "0.5rem",
                }}
              >
                <strong style={{ fontSize: "0.92rem" }}>Latest order</strong>
                <span
                  style={{
                    fontSize: "0.75rem",
                    fontWeight: 600,
                    padding: "0.15rem 0.5rem",
                    borderRadius: 999,
                    background:
                      orderData.status === "CANCELLED"
                        ? "#fce8e6"
                        : orderData.status === "DELIVERED"
                          ? "#e6f4ea"
                          : "#e8f0fe",
                    color:
                      orderData.status === "CANCELLED"
                        ? "#b3261e"
                        : orderData.status === "DELIVERED"
                          ? "#137333"
                          : "#174ea6",
                  }}
                >
                  {orderData.status}
                </span>
              </div>
              <div style={{ color: "#444" }}>
                {orderData.restaurant.name} · <strong>Rs {orderData.total_rs}</strong> · ETA {orderData.eta_minutes} min
              </div>
              <div
                style={{
                  fontFamily: "monospace",
                  fontSize: "0.72rem",
                  color: "#666",
                  overflowWrap: "anywhere",
                }}
              >
                {orderData.order_id}
              </div>
              <div style={{ fontSize: "0.82rem", color: "#555" }}>
                {orderData.status === "CANCELLED"
                  ? "Order cancelled."
                  : orderData.status === "DELIVERED"
                    ? "Order delivered."
                    : orderData.can_cancel && !cancelCountdown.expired
                      ? `Cancel window left: ${cancelCountdown.label}`
                      : "Cancel window closed."}
              </div>
              {orderError ? (
                <p role="alert" style={{ margin: 0, color: "crimson", fontSize: "0.8rem" }}>
                  {orderError}
                </p>
              ) : null}
              {!FINAL_ORDER_STATUSES.has(orderData.status) ? (
                <button
                  type="button"
                  onClick={() => void handleCancelOrder()}
                  disabled={!canClickCancel}
                  style={{
                    minHeight: 38,
                    borderRadius: 6,
                    border: "1px solid #d93025",
                    background: canClickCancel ? "#fff" : "#f1f3f4",
                    color: canClickCancel ? "#b3261e" : "#777",
                    cursor: canClickCancel ? "pointer" : "not-allowed",
                    fontWeight: 600,
                  }}
                >
                  {cancellingOrder ? "Cancelling..." : "Cancel order"}
                </button>
              ) : null}
            </section>
          ) : null}

          <section
            aria-label="Live cart"
            style={{
              border: "1px solid #ddd",
              borderRadius: 8,
              padding: "0.85rem",
              background: "#fff",
              display: "grid",
              gap: "0.5rem",
              fontSize: "0.88rem",
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: "0.5rem",
              }}
            >
              <strong style={{ fontSize: "0.95rem" }}>Live cart</strong>
              <button
                type="button"
                onClick={() => void refreshCart()}
                style={{ fontSize: "0.78rem", padding: "0.2rem 0.55rem" }}
              >
                Refresh
              </button>
            </div>

            {cartError ? (
              <p role="alert" style={{ margin: 0, color: "crimson", fontSize: "0.82rem" }}>
                {cartError}
              </p>
            ) : null}

            {cartLoading ? (
              <p style={{ margin: 0, color: "#666" }}>Loading cart...</p>
            ) : !cartData?.cart || cartData.cart.items.length === 0 ? (
              <p style={{ margin: 0, color: "#666" }}>Your cart is empty.</p>
            ) : (
              <>
                <div style={{ color: "#333", fontWeight: 600 }}>
                  {cartData.cart.restaurant_name}
                  <span style={{ fontWeight: 400, color: "#666" }}>
                    {" "}
                    · {cartData.cart.restaurant_cuisine}
                  </span>
                </div>

                {!cartData.cart.restaurant_orderable &&
                cartData.cart.restaurant_rejection ? (
                  <p style={{ margin: 0, color: "#b3261e", fontSize: "0.8rem" }}>
                    {cartData.cart.restaurant_rejection.message}
                  </p>
                ) : null}

                <ul
                  style={{
                    listStyle: "none",
                    margin: 0,
                    padding: 0,
                    display: "grid",
                    gap: "0.45rem",
                  }}
                >
                  {cartData.cart.items.map((item) => (
                    <li
                      key={item.dish_id}
                      style={{
                        borderBottom: "1px solid #eee",
                        paddingBottom: "0.35rem",
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          gap: "0.5rem",
                        }}
                      >
                        <span>
                          {item.quantity}x {item.name}
                        </span>
                        <span style={{ whiteSpace: "nowrap" }}>
                          Rs {item.line_total_rs}
                        </span>
                      </div>
                      {item.warnings.length > 0 ? (
                        <div style={{ fontSize: "0.75rem", color: "#9a6700" }}>
                          {item.warnings.join(" · ")}
                        </div>
                      ) : null}
                      {item.issues.length > 0 ? (
                        <div style={{ fontSize: "0.75rem", color: "#b3261e" }}>
                          {item.issues.map((iss) => iss.message).join(" · ")}
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>

                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    fontWeight: 700,
                    fontSize: "0.94rem",
                  }}
                >
                  <span>Total</span>
                  <span>Rs {cartData.cart.total_rs}</span>
                </div>

                {cartData.cart.warnings.length > 0 ? (
                  <div
                    style={{
                      fontSize: "0.78rem",
                      color: "#9a6700",
                      background: "#fff8e1",
                      border: "1px solid #f0d78c",
                      borderRadius: 4,
                      padding: "0.35rem 0.5rem",
                    }}
                  >
                    {cartData.cart.warnings.join(" | ")}
                  </div>
                ) : null}
              </>
            )}

            {cartData &&
            cartData.chat_restrictions &&
            (cartData.chat_restrictions.chat_allergens.length > 0 ||
              cartData.chat_restrictions.chat_diet !== null ||
              cartData.chat_restrictions.unmapped_allergens.length > 0) ? (
              <div
                aria-label="Active chat restrictions"
                style={{
                  borderTop: "1px solid #eee",
                  paddingTop: "0.5rem",
                  display: "grid",
                  gap: "0.3rem",
                  fontSize: "0.8rem",
                }}
              >
                <strong style={{ color: "#333" }}>Active chat restrictions</strong>
                {cartData.chat_restrictions.chat_diet ? (
                  <div style={{ color: "#444" }}>
                    Diet: <strong>{cartData.chat_restrictions.chat_diet}</strong>
                  </div>
                ) : null}
                {cartData.chat_restrictions.chat_allergens.length > 0 ? (
                  <div style={{ color: "#444" }}>
                    Allergens:{" "}
                    <strong>
                      {cartData.chat_restrictions.chat_allergens.join(", ")}
                    </strong>
                  </div>
                ) : null}
                {cartData.chat_restrictions.unmapped_allergens.length > 0 ? (
                  <div
                    role="alert"
                    style={{
                      color: "#b3261e",
                      background: "#fce8e6",
                      border: "1px solid #f2b8b5",
                      borderRadius: 4,
                      padding: "0.35rem 0.5rem",
                    }}
                  >
                    Ordering blocked — unrecognised allergy:{" "}
                    <strong>
                      {cartData.chat_restrictions.unmapped_allergens.join(", ")}
                    </strong>
                    . <Link href="/profile">Review on Profile</Link>
                  </div>
                ) : null}
              </div>
            ) : null}

            {cartData && cartData.saved_carts.length > 0 ? (
              <div
                style={{
                  borderTop: "1px solid #eee",
                  paddingTop: "0.5rem",
                  display: "grid",
                  gap: "0.3rem",
                }}
              >
                <strong style={{ fontSize: "0.82rem", color: "#555" }}>
                  Saved cart{cartData.saved_carts.length > 1 ? "s" : ""}
                </strong>
                {cartData.saved_carts.map((sc) => (
                  <div
                    key={sc.cart_id}
                    style={{ fontSize: "0.82rem", color: "#444" }}
                  >
                    {sc.restaurant_name} ({sc.item_count} item
                    {sc.item_count === 1 ? "" : "s"})
                  </div>
                ))}
              </div>
            ) : null}
          </section>
        </aside>
      </div>
    </main>
  );
}
