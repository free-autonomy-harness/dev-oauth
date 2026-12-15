import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const root = new URL("../", import.meta.url);
const toml = readFileSync(new URL("wrangler.toml", root), "utf8");

// Full-line comments may mention secret names as guidance ("never put ...");
// they are not configuration, so strip them before matching assignments.
const activeLines = toml
  .split(/\r?\n/)
  .filter((line) => !line.trimStart().startsWith("#"));
const active = activeLines.join("\n");

function quotedValue(key) {
  const match = active.match(new RegExp(`^${key}\\s*=\\s*"([^"]*)"`, "m"));
  assert.ok(match, `wrangler.toml must set ${key}`);
  return match[1];
}

// The production browser origin of the fah-console Pages deployment. The
// OAuth redirect_uri is https://free-autonomy-harness.github.io/fah-console/,
// but ALLOWED_ORIGIN stores only the origin, without the path.
const PRODUCTION_ORIGIN = "https://free-autonomy-harness.github.io";
const PLACEHOLDER_ORIGIN = "https://app.example.com";

// Exactly one https origin: no wildcard, credentials, path or trailing
// slash, and never the old app.example.com placeholder.
function isSingleHttpsOrigin(value) {
  if (typeof value !== "string" || value.length === 0) {
    return false;
  }
  if (value.includes("*") || value === PLACEHOLDER_ORIGIN) {
    return false;
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.origin === value
  );
}

test("wrangler.toml declares the worker entry point and a pinned compatibility date", () => {
  assert.equal(quotedValue("name"), "oauth-worker-tool");

  const main = quotedValue("main");
  assert.equal(main, "worker.js");
  assert.ok(existsSync(new URL(main, root)), `${main} must exist`);

  const compatibilityDate = quotedValue("compatibility_date");
  assert.match(compatibilityDate, /^\d{4}-\d{2}-\d{2}$/);
  const parsed = new Date(`${compatibilityDate}T00:00:00Z`);
  assert.equal(parsed.toISOString().slice(0, 10), compatibilityDate);
  assert.ok(
    parsed.getTime() <= Date.now(),
    "compatibility_date must not be in the future",
  );

  // Deployments are reached on the workers.dev URL the README checks.
  assert.match(active, /^workers_dev\s*=\s*true\s*$/m);
});

test("[vars] contains exactly one non-secret variable: the production ALLOWED_ORIGIN", () => {
  const varsIndex = activeLines.findIndex((line) => line.trim() === "[vars]");
  assert.ok(varsIndex >= 0, "wrangler.toml must define a [vars] section");

  const varKeys = [];
  for (const line of activeLines.slice(varsIndex + 1)) {
    if (line.trim().startsWith("[")) {
      break;
    }
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (match) {
      varKeys.push(match[1]);
    }
  }
  assert.deepEqual(varKeys, ["ALLOWED_ORIGIN"]);

  // Pin the exact production origin: any other value (including the old
  // app.example.com placeholder) makes the console's browser requests fail
  // with 403 origin_not_allowed.
  const origin = quotedValue("ALLOWED_ORIGIN");
  assert.equal(origin, PRODUCTION_ORIGIN);

  // And keep the shape strict: one https origin only, no wildcard,
  // credentials, path, trailing slash, http, or placeholder.
  assert.equal(isSingleHttpsOrigin(origin), true);
  for (const rejected of [
    "*",
    "",
    "http://free-autonomy-harness.github.io",
    "https://free-autonomy-harness.github.io/",
    "https://free-autonomy-harness.github.io/fah-console/",
    "https://user:pass@free-autonomy-harness.github.io",
    PLACEHOLDER_ORIGIN,
  ]) {
    assert.equal(
      isSingleHttpsOrigin(rejected),
      false,
      `must reject ALLOWED_ORIGIN ${JSON.stringify(rejected)}`,
    );
  }
});

test("wrangler.toml contains no secret assignments", () => {
  assert.doesNotMatch(active, /GITHUB_CLIENT_(ID|SECRET)\s*=/);
  assert.doesNotMatch(
    active,
    /^\s*[A-Za-z0-9_]*(SECRET|TOKEN|PASSWORD|PRIVATE_KEY)[A-Za-z0-9_]*\s*=/m,
  );
});

test("local secret and Wrangler state files are gitignored", () => {
  const gitignore = readFileSync(new URL(".gitignore", root), "utf8");
  assert.match(gitignore, /^\.dev\.vars\s*$/m);
  assert.match(gitignore, /^\.wrangler\/\s*$/m);
});
