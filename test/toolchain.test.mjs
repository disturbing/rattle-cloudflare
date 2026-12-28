import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { executable, hostSystem, native, wasmCrates } from '../bin/toolchain.mjs';

test('native and incremental builds use prebuilt Wasm interfaces or ordered source crates', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'rattle toolchain '));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const worker = join(home, 'worker', 'src', 'lib.rs');
  const names = ['core', 'os', 'access', 'global', 'alloc', 'heap', 'std'];
  const source = wasmCrates(home, worker);
  assert.deepEqual(source.names, names);
  assert.deepEqual(source.args, ['--library-crates', names.join(),
    ...names.map((name, i) => [`${name}=${join(home, 'library', name, 'src/lib.rt')}`, ...names.slice(0, i)].join()),
    `worker=${worker},${names.join()}`]);

  mkdirSync(join(home, 'lib/wasm32'), { recursive: true });
  writeFileSync(join(home, 'lib/wasm32/std.rti'), '');
  assert.deepEqual(wasmCrates(home, worker).args, ['--library-crates', names.join(),
    ...names.map((name) => `${name}=${join(home, 'lib/wasm32', name + '.rti')}`),
    `worker=${worker},${names.join()}`]);
  if (process.platform === 'win32' && process.arch === 'x64' && !process.env.RATTLE_CLOUDFLARE_DOCKER) {
    assert.equal(native, true);
    assert.equal(executable(home), join(home, 'bin/rattle.exe'));
  } else if (process.platform !== 'win32') {
    assert.equal(executable(home), join(home, 'bin/rattle'));
  }
});

test('Mac compiler selection follows the hardware even with translated Node', () => {
  const intel = (key) => key === 'hw.optional.avx2_0';
  const apple = (key) => key === 'hw.optional.arm64';
  assert.equal(hostSystem('darwin', 'x64', '24.0.0', intel), 'x86_64-macos');
  assert.equal(hostSystem('darwin', 'x64', '25.0.0', apple), 'arm64-macos');
  assert.equal(hostSystem('darwin', 'arm64', '25.0.0', apple), 'arm64-macos');
  assert.equal(hostSystem('darwin', 'x64', '23.6.0', intel), undefined);
  assert.equal(hostSystem('darwin', 'x64', '25.0.0', () => false), undefined);
});
