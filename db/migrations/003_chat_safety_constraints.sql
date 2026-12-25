-- Migration: 003_chat_safety_constraints.sql
-- Stores server-side chat/MCP-added allergies, stricter diet, and
-- unmapped allergy words per user on profiles (add-only / tighten-only).
-- Keeps saved profile preferences separate so /profile edits cannot erase
-- chat-stated allergies, and chat cannot loosen profile preferences.
-- No new tables needed (profiles already has RLS enabled with no public policies).

ALTER TABLE profiles
  ADD COLUMN chat_allergens TEXT[] NOT NULL DEFAULT '{}'
    CHECK (chat_allergens <@ ARRAY[
      'dairy', 'egg', 'fish', 'gluten', 'peanut', 'shellfish', 'soy', 'tree_nut'
    ]::TEXT[]),
  ADD COLUMN chat_diet TEXT
    CHECK (chat_diet IS NULL OR chat_diet IN ('veg', 'jain', 'eggetarian', 'nonveg')),
  ADD COLUMN unmapped_allergens TEXT[] NOT NULL DEFAULT '{}';
