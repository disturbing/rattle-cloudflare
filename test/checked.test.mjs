// A wrong index or an overflow has to end the request, and never go on in silence.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const tool = fileURLToPath(new URL('../bin/rattle-cloudflare.mjs', import.meta.url));

const main = `use worker::{Request, Response, serve};
mod other;

fn main() {
    serve(handle);
}

fn handle(request: Request) -> Response {
    let n = request.body.len();
    let mut bytes = vec![1u8, 2, 3];
    match request.path() {
        "/read" => Response::text(200, &other::at(&bytes, n).to_string()),
        "/write" => {
            bytes[n] = 7;
            Response::text(200, "wrote")
        }
        "/add" => Response::text(200, &(250 + n as u8).to_string()),
        _ => Response::text(404, "no such page"),
    }
}
`;
const other = 'pub fn at(bytes: &Vec<u8>, index: usize) -> u8 {\n    bytes[index]\n}\n';

// Builds a program of these files. Gives its folder, and how the build ended.
function build(t, files) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'rattle-cloudflare-')));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, 'src', name)), { recursive: true });
    writeFileSync(join(folder, 'src', name), source);
  }
  const ended = spawnSync(process.execPath, [tool, 'build', join(folder, 'src/main.rs'), '--out', join(folder, 'build')],
    { encoding: 'utf8', env: { ...process.env, WRANGLER_COMMAND: '' } });
  return { build: join(folder, 'build/'), ...ended };
}

for (const [dialect, files] of [['.rs', { 'other.rs': other }], ['.rt in the Rust dialect', { 'other.rt': `#![dialect(Rust)]\n${other}` }]]) {
  test(`a wrong index and an overflow end the request (${dialect})`, async (t) => {
    const built = build(t, { 'main.rs': main, ...files });
    assert.equal(built.status, 0, built.stderr);
    const worker = new Miniflare(convertV4MiniflareOptions({
      modulesRoot: built.build,
      modules: [
        { type: 'ESModule', path: `${built.build}shim.mjs` },
        { type: 'ESModule', path: `${built.build}host.mjs` },
        { type: 'CompiledWasm', path: `${built.build}app.wasm` },
      ],
      compatibilityDate: '2026-12-17',
    }));
    t.after(() => worker.dispose());
    const ask = async (path, size) => (await worker.dispatchFetch(`http://worker${path}`, { method: 'POST', body: 'x'.repeat(size) })).status;
    for (const [path, last] of [['/read', 2], ['/write', 2], ['/add', 5]]) {
      assert.equal(await ask(path, last), 200, path);
      assert.equal(await ask(path, last + 1), 500, path);
    }
  });
}

test('refuses code where they would go unnoticed', (t) => {
  const { status, stderr } = build(t, { 'main.rs': main, 'other.rt': other, 'deep/more.rt': '// #![dialect(Rust)]\n' });
  assert.equal(status, 1);
  assert.match(stderr, /indexes and overflow in deep\/more\.rt, other\.rt would go unchecked/);
});
