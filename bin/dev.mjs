// `rattle-cloudflare dev`: `wrangler dev`, with a compiler that stays between builds, so that each compiles only what changed. It is
// `rattle build --serve` of disturbing/rattle (compiler/backend/wasm/SERVE.md there). The builds that Wrangler starts ask it over a
// socket. Whenever it can't answer, they compile as they do without it.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect, createServer } from 'node:net';
import { constants, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const here = dirname(dirname(fileURLToPath(import.meta.url)));
const variable = 'RATTLE_CLOUDFLARE_SESSION';
const library = ['core', 'os', 'access', 'global', 'alloc', 'heap', 'std'];

// Asks the session for a dev build. Gives `{ module }`, the Wasm bytes, or `{ message }` if the program doesn't compile, or nothing if there
// is no session or it can't tell.
export function askSession(root) {
  const address = process.env[variable];
  if (!address) return undefined;
  return new Promise((done) => {
    const socket = connect(address);
    let text = '';
    socket.setEncoding('utf8');
    socket.on('data', (part) => { text += part; });
    socket.on('error', () => done(undefined));
    socket.on('close', () => {
      try {
        const { module, errors, count } = JSON.parse(text);
        done(errors ? { message: describe(errors, count, dirname(root)) } : { module: Buffer.from(module, 'base64') });
      } catch {
        done(undefined);
      }
    });
    socket.write(`${JSON.stringify({ root })}\n`);
  });
}

// The errors as the compiler itself writes them.
export function describe(errors, count, source) {
  const shown = errors.map(({ text, file, line, column, end_line, end_column }) => {
    if (!file) return `error: ${text}\n`;
    const path = join(relative(process.cwd(), source), file);
    if (!line) return `error: ${text}\n --> ${path}\n`;
    let whole;
    try { whole = readFileSync(join(source, file), 'utf8').split('\n')[line - 1]?.replace(/\r$/, ''); } catch { /* It is gone since. */ }
    if (whole === undefined) return `error: ${text}\n --> ${path}:${line}:${column}\n`;
    // The columns count bytes. People count characters.
    const upTo = (end) => [...Buffer.from(whole).subarray(0, end - 1).toString()].length;
    const from = upTo(column), to = end_line === line ? upTo(end_column) : [...whole].length, margin = ' '.repeat(String(line).length);
    return `error: ${text}\n${margin}--> ${path}:${line}:${from + 1}\n${margin} |\n${line} | ${whole}\n${margin} | ${' '.repeat(from)}${'^'.repeat(Math.max(1, to - from))}\n`;
  });
  return `${shown.join('\n')}\nfound ${count} error${count === 1 ? '' : 's'}\n`;
}

// The compiler's process. It is started when it is first needed, and again if it ended.
class Compiler {
  constructor(home, cache, folder) {
    Object.assign(this, { home, cache, folder, last: 0, waiting: new Map(), turn: Promise.resolve() });
  }

  start() {
    const crates = [];
    const prebuilt = existsSync(join(this.home, 'lib/wasm32/std.rti'));
    let below = '';
    for (const name of library) {
      const path = prebuilt ? join(this.home, 'lib/wasm32', `${name}.rti`) : join(this.home, 'library', name, 'src/lib.rt') + below;
      crates.push(`${name}=${path}`);
      below += `,${name}`;
    }
    const child = spawn(join(this.home, 'bin/rattle'), ['build', '--serve', '--unproved', '--target', 'wasm32', '--cache', join(this.cache, 'session'),
      '--library-crates', library.join(), ...crates, `worker=${join(here, 'worker/src/lib.rs')}${below}`], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    const end = () => {
      if (this.child !== child) return;
      this.child = undefined;
      for (const done of this.waiting.values()) done(undefined);
      this.waiting.clear();
    };
    child.on('error', end);
    child.on('exit', end);
    child.stdin.on('error', end);
    createInterface({ input: child.stdout }).on('line', (line) => {
      let answer;
      try { answer = JSON.parse(line); } catch { return; }
      this.waiting.get(answer.id)?.(answer);
      this.waiting.delete(answer.id);
    });
    // Show each compiler disclaimer once per session.
    const notes = new Set();
    createInterface({ input: child.stderr }).on('line', (line) => {
      if (notes.has(line)) return;
      if (line.startsWith('note:')) notes.add(line);
      console.error(`rattle-cloudflare: ${line}`);
    });
  }

  // One build after the other, since a new one cancels the one that runs, which may be another Worker's.
  build(root) {
    const answer = this.turn.then(() => this.send(root)).catch(() => ({}));
    this.turn = answer;
    return answer;
  }

  async send(root) {
    if (this.closed) return {};
    if (!this.child) this.start();
    // The compiler requires an immutable source folder until it replies. An editor may save again mid-build.
    const id = ++this.last, output = join(this.folder, `${id}.wasm`), sources = join(this.folder, `src-${id}`);
    let answer;
    try {
      cpSync(dirname(root), sources, { recursive: true, verbatimSymlinks: true });
      answer = await new Promise((done) => {
        this.waiting.set(id, done);
        this.child.stdin.write(`${JSON.stringify({
          id, do: 'build', sources, output, level: 'dev', kind: 'program', main: 'app',
          crates: [{ name: 'app', root: basename(root), uses: [...library, 'worker'] }],
        })}\n`);
      });
    } finally {
      rmSync(sources, { recursive: true, force: true });
    }
    if (answer?.result === 'ok') {
      try {
        return { module: readFileSync(output, 'base64') };
      } finally {
        rmSync(output, { force: true });
      }
    }
    // It reads only the folder of the root, and refuses a file from elsewhere, which an ordinary build takes.
    if (answer?.result !== 'failed' || answer.errors.some(({ code }) => code === 'load' || code === 'internal')) return {};
    return { errors: answer.errors, count: answer.error_count };
  }

  async stop() {
    this.closed = true;
    const { child } = this;
    if (!child?.pid) return;
    const ended = once(child, 'exit');
    child.stdin.end();
    // It only has a cache to lose, whose files are whole or absent.
    child.kill('SIGKILL');
    await ended;
  }
}

export async function openSession(home, cache) {
  // The path of a socket has room for about 100 bytes, and some systems have long temporary folders.
  const usual = realpathSync(tmpdir()), parent = process.platform !== 'win32' && Buffer.byteLength(usual) > 80 ? '/tmp' : usual;
  // Only this user can open the folder, and so the socket.
  const folder = realpathSync(mkdtempSync(join(parent, 'rattle-dev-')));
  const address = process.platform === 'win32' ? `\\\\.\\pipe\\${basename(folder)}` : join(folder, 's');
  const compiler = new Compiler(home, cache, folder);
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on('error', () => {}); // The build that asked was stopped.
    createInterface({ input: socket }).once('line', async (line) => {
      try {
        socket.end(JSON.stringify(await compiler.build(resolve(JSON.parse(line).root))));
      } catch {
        socket.end('{}');
      }
    });
  });
  try {
    await new Promise((done, fail) => { server.once('error', fail).listen(address, done); });
  } catch (error) {
    rmSync(folder, { recursive: true, force: true });
    throw error;
  }
  compiler.start();
  return {
    address,
    async close() {
      server.close();
      await compiler.stop();
      rmSync(folder, { recursive: true, force: true });
    },
  };
}

// Runs `wrangler dev` with these words, and gives its exit code.
export async function dev(words, home, cache) {
  let wrangler;
  try {
    wrangler = join(dirname(createRequire(join(process.cwd(), 'package.json')).resolve('wrangler/package.json')), 'bin/wrangler.js');
  } catch {
    console.error('rattle-cloudflare: Wrangler is missing here. Run: npm install --save-dev wrangler');
    return 1;
  }
  const environment = { ...process.env };
  delete environment[variable];
  let session;
  if (home) {
    try {
      session = await openSession(home, cache);
      environment[variable] = session.address;
    } catch (error) {
      console.error(`rattle-cloudflare: each change compiles everything, as no compiler can wait for it: ${error.message}`);
    }
  }
  const child = spawn(process.execPath, [wrangler, 'dev', ...words], { stdio: 'inherit', env: environment });
  // Ctrl-C reaches Wrangler too, which ends in its own way.
  process.on('SIGINT', () => {});
  for (const signal of ['SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal));
  const [code, signal] = await new Promise((done) => { child.once('exit', (...how) => done(how)).once('error', () => done([1])); });
  await session?.close();
  return code ?? 128 + constants.signals[signal];
}
