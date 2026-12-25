"use client";

import { useState } from "react";
import Link from "next/link";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, isToolUIPart, getToolName } from "ai";

const transport = new DefaultChatTransport({ api: "/api/chat" });

interface GenieChatProps {
  city: string;
  diet: string;
  allergens: string[];
  budgetRs: number | null;
}

export function GenieChat({ city, diet, allergens, budgetRs }: GenieChatProps) {
  const [input, setInput] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const { messages, sendMessage, status, error, stop } = useChat({
    transport,
  });

  const isLoading = status === "submitted" || status === "streaming";
  const lastMessage = messages.length > 0 ? messages[messages.length - 1] : null;
  const waitingForAssistantBubble =
    isLoading && (!lastMessage || lastMessage.role === "user");
  const displayError = error?.message || localError;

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
    <main style={{ maxWidth: 760, margin: "2rem auto", padding: "0 1rem" }}>
      <header
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "baseline",
          gap: "1rem",
          marginBottom: "1rem",
        }}
      >
        <div>
          <h1 style={{ margin: 0 }}>Genie</h1>
          <p style={{ margin: "0.25rem 0 0", color: "#555", fontSize: "0.9rem" }}>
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

      <p style={{ fontSize: "0.85rem", color: "#666", marginTop: 0 }}>
        Genie can search restaurants, inspect menus, manage your cart, preview orders, place confirmed orders, track, and cancel. Every order requires your explicit confirmation (twice above Rs 2000). Listed allergens reflect dataset labels only.
      </p>

      <section
        aria-label="Conversation"
        style={{
          border: "1px solid #ddd",
          borderRadius: 8,
          padding: "1rem",
          minHeight: 320,
          maxHeight: 560,
          overflowY: "auto",
          display: "grid",
          gap: "1rem",
          alignContent: "start",
          marginBottom: "1rem",
          background: "#fafafa",
        }}
      >
        {messages.length === 0 ? (
          <p style={{ color: "#666", margin: 0 }}>
            Ask Genie for food suggestions (for example: &ldquo;Find spicy vegetarian options under 300&rdquo;).
          </p>
        ) : null}

        {messages.map((message, messageIdx) => {
          const isLast = messageIdx === messages.length - 1;
          const hasNonEmptyText = message.parts.some(
            (part) => part.type === "text" && part.text.trim().length > 0
          );
          const showThinking =
            message.role === "assistant" && isLast && isLoading && !hasNonEmptyText;
          const showEmptyFallback =
            message.role === "assistant" &&
            !(isLast && isLoading) &&
            !hasNonEmptyText &&
            !(isLast && displayError);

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
              }}
            >
              <strong style={{ fontSize: "0.8rem", textTransform: "uppercase", color: "#444" }}>
                {message.role === "user" ? "You" : "Genie"}
              </strong>

              {message.parts.map((part, idx) => {
                if (part.type === "text") {
                  if (!part.text.trim()) return null;
                  return (
                    <p
                      key={idx}
                      style={{ margin: 0, whiteSpace: "pre-wrap", lineHeight: 1.5 }}
                    >
                      {part.text}
                    </p>
                  );
                }

                if (isToolUIPart(part)) {
                  const toolName = getToolName(part);
                  return (
                    <details
                      key={part.toolCallId ?? idx}
                      style={{
                        fontSize: "0.85rem",
                        background: "#f4f4f5",
                        border: "1px solid #d4d4d8",
                        borderRadius: 4,
                        padding: "0.4rem 0.6rem",
                      }}
                    >
                      <summary style={{ cursor: "pointer", fontWeight: 600 }}>
                        Tool: {toolName} ({part.state})
                      </summary>
                      <div style={{ marginTop: "0.4rem", display: "grid", gap: "0.35rem" }}>
                        {"input" in part && part.input !== undefined ? (
                          <pre style={{ margin: 0, overflowX: "auto", fontSize: "0.78rem" }}>
                            Input: {JSON.stringify(part.input, null, 2)}
                          </pre>
                        ) : null}
                        {"output" in part && part.output !== undefined ? (
                          <pre style={{ margin: 0, overflowX: "auto", maxHeight: 220, fontSize: "0.78rem" }}>
                            Output: {JSON.stringify(part.output, null, 2)}
                          </pre>
                        ) : null}
                        {"errorText" in part && part.errorText ? (
                          <p style={{ margin: 0, color: "crimson" }}>
                            Error: {part.errorText}
                          </p>
                        ) : null}
                      </div>
                    </details>
                  );
                }

                return null;
              })}

              {showThinking ? (
                <p role="status" aria-live="polite" style={{ margin: 0, color: "#666", fontStyle: "italic" }}>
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
            <strong style={{ fontSize: "0.8rem", textTransform: "uppercase", color: "#444" }}>
              Genie
            </strong>
            <p style={{ margin: 0, color: "#666", fontStyle: "italic" }}>
              Genie is thinking...
            </p>
          </article>
        ) : null}
      </section>

      {displayError ? (
        <p role="alert" style={{ color: "crimson", marginTop: 0 }}>
          {displayError}
        </p>
      ) : null}

      <form onSubmit={handleSubmit} style={{ display: "flex", gap: "0.5rem" }}>
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Ask Genie to find dishes or check your cart..."
          disabled={isLoading}
          style={{ flex: 1, padding: "0.6rem 0.75rem" }}
        />
        {isLoading ? (
          <button type="button" onClick={() => stop()}>
            Stop
          </button>
        ) : (
          <button type="submit" disabled={!input.trim()}>
            Send
          </button>
        )}
      </form>
    </main>
  );
}
