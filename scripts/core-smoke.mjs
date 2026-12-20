import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import esbuild from 'esbuild';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidian-p2p-core-smoke-'));
const outfile = path.join(tmpDir, 'core-smoke.cjs');

try {
  // Intentionally keep ONLY `loro-crdt` external and define NO `obsidian` alias.
  // Any import of `obsidian` inside `src/core/**` fails bundling immediately.
  await esbuild.build({
    entryPoints: ['tests/smoke/core-smoke.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['loro-crdt'],
    outfile,
    logLevel: 'info',
  });

  execFileSync(process.execPath, [outfile], {
    stdio: 'inherit',
    env: {
      ...process.env,
      NODE_PATH: path.resolve('node_modules'),
    },
  });
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
