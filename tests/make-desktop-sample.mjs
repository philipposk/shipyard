// Makes a small app with a desktop folder, for the "Desktop shell" check on GitHub. Usage: node make-desktop-sample.mjs <folder>
import { cp } from 'node:fs/promises';
import path from 'node:path';
import { addShell } from '../scripts/shells/add-core.mjs';
import { makeShellApp, fakeProfile } from './shells-helpers.mjs';

const app = await makeShellApp();
await addShell({ appDir: app.dir, kind: 'desktop' }, { profile: fakeProfile() });
await cp(app.dir, path.resolve(process.argv[2]), { recursive: true });
