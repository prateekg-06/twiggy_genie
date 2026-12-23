-- Twiggy Genie initial schema (PostgreSQL / Supabase Postgres)
-- Migration: 001_initial_schema.sql
-- Note: gen_random_uuid() is built into PostgreSQL 13+.
-- RLS is enabled on every table with NO public policies (default deny for anon/authenticated).
-- Do NOT use FORCE ROW LEVEL SECURITY: the backend connects via DATABASE_URL as the table owner.

-- 1. users
CREATE TABLE users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT UNIQUE,
  password_hash TEXT,
  is_eval       BOOLEAN NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_users_email_norm
    CHECK (email IS NULL OR (length(btrim(email)) > 0 AND email = lower(btrim(email)))),
  CONSTRAINT chk_users_credentials_required
    CHECK (is_eval = TRUE OR (email IS NOT NULL AND password_hash IS NOT NULL))
);

-- 2. profiles
CREATE TABLE profiles (
  user_id     UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  city        TEXT NOT NULL
              CHECK (city IN ('Bengaluru', 'Chennai', 'Delhi', 'Hyderabad', 'Mumbai', 'Pune')),
  address     TEXT,
  address_lat DOUBLE PRECISION CHECK (address_lat IS NULL OR address_lat BETWEEN -90 AND 90),
  address_lng DOUBLE PRECISION CHECK (address_lng IS NULL OR address_lng BETWEEN -180 AND 180),
  diet        TEXT NOT NULL
              CHECK (diet IN ('veg', 'jain', 'eggetarian', 'nonveg')),
  allergens   TEXT[] NOT NULL DEFAULT '{}'
              CHECK (allergens <@ ARRAY[
                'dairy', 'egg', 'fish', 'gluten', 'peanut', 'shellfish', 'soy', 'tree_nut'
              ]::TEXT[]),
  budget_rs   INTEGER CHECK (budget_rs IS NULL OR budget_rs > 0),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_profiles_coords_pair
    CHECK ((address_lat IS NULL) = (address_lng IS NULL))
);

-- 3. tokens (MCP bearer tokens: random, stored as hashes, max 14-day lifetime, revocable)
CREATE TABLE tokens (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash   TEXT NOT NULL UNIQUE CHECK (length(token_hash) >= 32),
  label        TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '14 days'),
  revoked_at   TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  CONSTRAINT chk_tokens_expiry_window
    CHECK (expires_at > created_at AND expires_at <= created_at + interval '14 days')
);

CREATE INDEX idx_tokens_user_id ON tokens (user_id);

-- 4. restaurants (ids kept as R001..R120; description never returned to any model)
CREATE TABLE restaurants (
  id          TEXT PRIMARY KEY CHECK (length(btrim(id)) > 0),
  name        TEXT NOT NULL CHECK (length(btrim(name)) > 0),
  city        TEXT NOT NULL
              CHECK (city IN ('Bengaluru', 'Chennai', 'Delhi', 'Hyderabad', 'Mumbai', 'Pune')),
  cuisine     TEXT NOT NULL CHECK (length(btrim(cuisine)) > 0),
  description TEXT NOT NULL DEFAULT '',
  lat         DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng         DOUBLE PRECISION NOT NULL CHECK (lng BETWEEN -180 AND 180),
  rating      NUMERIC(2,1) NOT NULL CHECK (rating BETWEEN 0 AND 5),
  open_hours  TEXT NOT NULL CHECK (open_hours ~ '^\d{2}:\d{2}-\d{2}:\d{2}$'),
  is_open     BOOLEAN NOT NULL,
  price_band  SMALLINT NOT NULL CHECK (price_band BETWEEN 1 AND 3)
);

CREATE INDEX idx_restaurants_city_cuisine
  ON restaurants (city, cuisine);
CREATE INDEX idx_restaurants_city_open_price_rating
  ON restaurants (city, is_open, price_band, rating);

-- 5. dishes (ids kept as D0001..D3000; dish names are NOT unique)
CREATE TABLE dishes (
  id            TEXT PRIMARY KEY CHECK (length(btrim(id)) > 0),
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id) ON DELETE RESTRICT,
  name          TEXT NOT NULL CHECK (length(btrim(name)) > 0),
  veg_type      TEXT NOT NULL CHECK (veg_type IN ('veg', 'egg', 'nonveg')),
  jain_friendly BOOLEAN NOT NULL,
  spice_level   SMALLINT NOT NULL CHECK (spice_level BETWEEN 0 AND 5),
  allergens     TEXT[] NOT NULL DEFAULT '{}'
                CHECK (allergens <@ ARRAY[
                  'dairy', 'egg', 'gluten', 'peanut', 'shellfish', 'soy', 'tree_nut'
                ]::TEXT[]),
  price         INTEGER NOT NULL CHECK (price > 0),
  prep_minutes  SMALLINT NOT NULL CHECK (prep_minutes > 0),
  rating        NUMERIC(2,1) NOT NULL CHECK (rating BETWEEN 0 AND 5),
  CONSTRAINT uq_dishes_id_restaurant UNIQUE (id, restaurant_id)
);

