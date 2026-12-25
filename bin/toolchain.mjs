// Downloads the pinned compiler (toolchain.json) into a cache, checking its SHA-256.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const pins = JSON.parse(readFileSync(new URL('../toolchain.json', import.meta.url), 'utf8'));

// The systems that the compiler runs on. Elsewhere, the one for x86-64 Linux runs in Docker.
const systems = { 'linux-x64': 'x86_64-linux', 'linux-arm64': 'arm64-linux', 'darwin-arm64': 'arm64-macos' };
const system = process.env.RATTLE_CLOUDFLARE_DOCKER ? undefined : systems[`${process.platform}-${process.arch}`];
export const native = system !== undefined;

export const cache = process.env.RATTLE_CLOUDFLARE_CACHE ?? join(homedir(), '.cache', 'rattle-cloudflare');

export async function toolchain() {
  const name = `rattle-${pins.release}-${system ?? 'x86_64-linux'}`, { url, sha256 } = pins.archives[system ?? 'x86_64-linux'];
  const home = join(cache, name);
  if (existsSync(home)) return home;
  mkdirSync(cache, { recursive: true });
  // Everything is made in a private folder and renamed at the end, so a cache is whole or absent.
  const work = mkdtempSync(join(cache, 'partial-'));
  try {
    console.error(`rattle-cloudflare: downloading ${url}`);
    const reply = await fetch(url);
    if (!reply.ok) throw new Error(`${url}: HTTP ${reply.status}`);
    const bytes = Buffer.from(await reply.arrayBuffer());
    const found = createHash('sha256').update(bytes).digest('hex');
    if (found !== sha256) throw new Error(`${url}: SHA-256 is ${found}, expected ${sha256}`);
    // The rest is for proofs and for other targets, and more than half of it all.
    const wanted = ['bin', 'lib/wasm32', 'BUILD-INFO', 'LICENSE', 'NOTICE', 'notices'].map((part) => `${name}/${part}`);
    const { status, stderr, error } = spawnSync('tar', ['-xJf', '-', '-C', work, ...wanted], { input: bytes, encoding: 'utf8' });
    if (status !== 0) throw new Error(`can't unpack the compiler. This needs \`tar\` and, on Linux, \`xz\` (the package xz-utils or xz).\n${stderr || error?.message}`);
    try {
      renameSync(join(work, name), home);
    } catch (error) {
      if (!existsSync(home)) throw error; // Another build finished first.
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return home;
}
