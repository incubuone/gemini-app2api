#!/usr/bin/env node
// Runs the product suite of `npm test` in an offline Linux container, so hosts such as Windows
// get the result the Linux CI job would. Needs a running Docker daemon.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { root } from './release-files.mjs';

const IMAGE = 'node:22-bookworm';

// Copies what git would commit, including uncommitted edits. Ignored files such as .env and
// account data therefore never reach the container.
export function stageSnapshot(source, destination) {
  const names = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: source, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).split('\0').filter(Boolean);
  const copied = [];
  for (const name of names) {
    const from = path.join(source, name), stat = fs.lstatSync(from, { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    let bytes = fs.readFileSync(from);
    // Undo CRLF checkouts (core.autocrlf); a NUL byte marks a binary file.
    if (!bytes.includes(0)) bytes = Buffer.from(bytes.toString('latin1').replaceAll('\r\n', '\n'), 'latin1');
    const to = path.join(destination, name);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, bytes, { mode: stat.mode });
    copied.push(name);
  }
  return copied;
}

async function main() {
  const sdk = path.join(root, 'node_modules/openai');
  if (!fs.existsSync(sdk)) throw Error('Missing node_modules/openai: run `npm ci --ignore-scripts` first.');
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'linux-tests-'));
  // Ctrl+C also reaches docker; wait for it to stop the container, then clean up.
  process.on('SIGINT', () => {});
  try {
    fs.chmodSync(stage, 0o755);
    stageSnapshot(root, stage);
    fs.cpSync(sdk, path.join(stage, 'node_modules/openai'), { recursive: true });
    const command = 'cp -r /src /tmp/repo && chmod -R go-w /tmp/repo && cd /tmp/repo && '
      + 'exec node scripts/run-offline-product.mjs --run "$@"';
    process.exitCode = await new Promise((resolve, reject) => {
      const docker = spawn('docker', ['run', '--rm', '--init', '--network', 'none', '--user', 'node',
        '--env', 'HOME=/tmp', '--volume', `${stage}:/src:ro`, IMAGE,
        'bash', '-c', command, 'bash', ...process.argv.slice(2)], { stdio: 'inherit' });
      docker.once('error', error => reject(error.code === 'ENOENT' ? Error('Docker is not installed or not on PATH.') : error));
      docker.once('close', code => resolve(code ?? 1));
    });
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try { await main(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
