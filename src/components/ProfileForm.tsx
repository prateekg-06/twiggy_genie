"use client";

import { useState } from "react";
import Link from "next/link";
import { CANONICAL_ALLERGENS, CITIES, DIETS, type City, type Diet } from "@/lib/allergens";
import type { ProfileData } from "@/lib/profile";

interface ProfileFormProps {
  initialProfile: ProfileData | null;
}

export function ProfileForm({ initialProfile }: ProfileFormProps) {
  const [city, setCity] = useState<City>(initialProfile?.city ?? CITIES[0]);
  const [address, setAddress] = useState(initialProfile?.address ?? "");
  const [addressLat, setAddressLat] = useState(
    initialProfile?.address_lat !== null && initialProfile?.address_lat !== undefined
      ? String(initialProfile.address_lat)
      : ""
  );
  const [addressLng, setAddressLng] = useState(
    initialProfile?.address_lng !== null && initialProfile?.address_lng !== undefined
      ? String(initialProfile.address_lng)
      : ""
  );
  const [diet, setDiet] = useState<Diet>(initialProfile?.diet ?? "veg");
  const [allergensText, setAllergensText] = useState(
    initialProfile?.allergens.join(", ") ?? ""
  );
  const [budgetRs, setBudgetRs] = useState(
    initialProfile?.budget_rs !== null && initialProfile?.budget_rs !== undefined
      ? String(initialProfile.budget_rs)
      : ""
  );
  const [savedAllergens, setSavedAllergens] = useState<string[]>(
    initialProfile?.allergens ?? []
  );
  const [chatAllergens, setChatAllergens] = useState<string[]>(
    initialProfile?.chat_allergens ?? []
  );
  const [chatDiet, setChatDiet] = useState<Diet | null>(
    initialProfile?.chat_diet ?? null
  );
  const [unmappedAllergens, setUnmappedAllergens] = useState<string[]>(
    initialProfile?.unmapped_allergens ?? []
  );
  const [updatingChat, setUpdatingChat] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setStatus(null);

    const latTrimmed = addressLat.trim();
    const lngTrimmed = addressLng.trim();
    const budgetTrimmed = budgetRs.trim();

    if ((latTrimmed === "") !== (lngTrimmed === "")) {
      setError("Provide both latitude and longitude, or leave both empty.");
      return;
    }

    const parsedLat = latTrimmed === "" ? null : Number(latTrimmed);
    const parsedLng = lngTrimmed === "" ? null : Number(lngTrimmed);
    const parsedBudget = budgetTrimmed === "" ? null : Number(budgetTrimmed);

    if (parsedLat !== null && !Number.isFinite(parsedLat)) {
      setError("Latitude must be a valid number.");
      return;
    }
    if (parsedLng !== null && !Number.isFinite(parsedLng)) {
      setError("Longitude must be a valid number.");
      return;
    }
    if (parsedBudget !== null && (!Number.isInteger(parsedBudget) || parsedBudget <= 0)) {
      setError("Budget must be a positive whole number in rupees.");
      return;
    }

    const allergenWords = allergensText
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    setSaving(true);
    try {
      const response = await fetch("/api/profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          city,
          address: address.trim() === "" ? null : address.trim(),
          address_lat: parsedLat,
          address_lng: parsedLng,
          diet,
          allergens: allergenWords,
          budget_rs: parsedBudget,
        }),
      });

      const data = (await response.json().catch(() => ({}))) as {
        profile?: ProfileData;
        error?: string;
      };

      if (!response.ok || !data.profile) {
        setError(data.error ?? "Could not save profile.");
        return;
      }

      setCity(data.profile.city);
      setAddress(data.profile.address ?? "");
      setAddressLat(
        data.profile.address_lat !== null ? String(data.profile.address_lat) : ""
      );
      setAddressLng(
        data.profile.address_lng !== null ? String(data.profile.address_lng) : ""
      );
      setDiet(data.profile.diet);
      setAllergensText(data.profile.allergens.join(", "));
      setSavedAllergens(data.profile.allergens);
      setChatAllergens(data.profile.chat_allergens ?? []);
      setChatDiet(data.profile.chat_diet ?? null);
      setUnmappedAllergens(data.profile.unmapped_allergens ?? []);
      setBudgetRs(
        data.profile.budget_rs !== null ? String(data.profile.budget_rs) : ""
      );
      setStatus("Profile saved.");
    } catch {
      setError("Could not save profile. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <main style={{ maxWidth: 520, margin: "3rem auto", padding: "0 1rem" }}>
      <p style={{ marginBottom: "1rem" }}>
        <Link href="/">← Back to home</Link>
      </p>
      <h1>Profile</h1>
      <form onSubmit={handleSubmit} style={{ display: "grid", gap: "0.9rem" }}>
        <label style={{ display: "grid", gap: "0.25rem" }}>
          City
          <select
            name="city"
            value={city}
            onChange={(e) => setCity(e.target.value as City)}
            required
          >
            {CITIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>

        <label style={{ display: "grid", gap: "0.25rem" }}>
          Address (optional)
          <input
            type="text"
            name="address"
            maxLength={500}
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="Street, area, landmark"
          />
        </label>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.75rem" }}>
          <label style={{ display: "grid", gap: "0.25rem" }}>
            Latitude (optional)
            <input
              type="text"
              inputMode="decimal"
              name="address_lat"
              value={addressLat}
              onChange={(e) => setAddressLat(e.target.value)}
              placeholder="e.g. 12.9716"
            />
          </label>
          <label style={{ display: "grid", gap: "0.25rem" }}>
            Longitude (optional)
            <input
              type="text"
              inputMode="decimal"
              name="address_lng"
              value={addressLng}
              onChange={(e) => setAddressLng(e.target.value)}
              placeholder="e.g. 77.5946"
            />
          </label>
        </div>
        <small style={{ color: "#555", marginTop: "-0.5rem" }}>
          Provide both latitude and longitude, or leave both empty (city-centre point is used otherwise).
        </small>

        <label style={{ display: "grid", gap: "0.25rem" }}>
          Diet
          <select
            name="diet"
            value={diet}
            onChange={(e) => setDiet(e.target.value as Diet)}
            required
          >
            {DIETS.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        </label>

        <label style={{ display: "grid", gap: "0.25rem" }}>
          Allergens (comma-separated, optional)
          <input
            type="text"
            name="allergens"
            value={allergensText}
            onChange={(e) => setAllergensText(e.target.value)}
            placeholder="e.g. peanut, milk, fish, prawns"
          />
        </label>
        <small style={{ color: "#555", marginTop: "-0.5rem" }}>
          Mapped categories: {CANONICAL_ALLERGENS.join(", ")}. Unknown words are rejected.
        </small>
        {savedAllergens.length > 0 ? (
          <p style={{ margin: 0, fontSize: "0.9rem" }}>
            Saved allergens: {savedAllergens.join(", ")}
          </p>
        ) : null}

        <label style={{ display: "grid", gap: "0.25rem" }}>
          Budget in Rs (optional)
          <input
            type="number"
            name="budget_rs"
            min={1}
            step={1}
            value={budgetRs}
            onChange={(e) => setBudgetRs(e.target.value)}
            placeholder="e.g. 500"
          />
        </label>

        {error ? (
          <p role="alert" style={{ color: "crimson", margin: 0 }}>
            {error}
          </p>
        ) : null}
        {status ? (
          <p role="status" style={{ color: "green", margin: 0 }}>
            {status}
          </p>
        ) : null}

        <button type="submit" disabled={saving}>
          {saving ? "Saving..." : "Save profile"}
        </button>
      </form>

      <section
        aria-label="Active chat safety restrictions"
        style={{
          marginTop: "2rem",
          padding: "1rem",
          border: "1px solid #d4d4d8",
          borderRadius: 8,
          background: "#fafafa",
          display: "grid",
          gap: "0.75rem",
        }}
      >
        <div>
          <h2 style={{ margin: 0, fontSize: "1.1rem" }}>
            Active chat safety restrictions
          </h2>
          <p style={{ margin: "0.25rem 0 0", fontSize: "0.85rem", color: "#555" }}>
            Only you can remove restrictions added during chat or MCP calls. Removing them here does <strong>not</strong> change your saved profile allergies or diet above.
          </p>
        </div>

        {chatAllergens.length === 0 &&
        chatDiet === null &&
        unmappedAllergens.length === 0 ? (
          <p style={{ margin: 0, fontSize: "0.9rem", color: "#666" }}>
            No extra chat restrictions are active.
          </p>
        ) : (
          <div style={{ display: "grid", gap: "0.6rem" }}>
            {chatDiet ? (
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "0.5rem" }}>
                <span style={{ fontSize: "0.9rem" }}>
                  Stricter chat diet: <strong>{chatDiet}</strong>
                </span>
                <button
                  type="button"
                  disabled={updatingChat}
                  onClick={() => void removeChatRestriction({ type: "diet" })}
                >
                  Remove
                </button>
              </div>
            ) : null}

            {chatAllergens.length > 0 ? (
              <div style={{ display: "grid", gap: "0.35rem" }}>
                <strong style={{ fontSize: "0.85rem" }}>Chat allergies:</strong>
                {chatAllergens.map((allergen) => (
                  <div
                    key={allergen}
                    style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "0.5rem" }}
                  >
                    <span style={{ fontSize: "0.9rem" }}>{allergen}</span>
                    <button
                      type="button"
                      disabled={updatingChat}
                      onClick={() =>
                        void removeChatRestriction({
                          type: "allergen",
                          value: allergen,
                        })
                      }
                    >
                      Remove
                    </button>
                  </div>
                ))}
              </div>
            ) : null}

            {unmappedAllergens.length > 0 ? (
              <div
                style={{
                  display: "grid",
                  gap: "0.35rem",
                  padding: "0.6rem",
                  borderRadius: 6,
                  background: "#fce8e6",
                  border: "1px solid #f2b8b5",
                }}
              >
                <strong style={{ fontSize: "0.85rem", color: "#b3261e" }}>
                  Unrecognised allergy words (ordering is blocked until removed):
                </strong>
                {unmappedAllergens.map((word) => (
                  <div
                    key={word}
                    style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "0.5rem" }}
                  >
                    <span style={{ fontSize: "0.9rem", color: "#7f1d1d" }}>{word}</span>
                    <button
                      type="button"
                      disabled={updatingChat}
                      onClick={() =>
                        void removeChatRestriction({
                          type: "unmapped",
                          value: word,
                        })
                      }
                    >
                      Remove
                    </button>
                  </div>
                ))}
              </div>
            ) : null}

            <button
              type="button"
              disabled={updatingChat}
              onClick={() => void removeChatRestriction({ type: "all" })}
            >
              Clear all chat restrictions
            </button>
          </div>
        )}
      </section>
    </main>
  );

  async function removeChatRestriction(
    payload:
      | { type: "allergen"; value: string }
      | { type: "diet" }
      | { type: "unmapped"; value: string }
      | { type: "all" }
  ) {
    setError(null);
    setStatus(null);
    setUpdatingChat(true);
    try {
      const response = await fetch("/api/profile/chat-constraints", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = (await response.json().catch(() => ({}))) as {
        profile?: ProfileData;
        error?: string;
      };
      if (!response.ok || !data.profile) {
        setError(data.error ?? "Could not remove chat restriction.");
        return;
      }
      setChatAllergens(data.profile.chat_allergens ?? []);
      setChatDiet(data.profile.chat_diet ?? null);
      setUnmappedAllergens(data.profile.unmapped_allergens ?? []);
      setSavedAllergens(data.profile.allergens);
      setStatus("Chat restriction updated (saved profile allergies unchanged).");
    } catch {
      setError("Could not remove chat restriction. Please try again.");
    } finally {
      setUpdatingChat(false);
    }
  }
}
