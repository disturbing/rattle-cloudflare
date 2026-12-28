// Downloads the pinned compiler (toolchain.json) into a cache, checking its SHA-256.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, release } from 'node:os';
import { join } from 'node:path';

export const pins = JSON.parse(readFileSync(new URL('../toolchain.json', import.meta.url), 'utf8'));

// The systems that the compiler runs on. Elsewhere, the one for x86-64 Linux runs in Docker.
const systems = { 'win32-x64': 'x86_64-windows', 'linux-x64': 'x86_64-linux', 'linux-arm64': 'arm64-linux', 'darwin-arm64': 'arm64-macos' };
// On Apple silicon a translated Node process can report x64. Ask the kernel
// about the hardware before selecting the Intel compiler.
function sysctl(key) {
  return spawnSync('/usr/sbin/sysctl', ['-n', key], { encoding: 'utf8' }).stdout?.trim() === '1';
}

export function hostSystem(platform, arch, kernel, flag) {
  if (platform === 'darwin' && arch === 'x64') {
    if (flag('hw.optional.arm64')) return 'arm64-macos';
    // Darwin 24 shipped with macOS 15. Older and non-AVX2 Macs keep the Docker path.
    if (Number.parseInt(kernel, 10) >= 24 && flag('hw.optional.avx2_0')) return 'x86_64-macos';
    return undefined;
  }
  return systems[`${platform}-${arch}`];
}

const system = process.env.RATTLE_CLOUDFLARE_DOCKER ? undefined
  : hostSystem(process.platform, process.arch, release(), sysctl);
export const native = system !== undefined;

export const cache = process.env.RATTLE_CLOUDFLARE_CACHE ?? join(homedir(), '.cache', 'rattle-cloudflare');

export const executable = (home) => join(home, 'bin', process.platform === 'win32' ? 'rattle.exe' : 'rattle');

// The native build and long-lived compiler must use the same interfaces in dependency order.
export function wasmCrates(home, worker, compact = false) {
  const names = ['core', 'os', 'access', 'global', 'alloc', 'heap', 'std'];
  const prebuilt = existsSync(join(home, 'lib/wasm32/std.rti'));
  let below = '';
  const crates = names.map((name) => {
    // Build both from source for the program target. A wasm32-library
    // object has a different ABI and cannot be linked into an application.
    if (compact && name === 'heap') return `heap=${join(home, 'library/heap/src/lib.wasm32-library.rt')},core,os,access,alloc`;
    if (compact && name === 'std') return `std=${join(home, 'library/std/src/lib.rt')},core,os,access,heap,global,alloc`;
    const path = prebuilt ? join(home, 'lib/wasm32', `${name}.rti`) : join(home, 'library', name, 'src/lib.rt') + below;
    below += `,${name}`;
    return `${name}=${path}`;
  });
  return { names, args: ['--library-crates', names.join(), ...crates, `worker=${worker},${names.join()}`] };
}

export async function toolchain(compact = false) {
  const host = system ?? 'x86_64-linux';
  const { url, sha256, release = pins.release } = pins.archives[host];
  const name = `rattle-${release}-${host}`;
  // Older cached releases contain only the precompiled interfaces. Keep them
  // intact for running builds and install the sources alongside if requested.
  const base = join(cache, name);
  const home = compact && existsSync(base) && !existsSync(join(base, 'library/std/src/lib.rt'))
    ? join(cache, name + '-sources') : base;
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
    const wanted = ['bin', 'lib/wasm32', 'library/std', 'library/heap', 'BUILD-INFO', 'LICENSE', 'NOTICE', 'notices'].map((part) => `${name}/${part}`);
    // Give Windows tar a seekable ZIP so it can read the central directory, including the first entries.
    const zip = url.endsWith('.zip') ? join(work, 'toolchain.zip') : undefined;
    if (zip) writeFileSync(zip, bytes);
    const args = zip ? ['-xf', zip, '-C', work] : ['-xJf', '-', '-C', work, ...wanted];
    const { status, stderr, error } = spawnSync('tar', args, { input: zip ? undefined : bytes, encoding: 'utf8' });
    if (status !== 0) throw new Error(`can't unpack the compiler. This needs \`tar\` and, on Linux, \`xz\` (the package xz-utils or xz).\n${stderr || error?.message}`);
    for (const part of [host === 'x86_64-windows' ? 'bin/rattle.exe' : 'bin/rattle', 'lib/wasm32/std.rti', 'LICENSE', 'NOTICE', 'BUILD-INFO']) {
      if (!existsSync(join(work, name, part))) throw new Error(`${url}: missing ${part}`);
    }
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