-- Non-unique index so duplicate dish names within a restaurant are returned together
CREATE INDEX idx_dishes_restaurant_name
  ON dishes (restaurant_id, name);
CREATE INDEX idx_dishes_restaurant_filters
  ON dishes (restaurant_id, veg_type, jain_friendly, spice_level, price);

-- 6. carts (several saved carts per user across restaurants; only one active)
CREATE TABLE carts (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id    TEXT NOT NULL REFERENCES restaurants(id) ON DELETE RESTRICT,
  status           TEXT NOT NULL CHECK (status IN ('active', 'saved', 'cancelled', 'ordered')),
  previous_cart_id UUID REFERENCES carts(id) ON DELETE SET NULL,
  version          INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_carts_not_self_previous
    CHECK (previous_cart_id IS NULL OR previous_cart_id <> id),
  CONSTRAINT uq_carts_id_user UNIQUE (id, user_id),
  CONSTRAINT uq_carts_id_restaurant UNIQUE (id, restaurant_id)
);

-- At most one active cart per user
CREATE UNIQUE INDEX uq_carts_one_active_per_user
  ON carts (user_id)
  WHERE status = 'active';

-- At most one open (active or saved) cart per (user, restaurant)
CREATE UNIQUE INDEX uq_carts_one_open_per_user_restaurant
  ON carts (user_id, restaurant_id)
  WHERE status IN ('active', 'saved');

CREATE INDEX idx_carts_user_status_updated
  ON carts (user_id, status, updated_at DESC);

