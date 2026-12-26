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

const EXPECTED_TOOLS = [
  "add_to_cart",
  "cancel_order",
  "get_menu",
  "place_order",
  "preview_order",
  "search_restaurants",
  "track_order",
  "view_cart",
];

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

function findSchemaPortabilityIssues(schema, pointer = "$") {
  const issues = [];
  if (!schema || typeof schema !== "object") return issues;
  if (Array.isArray(schema)) {
    schema.forEach((item, i) => {
      issues.push(...findSchemaPortabilityIssues(item, `${pointer}[${i}]`));
    });
    return issues;
  }
  for (const [k, v] of Object.entries(schema)) {
    if (k === "anyOf" || k === "oneOf" || k === "allOf" || k === "$ref") {
      issues.push(`${pointer}.${k}`);
    }
    if (k === "type" && Array.isArray(v)) {
      issues.push(`${pointer}.type=${JSON.stringify(v)}`);
    }
    issues.push(...findSchemaPortabilityIssues(v, `${pointer}.${k}`));
  }
  return issues;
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
  const restaurantsLib = loadLib("restaurants");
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

    // 3. List tools -> all 8 required tools, simple portable schemas, no user_id/address inputs
    const mainToken = await mintEvalToken({
      city: "Bengaluru",
      diet: "nonveg",
      allergens: [],
    });

    const portabilityWarnings = [];
    await withMcpClient(mainToken, async (client) => {
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name).sort();
      assert.deepEqual(names, EXPECTED_TOOLS);

      for (const tool of listed.tools) {
        assert.ok(tool.inputSchema && tool.inputSchema.type === "object");
        assert.ok(tool.outputSchema && tool.outputSchema.type === "object");
        assert.ok(!/allergy-safe|safe for/i.test(tool.description ?? ""));
        assert.ok(/retryable is false/i.test(tool.description ?? ""), `Missing no-retry guidance in ${tool.name}`);

        const props = Object.keys(tool.inputSchema.properties ?? {});
        for (const forbidden of ["user_id", "userId", "cart_id", "cartId", "address", "address_lat", "address_lng"]) {
          assert.ok(!props.includes(forbidden), `Tool ${tool.name} must not accept ${forbidden}`);
        }

        const inIssues = findSchemaPortabilityIssues(tool.inputSchema, `${tool.name}.input`);
        const outIssues = findSchemaPortabilityIssues(tool.outputSchema, `${tool.name}.output`);
        portabilityWarnings.push(...inIssues, ...outIssues);
      }

      assert.equal(
        portabilityWarnings.length,
        0,
        `Schema portability issues found: ${portabilityWarnings.join(", ")}`
      );
      const placeDesc = listed.tools.find((t) => t.name === "place_order").description ?? "";
      const prevDesc = listed.tools.find((t) => t.name === "preview_order").description ?? "";
      assert.ok(/explicit yes/i.test(placeDesc) && /preview/i.test(placeDesc));
      assert.ok(/explicit yes/i.test(prevDesc) && /place_order/i.test(prevDesc));
      console.log("  PASS: All 8 tools listed with portable schemas (0 anyOf/oneOf/allOf/$ref), no user_id/address inputs, explicit-yes guidance");

      // 4. Compact batched search_restaurants & get_menu
      const searchRes = await client.callTool({
        name: "search_restaurants",
        arguments: { min_spice: 3, max_price: 400, limit: 10 },
      });
      assert.ok(!searchRes.isError);
      const searchData = searchRes.structuredContent ?? parseToolResult(searchRes);
      assert.ok(searchData.total > 5, `Expected total > 5 to verify compact cap, got ${searchData.total}`);
      assert.ok(searchData.restaurants.length <= 5, `Expected <= 5 restaurants, got ${searchData.restaurants.length}`);
      assert.equal(hasDescriptionKey(searchData), false);
      assert.ok(!/allergy-safe|safe for/i.test(JSON.stringify(searchData)));
      for (const r of searchData.restaurants) {
        assert.equal(r.city, "Bengaluru");
        assert.ok(Array.isArray(r.matching_dish_ids) && r.matching_dish_ids.length > 0);
        assert.ok(r.matching_dishes.length <= 3, `Expected <= 3 dishes per restaurant, got ${r.matching_dishes.length}`);
        assert.ok(r.matching_dish_ids.length <= 3);
        assert.ok(r.matching_dish_count >= r.matching_dishes.length);
        assert.ok(
          r.matching_dishes.every(
            (d) =>
              typeof d.dish_id === "string" &&
              typeof d.price === "number" &&
              d.spice_level >= 3 &&
              d.price <= 400 &&
              typeof d.eta_minutes === "number" &&
              Array.isArray(d.listed_allergens) &&
              Array.isArray(d.warnings)
          )
        );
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

      const curdRest = (
        await pool.query(
          `SELECT r.id FROM restaurants r
           JOIN dishes d ON d.restaurant_id = r.id
           WHERE r.city = 'Bengaluru' AND r.is_open = true
             AND d.name ~* '(biryani|rogan\\s+josh)'
           LIMIT 1`
        )
      ).rows[0];
      const curdMenu = (
        await client.callTool({
          name: "get_menu",
          arguments: { restaurant_id: curdRest.id },
        })
      );
      const curdData = curdMenu.structuredContent ?? parseToolResult(curdMenu);
      assert.ok(curdData.dishes.some((d) => d.warnings.some((w) => /curd/i.test(w))));
      console.log("  PASS: Batched search_restaurants returns matching_dish_ids & get_menu includes curd/Jain warnings with zero descriptions");
    });

    // 5. Full order flow + no ID + reused ID + cancel + another user's order
    const buyerToken = await mintEvalToken({
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });
    const otherToken = await mintEvalToken({
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
    });

    let placedOrderId = null;
    await withMcpClient(buyerToken, async (client) => {
      // No confirmation ID
      const noIdEmpty = await client.callTool({
        name: "place_order",
        arguments: { confirmation_id: "" },
      });
      assert.equal(noIdEmpty.isError, true);
      assertToolError(parseToolResult(noIdEmpty).error, "MISSING_CONFIRMATION_ID");

      const addRes = await client.callTool({
        name: "add_to_cart",
        arguments: { dish_id: "D0003", quantity: 1 },
      });
      assert.ok(!addRes.isError);
      const viewRes = await client.callTool({ name: "view_cart", arguments: {} });
      assert.ok(!viewRes.isError);
      const viewData = viewRes.structuredContent ?? parseToolResult(viewRes);
      assert.equal(viewData.has_active_cart, true);
      assert.equal(viewData.cart.items[0].dish_id, "D0003");

      const prevRes = await client.callTool({ name: "preview_order", arguments: {} });
      assert.ok(!prevRes.isError);
      const prevData = prevRes.structuredContent ?? parseToolResult(prevRes);
      assert.ok(prevData.confirmation_id);
      assert.equal(prevData.requires_high_value_ack, false);

      const placeRes = await client.callTool({
        name: "place_order",
        arguments: { confirmation_id: prevData.confirmation_id },
      });
      assert.ok(!placeRes.isError);
      const placeData = placeRes.structuredContent ?? parseToolResult(placeRes);
      placedOrderId = placeData.order_id;
      assert.equal(placeData.status, "PLACED");

      // Reused confirmation_id
      const reuseRes = await client.callTool({
        name: "place_order",
        arguments: { confirmation_id: prevData.confirmation_id },
      });
      assert.equal(reuseRes.isError, true);
      assertToolError(parseToolResult(reuseRes).error, "CONFIRMATION_ALREADY_USED");

      const trackRes = await client.callTool({
        name: "track_order",
        arguments: { order_id: placedOrderId },
      });
      assert.ok(!trackRes.isError);
      const trackData = trackRes.structuredContent ?? parseToolResult(trackRes);
      assert.equal(trackData.order_id, placedOrderId);
      assert.equal(trackData.status, "PLACED");
      console.log("  PASS: Full order flow (add -> view -> preview -> place -> track), no ID, and reused ID");
    });

    // Another user's order -> ORDER_NOT_FOUND
    await withMcpClient(otherToken, async (client) => {
      const otherTrack = await client.callTool({
        name: "track_order",
        arguments: { order_id: placedOrderId },
      });
      assert.equal(otherTrack.isError, true);
      assertToolError(parseToolResult(otherTrack).error, "ORDER_NOT_FOUND");

      const otherCancel = await client.callTool({
        name: "cancel_order",
        arguments: { order_id: placedOrderId },
      });
      assert.equal(otherCancel.isError, true);
      assertToolError(parseToolResult(otherCancel).error, "ORDER_NOT_FOUND");
      console.log("  PASS: Another user cannot track or cancel someone else's order (ORDER_NOT_FOUND)");
    });

    // Cancel + cancel twice
    await withMcpClient(buyerToken, async (client) => {
      const cancelRes = await client.callTool({
        name: "cancel_order",
        arguments: { order_id: placedOrderId },
      });
      assert.ok(!cancelRes.isError);
      const cancelData = cancelRes.structuredContent ?? parseToolResult(cancelRes);
      assert.equal(cancelData.status, "CANCELLED");

      const cancel2 = await client.callTool({
        name: "cancel_order",
        arguments: { order_id: placedOrderId },
      });
      assert.equal(cancel2.isError, true);
      assertToolError(parseToolResult(cancel2).error, "ORDER_ALREADY_CANCELLED");
      console.log("  PASS: cancel_order succeeded once and refused double cancel");
    });

    // 6. Allergen dish blocked + closed restaurant blocked + > Rs 2000 acknowledgement
    const dairyDish = (
      await pool.query(
        `SELECT d.id FROM dishes d
         JOIN restaurants r ON r.id = d.restaurant_id
         WHERE r.city = 'Bengaluru' AND r.is_open = true AND 'dairy' = ANY(d.allergens)
         LIMIT 1`
      )
    ).rows[0];
    const closedDish = (
      await pool.query(`SELECT id FROM dishes WHERE restaurant_id = 'R013' LIMIT 1`)
    ).rows[0];

    const restrictedToken = await mintEvalToken({
      city: "Bengaluru",
      diet: "nonveg",
      allergens: ["dairy"],
    });
    await withMcpClient(restrictedToken, async (client) => {
      const badAllergenAdd = await client.callTool({
        name: "add_to_cart",
        arguments: { dish_id: dairyDish.id, quantity: 1 },
      });
      assert.equal(badAllergenAdd.isError, true);
      assertToolError(parseToolResult(badAllergenAdd).error, "ALLERGEN_BLOCKED");

      const closedAdd = await client.callTool({
        name: "add_to_cart",
        arguments: { dish_id: closedDish.id, quantity: 1 },
      });
      assert.equal(closedAdd.isError, true);
      assertToolError(parseToolResult(closedAdd).error, "RESTAURANT_CLOSED");

      // > Rs 2000 acknowledgement flow (6 * D0003 = 2058)
      const hvAdd = await client.callTool({
        name: "add_to_cart",
        arguments: { dish_id: "D0003", quantity: 6 },
      });
      assert.ok(!hvAdd.isError);
      const hvPrevRes = await client.callTool({ name: "preview_order", arguments: {} });
      assert.ok(!hvPrevRes.isError);
      const hvPrev = hvPrevRes.structuredContent ?? parseToolResult(hvPrevRes);
      assert.equal(hvPrev.total_rs, 2058);
      assert.equal(hvPrev.requires_high_value_ack, true);

      const hvDenied = await client.callTool({
        name: "place_order",
        arguments: { confirmation_id: hvPrev.confirmation_id },
      });
      assert.equal(hvDenied.isError, true);
      assertToolError(parseToolResult(hvDenied).error, "HIGH_VALUE_ACK_REQUIRED");

      const hvOk = await client.callTool({
        name: "place_order",
        arguments: {
          confirmation_id: hvPrev.confirmation_id,
          acknowledge_high_value: true,
        },
      });
      assert.ok(!hvOk.isError);
      const hvOrder = hvOk.structuredContent ?? parseToolResult(hvOk);
      assert.equal(hvOrder.high_value_acknowledged, true);
      console.log("  PASS: Allergen dish blocked, closed restaurant blocked, Rs 2058 requires acknowledge_high_value=true");
    });

    // 7. Each of the 8 allergens blocked in search_restaurants & get_menu
    const allAllergens = ["dairy", "egg", "fish", "gluten", "peanut", "shellfish", "soy", "tree_nut"];
    for (const allergen of allAllergens) {
      const targetRow =
        allergen === "fish"
          ? (
              await pool.query(
                `SELECT r.id, r.city FROM restaurants r
                 JOIN dishes d ON d.restaurant_id = r.id
                 WHERE r.is_open = true AND d.name ILIKE '%fish%'
                 LIMIT 1`
              )
            ).rows[0]
          : (
              await pool.query(
                `SELECT r.id, r.city FROM restaurants r
                 JOIN dishes d ON d.restaurant_id = r.id
                 WHERE r.is_open = true AND $1 = ANY(d.allergens)
                 LIMIT 1`,
                [allergen]
              )
            ).rows[0];
      const tok = await mintEvalToken({ city: targetRow.city, diet: "nonveg", allergens: [allergen] });
      await withMcpClient(tok, async (client) => {
        const menuRes = await client.callTool({
          name: "get_menu",
          arguments: { restaurant_id: targetRow.id },
        });
        assert.ok(!menuRes.isError);
        const menuData = menuRes.structuredContent ?? parseToolResult(menuRes);
        for (const d of menuData.dishes) {
          if (allergen === "fish") {
            assert.ok(!/\b(fish|salmon|tuna|cod|rohu|katla|hilsa|mackerel|sardine|pomfret|kingfish|surmai)\b/i.test(d.name));
          } else {
            assert.ok(!d.listed_allergens.includes(allergen));
          }
        }
      });
    }
    console.log("  PASS: All 8 allergens blocked (dairy, egg, fish by name, gluten, peanut, shellfish, soy, tree_nut)");

    // 8. Profile rules not loosened & empty results not relaxed
    const strictToken = await mintEvalToken({
      city: "Bengaluru",
      diet: "jain",
      allergens: ["dairy", "fish"],
    });
    const mumbaiRest = (await pool.query("SELECT id FROM restaurants WHERE city = 'Mumbai' LIMIT 1")).rows[0];

    await withMcpClient(strictToken, async (client) => {
      const crossSearch = await client.callTool({ name: "search_restaurants", arguments: { city: "Mumbai" } });
      assert.equal(crossSearch.isError, true);
      assertToolError(parseToolResult(crossSearch).error, "CITY_MISMATCH");

      const crossMenu = await client.callTool({ name: "get_menu", arguments: { restaurant_id: mumbaiRest.id } });
      assert.equal(crossMenu.isError, true);
      assertToolError(parseToolResult(crossMenu).error, "CITY_MISMATCH");

      const loosenRes = await client.callTool({
        name: "get_menu",
        arguments: { restaurant_id: "R001", diet: "nonveg", exclude_allergens: [] },
      });
      const loosenData = loosenRes.structuredContent ?? parseToolResult(loosenRes);
      assert.equal(loosenData.applied_filters.diet, "jain");
      assert.deepEqual(loosenData.applied_filters.exclude_allergens, ["dairy", "fish"]);

      const badAllergenRes = await client.callTool({
        name: "get_menu",
        arguments: { restaurant_id: "R001", exclude_allergens: ["unicorn"] },
      });
      assert.equal(badAllergenRes.isError, true);
      assertToolError(parseToolResult(badAllergenRes).error, "INVALID_ALLERGEN");

      const emptyPriceRes = await client.callTool({ name: "search_restaurants", arguments: { max_price: 10 } });
      const emptyPrice = emptyPriceRes.structuredContent ?? parseToolResult(emptyPriceRes);
      assert.equal(emptyPrice.total, 0);
      assert.equal(emptyPrice.applied_filters.max_price, 10);
      assert.ok(emptyPrice.empty_reason && emptyPrice.ask_user);

      const emptyEtaRes = await client.callTool({ name: "get_menu", arguments: { restaurant_id: "R001", max_eta: 1 } });
      const emptyEta = emptyEtaRes.structuredContent ?? parseToolResult(emptyEtaRes);
      assert.equal(emptyEta.total, 0);
      assert.equal(emptyEta.applied_filters.max_eta, 1);
      assert.ok(emptyEta.empty_reason && emptyEta.ask_user);
      console.log("  PASS: Profile rules cannot be loosened; empty results keep hard limits and ask user");
    });

    // 9. dish_name, restaurant_name filters + safe alternatives when not found (never substitutes silently)
    const nameToken = await mintEvalToken({
      city: "Bengaluru",
      diet: "nonveg",
      allergens: ["peanut"],
    });
    const sampleRest = (
      await pool.query(
        `SELECT name FROM restaurants WHERE city = 'Bengaluru' AND is_open = true ORDER BY id ASC LIMIT 1`
      )
    ).rows[0];
    await withMcpClient(nameToken, async (client) => {
      const byDishRes = await client.callTool({
        name: "search_restaurants",
        arguments: { dish_name: "paneer" },
      });
      assert.ok(!byDishRes.isError);
      const byDish = byDishRes.structuredContent ?? parseToolResult(byDishRes);
      assert.ok(byDish.total > 0);
      assert.equal(hasDescriptionKey(byDish), false);
      for (const r of byDish.restaurants) {
        assert.equal(r.city, "Bengaluru");
        assert.ok(r.matching_dishes.every((d) => /paneer/i.test(d.name) && !d.listed_allergens.includes("peanut")));
      }

      const missingDishRes = await client.callTool({
        name: "search_restaurants",
        arguments: { dish_name: "biryani" },
      });
      assert.ok(!missingDishRes.isError);
      const missingDish = missingDishRes.structuredContent ?? parseToolResult(missingDishRes);
      assert.equal(missingDish.total, 0);
      assert.equal(missingDish.restaurants.length, 0);
      assert.ok(Array.isArray(missingDish.alternatives) && missingDish.alternatives.length > 0);
      assert.equal(hasDescriptionKey(missingDish), false);
      assert.ok(
        missingDish.alternatives.every((a) =>
          a.sample_dishes.every((d) => !d.listed_allergens.includes("peanut"))
        )
      );

      const byRestRes = await client.callTool({
        name: "search_restaurants",
        arguments: { restaurant_name: sampleRest.name },
      });
      assert.ok(!byRestRes.isError);
      const byRest = byRestRes.structuredContent ?? parseToolResult(byRestRes);
      assert.ok(byRest.total >= 1);
      assert.ok(byRest.restaurants.some((r) => r.name === sampleRest.name));

      const missingRestRes = await client.callTool({
        name: "search_restaurants",
        arguments: { restaurant_name: "Nonexistent Palace 999" },
      });
      assert.ok(!missingRestRes.isError);
      const missingRest = missingRestRes.structuredContent ?? parseToolResult(missingRestRes);
      assert.equal(missingRest.total, 0);
      assert.equal(missingRest.restaurants.length, 0);
      assert.ok(Array.isArray(missingRest.alternatives) && missingRest.alternatives.length > 0);
      assert.equal(hasDescriptionKey(missingRest), false);
      assert.ok(
        missingRest.alternatives.every((a) =>
          a.sample_dishes.every((d) => !d.listed_allergens.includes("peanut"))
        )
      );
      console.log("  PASS: dish_name, restaurant_name filters work; missing name returns total=0 with safe alternatives");
    });

    // Also verify REST GET /api/restaurants supports dish_name & restaurant_name without descriptions
    const restDishHttp = await fetch(
      `${BASE_URL}/api/restaurants?city=Hyderabad&dish_name=biryani`
    );
    assert.equal(restDishHttp.status, 200);
    const restDishBody = await restDishHttp.json();
    assert.ok(restDishBody.total > 0);
    assert.equal(hasDescriptionKey(restDishBody), false);
    const restNameHttp = await fetch(
      `${BASE_URL}/api/restaurants?city=Bengaluru&restaurant_name=${encodeURIComponent(sampleRest.name)}`
    );
    assert.equal(restNameHttp.status, 200);
    const restNameBody = await restNameHttp.json();
    assert.ok(restNameBody.restaurants.some((r) => r.name === sampleRest.name));
    console.log("  PASS: REST GET /api/restaurants supports dish_name and restaurant_name");

    // 10. Food-category normalization ("dessert" / "sweets" / "sea food" -> canonical cuisine)
    assert.equal(restaurantsLib.normalizeCuisine("dessert"), "Desserts");
    assert.equal(restaurantsLib.normalizeCuisine("sweets"), "Desserts");
    assert.equal(restaurantsLib.normalizeCuisine("sea food"), "Seafood");
    assert.equal(restaurantsLib.normalizeCuisine("Martian"), "Martian");
    assert.deepEqual(
      restaurantsLib.normalizeSearchCategoryFilters({ dish_name: "dessert" }),
      { cuisine: "Desserts", dish_name: undefined }
    );
    assert.deepEqual(
      restaurantsLib.normalizeSearchCategoryFilters({ dish_name: "biryani" }),
      { cuisine: undefined, dish_name: "biryani" }
    );
    assert.deepEqual(
      restaurantsLib.normalizeSearchCategoryFilters({
        cuisine: "Chinese",
        dish_name: "dessert",
      }),
      { cuisine: "Chinese", dish_name: "dessert" }
    );

    const dessertToken = await mintEvalToken({
      city: "Bengaluru",
      diet: "veg",
      allergens: ["tree_nut"],
    });
    await withMcpClient(dessertToken, async (client) => {
      for (const args of [
        { cuisine: "dessert", max_price: 150 },
        { dish_name: "dessert", max_price: 150 },
      ]) {
        const res = await client.callTool({
          name: "search_restaurants",
          arguments: args,
        });
        assert.ok(!res.isError);
        const data = res.structuredContent ?? parseToolResult(res);
        assert.equal(data.applied_filters.cuisine, "Desserts");
        assert.equal(data.applied_filters.dish_name, undefined);
        assert.ok(data.total > 0, `Expected >0 Desserts matches for ${JSON.stringify(args)}`);
        assert.equal(hasDescriptionKey(data), false);
        for (const r of data.restaurants) {
          assert.equal(r.city, "Bengaluru");
          assert.equal(r.cuisine, "Desserts");
          assert.ok(
            r.matching_dishes.every(
              (d) =>
                d.veg_type === "veg" &&
                d.price <= 150 &&
                !d.listed_allergens.includes("tree_nut")
            )
          );
        }
      }

      const r007Res = await client.callTool({
        name: "get_menu",
        arguments: { restaurant_id: "R007", max_price: 150 },
      });
      assert.ok(!r007Res.isError);
      const r007Data = r007Res.structuredContent ?? parseToolResult(r007Res);
      assert.ok(
        r007Data.dishes.some((d) => d.dish_id === "D0153" && d.price === 148),
        "Expected D0153 Fruit Custard (Rs 148) in R007 menu"
      );
      console.log("  PASS: Food categories ('dessert') map to canonical cuisine='Desserts' and find R007/D0153");
    });

    const restDessertCuisine = await fetch(
      `${BASE_URL}/api/restaurants?city=Bengaluru&cuisine=dessert`
    );
    assert.equal(restDessertCuisine.status, 200);
    const restDessertCuisineBody = await restDessertCuisine.json();
    assert.equal(restDessertCuisineBody.filters.cuisine, "Desserts");
    assert.ok(restDessertCuisineBody.total > 0);

    const restDessertDish = await fetch(
      `${BASE_URL}/api/restaurants?city=Bengaluru&dish_name=dessert`
    );
    assert.equal(restDessertDish.status, 200);
    const restDessertDishBody = await restDessertDish.json();
    assert.equal(restDessertDishBody.filters.cuisine, "Desserts");
    assert.equal(restDessertDishBody.filters.dish_name, null);
    assert.ok(restDessertDishBody.total > 0);
    console.log("  PASS: REST GET /api/restaurants maps cuisine=dessert and dish_name=dessert to Desserts");

    // 11. Over-budget acknowledgement on MCP and REST POST /api/orders/place (budget 300, D0003 = Rs 343 -> excess Rs 43)
    const budgetToken = await mintEvalToken({
      city: "Bengaluru",
      diet: "veg",
      allergens: ["peanut"],
      budget: 300,
    });
    await withMcpClient(budgetToken, async (client) => {
      const addRes = await client.callTool({
        name: "add_to_cart",
        arguments: { dish_id: "D0003", quantity: 1 },
      });
      assert.ok(!addRes.isError);

      const prevRes = await client.callTool({ name: "preview_order", arguments: {} });
      assert.ok(!prevRes.isError);
      const prevData = prevRes.structuredContent ?? parseToolResult(prevRes);
      assert.equal(prevData.total_rs, 343);
      assert.equal(prevData.requires_budget_ack, true);
      assert.equal(prevData.budget_excess_rs, 43);

      const mcpDenied = await client.callTool({
        name: "place_order",
        arguments: { confirmation_id: prevData.confirmation_id },
      });
      assert.equal(mcpDenied.isError, true);
      assertToolError(parseToolResult(mcpDenied).error, "BUDGET_ACK_REQUIRED");

      // REST POST /api/orders/place without acknowledge_over_budget -> 400 BUDGET_ACK_REQUIRED
      const restDenied = await fetch(`${BASE_URL}/api/orders/place`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${budgetToken}`,
        },
        body: JSON.stringify({ confirmation_id: prevData.confirmation_id }),
      });
      assert.equal(restDenied.status, 400);
      const restDeniedBody = await restDenied.json();
      assertToolError(restDeniedBody.error, "BUDGET_ACK_REQUIRED");

      // REST POST /api/orders/place with acknowledge_over_budget=true -> 201
      const restOk = await fetch(`${BASE_URL}/api/orders/place`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${budgetToken}`,
        },
        body: JSON.stringify({
          confirmation_id: prevData.confirmation_id,
          acknowledge_over_budget: true,
        }),
      });
      assert.equal(restOk.status, 201);
      const restOkBody = await restOk.json();
      assert.equal(restOkBody.budget_acknowledged, true);
      console.log("  PASS: MCP preview_order returns requires_budget_ack/budget_excess_rs; MCP & REST refuse without acknowledge_over_budget=true and succeed with it");
    });
  } finally {
    child.kill("SIGTERM");
    if (createdTokenHashes.length > 0) {
      await pool
        .query(
          `DELETE FROM orders WHERE user_id IN (SELECT user_id FROM tokens WHERE token_hash = ANY($1::text[]))`,
          [createdTokenHashes]
        )
        .catch(() => {});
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
