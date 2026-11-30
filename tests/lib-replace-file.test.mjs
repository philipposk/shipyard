import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replaceFile } from '../scripts/lib/replace-file.mjs';

const busyThen = (n, code = 'EPERM') => {
  const calls = [];
  const rename = async (a, b) => {
    calls.push([a, b]);
    if (calls.length <= n) throw Object.assign(new Error('busy'), { code });
  };
  rename.calls = calls;
  return rename;
};

test('Windows: a briefly busy file is retried until the rename works', async () => {
  const rename = busyThen(3);
  await replaceFile('a.tmp', 'a', { rename, platform: 'win32' });
  assert.equal(rename.calls.length, 4);
});

test('gives up after the last try, and never retries elsewhere or on other errors', async () => {
  await assert.rejects(replaceFile('a.tmp', 'a', { rename: busyThen(99), platform: 'win32', tries: 3 }), /busy/);
  const linux = busyThen(1);
  await assert.rejects(replaceFile('a.tmp', 'a', { rename: linux, platform: 'linux' }), /busy/);
  assert.equal(linux.calls.length, 1);
  const missing = busyThen(1, 'ENOENT');
  await assert.rejects(replaceFile('a.tmp', 'a', { rename: missing, platform: 'win32' }), /busy/);
  assert.equal(missing.calls.length, 1);
});
