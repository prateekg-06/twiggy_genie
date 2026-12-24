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
  const { messages, sendMessage, status, error, stop } = useChat({
    transport,
  });

  const isLoading = status === "submitted" || status === "streaming";

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = input.trim();
    if (!trimmed || isLoading) return;
    setInput("");
    await sendMessage({ text: trimmed });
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
        Browsing step: Genie can search restaurants, inspect menus, and view your cart. Listed allergens reflect dataset labels only.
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

        {messages.map((message) => (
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
          </article>
        ))}
      </section>

      {error ? (
        <p role="alert" style={{ color: "crimson", marginTop: 0 }}>
          {error.message || "Something went wrong. Please try again."}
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
