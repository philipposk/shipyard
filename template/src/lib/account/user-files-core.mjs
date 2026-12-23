// Plain JavaScript on purpose: `npm test` loads this file directly, without a build step.

/**
 * Deletes everything under `<userId>/` in each bucket, folders included. Throws when a step fails, so the account is
 * not deleted while files stay behind. Safe to run twice.
 * @param {any} storage `supabase.storage`
 * @param {string} userId
 * @param {string[]} buckets
 */
export async function removeUserFilesWith(storage, userId, buckets) {
  if (!/^[0-9a-f-]{36}$/i.test(userId)) throw new Error("not a user id");
  for (const name of buckets) {
    const bucket = storage.from(name);
    /** @param {string} folder */
    const empty = async (folder) => {
      // Always read from the start: the files just listed are gone by the next round.
      for (let round = 0; round < 1000; round++) {
        const { data, error } = await bucket.list(folder, { limit: 100 });
        if (error) throw new Error(`${name}: ${error.message}`);
        if (!data || data.length === 0) return;
        for (const entry of data.filter((e) => e.id === null)) await empty(`${folder}/${entry.name}`);
        const files = data.filter((e) => e.id !== null).map((e) => `${folder}/${e.name}`);
        if (files.length === 0) {
          if (data.length < 100) return;
          continue;
        }
        const { data: removed, error: removeError } = await bucket.remove(files);
        if (removeError) throw new Error(`${name}: ${removeError.message}`);
        if (!removed || removed.length === 0) throw new Error(`${name}: the files are still there`);
      }
      throw new Error(`${name}: too many files to delete at once`);
    };
    await empty(userId);
  }
}
