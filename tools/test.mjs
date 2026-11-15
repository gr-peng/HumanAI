import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const available = ['shared', 'rehearsal', 'recording', 'integration'];
const groups = process.argv.length > 2 ? [...new Set(process.argv.slice(2))] : available;
if (groups.some((group) => !available.includes(group))) {
  console.error(`Choose test groups: ${available.join(', ')}`);
  process.exit(2);
}

function collect(folder) {
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(folder, entry.name);
    return entry.isDirectory() ? collect(file) : file.endsWith('.test.mjs') ? [file] : [];
  });
}

// Only canonical directories: the root compatibility entry points must not run twice.
const files = groups
  .flatMap((group) => collect(path.join(root, 'stagecue', 'tests', group)))
  .sort();
const result = spawnSync(process.execPath, ['--test', ...files], {
  cwd: root,
  env: process.env,
  stdio: 'inherit',
  windowsHide: true,
});
if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);
