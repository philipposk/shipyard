// Starter sign-up must never leave an address that can neither sign up nor sign in.
import { test } from "node:test";
import assert from "node:assert/strict";
import { sharedProjectSignup, starterSignupWith } from "../src/lib/auth/starter-signup.mjs";

/** A small stand-in for Supabase's account list. `lose` makes a call go through while its answer gets lost. */
function fakeAdmin({ lose = [], fail = {} } = {}) {
  const users = new Map();
  const lost = new Set(lose);
  const answer = (name, value) => (lost.delete(name) ? { data: null, error: { name: "AuthRetryableFetchError", message: "aborted" } } : value);
  return {
    users,
    async rpc(_fn, { email }) {
      return { data: users.get(email)?.id ?? null, error: null };
    },
    auth: {
      admin: {
        async createUser({ email, app_metadata }) {
          if (users.has(email)) return { data: { user: null }, error: { code: "email_exists", message: "already registered" } };
          const user = { id: `id-${users.size + 1}`, email, app_metadata, password: null };
          users.set(email, user);
          return answer("create", { data: { user }, error: null });
        },
        async getUserById(id) {
          return { data: { user: [...users.values()].find((u) => u.id === id) }, error: null };
        },
        async updateUserById(id, { password, app_metadata }) {
          if (fail.update) return { data: null, error: fail.update };
          if (lost.delete("update-before")) return { data: null, error: { message: "aborted" } };
          const user = [...users.values()].find((u) => u.id === id);
          Object.assign(user, { password, app_metadata: { ...user.app_metadata, ...app_metadata } });
          return { data: { user }, error: null };
        },
      },
    },
  };
}

test("a new address gets an account with its password", async () => {
  const admin = fakeAdmin();
  assert.deepEqual(await starterSignupWith(admin, "a@example.com", "pw-one-two"), { ok: true, userId: "id-1" });
  assert.equal(admin.users.get("a@example.com").password, "pw-one-two");
  assert.equal(admin.users.get("a@example.com").app_metadata.password_pending, false);
});

test("an existing account gets a 409 and keeps its password", async () => {
  const admin = fakeAdmin();
  await starterSignupWith(admin, "a@example.com", "first-password");
  assert.equal((await starterSignupWith(admin, "a@example.com", "other-password")).status, 409);
  assert.equal(admin.users.get("a@example.com").password, "first-password");
});

test("the account was made but the answer got lost: sign-up still finishes", async () => {
  const admin = fakeAdmin({ lose: ["create"] });
  assert.equal((await starterSignupWith(admin, "a@example.com", "pw-one-two")).ok, true);
  assert.equal(admin.users.get("a@example.com").password, "pw-one-two");
});

test("the password step failed: the next try finishes the account instead of refusing it", async () => {
  const admin = fakeAdmin({ lose: ["update-before"] });
  assert.equal((await starterSignupWith(admin, "a@example.com", "pw-one-two")).status, 503);
  assert.equal((await starterSignupWith(admin, "a@example.com", "pw-one-two")).ok, true);
  assert.equal(admin.users.get("a@example.com").password, "pw-one-two");
});

test("a password Supabase finds too weak is named as the problem", async () => {
  const r = await starterSignupWith(fakeAdmin({ fail: { update: { code: "weak_password", message: "weak" } } }), "a@example.com", "aaaaaaaa");
  assert.equal(r.status, 400);
  assert.match(r.error, /stronger password/);
});

test("shared project: Google sign-in in any app there closes unproven sign-ups", async () => {
  const project = (google) => async () => Response.json({ external: { google } });
  assert.equal(await sharedProjectSignup("https://x.supabase.test/", "k", project(true)), "google");
  assert.equal(await sharedProjectSignup("https://x.supabase.test/", "k", project(false)), "safe");
  assert.equal(await sharedProjectSignup("https://x.supabase.test/", "k", async () => { throw new Error("down"); }), "unknown");
});
