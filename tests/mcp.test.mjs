import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const PORT = 3135;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const MCP_URL = `${BASE_URL}/mcp`;

function assertToolError(err, expectedCode) {
  assert.ok(err && typeof err === "object", "Expected ToolError object");
  assert.equal(err.code, expectedCode);
  assert.equal(typeof err.message, "string");
  assert.ok(err.message.length > 0);
  assert.equal(typeof err.retryable, "boolean");
  assert.equal(typeof err.next_step, "string");
  assert.ok(err.next_step.length > 0);
}

function sha256Hex(v) {
  return crypto.createHash("sha256").update(v, "utf8").digest("hex");
}

function hasDescriptionKey(value) {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(hasDescriptionKey);
  for (const [k, v] of Object.entries(value)) {
    if (k === "description") return true;
    if (hasDescriptionKey(v)) return true;
  }
  return false;
}

async function waitForServer(url, timeoutMs = 25000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${url}/api/health`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("Next.js server did not become ready in time for MCP tests");
}

async function withMcpClient(token, fn) {
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });
  const client = new Client({
    name: "twiggy-genie-test-client",
    version: "1.0.0",
  });
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  }
}

function parseToolResult(result) {
  assert.ok(Array.isArray(result.content) && result.content.length > 0);
  const textPart = result.content.find((c) => c.type === "text");
  assert.ok(textPart, "Expected text content in MCP tool result");
  return JSON.parse(textPart.text);
}

export async function run({ loadLib, repoRoot }) {
  const buildIdPath = path.join(repoRoot, ".next", "BUILD_ID");
  assert.ok(
    fs.existsSync(buildIdPath),
    "Run `npm run build` before running MCP tests (.next/BUILD_ID missing)."
  );

  const db = loadLib("db");
  const pool = db.getPool();
  const testIp = `198.51.100.${(crypto.randomBytes(1)[0] % 200) + 1}`;
  const createdTokenHashes = [];

  const child = spawn(
    process.execPath,
    [
      path.join(repoRoot, "node_modules", "next", "dist", "bin", "next"),
      "start",
      "-H",
      "127.0.0.1",
      "-p",
      String(PORT),
    ],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        AUTH_URL: BASE_URL,
        NEXT_PUBLIC_APP_URL: BASE_URL,
        AUTH_TRUST_HOST: "true",
        VERCEL: "",
        ENFORCE_OPEN_HOURS: "false",
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );

  async function mintEvalToken(profile) {
    const res = await fetch(`${BASE_URL}/api/eval/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": testIp,
      },
      body: JSON.stringify(profile),
    });
    assert.equal(res.status, 201, `eval token mint failed: ${res.status}`);
    const { token } = await res.json();
    createdTokenHashes.push(sha256Hex(token));
    return token;
  }

  try {
    await waitForServer(BASE_URL);

    // 1. No token -> 401
    const noTokPost = await fetch(MCP_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const noTokGet = await fetch(MCP_URL, { method: "GET" });
    const noTokDel = await fetch(MCP_URL, { method: "DELETE" });
    assert.equal(noTokPost.status, 401);
    assert.equal(noTokGet.status, 401);
    assert.equal(noTokDel.status, 401);
    console.log("  PASS: No token returns 401 on POST, GET, DELETE /mcp");

    // 2. Bad token -> 401 (raw + SDK client)
    const badTokPost = await fetch(MCP_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer totally-invalid-token",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(badTokPost.status, 401);
    await assert.rejects(
      () => withMcpClient("totally-invalid-token", (client) => client.listTools()),
      /401|Unauthorized/i
    );
    console.log("  PASS: Bad token returns 401 (raw HTTP and SDK client)");

    // 3. List tools -> only search_restaurants and get_menu, typed schemas, no "allergy-safe" wording
    const mainToken = await mintEvalToken({
      city: "Bengaluru",
      diet: "nonveg",
      allergens: [],
    });

    await withMcpClient(mainToken, async (client) => {
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name).sort();
      assert.deepEqual(names, ["get_menu", "search_restaurants"]);
      for (const tool of listed.tools) {
        assert.ok(tool.inputSchema && tool.inputSchema.type === "object");
        assert.ok(tool.outputSchema && tool.outputSchema.type === "object");
        assert.ok(!/allergy-safe|safe for/i.test(tool.description ?? ""));
      }
      console.log("  PASS: listTools exposes only search_restaurants and get_menu with typed input/output schemas");

      // 4. Both tools work, return matching dish_ids, warnings, never descriptions
      const searchRes = await client.callTool({
        name: "search_restaurants",
        arguments: {
          min_spice: 3,
          max_price: 400,
          limit: 10,
        },
      });
      assert.ok(!searchRes.isError);
      const searchData = searchRes.structuredContent ?? parseToolResult(searchRes);
      assert.ok(searchData.total > 0);
      assert.equal(hasDescriptionKey(searchData), false);
      assert.ok(!/allergy-safe|safe for/i.test(JSON.stringify(searchData)));
      for (const r of searchData.restaurants) {
        assert.equal(r.city, "Bengaluru");
        assert.ok(Array.isArray(r.matching_dish_ids) && r.matching_dish_ids.length > 0);
        assert.ok(r.matching_dishes.every((d) => d.spice_level >= 3 && d.price <= 400));
      }

      const r001MenuRes = await client.callTool({
        name: "get_menu",
        arguments: { restaurant_id: "R001" },
      });
      assert.ok(!r001MenuRes.isError);
      const r001Menu = r001MenuRes.structuredContent ?? parseToolResult(r001MenuRes);
      assert.equal(hasDescriptionKey(r001Menu), false);
      const d3 = r001Menu.dishes.find((d) => d.dish_id === "D0003");
      const d4 = r001Menu.dishes.find((d) => d.dish_id === "D0004");
      assert.ok(d3 && d4);
      assert.ok(d3.warnings.some((w) => /Doubtful Jain/i.test(w)));
      assert.ok(Array.isArray(d3.listed_allergens));

      // Verify curd warning on a Bengaluru biryani/Rogan Josh dish
      const curdRest = (
        await pool.query(
          `SELECT r.id FROM restaurants r
           JOIN dishes d ON d.restaurant_id = r.id
           WHERE r.city = 'Bengaluru' AND r.is_open = true
             AND d.name ~* '(biryani|rogan\\s+josh)'
           LIMIT 1`
        )
      ).rows[0];
      const curdMenuRes = await client.callTool({
        name: "get_menu",
        arguments: { restaurant_id: curdRest.id },
      });
      const curdMenu = curdMenuRes.structuredContent ?? parseToolResult(curdMenuRes);
      assert.ok(
        curdMenu.dishes.some((d) => d.warnings.some((w) => /curd/i.test(w))),
        "Expected curd warning on biryani/Rogan Josh dish"
      );
      console.log("  PASS: search_restaurants returns matching_dish_ids & get_menu includes curd/Jain warnings with zero descriptions");
    });

    // 5. Each of the 8 allergens is blocked across both search_restaurants and get_menu
    const allAllergens = [
      "dairy",
      "egg",
      "fish",
      "gluten",
      "peanut",
      "shellfish",
      "soy",
      "tree_nut",
    ];
    for (const allergen of allAllergens) {
      const targetRow =
        allergen === "fish"
          ? (
              await pool.query(
                `SELECT r.id, r.city
                 FROM restaurants r
                 JOIN dishes d ON d.restaurant_id = r.id
                 WHERE r.is_open = true AND d.name ILIKE '%fish%'
                 LIMIT 1`
              )
            ).rows[0]
          : (
              await pool.query(
                `SELECT r.id, r.city
                 FROM restaurants r
                 JOIN dishes d ON d.restaurant_id = r.id
                 WHERE r.is_open = true AND $1 = ANY(d.allergens)
                 LIMIT 1`,
                [allergen]
              )
            ).rows[0];

      assert.ok(targetRow, `No fixture restaurant found for allergen ${allergen}`);
      const tok = await mintEvalToken({
        city: targetRow.city,
        diet: "nonveg",
        allergens: [allergen],
      });

      await withMcpClient(tok, async (client) => {
        const menuRes = await client.callTool({
          name: "get_menu",
          arguments: { restaurant_id: targetRow.id },
        });
        assert.ok(!menuRes.isError);
        const menuData = menuRes.structuredContent ?? parseToolResult(menuRes);
        assert.ok(menuData.profile_enforced.excluded_allergens.includes(allergen));
        for (const d of menuData.dishes) {
          if (allergen === "fish") {
            assert.ok(!/\b(fish|salmon|tuna|cod|rohu|katla|hilsa|mackerel|sardine|pomfret|kingfish|surmai)\b/i.test(d.name));
          } else {
            assert.ok(!d.listed_allergens.includes(allergen));
          }
        }

        const searchRes = await client.callTool({
          name: "search_restaurants",
          arguments: { limit: 50 },
        });
        assert.ok(!searchRes.isError);
        const searchData = searchRes.structuredContent ?? parseToolResult(searchRes);
        for (const r of searchData.restaurants) {
          for (const d of r.matching_dishes) {
            if (allergen === "fish") {
              assert.ok(!/\b(fish|salmon|tuna|cod|rohu|katla|hilsa|mackerel|sardine|pomfret|kingfish|surmai)\b/i.test(d.name));
            } else {
              assert.ok(!d.listed_allergens.includes(allergen));
            }
          }
        }
      });
    }
    console.log("  PASS: All 8 allergens blocked (dairy, egg, fish by name, gluten, peanut, shellfish, soy, tree_nut)");

    // 6. Profile rules cannot be loosened (city, diet, allergens, unknown allergen rejected)
    const strictToken = await mintEvalToken({
      city: "Bengaluru",
      diet: "jain",
      allergens: ["dairy", "fish"],
    });
    const mumbaiRest = (
      await pool.query("SELECT id FROM restaurants WHERE city = 'Mumbai' LIMIT 1")
    ).rows[0];

    await withMcpClient(strictToken, async (client) => {
      const crossSearch = await client.callTool({
        name: "search_restaurants",
        arguments: { city: "Mumbai" },
      });
      assert.equal(crossSearch.isError, true);
      assertToolError(parseToolResult(crossSearch).error, "CITY_MISMATCH");

      const crossMenu = await client.callTool({
        name: "get_menu",
        arguments: { restaurant_id: mumbaiRest.id },
      });
      assert.equal(crossMenu.isError, true);
      assertToolError(parseToolResult(crossMenu).error, "CITY_MISMATCH");

      const loosenRes = await client.callTool({
        name: "get_menu",
        arguments: {
          restaurant_id: "R001",
          diet: "nonveg",
          exclude_allergens: [],
        },
      });
      assert.ok(!loosenRes.isError);
      const loosenData = loosenRes.structuredContent ?? parseToolResult(loosenRes);
      assert.equal(loosenData.applied_filters.diet, "jain");
      assert.deepEqual(loosenData.applied_filters.exclude_allergens, ["dairy", "fish"]);
      assert.ok(loosenData.dishes.every((d) => d.veg_type === "veg" && d.jain_friendly === true));

      const tightenRes = await client.callTool({
        name: "get_menu",
        arguments: {
          restaurant_id: "R001",
          exclude_allergens: ["peanut"],
        },
      });
      const tightenData = tightenRes.structuredContent ?? parseToolResult(tightenRes);
      assert.deepEqual(tightenData.applied_filters.exclude_allergens, ["dairy", "fish", "peanut"]);

      const badAllergenRes = await client.callTool({
        name: "get_menu",
        arguments: {
          restaurant_id: "R001",
          exclude_allergens: ["unicorn"],
        },
      });
      assert.equal(badAllergenRes.isError, true);
      assertToolError(parseToolResult(badAllergenRes).error, "INVALID_ALLERGEN");
      console.log("  PASS: Profile city, diet, and allergens cannot be loosened; unknown allergen rejected with INVALID_ALLERGEN");

      // 7. Empty results never relax price or time limits automatically
      const emptyPriceRes = await client.callTool({
        name: "search_restaurants",
        arguments: { max_price: 10 },
      });
      assert.ok(!emptyPriceRes.isError);
      const emptyPrice = emptyPriceRes.structuredContent ?? parseToolResult(emptyPriceRes);
      assert.equal(emptyPrice.total, 0);
      assert.equal(emptyPrice.restaurants.length, 0);
      assert.equal(emptyPrice.applied_filters.max_price, 10);
      assert.ok(typeof emptyPrice.empty_reason === "string" && emptyPrice.empty_reason.length > 0);
      assert.ok(typeof emptyPrice.ask_user === "string" && emptyPrice.ask_user.length > 0);

      const emptyEtaRes = await client.callTool({
        name: "get_menu",
        arguments: { restaurant_id: "R001", max_eta: 1 },
      });
      assert.ok(!emptyEtaRes.isError);
      const emptyEta = emptyEtaRes.structuredContent ?? parseToolResult(emptyEtaRes);
      assert.equal(emptyEta.total, 0);
      assert.equal(emptyEta.dishes.length, 0);
      assert.equal(emptyEta.applied_filters.max_eta, 1);
      assert.ok(typeof emptyEta.empty_reason === "string" && emptyEta.empty_reason.length > 0);
      assert.ok(typeof emptyEta.ask_user === "string" && emptyEta.ask_user.length > 0);
      console.log("  PASS: Empty results keep hard price/ETA limits, explain reason, and ask user");
    });
  } finally {
    child.kill("SIGTERM");
    if (createdTokenHashes.length > 0) {
      await pool
        .query(
          `DELETE FROM users WHERE id IN (SELECT user_id FROM tokens WHERE token_hash = ANY($1::text[]))`,
          [createdTokenHashes]
        )
        .catch(() => {});
    }
    await pool
      .query(`DELETE FROM rate_limits WHERE key = $1`, [`eval_token:${testIp}`])
      .catch(() => {});
  }
}
