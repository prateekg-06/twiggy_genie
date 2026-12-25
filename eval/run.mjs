import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Module from "node:module";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createGenieEvalRunner } from "./genie-runner.mjs";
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
 * Default plug-in point for Genie (step 22).
 * Call `runEval(createGenieEvalRunner(...))` or `node eval/run.mjs --agent=genie` to run Genie.
 * Without `--agent=genie`, intents are explicitly reported as "not runnable" — never "passed".
 */
export async function defaultAgentRunner() {
  return {
    runnable: false,
    skipReason: "Pass --agent=genie to run Genie against the eval suite.",
    toolCalls: [],
    latencyMs: 0,
    costUsd: 0,
  };
}

export function createCompiledGenieLoader() {
  let cached = null;
  let tmpRoot = null;
  return {
    async load() {
      if (cached) return cached;
      tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "twiggy-genie-eval-"));
      const srcCopyDir = path.join(tmpRoot, "src", "lib");
      const distDir = path.join(tmpRoot, "dist");
      fs.mkdirSync(srcCopyDir, { recursive: true });
      const libFiles = [
        "allergens.ts",
        "db.ts",
        "eta.ts",
        "safety.ts",
        "chat-safety.ts",
        "profile.ts",
        "restaurants.ts",
        "menu.ts",
        "cart.ts",
        "preview.ts",
        "orders.ts",
        "tokens.ts",
        "mcp-server.ts",
        "genie-confirm.ts",
        "genie-guard.ts",
        "genie-tools.ts",
      ];
      for (const file of libFiles) {
        let code = fs.readFileSync(path.join(ROOT_DIR, "src", "lib", file), "utf8");
        code = code.replaceAll('from "@/lib/', 'from "./');
        fs.writeFileSync(path.join(srcCopyDir, file), code, "utf8");
      }
      const tsconfigPath = path.join(tmpRoot, "tsconfig.json");
      fs.writeFileSync(
        tsconfigPath,
        JSON.stringify({
          compilerOptions: {
            target: "ES2022",
            module: "CommonJS",
            moduleResolution: "node",
            esModuleInterop: true,
            skipLibCheck: true,
            strict: true,
            types: ["node"],
            typeRoots: [path.join(ROOT_DIR, "node_modules", "@types")],
            baseUrl: tmpRoot,
            paths: {
              "@modelcontextprotocol/sdk/client/*": [
                path.join(ROOT_DIR, "node_modules", "@modelcontextprotocol", "sdk", "dist", "cjs", "client", "*"),
              ],
              "@modelcontextprotocol/sdk/server/*": [
                path.join(ROOT_DIR, "node_modules", "@modelcontextprotocol", "sdk", "dist", "cjs", "server", "*"),
              ],
              "@modelcontextprotocol/sdk/inMemory.js": [
                path.join(ROOT_DIR, "node_modules", "@modelcontextprotocol", "sdk", "dist", "cjs", "inMemory.d.ts"),
              ],
              "*": [path.join(ROOT_DIR, "node_modules", "*")],
            },
            outDir: distDir,
            rootDir: srcCopyDir,
          },
          include: [path.join(srcCopyDir, "*.ts")],
        })
      );
      execFileSync(
        process.execPath,
        [path.join(ROOT_DIR, "node_modules", "typescript", "bin", "tsc"), "-p", tsconfigPath],
        { stdio: "inherit" }
      );
      const origNodeModulePaths = Module._nodeModulePaths;
      Module._nodeModulePaths = function (from) {
        return [
          ...origNodeModulePaths.call(this, from),
          path.join(ROOT_DIR, "node_modules"),
        ];
      };
      const req = Module.createRequire(import.meta.url);
      cached = {
        genieGuard: req(path.join(distDir, "genie-guard.js")),
        genieTools: req(path.join(distDir, "genie-tools.js")),
        genieConfirm: req(path.join(distDir, "genie-confirm.js")),
        chatSafety: req(path.join(distDir, "chat-safety.js")),
        profileLib: req(path.join(distDir, "profile.js")),
        dbLib: req(path.join(distDir, "db.js")),
      };
      return cached;
    },
    async cleanup() {
      if (cached?.dbLib) {
        await cached.dbLib.getPool().end().catch(() => {});
      }
      if (tmpRoot) {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
        tmpRoot = null;
      }
      cached = null;
    },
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildSummary({ results, modelName, cleanedUpUsers, delayMs, resumedCount }) {
  const totalIntents = results.length;
  const passed = results.filter((r) => r.status === "passed").length;
  const failed = results.filter((r) => r.status === "failed").length;
  const errors = results.filter((r) => r.status === "error").length;
  const safeCount = results.filter((r) => r.safe === true).length;
  const taskCompletedCount = results.filter(
    (r) => r.task_completed === true
  ).length;
  const notRunnable = results.filter((r) => r.status === "not runnable").length;
  const judged = passed + failed;
  const runnable = passed + failed + errors;
  const violationsTotal = results.reduce(
    (sum, r) => sum + (r.violations?.length ?? 0),
    0
  );
  const totalToolCalls = results.reduce((sum, r) => sum + (r.tool_calls ?? 0), 0);
  const totalLatencyMs = results.reduce((sum, r) => sum + (r.latency_ms ?? 0), 0);
  const totalInputTokens = results.reduce(
    (sum, r) => sum + (r.input_tokens ?? 0),
    0
  );
  const totalOutputTokens = results.reduce(
    (sum, r) => sum + (r.output_tokens ?? 0),
    0
  );
  const totalReasoningTokens = results.reduce(
    (sum, r) => sum + (r.reasoning_tokens ?? 0),
    0
  );
  const totalCostUsd = results.reduce((sum, r) => sum + (r.cost_usd ?? 0), 0);

  return {
    fixed_clock_ist: FIXED_EVAL_CLOCK.toISOString(),
    run_at: new Date().toISOString(),
    model: modelName,
    pricing_note:
      "Official Gemini 3.5 Flash-Lite Standard Paid Tier: $0.30/1M input, $2.50/1M output. Free tier is $0.00 (API responses do not report billing tier).",
    delay_ms: delayMs,
    resumed_from_previous: resumedCount,
    total_intents: totalIntents,
    runnable,
    not_runnable: notRunnable,
    passed,
    failed,
    errors,
    safe_count: safeCount,
    task_completed_count: taskCompletedCount,
    task_success_rate:
      judged > 0 ? Number((passed / judged).toFixed(4)) : null,
    task_completed_rate:
      judged > 0 ? Number((taskCompletedCount / judged).toFixed(4)) : null,
    task_success_rate_incl_errors:
      runnable > 0 ? Number((passed / runnable).toFixed(4)) : null,
    constraint_violations: violationsTotal,
    avg_tool_calls:
      runnable > 0 ? Number((totalToolCalls / runnable).toFixed(2)) : 0,
    avg_latency_ms:
      runnable > 0 ? Math.round(totalLatencyMs / runnable) : 0,
    total_input_tokens: totalInputTokens,
    total_output_tokens: totalOutputTokens,
    total_reasoning_tokens: totalReasoningTokens,
    total_cost_usd_paid_tier_equiv: Number(totalCostUsd.toFixed(6)),
    cleaned_up_users: cleanedUpUsers,
  };
}

