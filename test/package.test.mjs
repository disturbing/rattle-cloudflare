// Packs what npm would publish, installs it in an empty folder, and runs a project that its `init` makes.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(readFileSync(join(repository, 'package.json'), 'utf8'));
const run = (cwd, command, ...words) => execFileSync(command, words, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
// `npm ci` has left the packages in npm's cache.
const install = (cwd, ...words) => run(cwd, 'npm', 'install', '--prefer-offline', '--no-audit', '--no-fund', ...words);

test('the package on npm makes a project that runs', async (t) => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'rattle-cloudflare-')));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  // Newer versions of npm give an object here, and older ones a list.
  const [packed] = Object.values(JSON.parse(run(repository, 'npm', 'pack', '--json', '--pack-destination', folder)));
  const tarball = join(folder, `rattle-cloudflare-${manifest.version}.tgz`);

  await t.test('has what users need, and nothing that Git ignores', () => {
    const files = packed.files.map(({ path }) => path), tracked = new Set(run(repository, 'git', 'ls-files').split('\n'));
    assert.deepEqual(files.filter((path) => !tracked.has(path)), []);
    // The skill in the template sends its reader to the examples and to `worker/src`.
    const wanted = /^(LICENSE$|README\.md$|toolchain\.json$|(bin|check|docs|runtime|template|worker)\/|examples\/[^/]+\/(src\/|wrangler\.jsonc$))/;
    assert.deepEqual([...tracked].filter((path) => wanted.test(path) && !files.includes(path)), []);
    assert.deepEqual(files.filter((path) => /^(bench|test|\.github)\/|\.test\.mjs$|\.pem$/.test(path)), []);
  });

  const empty = join(folder, 'empty');
  mkdirSync(empty);
  writeFileSync(join(empty, 'package.json'), '{}');
  install(empty, tarball);
  // Wrangler brings it to a project, and `init` doesn't need it.
  assert.equal(existsSync(join(empty, 'node_modules/workerd')), false);
  const init = (name) => {
    run(empty, 'npx', '--no-install', 'rattle-cloudflare', 'init', name);
    return JSON.parse(readFileSync(join(empty, name, 'package.json'), 'utf8')).devDependencies;
  };
  const project = join(empty, 'my-worker'), dependencies = init('my-worker');
  assert.equal(dependencies['rattle-cloudflare'], `^${manifest.version}`);
  assert.match(readFileSync(join(project, '.gitignore'), 'utf8'), /^node_modules\/\nbuild\/$/m);
  assert.equal(existsSync(join(project, 'gitignore')), false);

  await t.test('a copy from GitHub makes a project that depends on GitHub', () => {
    const record = join(empty, 'node_modules/.package-lock.json'), before = readFileSync(record, 'utf8'), lock = JSON.parse(before);
    lock.packages['node_modules/rattle-cloudflare'].resolved = 'git+ssh://git@github.com/disturbing/rattle-cloudflare.git#0123456789abcdef0123456789abcdef01234567';
    writeFileSync(record, JSON.stringify(lock));
    assert.equal(init('from-github')['rattle-cloudflare'], 'github:disturbing/rattle-cloudflare');
    rmSync(record);
    assert.equal(init('unknown')['rattle-cloudflare'], 'github:disturbing/rattle-cloudflare');
  });

  // This version may not be on npm yet, and the Wrangler that is tested here is in the cache.
  install(project, '--save-dev', '--save-exact', tarball, `wrangler@${manifest.devDependencies.wrangler}`);
  const temp = join(folder, 'tmp');
  mkdirSync(temp);
  const server = spawn('npm', ['run', 'dev', '--', '--port', '0', '--inspector-port', '0', '--ip', '127.0.0.1'], {
    cwd: project,
    // A group of its own, so that everything it starts ends with it.
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, TMPDIR: temp, WRANGLER_SEND_METRICS: 'false', CI: '1' },
  });
  const ended = once(server, 'exit');
  t.after(async () => {
    try { process.kill(-server.pid, 'SIGKILL'); } catch { /* It has ended already. */ }
    await ended;
  });
  const lines = [];
  const url = await new Promise((resolve, reject) => {
    for (const stream of [server.stdout, server.stderr]) {
      createInterface({ input: stream }).on('line', (line) => {
        lines.push(line);
        const ready = /Ready on (http:\/\/\S+)/.exec(line);
        if (ready) resolve(ready[1]);
      });
    }
    ended.then(() => reject(new Error(`npm run dev ended:\n${lines.join('\n')}`)));
  });
  const reply = await fetch(url);
  assert.deepEqual([reply.status, await reply.text()], [200, 'Hello from Rattle!']);
});
