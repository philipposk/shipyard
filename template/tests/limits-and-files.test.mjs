import { test } from "node:test";
import assert from "node:assert/strict";
import { callerIp, createSharedLimiter } from "../src/lib/auth/limit-core.mjs";
import { removeUserFilesWith } from "../src/lib/account/user-files-core.mjs";

test("the shared limit asks the database, and never sends the address itself", async () => {
  const seen = [];
  const limiter = createSharedLimiter("signup", { max: 10, windowSec: 3600 }, { secret: "s", rpc: async (fn, args) => { seen.push([fn, args]); return { data: 42, error: null }; } });
  assert.equal(await limiter.take("203.0.113.9"), 42);
  assert.equal(seen[0][0], "take_rate_limit");
  assert.equal(seen[0][1].max_hits, 10);
  assert.match(seen[0][1].limit_key, /^signup:[0-9a-f]{40}$/);
  assert.doesNotMatch(JSON.stringify(seen), /203\.0\.113/);
});

test("when the database does not answer, this server's own count still holds", async () => {
  const limiter = createSharedLimiter("x", { max: 2, windowSec: 60 }, { secret: "s", rpc: async () => { throw new Error("down"); } });
  assert.deepEqual([await limiter.take("a"), await limiter.take("a")], [0, 0]);
  assert.ok((await limiter.take("a")) > 0);
  assert.equal(await limiter.take("b"), 0);
});

test("the caller's address is the first one in the header", () => {
  assert.equal(callerIp(new Headers({ "x-forwarded-for": "203.0.113.9, 10.0.0.1" })), "203.0.113.9");
  assert.equal(callerIp(new Headers()), "unknown");
});

const ME = "3b241101-e2bb-4255-8caf-4136c566a962";
function storageWith(paths, { stuck = false } = {}) {
  const files = new Set(paths);
  return {
    files,
    from: () => ({
      async list(folder, { limit }) {
        const names = new Map();
        for (const f of files) {
          if (!f.startsWith(`${folder}/`)) continue;
          const [name, ...rest] = f.slice(folder.length + 1).split("/");
          names.set(name, { name, id: rest.length ? null : `id-${name}` });
        }
        return { data: [...names.values()].slice(0, limit), error: null };
      },
      async remove(list) {
        if (stuck) return { data: [], error: null };
        list.forEach((f) => files.delete(f));
        return { data: list, error: null };
      },
    }),
  };
}

test("deleting an account empties the person's folder, subfolders and long lists included, and nobody else's", async () => {
  const mine = Array.from({ length: 250 }, (_, i) => `${ME}/a/${i}.jpg`);
  const storage = storageWith([...mine, `${ME}/top.png`, "someone-else/x.jpg"]);
  await removeUserFilesWith(storage, ME, ["photos"]);
  assert.deepEqual([...storage.files], ["someone-else/x.jpg"]);
});

test("files that stay behind stop the deletion", async () => {
  await assert.rejects(removeUserFilesWith(storageWith([`${ME}/a.jpg`], { stuck: true }), ME, ["photos"]), /still there/);
  await assert.rejects(removeUserFilesWith(storageWith([]), "../x", ["photos"]), /not a user id/);
});
