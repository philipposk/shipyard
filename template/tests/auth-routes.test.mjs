// Public sign-in routes (no login needed) must limit how fast anyone can call them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "app", "api", "auth");

test("every POST route under /api/auth has a rate limit", () => {
  const routes = readdirSync(DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => path.join(DIR, d.name, "route.ts"))
    .filter((f) => existsSync(f));
  assert.ok(routes.length > 0);
  for (const f of routes) {
    const text = readFileSync(f, "utf8");
    if (!/export async function POST/.test(text)) continue;
    assert.match(text, /createLimiter\(|recentHits\(/, `${path.relative(DIR, f)} has no rate limit`);
  }
});

test("sign-up checks the request comes from this site, before creating anything", () => {
  const text = readFileSync(path.join(DIR, "signup", "route.ts"), "utf8");
  const origin = text.indexOf("isSameOrigin(");
  assert.ok(origin > 0, "no isSameOrigin check");
  assert.ok(origin < text.indexOf("serverSignup(email"), "the check must come before the account is made");
  const limit = text.indexOf(".check(ip");
  assert.ok(limit >= 0, "no per-IP limit");
  assert.ok(limit < text.indexOf("serverSignup(email"), "the limit must come before the account is made");
});
