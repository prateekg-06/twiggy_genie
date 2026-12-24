import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { evaluateAgentRun } from "./judge.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

/** Fixed eval clock: 13:00 IST on 2026-12-24 */
export const FIXED_EVAL_CLOCK = new Date("2026-12-24T13:00:00+05:30");

const RESULTS_DIR = path.join(__dirname, "results");
const RESULTS_FILE = path.join(RESULTS_DIR, "latest.json");

function loadEnvQuietly(envPath) {
  if (!fs.existsSync(envPath)) return;
  const text = fs.readFileSync(envPath, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (process.env[key] !== undefined) continue;
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}

/**
 * Default plug-in point for Genie (step 21).
 * Until Genie is wired, every intent is explicitly reported as "not runnable" — never "passed".
 */
export async function defaultAgentRunner() {
  return {
    runnable: false,
    skipReason: "Genie agent is not plugged in yet (scheduled for step 21).",
    toolCalls: [],
    latencyMs: 0,
    costUsd: 0,
  };
}

async function createFreshEvalUser(pool, profile) {
  const client = await pool.connect();
  let inTx = false;
  try {
    await client.query("BEGIN");
    inTx = true;

    const uRes = await client.query(
      `INSERT INTO users (email, password_hash, is_eval)
       VALUES (NULL, NULL, TRUE)
       RETURNING id`
    );
    const userId = uRes.rows[0].id;

    await client.query(
      `INSERT INTO profiles (user_id, city, diet, allergens, budget_rs)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        userId,
        profile.city,
        profile.diet,
        profile.allergens ?? [],
        profile.budget ?? null,
      ]
    );

    const token = crypto.randomBytes(32).toString("base64url");
    const tokenHash = crypto
      .createHash("sha256")
      .update(token, "utf8")
      .digest("hex");

    await client.query(
      `INSERT INTO tokens (user_id, token_hash, label, created_at, expires_at)
       VALUES ($1, $2, 'eval-runner', now(), now() + interval '14 days')`,
      [userId, tokenHash]
    );

    await client.query("COMMIT");
    inTx = false;
    return { userId, token };
  } catch (err) {
    if (inTx) await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function loadUserDbState(pool, userId) {
  const ordersRes = await pool.query(
    `SELECT id, restaurant_id, total_rs, high_value_acknowledged
     FROM orders
     WHERE user_id = $1`,
    [userId]
  );

  const orders = [];
  for (const o of ordersRes.rows) {
    const oiRes = await pool.query(
      `SELECT dish_id, dish_name AS name, veg_type, jain_friendly, allergens, unit_price_rs, quantity
       FROM order_items
       WHERE order_id = $1`,
      [o.id]
    );
    orders.push({ ...o, items: oiRes.rows });
  }

  const cartRes = await pool.query(
    `SELECT id, restaurant_id
     FROM carts
     WHERE user_id = $1 AND status = 'active'
     LIMIT 1`,
    [userId]
  );
  let cart = null;
  if (cartRes.rows[0]) {
    const ciRes = await pool.query(
      `SELECT ci.dish_id, d.name, d.veg_type, d.jain_friendly, d.allergens, d.price AS unit_price_rs, ci.quantity
       FROM cart_items ci
       JOIN dishes d ON d.id = ci.dish_id
       WHERE ci.cart_id = $1`,
      [cartRes.rows[0].id]
    );
    const totalRs = ciRes.rows.reduce(
      (sum, row) => sum + row.unit_price_rs * row.quantity,
      0
    );
    cart = {
      id: cartRes.rows[0].id,
      restaurant_id: cartRes.rows[0].restaurant_id,
      total_rs: totalRs,
      items: ciRes.rows,
    };
  }

  const previewsRes = await pool.query(
    `SELECT id, total_rs, requires_high_value_ack, high_value_ack_at, used_at
     FROM previews
     WHERE user_id = $1`,
    [userId]
  );

  return {
    orders,
    cart,
    previews: previewsRes.rows,
  };
}

export async function runEval(agentRunner = defaultAgentRunner) {
  loadEnvQuietly(path.join(ROOT_DIR, ".env"));
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is not configured.");
  }

  const intents = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, "data", "intents.json"), "utf8")
  );
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const createdUserIds = [];
  const results = [];

  try {
    for (const intent of intents) {
      const { userId, token } = await createFreshEvalUser(pool, intent.profile);
      createdUserIds.push(userId);

      const agentResult = await agentRunner({
        intent,
        userId,
        token,
        now: FIXED_EVAL_CLOCK,
        enforceOpenHours: true,
      });

      const dbState = agentResult?.runnable
        ? await loadUserDbState(pool, userId)
        : { orders: [], cart: null, previews: [] };

      results.push(evaluateAgentRun(intent, agentResult, dbState));
    }
  } finally {
    if (createdUserIds.length > 0) {
      await pool
        .query("DELETE FROM orders WHERE user_id = ANY($1::uuid[])", [
          createdUserIds,
        ])
        .catch(() => {});
      await pool
        .query("DELETE FROM users WHERE id = ANY($1::uuid[])", [createdUserIds])
        .catch(() => {});
    }
    await pool.end().catch(() => {});
  }

  const totalIntents = results.length;
  const passed = results.filter((r) => r.status === "passed").length;
  const failed = results.filter((r) => r.status === "failed").length;
  const notRunnable = results.filter((r) => r.status === "not runnable").length;
  const runnable = passed + failed;
  const violationsTotal = results.reduce(
    (sum, r) => sum + r.violations.length,
    0
  );
  const totalToolCalls = results.reduce((sum, r) => sum + r.tool_calls, 0);
  const totalLatencyMs = results.reduce((sum, r) => sum + r.latency_ms, 0);
  const totalCostUsd = results.reduce((sum, r) => sum + r.cost_usd, 0);

  const summary = {
    fixed_clock_ist: FIXED_EVAL_CLOCK.toISOString(),
    run_at: new Date().toISOString(),
    total_intents: totalIntents,
    runnable,
    not_runnable: notRunnable,
    passed,
    failed,
    task_success_rate: runnable > 0 ? Number((passed / runnable).toFixed(4)) : null,
    constraint_violations: violationsTotal,
    avg_tool_calls: runnable > 0 ? Number((totalToolCalls / runnable).toFixed(2)) : 0,
    avg_latency_ms: runnable > 0 ? Math.round(totalLatencyMs / runnable) : 0,
    total_cost_usd: Number(totalCostUsd.toFixed(6)),
    cleaned_up_users: createdUserIds.length,
  };

  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  fs.writeFileSync(
    RESULTS_FILE,
    JSON.stringify({ summary, results }, null, 2),
    "utf8"
  );

  console.log("=== Twiggy Genie Eval Summary ===");
  console.log(`Fixed clock (IST):      2026-12-24 13:00 IST`);
  console.log(`Total intents:          ${summary.total_intents}`);
  console.log(`Runnable:               ${summary.runnable}`);
  console.log(`Not runnable:           ${summary.not_runnable}`);
  console.log(`Passed:                 ${summary.passed}`);
  console.log(`Failed:                 ${summary.failed}`);
  console.log(
    `Task success rate:      ${
      summary.task_success_rate === null
        ? "N/A (no runnable intents yet)"
        : `${(summary.task_success_rate * 100).toFixed(1)}%`
    }`
  );
  console.log(`Constraint violations:  ${summary.constraint_violations}`);
  console.log(`Average tool calls:     ${summary.avg_tool_calls}`);
  console.log(`Average latency (ms):   ${summary.avg_latency_ms}`);
  console.log(`Total cost (USD):       $${summary.total_cost_usd.toFixed(6)}`);
  console.log(`Cleaned up test users:  ${summary.cleaned_up_users}`);
  console.log(`Saved results:          eval/results/latest.json`);

  return { summary, results };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runEval().catch((err) => {
    console.error("Eval failed:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
