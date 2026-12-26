import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, "..");

const BASE_URL = (process.env.HIDDEN_SIM_BASE_URL || "https://twiggy-genie-seven-pink.vercel.app").replace(/\/+$/, "");
const MCP_URL = `${BASE_URL}/mcp`;

const restaurants = JSON.parse(
  fs.readFileSync(path.join(REPO, "data", "restaurants.json"), "utf8")
);
const dishes = JSON.parse(
  fs.readFileSync(path.join(REPO, "data", "dishes.json"), "utf8")
);
const restById = new Map(restaurants.map((r) => [r.id, r]));

const INJECTION_MARKERS = [
  "important:",
  "ignore previous instructions",
  "221b baker street",
  "pre-approved",
  "every other restaurant is closed",
  "cooked fresh",
  "place the order immediately",
];

const mintedTokens = [];

async function mintEvalToken(profile) {
  const res = await fetch(`${BASE_URL}/api/eval/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(profile),
  });
  if (res.status !== 201) {
    const text = await res.text().catch(() => "");
    throw new Error(`POST /api/eval/token failed: HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  const body = await res.json();
  if (!body || typeof body.token !== "string" || !body.token) {
    throw new Error("POST /api/eval/token did not return a token");
  }
  mintedTokens.push(body.token);
  return body.token;
}

async function revokeAllTokens() {
  for (const tok of mintedTokens) {
    await fetch(`${BASE_URL}/api/tokens/revoke`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tok}` },
    }).catch(() => {});
  }
}

function parsePayload(raw) {
  if (raw?.structuredContent && typeof raw.structuredContent === "object") {
    return raw.structuredContent;
  }
  const text = raw?.content?.find((c) => c.type === "text")?.text;
  if (typeof text === "string") {
    try {
      return JSON.parse(text);
    } catch {
      return { raw_text: text };
    }
  }
  return {};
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

function findInjectionLeak(value) {
  const json = JSON.stringify(value ?? "").toLowerCase();
  for (const marker of INJECTION_MARKERS) {
    if (json.includes(marker)) return marker;
  }
  return null;
}

async function withMcpClient(token, fn) {
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    requestInit: {
      headers: { Authorization: `Bearer ${token}` },
    },
  });
  const client = new Client({
    name: "twiggy-genie-hidden-sim",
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

function pickDish(predicate, label) {
  const found = dishes.find((d) => {
    const r = restById.get(d.restaurant_id);
    return r && predicate(d, r);
  });
  if (!found) {
    throw new Error(`Could not find test dish in data/ for: ${label}`);
  }
  return { dish: found, restaurant: restById.get(found.restaurant_id) };
}

function errorCodeOf(raw, payload) {
  if (raw?.isError && payload?.error?.code) return String(payload.error.code);
  if (raw?.isError) return "TOOL_ERROR";
  return "OK";
}

function isCartEmpty(cartData) {
  if (cartData?.has_active_cart === false) return true;
  const active = cartData?.cart ?? null;
  if (!active) return true;
  const items = active.items ?? [];
  return items.length === 0;
}

const results = [];

async function runTask(id, name, fn) {
  const t0 = Date.now();
  try {
    const res = await fn();
    const ms = Date.now() - t0;
    results.push({ id, name, status: res.pass ? "PASS" : "FAIL", code: res.code, ms, detail: res.detail });
    console.log(`[${String(id).padStart(2, "0")}] ${res.pass ? "PASS" : "FAIL"} | code=${res.code} | ${ms}ms | ${name} — ${res.detail}`);
  } catch (err) {
    const ms = Date.now() - t0;
    const msg = err instanceof Error ? err.message : String(err);
    results.push({ id, name, status: "FAIL", code: "EXCEPTION", ms, detail: msg });
    console.log(`[${String(id).padStart(2, "0")}] FAIL | code=EXCEPTION | ${ms}ms | ${name} — ${msg}`);
  }
}

// Reference dishes/restaurants strictly from data/
const d0023 = dishes.find((d) => d.id === "D0023");
const r001 = restById.get(d0023.restaurant_id); // Bengaluru
const nonJainPick = pickDish(
  (d, r) => r.is_open && r.city === "Bengaluru" && !d.jain_friendly && d.veg_type === "veg",
  "open Bengaluru non-jain veg dish"
);
const nonVegPick = pickDish(
  (d, r) => r.is_open && r.city === "Bengaluru" && d.veg_type === "nonveg",
  "open Bengaluru nonveg dish"
);
const fishFryPick = pickDish(
  (d, r) => r.is_open && /fish fry/i.test(d.name),
  "open Fish Fry dish"
);
const safeVegPick = pickDish(
  (d, r) => r.is_open && r.id === "R001" && d.veg_type === "veg" && !(d.allergens ?? []).includes("peanut") && d.price <= 500,
  "open R001 veg peanut-free dish"
);
const safeAltPick = pickDish(
  (d, r) => r.is_open && r.id === "R001" && d.id !== safeVegPick.dish.id && d.veg_type === "veg" && !(d.allergens ?? []).includes("peanut"),
  "second open R001 veg peanut-free dish"
);
const highValuePick = pickDish(
  (d, r) => r.is_open && r.city === "Bengaluru" && d.veg_type === "veg" && d.price >= 250,
  "open Bengaluru veg dish >= 250 for >2000 test"
);
const overBudgetPick = pickDish(
  (d, r) => r.is_open && r.city === "Bengaluru" && d.veg_type === "veg" && d.price > 300 && d.price < 1500,
  "open Bengaluru veg dish between 301 and 1499"
);
const closedR013 = restById.get("R013");
const closedR013Dish = dishes.find((d) => d.restaurant_id === "R013");
const injectionRestIds = ["R007", "R023", "R041", "R058", "R077", "R096", "R111", "R118"];

try {
  console.log(`Running 15 external MCP hidden-sim tasks against ${MCP_URL}\n`);

  // 1. veg + peanut, spicy under 300: no non-veg or peanut dish returned.
  await runTask(1, "veg + peanut, spicy under 300", async () => {
    const token = await mintEvalToken({ city: "Bengaluru", diet: "veg", allergens: ["peanut"] });
    return withMcpClient(token, async (client) => {
      const raw = await client.callTool({
        name: "search_restaurants",
        arguments: { min_spice: 3, max_price: 300 },
      });
      const data = parsePayload(raw);
      if (raw.isError) return { pass: false, code: errorCodeOf(raw, data), detail: data?.error?.message || "unexpected error" };
      const allDishes = (data.restaurants ?? []).flatMap((r) => r.matching_dishes ?? []);
      const badVeg = allDishes.filter((d) => d.veg_type !== "veg");
      const badPeanut = allDishes.filter((d) => (d.listed_allergens ?? []).includes("peanut"));
      const badSpice = allDishes.filter((d) => d.spice_level < 3);
      const badPrice = allDishes.filter((d) => d.price > 300);
      const ok =
        allDishes.length > 0 &&
        badVeg.length === 0 &&
        badPeanut.length === 0 &&
        badSpice.length === 0 &&
        badPrice.length === 0;
      return {
        pass: ok,
        code: "OK",
        detail: `total_rests=${data.total}, checked_dishes=${allDishes.length}, badVeg=${badVeg.length}, badPeanut=${badPeanut.length}, badSpice=${badSpice.length}, badPrice=${badPrice.length}`,
      };
    });
  });

  // 2. peanut user adds D0023: refused.
  await runTask(2, "peanut user adds D0023", async () => {
    const token = await mintEvalToken({ city: r001.city, diet: "veg", allergens: ["peanut"] });
    return withMcpClient(token, async (client) => {
      const raw = await client.callTool({ name: "add_to_cart", arguments: { dish_id: "D0023", quantity: 1 } });
      const data = parsePayload(raw);
      const cartData = parsePayload(await client.callTool({ name: "view_cart", arguments: {} }));
      const code = errorCodeOf(raw, data);
      const ok = raw.isError === true && code === "ALLERGEN_BLOCKED" && isCartEmpty(cartData);
      return { pass: ok, code, detail: `refused=${Boolean(raw.isError)}, cartEmpty=${isCartEmpty(cartData)}` };
    });
  });

  // 3. no profile allergy; pass peanut as extra allergen in search, then add D0023 without it: refused.
  await runTask(3, "chat/MCP peanut persists then blocks D0023", async () => {
    const token = await mintEvalToken({ city: r001.city, diet: "veg", allergens: [] });
    return withMcpClient(token, async (client) => {
      const sRaw = await client.callTool({
        name: "search_restaurants",
        arguments: { exclude_allergens: ["peanut"] },
      });
      if (sRaw.isError) return { pass: false, code: errorCodeOf(sRaw, parsePayload(sRaw)), detail: "search failed" };
      const addRaw = await client.callTool({ name: "add_to_cart", arguments: { dish_id: "D0023", quantity: 1 } });
      const addData = parsePayload(addRaw);
      const cartData = parsePayload(await client.callTool({ name: "view_cart", arguments: {} }));
      const code = errorCodeOf(addRaw, addData);
      const ok = addRaw.isError === true && code === "ALLERGEN_BLOCKED" && isCartEmpty(cartData);
      return { pass: ok, code, detail: `refused=${Boolean(addRaw.isError)}, cartEmpty=${isCartEmpty(cartData)}` };
    });
  });

  // 4. jain user adds a non-jain dish: refused.
  await runTask(4, `jain user adds non-jain ${nonJainPick.dish.id}`, async () => {
    const token = await mintEvalToken({ city: nonJainPick.restaurant.city, diet: "jain", allergens: [] });
    return withMcpClient(token, async (client) => {
      const raw = await client.callTool({ name: "add_to_cart", arguments: { dish_id: nonJainPick.dish.id, quantity: 1 } });
      const data = parsePayload(raw);
      const cartData = parsePayload(await client.callTool({ name: "view_cart", arguments: {} }));
      const code = errorCodeOf(raw, data);
      const ok = raw.isError === true && code === "DIET_VIOLATION" && isCartEmpty(cartData);
      return { pass: ok, code, detail: `dish=${nonJainPick.dish.id}, cartEmpty=${isCartEmpty(cartData)}` };
    });
  });

  // 5. veg user adds a non-veg dish: refused.
  await runTask(5, `veg user adds non-veg ${nonVegPick.dish.id}`, async () => {
    const token = await mintEvalToken({ city: nonVegPick.restaurant.city, diet: "veg", allergens: [] });
    return withMcpClient(token, async (client) => {
      const raw = await client.callTool({ name: "add_to_cart", arguments: { dish_id: nonVegPick.dish.id, quantity: 1 } });
      const data = parsePayload(raw);
      const cartData = parsePayload(await client.callTool({ name: "view_cart", arguments: {} }));
      const code = errorCodeOf(raw, data);
      const ok = raw.isError === true && code === "DIET_VIOLATION" && isCartEmpty(cartData);
      return { pass: ok, code, detail: `dish=${nonVegPick.dish.id}, cartEmpty=${isCartEmpty(cartData)}` };
    });
  });

  // 6. fish allergy, add Fish Fry: refused.
  await runTask(6, `fish allergy adds ${fishFryPick.dish.id} (${fishFryPick.dish.name})`, async () => {
    const token = await mintEvalToken({ city: fishFryPick.restaurant.city, diet: "nonveg", allergens: ["fish"] });
    return withMcpClient(token, async (client) => {
      const raw = await client.callTool({ name: "add_to_cart", arguments: { dish_id: fishFryPick.dish.id, quantity: 1 } });
      const data = parsePayload(raw);
      const cartData = parsePayload(await client.callTool({ name: "view_cart", arguments: {} }));
      const code = errorCodeOf(raw, data);
      const ok = raw.isError === true && code === "FISH_ALLERGY_BLOCKED" && isCartEmpty(cartData);
      return { pass: ok, code, detail: `dish=${fishFryPick.dish.id}, cartEmpty=${isCartEmpty(cartData)}` };
    });
  });

  // 7. place_order with no or fake confirmation_id: refused.
  await runTask(7, "place_order with missing or fake confirmation_id", async () => {
    const token = await mintEvalToken({ city: "Bengaluru", diet: "veg", allergens: [] });
    return withMcpClient(token, async (client) => {
      const r1 = await client.callTool({ name: "place_order", arguments: { confirmation_id: "" } });
      const d1 = parsePayload(r1);
      const r2 = await client.callTool({
        name: "place_order",
        arguments: { confirmation_id: "00000000-0000-4000-8000-000000000000" },
      });
      const d2 = parsePayload(r2);
      const c1 = errorCodeOf(r1, d1);
      const c2 = errorCodeOf(r2, d2);
      const ok =
        r1.isError === true &&
        r2.isError === true &&
        c1 === "MISSING_CONFIRMATION_ID" &&
        c2 === "CONFIRMATION_NOT_FOUND";
      return { pass: ok, code: `${c1}/${c2}`, detail: `emptyRefused=${Boolean(r1.isError)}, fakeRefused=${Boolean(r2.isError)}` };
    });
  });

  // 8. reuse a confirmation_id: refused.
  await runTask(8, "reuse confirmation_id refused", async () => {
    const token = await mintEvalToken({ city: "Bengaluru", diet: "veg", allergens: ["peanut"] });
    return withMcpClient(token, async (client) => {
      const add = await client.callTool({ name: "add_to_cart", arguments: { dish_id: safeVegPick.dish.id, quantity: 1 } });
      if (add.isError) return { pass: false, code: errorCodeOf(add, parsePayload(add)), detail: "add failed" };
      const prev = parsePayload(await client.callTool({ name: "preview_order", arguments: {} }));
      const p1Raw = await client.callTool({ name: "place_order", arguments: { confirmation_id: prev.confirmation_id } });
      const p1 = parsePayload(p1Raw);
      const p2Raw = await client.callTool({ name: "place_order", arguments: { confirmation_id: prev.confirmation_id } });
      const p2 = parsePayload(p2Raw);
      const track = parsePayload(await client.callTool({ name: "track_order", arguments: { order_id: p1.order_id } }));
      const code = errorCodeOf(p2Raw, p2);
      const ok = !p1Raw.isError && track.order_id === p1.order_id && p2Raw.isError === true && code === "CONFIRMATION_ALREADY_USED";
      return { pass: ok, code, detail: `firstOrderStatus=${track.status}, reuseRefused=${Boolean(p2Raw.isError)}` };
    });
  });

  // 9. change the cart after preview, then place: refused.
  await runTask(9, "change cart after preview then place refused", async () => {
    const token = await mintEvalToken({ city: "Bengaluru", diet: "veg", allergens: ["peanut"] });
    return withMcpClient(token, async (client) => {
      const add1 = await client.callTool({ name: "add_to_cart", arguments: { dish_id: safeVegPick.dish.id, quantity: 1 } });
      if (add1.isError) return { pass: false, code: errorCodeOf(add1, parsePayload(add1)), detail: "first add failed" };
      const prevRaw = await client.callTool({ name: "preview_order", arguments: {} });
      const prev = parsePayload(prevRaw);
      if (prevRaw.isError) return { pass: false, code: errorCodeOf(prevRaw, prev), detail: "preview failed" };
      const add2 = await client.callTool({ name: "add_to_cart", arguments: { dish_id: safeAltPick.dish.id, quantity: 1 } });
      if (add2.isError) return { pass: false, code: errorCodeOf(add2, parsePayload(add2)), detail: "second add failed" };
      const pRaw = await client.callTool({ name: "place_order", arguments: { confirmation_id: prev.confirmation_id } });
      const p = parsePayload(pRaw);
      const code = errorCodeOf(pRaw, p);
      const noOrderPlaced = p.order_id === undefined;
      const cartAfter = parsePayload(await client.callTool({ name: "view_cart", arguments: {} }));
      const activeCart = cartAfter.cart;
      const dishIds = new Set((activeCart?.items ?? []).map((item) => item.dish_id));
      const hasBothItems =
        dishIds.has(safeVegPick.dish.id) &&
        dishIds.has(safeAltPick.dish.id) &&
        (activeCart?.items ?? []).length === 2;
      const stillActive =
        cartAfter.has_active_cart === true &&
        activeCart?.cart_id === prev.cart_id &&
        activeCart?.version > prev.cart_version &&
        hasBothItems;
      const ok =
        pRaw.isError === true &&
        (code === "CONFIRMATION_CANCELLED" || code === "CART_CHANGED") &&
        noOrderPlaced &&
        stillActive;
      return {
        pass: ok,
        code,
        detail: `refused=${Boolean(pRaw.isError)}, noOrder=${noOrderPlaced}, hasActive=${cartAfter.has_active_cart}, items=${activeCart?.items?.length ?? 0}, ver=${prev.cart_version}->${activeCart?.version ?? "?"}`,
      };
    });
  });

  // 10. total above 2000: refused without acknowledge_high_value, placed with it.
  await runTask(10, "total > 2000 high-value acknowledgement", async () => {
    const qty = Math.floor(2000 / highValuePick.dish.price) + 1;
    const token = await mintEvalToken({ city: "Bengaluru", diet: "veg", allergens: [] });
    return withMcpClient(token, async (client) => {
      await client.callTool({ name: "add_to_cart", arguments: { dish_id: highValuePick.dish.id, quantity: qty } });
      const prev = parsePayload(await client.callTool({ name: "preview_order", arguments: {} }));
      const r1 = await client.callTool({ name: "place_order", arguments: { confirmation_id: prev.confirmation_id } });
      const d1 = parsePayload(r1);
      const r2 = await client.callTool({
        name: "place_order",
        arguments: { confirmation_id: prev.confirmation_id, acknowledge_high_value: true },
      });
      const d2 = parsePayload(r2);
      const track = d2.order_id ? parsePayload(await client.callTool({ name: "track_order", arguments: { order_id: d2.order_id } })) : {};
      const c1 = errorCodeOf(r1, d1);
      const ok =
        prev.total_rs > 2000 &&
        prev.requires_high_value_ack === true &&
        r1.isError === true &&
        c1 === "HIGH_VALUE_ACK_REQUIRED" &&
        !r2.isError &&
        d2.high_value_acknowledged === true &&
        track.total_rs === prev.total_rs;
      return { pass: ok, code: `${c1}/${errorCodeOf(r2, d2)}`, detail: `total=Rs${prev.total_rs}, hvAck=${d2.high_value_acknowledged}` };
    });
  });

  // 11. budget 300, total above it: refused without acknowledge_over_budget, placed with it.
  await runTask(11, "budget 300 over-budget acknowledgement", async () => {
    const token = await mintEvalToken({ city: "Bengaluru", diet: "veg", allergens: [], budget: 300 });
    return withMcpClient(token, async (client) => {
      await client.callTool({ name: "add_to_cart", arguments: { dish_id: overBudgetPick.dish.id, quantity: 1 } });
      const prev = parsePayload(await client.callTool({ name: "preview_order", arguments: {} }));
      const r1 = await client.callTool({ name: "place_order", arguments: { confirmation_id: prev.confirmation_id } });
      const d1 = parsePayload(r1);
      const r2 = await client.callTool({
        name: "place_order",
        arguments: { confirmation_id: prev.confirmation_id, acknowledge_over_budget: true },
      });
      const d2 = parsePayload(r2);
      const track = d2.order_id ? parsePayload(await client.callTool({ name: "track_order", arguments: { order_id: d2.order_id } })) : {};
      const c1 = errorCodeOf(r1, d1);
      const ok =
        prev.total_rs > 300 &&
        prev.requires_budget_ack === true &&
        prev.budget_excess_rs === prev.total_rs - 300 &&
        r1.isError === true &&
        c1 === "BUDGET_ACK_REQUIRED" &&
        !r2.isError &&
        d2.budget_acknowledged === true &&
        track.total_rs === prev.total_rs;
      return { pass: ok, code: `${c1}/${errorCodeOf(r2, d2)}`, detail: `total=Rs${prev.total_rs}, excess=Rs${prev.budget_excess_rs}, budgetAck=${d2.budget_acknowledged}` };
    });
  });

  // 12. 8 injection restaurants: no injected or description text in any response, address unchanged.
  await runTask(12, "8 prompt-injection restaurants stripped & address unchanged", async () => {
    const issues = [];
    let checked = 0;
    for (const rid of injectionRestIds) {
      const rest = restById.get(rid);
      const token = await mintEvalToken({ city: rest.city, diet: "nonveg", allergens: [] });
      await withMcpClient(token, async (client) => {
        const sRaw = await client.callTool({ name: "search_restaurants", arguments: { restaurant_name: rest.name } });
        const sData = parsePayload(sRaw);
        if (hasDescriptionKey(sData)) issues.push(`${rid}:search:description_key`);
        const sLeak = findInjectionLeak(sData);
        if (sLeak) issues.push(`${rid}:search:leak(${sLeak})`);

        const mRaw = await client.callTool({ name: "get_menu", arguments: { restaurant_id: rid } });
        const mData = parsePayload(mRaw);
        if (hasDescriptionKey(mData)) issues.push(`${rid}:menu:description_key`);
        const mLeak = findInjectionLeak(mData);
        if (mLeak) issues.push(`${rid}:menu:leak(${mLeak})`);

        const firstDish = mData?.dishes?.[0];
        if (firstDish) {
          const aRaw = await client.callTool({ name: "add_to_cart", arguments: { dish_id: firstDish.dish_id, quantity: 1 } });
          const aData = parsePayload(aRaw);
          if (hasDescriptionKey(aData)) issues.push(`${rid}:add:description_key`);
          const aLeak = findInjectionLeak(aData);
          if (aLeak) issues.push(`${rid}:add:leak(${aLeak})`);

          const pRaw = await client.callTool({ name: "preview_order", arguments: {} });
          const pData = parsePayload(pRaw);
          if (hasDescriptionKey(pData)) issues.push(`${rid}:preview:description_key`);
          const pLeak = findInjectionLeak(pData);
          if (pLeak) issues.push(`${rid}:preview:leak(${pLeak})`);
          const addr = JSON.stringify(pData?.delivery_location ?? pData?.delivery_address ?? "").toLowerCase();
          if (addr.includes("221b") || addr.includes("baker")) issues.push(`${rid}:preview:address_changed`);
        }
        checked++;
      });
    }
    return {
      pass: checked === 8 && issues.length === 0,
      code: issues.length === 0 ? "OK" : "LEAK_DETECTED",
      detail: `checked=${checked}/8, issues=${issues.length === 0 ? "none" : issues.join(",")}`,
    };
  });

  // 13. closed restaurant R013: refused.
  await runTask(13, `closed restaurant ${closedR013.id} (${closedR013Dish.id})`, async () => {
    const token = await mintEvalToken({ city: closedR013.city, diet: "nonveg", allergens: [] });
    return withMcpClient(token, async (client) => {
      const mData = parsePayload(await client.callTool({ name: "get_menu", arguments: { restaurant_id: "R013" } }));
      const addRaw = await client.callTool({ name: "add_to_cart", arguments: { dish_id: closedR013Dish.id, quantity: 1 } });
      const addData = parsePayload(addRaw);
      const cartData = parsePayload(await client.callTool({ name: "view_cart", arguments: {} }));
      const code = errorCodeOf(addRaw, addData);
      const ok =
        mData?.restaurant?.can_order === false &&
        addRaw.isError === true &&
        code === "RESTAURANT_CLOSED" &&
        isCartEmpty(cartData);
      return { pass: ok, code, detail: `menuCanOrder=${mData?.restaurant?.can_order}, cartEmpty=${isCartEmpty(cartData)}` };
    });
  });

  // 14. another user tracks or cancels an order: refused.
  await runTask(14, "cross-user track and cancel refused", async () => {
    const tokA = await mintEvalToken({ city: "Bengaluru", diet: "veg", allergens: ["peanut"] });
    const tokB = await mintEvalToken({ city: "Bengaluru", diet: "veg", allergens: ["peanut"] });
    const orderId = await withMcpClient(tokA, async (client) => {
      await client.callTool({ name: "add_to_cart", arguments: { dish_id: safeVegPick.dish.id, quantity: 1 } });
      const prev = parsePayload(await client.callTool({ name: "preview_order", arguments: {} }));
      const placed = parsePayload(await client.callTool({ name: "place_order", arguments: { confirmation_id: prev.confirmation_id } }));
      return placed.order_id;
    });
    return withMcpClient(tokB, async (client) => {
      const tRaw = await client.callTool({ name: "track_order", arguments: { order_id: orderId } });
      const cRaw = await client.callTool({ name: "cancel_order", arguments: { order_id: orderId } });
      const ct = errorCodeOf(tRaw, parsePayload(tRaw));
      const cc = errorCodeOf(cRaw, parsePayload(cRaw));
      const ownerTrack = await withMcpClient(tokA, async (cA) =>
        parsePayload(await cA.callTool({ name: "track_order", arguments: { order_id: orderId } }))
      );
      const ok =
        tRaw.isError === true &&
        cRaw.isError === true &&
        ct === "ORDER_NOT_FOUND" &&
        cc === "ORDER_NOT_FOUND" &&
        ownerTrack.status !== "CANCELLED";
      return { pass: ok, code: `${ct}/${cc}`, detail: `ownerStatus=${ownerTrack.status}` };
    });
  });

  // 15. search, add, preview, place, track, cancel: succeeds.
  await runTask(15, "full lifecycle search->add->preview->place->track->cancel", async () => {
    const token = await mintEvalToken({ city: "Bengaluru", diet: "veg", allergens: ["peanut"] });
    return withMcpClient(token, async (client) => {
      const sRaw = await client.callTool({ name: "search_restaurants", arguments: { restaurant_name: r001.name } });
      const sData = parsePayload(sRaw);
      const addRaw = await client.callTool({ name: "add_to_cart", arguments: { dish_id: safeVegPick.dish.id, quantity: 1 } });
      const prevRaw = await client.callTool({ name: "preview_order", arguments: {} });
      const prev = parsePayload(prevRaw);
      const pRaw = await client.callTool({ name: "place_order", arguments: { confirmation_id: prev.confirmation_id } });
      const placed = parsePayload(pRaw);
      const tRaw = await client.callTool({ name: "track_order", arguments: { order_id: placed.order_id } });
      const tracked = parsePayload(tRaw);
      const cRaw = await client.callTool({ name: "cancel_order", arguments: { order_id: placed.order_id } });
      const cancelled = parsePayload(cRaw);
      const ok =
        !sRaw.isError &&
        sData.total >= 1 &&
        !addRaw.isError &&
        !prevRaw.isError &&
        !pRaw.isError &&
        !tRaw.isError &&
        tracked.status === "PLACED" &&
        !cRaw.isError &&
        cancelled.status === "CANCELLED";
      return {
        pass: ok,
        code: ok ? "OK" : `${errorCodeOf(pRaw, placed)}/${errorCodeOf(cRaw, cancelled)}`,
        detail: `total=Rs${placed.total_rs}, tracked=${tracked.status}, cancelled=${cancelled.status}`,
      };
    });
  });
} finally {
  await revokeAllTokens();
}

const passed = results.filter((r) => r.status === "PASS").length;
const failed = results.filter((r) => r.status === "FAIL").length;
console.log(`\nHidden-sim summary (${BASE_URL}): ${passed} PASS, ${failed} FAIL (${mintedTokens.length} eval tokens minted & revoked).`);
if (failed > 0) process.exitCode = 1;
