import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Client } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

const RESTAURANT_BATCH_SIZE = 60;
const DISH_BATCH_SIZE = 250;

function readEnvValue(envPath, targetKey) {
  if (!fs.existsSync(envPath)) return "";
  const text = fs.readFileSync(envPath, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (key !== targetKey) continue;
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    return val;
  }
  return "";
}

function buildSecrets(dbUrl) {
  const secrets = [dbUrl];
  try {
    const parsed = new URL(dbUrl);
    if (parsed.password) {
      secrets.push(parsed.password);
      try {
        secrets.push(decodeURIComponent(parsed.password));
      } catch {}
    }
    if (parsed.username) secrets.push(parsed.username);
  } catch {}
  return secrets;
}

function redact(text, secrets) {
  let out = String(text || "");
  for (const s of secrets) {
    if (s && s.length > 0) {
      out = out.split(s).join("[REDACTED]");
    }
  }
  return out.replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "[REDACTED_URL]");
}

async function upsertRestaurants(client, restaurants) {
  const cols = [
    "id",
    "name",
    "city",
    "cuisine",
    "description",
    "lat",
    "lng",
    "rating",
    "open_hours",
    "is_open",
    "price_band",
  ];
  let total = 0;

  for (let i = 0; i < restaurants.length; i += RESTAURANT_BATCH_SIZE) {
    const batch = restaurants.slice(i, i + RESTAURANT_BATCH_SIZE);
    const values = [];
    const placeholders = batch.map((r, rowIdx) => {
      const base = rowIdx * cols.length;
      values.push(
        r.id,
        r.name,
        r.city,
        r.cuisine,
        r.description ?? "",
        r.lat,
        r.lng,
        r.rating,
        r.open_hours,
        r.is_open,
        r.price_band
      );
      return `(${cols.map((_, colIdx) => `$${base + colIdx + 1}`).join(", ")})`;
    });

    const sql = `
      INSERT INTO restaurants (${cols.join(", ")})
      VALUES ${placeholders.join(", ")}
      ON CONFLICT (id) DO UPDATE SET
        name        = EXCLUDED.name,
        city        = EXCLUDED.city,
        cuisine     = EXCLUDED.cuisine,
        description = EXCLUDED.description,
        lat         = EXCLUDED.lat,
        lng         = EXCLUDED.lng,
        rating      = EXCLUDED.rating,
        open_hours  = EXCLUDED.open_hours,
        is_open     = EXCLUDED.is_open,
        price_band  = EXCLUDED.price_band
    `;
    const res = await client.query(sql, values);
    total += res.rowCount ?? 0;
  }

  return total;
}

async function upsertDishes(client, dishes) {
  const cols = [
    "id",
    "restaurant_id",
    "name",
    "veg_type",
    "jain_friendly",
    "spice_level",
    "allergens",
    "price",
    "prep_minutes",
    "rating",
  ];
  let total = 0;

  for (let i = 0; i < dishes.length; i += DISH_BATCH_SIZE) {
    const batch = dishes.slice(i, i + DISH_BATCH_SIZE);
    const values = [];
    const placeholders = batch.map((d, rowIdx) => {
      const base = rowIdx * cols.length;
      values.push(
        d.id,
        d.restaurant_id,
        d.name,
        d.veg_type,
        d.jain_friendly,
        d.spice_level,
        d.allergens ?? [],
        d.price,
        d.prep_minutes,
        d.rating
      );
      return `(${cols.map((_, colIdx) => `$${base + colIdx + 1}`).join(", ")})`;
    });

    const sql = `
      INSERT INTO dishes (${cols.join(", ")})
      VALUES ${placeholders.join(", ")}
      ON CONFLICT (id) DO UPDATE SET
        restaurant_id = EXCLUDED.restaurant_id,
        name          = EXCLUDED.name,
        veg_type      = EXCLUDED.veg_type,
        jain_friendly = EXCLUDED.jain_friendly,
        spice_level   = EXCLUDED.spice_level,
        allergens     = EXCLUDED.allergens,
        price         = EXCLUDED.price,
        prep_minutes  = EXCLUDED.prep_minutes,
        rating        = EXCLUDED.rating
    `;
    const res = await client.query(sql, values);
    total += res.rowCount ?? 0;
  }

  return total;
}

async function main() {
  const startedAt = Date.now();
  const dbUrl =
    process.env.DATABASE_URL ||
    readEnvValue(path.join(ROOT_DIR, ".env"), "DATABASE_URL");

  if (!dbUrl) {
    console.error("DATABASE_URL is not set in environment or .env");
    process.exit(1);
  }

  const secrets = buildSecrets(dbUrl);
  try {
    new URL(dbUrl);
  } catch {
    console.error("DATABASE_URL is not a valid URL");
    process.exit(1);
  }

  const restaurantsPath = path.join(ROOT_DIR, "data", "restaurants.json");
  const dishesPath = path.join(ROOT_DIR, "data", "dishes.json");

  const restaurants = JSON.parse(fs.readFileSync(restaurantsPath, "utf8"));
  const dishes = JSON.parse(fs.readFileSync(dishesPath, "utf8"));

  if (!Array.isArray(restaurants) || !Array.isArray(dishes)) {
    console.error("Seed JSON files must contain arrays");
    process.exit(1);
  }

  const client = new Client({
    connectionString: dbUrl,
    connectionTimeoutMillis: 15000,
    query_timeout: 30000,
  });

  let inTx = false;
  try {
    await client.connect();
    await client.query("BEGIN");
    inTx = true;

    const restaurantRows = await upsertRestaurants(client, restaurants);
    const dishRows = await upsertDishes(client, dishes);

    await client.query("COMMIT");
    inTx = false;

    const elapsedMs = Date.now() - startedAt;
    console.log(
      `Seed committed in ${elapsedMs}ms: upserted ${restaurantRows} restaurants, ${dishRows} dishes.`
    );
  } catch (err) {
    if (inTx) {
      await client.query("ROLLBACK").catch(() => {});
    }
    const code = err && err.code ? ` (code: ${err.code})` : "";
    const msg = err && err.message ? err.message : String(err);
    console.error(`Seed failed${code}: ${redact(msg, secrets)}`);
    process.exitCode = 1;
  } finally {
    await client.end().catch(() => {});
  }
}

main();
