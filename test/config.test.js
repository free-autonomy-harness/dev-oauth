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

test("[vars] contains exactly one non-secret variable: a well-formed ALLOWED_ORIGIN", () => {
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

  // The committed value is an explicit placeholder
  // (https://app.example.com); the README requires replacing it with the
  // real production origin before deploying. Either way it must be a
  // single https origin: no wildcard, credentials, path, or trailing slash.
  const origin = quotedValue("ALLOWED_ORIGIN");
  assert.equal(origin.includes("*"), false);
  assert.equal(origin.endsWith("/"), false);
  const url = new URL(origin);
  assert.equal(url.protocol, "https:");
  assert.equal(url.username, "");
  assert.equal(url.password, "");
  assert.equal(url.origin, origin);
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