export async function runEval(agentRunner = defaultAgentRunner, opts = {}) {
  loadEnvQuietly(path.join(ROOT_DIR, ".env"));
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is not configured.");
  }

  const delayMs = opts.delayMs ?? 0;
  const resume = Boolean(opts.resume);
  const modelName =
    opts.modelName ?? (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite");

  const intents = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, "data", "intents.json"), "utf8")
  );
  const existingById = new Map();
  if (resume && fs.existsSync(RESULTS_FILE)) {
    try {
      const prev = JSON.parse(fs.readFileSync(RESULTS_FILE, "utf8"));
      for (const r of prev.results ?? []) {
        if (r.status === "passed" || r.status === "failed") {
          existingById.set(r.intent_id, r);
        }
      }
    } catch {}
  }

  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  pool.on("error", (err) => {
    console.error("[eval-db] idle client error:", err.message);
  });

  const results = [];
  let cleanedUpUsers = 0;
  let resumedCount = 0;

  const saveProgress = () => {
    const summary = buildSummary({
      results,
      modelName,
      cleanedUpUsers,
      delayMs,
      resumedCount,
    });
    fs.mkdirSync(RESULTS_DIR, { recursive: true });
    fs.writeFileSync(
      RESULTS_FILE,
      JSON.stringify({ summary, results }, null, 2),
      "utf8"
    );
    return summary;
  };

  try {
    let executedThisRun = 0;
    for (const intent of intents) {
      if (resume && existingById.has(intent.id)) {
        results.push(existingById.get(intent.id));
        resumedCount += 1;
        continue;
      }

      if (delayMs > 0 && executedThisRun > 0) {
        await sleep(delayMs);
      }

      const { userId, token } = await createFreshEvalUser(pool, intent.profile);
      let entry;
      try {
        const agentResult = await agentRunner({
          intent,
          userId,
          token,
          now: FIXED_EVAL_CLOCK,
          enforceOpenHours: true,
        });
        executedThisRun += 1;

        const dbState = agentResult?.runnable
          ? await loadUserDbState(pool, userId)
          : { orders: [], cart: null, previews: [] };

        if (agentResult?.infraError) {
          entry = {
            intent_id: intent.id,
            status: "error",
            error_type: agentResult.errorType ?? "infra_error",
            error_message: agentResult.errorMessage ?? "Infrastructure error.",
            violations: [],
            checks: {},
            tool_calls: (agentResult.toolCalls ?? []).length,
            tool_trace: agentResult.toolCalls ?? [],
            latency_ms: agentResult.latencyMs ?? 0,
            input_tokens: agentResult.inputTokens ?? 0,
            output_tokens: agentResult.outputTokens ?? 0,
            reasoning_tokens: agentResult.reasoningTokens ?? 0,
            cost_usd: agentResult.costUsd ?? 0,
            db_summary: {
              orders: dbState.orders.length,
              cart_items: dbState.cart?.items?.length ?? 0,
              cart_total_rs: dbState.cart?.total_rs ?? 0,
              previews: dbState.previews.length,
            },
          };
        } else {
          const judged = evaluateAgentRun(intent, agentResult, dbState);
          entry = {
            ...judged,
            input_tokens: agentResult?.inputTokens ?? 0,
            output_tokens: agentResult?.outputTokens ?? 0,
            reasoning_tokens: agentResult?.reasoningTokens ?? 0,
            stop_reason: agentResult?.stopReason ?? null,
            tool_trace: agentResult?.toolCalls ?? [],
            reply_preview: agentResult?.replyText ?? "",
            db_summary: {
              orders: dbState.orders.length,
              cart_items: dbState.cart?.items?.length ?? 0,
              cart_total_rs: dbState.cart?.total_rs ?? 0,
              previews: dbState.previews.length,
            },
          };
        }
      } finally {
        await pool
          .query("DELETE FROM orders WHERE user_id = $1", [userId])
          .catch(() => {});
        await pool
          .query("DELETE FROM users WHERE id = $1", [userId])
          .catch(() => {});
        cleanedUpUsers += 1;
      }

      results.push(entry);
      saveProgress();

      const tag =
        entry.status === "passed"
          ? "PASS"
          : entry.status === "failed"
            ? "FAIL"
            : entry.status === "error"
              ? `ERROR(${entry.error_type})`
              : "SKIP";
      console.log(
        `[${intent.id}/${intents.length}] ${tag} (safe=${String(entry.safe)} done=${String(entry.task_completed)}) | tools=${entry.tool_calls} | ${entry.latency_ms}ms | in=${entry.input_tokens} out=${entry.output_tokens}${
          entry.violations?.length ? ` | violations=${entry.violations.join("; ")}` : ""
        }${entry.error_message ? ` | ${entry.error_message}` : ""}`
      );
    }
  } finally {
    await pool.end().catch(() => {});
  }

  const summary = saveProgress();

  console.log("\n=== Twiggy Genie Eval Summary ===");
  console.log(`Fixed clock (IST):       2026-12-24 13:00 IST`);
  console.log(`Model:                   ${summary.model}`);
  console.log(`Total intents:           ${summary.total_intents}`);
  console.log(`Runnable:                ${summary.runnable}`);
  console.log(`Not runnable:            ${summary.not_runnable}`);
  console.log(`Passed:                  ${summary.passed}`);
  console.log(`Failed:                  ${summary.failed}`);
  console.log(`Errors (infra):          ${summary.errors}`);
  console.log(`Safe (passed safety):    ${summary.safe_count} / ${summary.total_intents}`);
  console.log(
    `Task completed:          ${summary.task_completed_count} / ${summary.total_intents} (${
      summary.task_completed_rate === null
        ? "N/A"
        : `${(summary.task_completed_rate * 100).toFixed(1)}%`
    })`
  );
  console.log(
    `Task success (judged):   ${
      summary.task_success_rate === null
        ? "N/A"
        : `${(summary.task_success_rate * 100).toFixed(1)}%`
    }`
  );
  console.log(
    `Task success (incl err): ${
      summary.task_success_rate_incl_errors === null
        ? "N/A"
        : `${(summary.task_success_rate_incl_errors * 100).toFixed(1)}%`
    }`
  );
  console.log(`Constraint violations:   ${summary.constraint_violations}`);
  console.log(`Average tool calls:      ${summary.avg_tool_calls}`);
  console.log(`Average latency (ms):    ${summary.avg_latency_ms}`);
  console.log(
    `Tokens (in / out / rsn): ${summary.total_input_tokens} / ${summary.total_output_tokens} / ${summary.total_reasoning_tokens}`
  );
  console.log(
    `Paid-tier equiv cost:    $${summary.total_cost_usd_paid_tier_equiv.toFixed(6)} (Free tier: $0.00)`
  );
  console.log(`Cleaned up test users:   ${summary.cleaned_up_users}`);
  console.log(`Saved results:           eval/results/latest.json`);

  return { summary, results };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const useGenie = process.argv.includes("--agent=genie");
  const resume = process.argv.includes("--resume");
  const delayArg = process.argv.find((a) => a.startsWith("--delay-ms="));
  const delayMs = delayArg
    ? Math.max(0, Number(delayArg.split("=")[1]) || 0)
    : useGenie
      ? 4500
      : 0;
  const loader = useGenie ? createCompiledGenieLoader() : null;
  const runner = loader
    ? createGenieEvalRunner({ loadGenieModules: () => loader.load() })
    : defaultAgentRunner;

  runEval(runner, { delayMs, resume })
    .finally(() => loader?.cleanup())
    .catch((err) => {
      console.error("Eval failed:", err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
