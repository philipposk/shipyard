// The files that run inside the phone app, executed for real with a pretend phone around them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import { pathToFileURL } from 'node:url';
import { ROOT } from './shells-helpers.mjs';

const RETURN_URL = 'gr.me.tea://auth/callback?code=abc';

/** Loads the page once: runs NativeAuthReturn with the given launch address. Returns the address it navigated to, if any. */
async function loadPage({ storage, launchUrl }) {
  const source = await readFile(path.join(ROOT, 'shells/mobile/app-files/src/components/NativeAuthReturn.tsx'), 'utf8');
  const code = stripTypeScriptTypes(source.replace(/^import .*$/gm, '').replace('export default', '').replace(/await import\("([^"]+)"\)/g, 'modules["$1"]'));
  let went = null;
  let onOpen;
  const effects = [];
  vm.runInNewContext(`${code}\nNativeAuthReturn();`, {
    useEffect: (fn) => effects.push(fn),
    isNativeApp: () => true,
    toWebCallback: (url, origin) => (url.startsWith('gr.me.tea://auth/callback') ? url.replace('gr.me.tea:/', origin) : null),
    modules: {
      '@capacitor/browser': { Browser: { close: async () => {} } },
      '@capacitor/app': { App: { getLaunchUrl: async () => ({ url: launchUrl }), addListener: async (_name, fn) => { onOpen = fn; return { remove: async () => {} }; } } },
    },
    window: { location: { origin: 'https://tea.app', assign: (url) => { went = url; } }, sessionStorage: storage },
  });
  effects.forEach((fn) => fn());
  await new Promise((done) => setTimeout(done, 5));
  return { went, open: async (url) => { went = null; onOpen({ url }); await new Promise((done) => setTimeout(done, 5)); return went; } };
}

const makeStorage = () => {
  const map = new Map();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) };
};

test('phone sign-in: the phone keeps giving the same launch address, and it is used once, not on every page load', async () => {
  const storage = makeStorage();
  const first = await loadPage({ storage, launchUrl: RETURN_URL });
  assert.equal(first.went, 'https://tea.app/auth/callback?code=abc');
  const second = await loadPage({ storage, launchUrl: RETURN_URL });
  assert.equal(second.went, null, 'the page after sign-in stays where it is');
  assert.equal(await second.open('gr.me.tea://auth/callback?code=new'), 'https://tea.app/auth/callback?code=new', 'signing in again still works');
});

test('offline page: it blames the connection only when there is none', async () => {
  const html = await readFile(path.join(ROOT, 'shells/shared/offline.html'), 'utf8');
  const script = /<script>([\s\S]*)<\/script>/.exec(html)[1].replace('{{URL_JSON}}', '"https://tea.app"');
  const show = (onLine) => {
    const parts = { title: { textContent: "You're offline" }, text: {}, note: {}, retry: { addEventListener() {} } };
    vm.runInNewContext(script, { navigator: { onLine }, window: { location: {}, addEventListener() {} }, document: { getElementById: (id) => parts[id] } });
    return parts.title.textContent;
  };
  assert.equal(show(false), "You're offline");
  assert.equal(show(true), 'This page did not open');
  for (const id of ['title', 'text', 'note', 'retry']) assert.ok(html.includes(`id="${id}"`), id);
});

test('printing into a closed pipe (script | head) does not crash, and the work goes on', { skip: process.platform === 'win32' }, () => {
  const log = pathToFileURL(path.join(ROOT, 'scripts/lib/log.mjs')).href;
  const code = `import * as log from '${log}'; for (let i = 0; i < 20000; i += 1) log.info('line ' + i); setTimeout(() => process.stderr.write('finished'), 50);`;
  const r = spawnSync('bash', ['-c', '"$0" --input-type=module -e "$1" | head -1', process.execPath, code], { encoding: 'utf8' });
  assert.equal(r.stderr, 'finished');
});
