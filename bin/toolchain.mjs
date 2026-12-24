// Downloads the pinned toolchain (toolchain.json) into a cache, checking every SHA-256.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';

export const pins = JSON.parse(readFileSync(new URL('../toolchain.json', import.meta.url), 'utf8'));

// The compiler is for x86-64 Linux and for Macs with Apple silicon. Elsewhere, the one for Linux runs in Docker.
const system = process.env.RATTLE_CLOUDFLARE_DOCKER ? '' : `${process.platform}-${process.arch}`;
export const native = system === 'linux-x64' || system === 'darwin-arm64';

export const cache = process.env.RATTLE_CLOUDFLARE_CACHE ?? join(homedir(), '.cache', 'rattle-cloudflare');

export async function toolchain() {
  const isMac = system === 'darwin-arm64', { files } = isMac ? pins.mac : pins.linux;
  const root = cache;
  const home = join(root, isMac ? `${pins.id}-mac` : pins.id);
  if (existsSync(home)) return home;
  mkdirSync(root, { recursive: true });
  // Everything is made in a private folder and renamed at the end, so a cache is whole or absent.
  const work = mkdtempSync(join(root, 'partial-'));
  try {
    await Promise.all(files.map(async (file) => {
      console.error(`rattle-cloudflare: downloading ${file.url}`);
      const reply = await fetch(file.url);
      if (!reply.ok) throw new Error(`${file.url}: HTTP ${reply.status}`);
      const bytes = Buffer.from(await reply.arrayBuffer());
      const found = createHash('sha256').update(bytes).digest('hex');
      if (found !== file.sha256) throw new Error(`${file.url}: SHA-256 is ${found}, expected ${file.sha256}`);
      if (file.gunzip) {
        writeFileSync(join(work, file.gunzip), gunzipSync(bytes));
        chmodSync(join(work, file.gunzip), 0o755);
      } else {
        const folder = join(work, file.untar);
        mkdirSync(folder);
        execFileSync('tar', ['-xzf', '-', `--strip-components=${file.strip ?? 1}`, '-C', folder], { input: bytes });
      }
    }));
    try {
      renameSync(work, home);
    } catch (error) {
      if (!existsSync(home)) throw error; // Another build finished first.
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return home;
}
