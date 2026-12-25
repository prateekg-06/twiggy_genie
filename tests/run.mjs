import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Module from "node:module";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, "..");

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

loadEnvQuietly(path.join(REPO, ".env"));

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "twiggy-genie-tests-"));
const srcCopyDir = path.join(tmpRoot, "src", "lib");
const distDir = path.join(tmpRoot, "dist");
fs.mkdirSync(srcCopyDir, { recursive: true });

// Compile pure library modules (excluding auth.ts/request-auth.ts which import next-auth runtime).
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
  "chat-ui-helpers.ts",
  "genie-guard.ts",
  "genie-tools.ts",
];

for (const file of libFiles) {
  let code = fs.readFileSync(path.join(REPO, "src", "lib", file), "utf8");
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
      typeRoots: [path.join(REPO, "node_modules", "@types")],
      baseUrl: tmpRoot,
      paths: {
        "@modelcontextprotocol/sdk/client/*": [
          path.join(REPO, "node_modules", "@modelcontextprotocol", "sdk", "dist", "cjs", "client", "*"),
        ],
        "@modelcontextprotocol/sdk/server/*": [
          path.join(REPO, "node_modules", "@modelcontextprotocol", "sdk", "dist", "cjs", "server", "*"),
        ],
        "@modelcontextprotocol/sdk/inMemory.js": [
          path.join(REPO, "node_modules", "@modelcontextprotocol", "sdk", "dist", "cjs", "inMemory.d.ts"),
        ],
        "*": [path.join(REPO, "node_modules", "*")],
      },
      outDir: distDir,
      rootDir: srcCopyDir,
    },
    include: [path.join(srcCopyDir, "*.ts")],
  })
);

let failed = 0;
let passed = 0;

const origNodeModulePaths = Module._nodeModulePaths;
Module._nodeModulePaths = function (from) {
  return [...origNodeModulePaths.call(this, from), path.join(REPO, "node_modules")];
};

const req = Module.createRequire(import.meta.url);
let dbModule = null;

try {
  execFileSync(
    process.execPath,
    [path.join(REPO, "node_modules", "typescript", "bin", "tsc"), "-p", tsconfigPath],
    { stdio: "inherit" }
  );

  dbModule = req(path.join(distDir, "db.js"));

  const testFiles = fs
    .readdirSync(__dirname)
    .filter((f) => f.endsWith(".test.mjs"))
    .sort();

  const ctx = {
    loadLib(name) {
      return req(path.join(distDir, `${name}.js`));
    },
    repoRoot: REPO,
  };

  for (const file of testFiles) {
    console.log(`\n=== ${file} ===`);
    const mod = await import(pathToFileURL(path.join(__dirname, file)).href);
    try {
      await mod.run(ctx);
      passed++;
    } catch (err) {
      failed++;
      console.error(`FAILED ${file}:`, err instanceof Error ? err.message : err);
    }
  }

  console.log(`\nTest suites: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exitCode = 1;
} finally {
  if (dbModule) {
    await dbModule.getPool().end().catch(() => {});
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