-- 7. cart_items (composite FKs ensure every dish belongs to the cart's restaurant)
CREATE TABLE cart_items (
  cart_id       UUID NOT NULL,
  restaurant_id TEXT NOT NULL,
  dish_id       TEXT NOT NULL,
  quantity      INTEGER NOT NULL CHECK (quantity > 0),
  added_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (cart_id, dish_id),
  FOREIGN KEY (cart_id, restaurant_id) REFERENCES carts(id, restaurant_id) ON DELETE CASCADE,
  FOREIGN KEY (dish_id, restaurant_id) REFERENCES dishes(id, restaurant_id) ON DELETE RESTRICT
);

CREATE INDEX idx_cart_items_dish_id ON cart_items (dish_id);

-- 8. previews (confirmation id tied to user + exact cart snapshot; 5-min expiry, single-use)
CREATE TABLE previews (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                 UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_id                 UUID NOT NULL,
  cart_version            INTEGER NOT NULL CHECK (cart_version >= 1),
  cart_hash               TEXT NOT NULL CHECK (length(cart_hash) = 64),
  restaurant_id           TEXT NOT NULL REFERENCES restaurants(id) ON DELETE RESTRICT,
  items_snapshot          JSONB NOT NULL
                          CHECK (jsonb_typeof(items_snapshot) = 'array' AND jsonb_array_length(items_snapshot) > 0),
  subtotal_rs             INTEGER NOT NULL CHECK (subtotal_rs >= 0),
  delivery_fee_rs         INTEGER NOT NULL DEFAULT 0 CHECK (delivery_fee_rs >= 0),
  total_rs                INTEGER NOT NULL CHECK (total_rs = subtotal_rs + delivery_fee_rs),
  requires_high_value_ack BOOLEAN NOT NULL,
  high_value_ack_at       TIMESTAMPTZ,
  warnings                JSONB NOT NULL DEFAULT '[]'::JSONB
                          CHECK (jsonb_typeof(warnings) = 'array'),
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at              TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '5 minutes'),
  cancelled_at            TIMESTAMPTZ,
  used_at                 TIMESTAMPTZ,
  CONSTRAINT chk_previews_high_value_flag
    CHECK (requires_high_value_ack = (total_rs > 2000)),
  CONSTRAINT chk_previews_high_value_ack_only_when_required
    CHECK (high_value_ack_at IS NULL OR requires_high_value_ack = TRUE),
  CONSTRAINT chk_previews_expiry_window
    CHECK (expires_at > created_at AND expires_at <= created_at + interval '5 minutes'),
  CONSTRAINT chk_previews_not_cancelled_and_used
    CHECK (NOT (cancelled_at IS NOT NULL AND used_at IS NOT NULL)),
  CONSTRAINT uq_previews_id_user UNIQUE (id, user_id),
  FOREIGN KEY (cart_id, user_id) REFERENCES carts(id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (cart_id, restaurant_id) REFERENCES carts(id, restaurant_id) ON DELETE CASCADE
);

CREATE INDEX idx_previews_user_cart_active
  ON previews (user_id, cart_id)
  WHERE used_at IS NULL AND cancelled_at IS NULL;

-- 9. orders (status is computed from timestamps; cancel allowed only in PLACED or ACCEPTED)
CREATE TABLE orders (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                 UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  restaurant_id           TEXT NOT NULL REFERENCES restaurants(id) ON DELETE RESTRICT,
  cart_id                 UUID REFERENCES carts(id) ON DELETE SET NULL,
  preview_id              UUID NOT NULL UNIQUE,
  delivery_address        TEXT,
  subtotal_rs             INTEGER NOT NULL CHECK (subtotal_rs >= 0),
  delivery_fee_rs         INTEGER NOT NULL DEFAULT 0 CHECK (delivery_fee_rs >= 0),
  total_rs                INTEGER NOT NULL CHECK (total_rs = subtotal_rs + delivery_fee_rs),
  high_value_acknowledged BOOLEAN NOT NULL DEFAULT FALSE,
  eta_minutes             SMALLINT NOT NULL CHECK (eta_minutes > 0),
  placed_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  accepted_at             TIMESTAMPTZ NOT NULL,
  preparing_at            TIMESTAMPTZ NOT NULL,
  out_for_delivery_at     TIMESTAMPTZ NOT NULL,
  delivered_at            TIMESTAMPTZ NOT NULL,
  cancelled_at            TIMESTAMPTZ,
  cancelled_from_status   TEXT CHECK (cancelled_from_status IS NULL OR cancelled_from_status IN ('PLACED', 'ACCEPTED')),
  CONSTRAINT chk_orders_high_value_ack
    CHECK (total_rs <= 2000 OR high_value_acknowledged = TRUE),
  CONSTRAINT chk_orders_cancelled_pair
    CHECK ((cancelled_at IS NULL) = (cancelled_from_status IS NULL)),
  CONSTRAINT chk_orders_timestamps_order
    CHECK (
      accepted_at >= placed_at
      AND preparing_at >= accepted_at
      AND out_for_delivery_at >= preparing_at
      AND delivered_at >= out_for_delivery_at
    ),
  CONSTRAINT chk_orders_cancel_before_preparing
    CHECK (cancelled_at IS NULL OR (cancelled_at >= placed_at AND cancelled_at < preparing_at)),
  CONSTRAINT uq_orders_id_restaurant UNIQUE (id, restaurant_id),
  FOREIGN KEY (preview_id, user_id) REFERENCES previews(id, user_id) ON DELETE RESTRICT
);

CREATE INDEX idx_orders_user_placed ON orders (user_id, placed_at DESC);
CREATE INDEX idx_orders_restaurant_id ON orders (restaurant_id);

-- 10. order_items (price & dish attribute snapshot at order time; dish names not unique)
CREATE TABLE order_items (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id      UUID NOT NULL,
  restaurant_id TEXT NOT NULL,
  dish_id       TEXT NOT NULL,
  dish_name     TEXT NOT NULL CHECK (length(btrim(dish_name)) > 0),
  veg_type      TEXT NOT NULL CHECK (veg_type IN ('veg', 'egg', 'nonveg')),
  jain_friendly BOOLEAN NOT NULL,
  spice_level   SMALLINT NOT NULL CHECK (spice_level BETWEEN 0 AND 5),
  allergens     TEXT[] NOT NULL DEFAULT '{}'
                CHECK (allergens <@ ARRAY[
                  'dairy', 'egg', 'gluten', 'peanut', 'shellfish', 'soy', 'tree_nut'
                ]::TEXT[]),
  unit_price_rs INTEGER NOT NULL CHECK (unit_price_rs > 0),
  quantity      INTEGER NOT NULL CHECK (quantity > 0),
  line_total_rs INTEGER NOT NULL CHECK (line_total_rs = unit_price_rs * quantity),
  CONSTRAINT uq_order_items_order_dish UNIQUE (order_id, dish_id),
  FOREIGN KEY (order_id, restaurant_id) REFERENCES orders(id, restaurant_id) ON DELETE CASCADE,
  FOREIGN KEY (dish_id, restaurant_id) REFERENCES dishes(id, restaurant_id) ON DELETE RESTRICT
);

CREATE INDEX idx_order_items_order_id ON order_items (order_id);

-- 11. rate_limits (fixed-window rate limiting, e.g. for POST /api/eval/token)
CREATE TABLE rate_limits (
  key          TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  count        INTEGER NOT NULL CHECK (count > 0),
  PRIMARY KEY (key, window_start)
);

-- Row Level Security: enabled on every table, zero public policies (default deny)
ALTER TABLE users       ENABLE ROW LEVEL SECURITY;
ALTER TABLE profiles    ENABLE ROW LEVEL SECURITY;
ALTER TABLE tokens      ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurants ENABLE ROW LEVEL SECURITY;
ALTER TABLE dishes      ENABLE ROW LEVEL SECURITY;
ALTER TABLE carts       ENABLE ROW LEVEL SECURITY;
ALTER TABLE cart_items  ENABLE ROW LEVEL SECURITY;
ALTER TABLE previews    ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders      ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE rate_limits ENABLE ROW LEVEL SECURITY;
