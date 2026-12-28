// `rattle-cloudflare check`. The tests that prove need a release of disturbing/rattle that has the recorded proofs of its library:
// name its folder in RATTLE_CHECK. They take some minutes. Without it they are skipped, and say so.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { clauses, goals } from '../bin/check.mjs';

const repository = fileURLToPath(new URL('..', import.meta.url));
const rattle = process.env.RATTLE_CHECK;
const proves = { skip: rattle ? false : 'RATTLE_CHECK names no release with recorded proofs' };
// The proof of `worker` is made once for this file.
const cache = realpathSync(mkdtempSync(join(tmpdir(), 'rattle-check-cache-')));
after(() => rmSync(cache, { recursive: true, force: true }));

function folder(t, files) {
  const made = realpathSync(mkdtempSync(join(tmpdir(), 'rattle-check-')));
  t.after(() => rmSync(made, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(files)) {
    mkdirSync(dirname(join(made, name)), { recursive: true });
    writeFileSync(join(made, name), source);
  }
  return made;
}

function check(cwd, words = [], { tool = repository, env = {} } = {}) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(tool, 'bin/rattle-cloudflare.mjs'), 'check', ...words, ...(rattle ? ['--rattle', rattle] : [])],
    { cwd, encoding: 'utf8', env: { ...process.env, RATTLE_CLOUDFLARE_CACHE: cache, RATTLE_HOME: join(cache, 'none'), ...env } });
  return { status, stdout, stderr };
}

// A Worker whose handler gives the text of this expression.
const worker = (expression, more = '') => `use worker::{Request, Response, serve};\n${more}\nfn main() { serve(handle); }\n\nfn handle(request: Request) -> Response {\n    Response::text(200, &${expression}.to_string())\n}\n`;

function isRefused({ status, stdout, stderr }, ...expected) {
  assert.equal(status, 1, stderr);
  assert.doesNotMatch(stdout, /PROVED/);
  assert.match(stderr, /^(rattle-cloudflare: proving.*\n)?NOT PROVED: /);
  for (const text of expected) assert.ok(stderr.includes(text), `${text} isn't in:\n${stderr}`);
}

test('reads the clauses of a .rt file to show them', () => {
  assert.deepEqual(clauses(`#![dialect(Rust)]
/// ensures { nothing }
#[total]
pub fn a(n: u8) -> u8
    ensures small { elim n [ 0 ↦ { x = 1 } ] }
{ if n > 1 { 1 } else { n } }
fn b() panics_only_if { ⊤ } { }
`), [
    { name: 'a', line: 3, clause: '#[total]' },
    { name: 'a', line: 5, clause: 'ensures small { elim n [ 0 ↦ { x = 1 } ] }' },
    { name: 'b', line: 7, clause: 'panics_only_if { ⊤ }' },
  ]);
});

test('says in a line what a goal is about', () => {
  const said = 'error: `f` has goals\n --> src/a.rs:1:1\n    goal check_bound-then-x-allowed, line 2 : (..) → ..\n    goal returns-clause-small, line 3 : ..\n    goal odd, line 9 : ..\n';
  assert.deepEqual(goals(said, () => 'fn f() {\n    x[1]\n}'),
    ['src/a.rs:2: this index can be out of bounds\n    x[1]', "src/a.rs:3: the rule `small` isn't proved\n    }", "src/a.rs:9: the goal `odd` isn't proved"]);
});

test('is never a pass without a prover, a root or right arguments', (t) => {
  const made = folder(t, { 'src/main.rs': worker('1'), 'src/lib.rt': '' });
  const without = spawnSync(process.execPath, [join(repository, 'bin/rattle-cloudflare.mjs'), 'check'], { cwd: made, encoding: 'utf8', env: { ...process.env, RATTLE_HOME: join(made, 'none') } });
  assert.equal(without.status, 1);
  assert.match(without.stderr, /NOT PROVED: src\/main\.rs: a check needs a release of disturbing\/rattle that has the recorded proofs/);
  assert.equal(without.stdout, '');
  isRefused(check(made, ['src/other.rs']), "doesn't exist");
  isRefused(check(made, ['src/lib.rt']), 'the root has to be a .rs file');
  assert.equal(check(made, ['--wrong']).status, 2);
  assert.equal(check(made, ['--threads', '0']).status, 2);
});

test('proves examples/kv-json, and says what that leaves out', proves, () => {
  const { status, stdout, stderr } = check(repository, ['examples/kv-json/src/checked.rs']);
  assert.equal(status, 0, stderr);
  for (const text of ['PROVED: examples/kv-json/src/checked.rs', 'never panics', 'Axioms: none', 'stand-in', 'recorded proofs', 'The Wasm file', 'runtime/host.mjs', 'out of stack']) assert.ok(stdout.includes(text), text);
});

test('refuses the route of examples/kv-json that panics on purpose, and nothing else', proves, () => {
  const refused = check(repository, ['examples/kv-json/src/main.rs']);
  isRefused(refused, 'examples/kv-json/src/main.rs:13: this panics\n    panic!("asked to");');
  assert.equal(refused.stderr.match(/^examples\//gm).length, 1);
});

const planted = {
  'an index out of bounds': ['request.body[3]', 'this index can be out of bounds'],
  'an overflow': ['(request.body.len() as u8 + 1)', 'this can overflow'],
  'an unwrap of None': ['request.body.first().unwrap()', 'this `unwrap` can fail'],
  'a division by zero': ['(1 / request.body.len())', 'this can divide by zero, or overflow'],
  'a range past the end': ['&request.url[9..]', 'this range can be outside its slice, or cut a character of its text'],
};
for (const [name, [expression, reason]] of Object.entries(planted)) {
  test(`refuses ${name}`, proves, (t) => {
    isRefused(check(folder(t, { 'src/main.rs': worker(expression) })), `src/main.rs:6: ${reason}\n    Response::text(200, &${expression}`);
  });
}

test('refuses a panic in work for after the answer, and in another module', proves, (t) => {
  const main = `use worker::{Error, Request, Response, serve};
mod other;
fn main() { serve(handle); }
fn job(argument: Vec<u8>) -> Result<(), Error> { if argument.is_empty() { panic!("late") } Ok(()) }
fn handle(_: Request) -> Response { Response::text(200, "x").then(job, Vec::new()) }
`;
  isRefused(check(folder(t, { 'src/main.rs': main, 'src/other.rs': 'pub fn at(bytes: &[u8]) -> u8 {\n    bytes[0]\n}\n' })),
    'src/main.rs:4: this panics', 'src/other.rs:2: this index can be out of bounds');
});

test('proves owned Json lookups and refuses an unchecked type conversion', proves, (t) => {
  const main = `use worker::{Json, Request, Response, serve};
fn main() { serve(handle); }
fn handle(request: Request) -> Response {
    let fields = Json::object(vec![("GET", Json::text(request.path())), ("POST", Json::int(1))]);
    let flags = Json::List(vec![Json::Bool(true)]);
    if let (Some(flag), Some(value)) = (flags.at(request.body.len()), fields.get(&request.method)) {
        if flag.as_bool() == Some(true) {
            return Response::text(200, value.as_text().unwrap_or("missing"));
        }
    }
    Response::text(404, "missing")
}
`;
  const made = folder(t, { 'src/main.rs': main });
  const { status, stdout, stderr } = check(made);
  assert.equal(status, 0, stderr);
  assert.match(stdout, /^PROVED: src\/main\.rs/);
  writeFileSync(join(made, 'src/main.rs'), main.replace('unwrap_or("missing")', 'unwrap()'));
  isRefused(check(made), 'src/main.rs:8: this `unwrap` can fail');
});

test('proves JSON parsing, integer conversion and a binding call, and rejects an unchecked reply', proves, (t) => {
  const main = `use worker::{Binding, Error, Json, JsonRef, Request, Response, serve};
fn main() { serve(handle); }
fn job(_: Vec<u8>) -> Result<(), Error> { Json::parse("1")?; Ok(()) }
fn handle(request: Request) -> Response {
    let body = String::from_utf8_lossy(&request.body[..]);
    if let Ok(input) = JsonRef::parse(&body) {
        if let Some(count) = input.as_i64() {
            let reply = Binding::new("SERVICE").call("count", vec![Json::int(count)]).json();
            return Response::json(200, &reply.unwrap_or(Json::Null).write()).then(job, Vec::new());
        }
    }
    Response::text(400, "invalid count")
}
`;
  const made = folder(t, { 'src/main.rs': main });
  const { status, stdout, stderr } = check(made);
  assert.equal(status, 0, stderr);
  assert.match(stdout, /^PROVED: src\/main\.rs/);
  assert.ok(stdout.includes('Axioms: none'));
  assert.doesNotMatch(stdout, /compiler \(undefined\)/);
  writeFileSync(join(made, 'src/main.rs'), main.replace('unwrap_or(Json::Null)', 'unwrap()'));
  isRefused(check(made), 'src/main.rs:9: this `unwrap` can fail');
});

test('checks Worker registrations and refuses an unchecked queue access', proves, (t) => {
  const handlers = `use worker::{Batch, Email, Error, Json, Request, Response, Scheduled, Stream, Worker};

fn main() {
    Worker::new().fetch(handle).scheduled(tick).queue(batch).email(mail).tail(trace).run();
    Worker::new().fetch_streamed(stream).run();
}

fn handle(request: Request) -> Response { Response::text(200, request.path()) }
fn stream(request: Request, _: Stream) -> Response { handle(request) }
fn tick(_: Scheduled) -> Result<(), Error> { Ok(()) }
fn batch(input: Batch) -> Result<(), Error> { Ok(()) }
fn mail(_: Email) -> Result<(), Error> { Ok(()) }
fn trace(_: Json) -> Result<(), Error> { Ok(()) }
`;
  const made = folder(t, { 'src/main.rs': handlers });
  const { status, stdout, stderr } = check(made);
  assert.equal(status, 0, stderr);
  assert.match(stdout, /Axioms: none/);
  assert.match(stdout, /Runtime dispatch, registration order/);
  writeFileSync(join(made, 'src/main.rs'), handlers.replace('fn batch(input: Batch) -> Result<(), Error> {',
    'fn batch(input: Batch) -> Result<(), Error> { input.messages[0].ack()?;'));
  isRefused(check(made), 'this index can be out of bounds', 'input.messages[0]');
});

test('rejects the RPC test method that indexes a missing argument', proves, () => {
  isRefused(check(repository, ['examples/rpc/src/main.rs']), 'this index can be out of bounds', 'arguments.values[9]');
});

test('checks deferred jobs and rejects a panic inside wait_until', proves, (t) => {
  const later = worker('1', 'fn job(_: Vec<u8>) -> Result<(), worker::Error> { Ok(()) }')
    .replace('serve(handle);', 'worker::wait_until(job, Vec::new()); serve(handle);');
  const made = folder(t, { 'src/main.rs': later });
  const { status, stderr } = check(made);
  assert.equal(status, 0, stderr);
  writeFileSync(join(made, 'src/main.rs'), later.replace('Ok(())', 'panic!("bad job")'));
  isRefused(check(made), 'this panics', 'bad job');
});

test('proves the response status rule and refuses a planted 500', proves, (t) => {
  const made = folder(t, {});
  cpSync(join(repository, 'examples/rules'), made, { recursive: true, filter: (path) => !path.endsWith('build') });
  const { status, stdout, stderr } = check(made);
  assert.equal(status, 0, stderr);
  assert.ok(stdout.includes('`handle` ensures status_code { result.status ≡ 200 ⊎ result.status ≡ 404 }'), stdout);

  const file = join(made, 'src/handler.rt');
  const handler = readFileSync(file, 'utf8');
  const broken = handler.replace('Response::text(200,', 'Response::text(500,');
  assert.notEqual(broken, handler);
  writeFileSync(file, broken);
  isRefused(check(made), 'src/handler.rt:', "the rule `status_code` isn't proved", 'Response::text(500,');
});

test('proves webhook status rules and refuses to accept a missing signature', proves, (t) => {
  const made = folder(t, {});
  cpSync(join(repository, 'examples/signing/src'), join(made, 'src'), { recursive: true });
  const { status, stdout, stderr } = check(made);
  assert.equal(status, 0, stderr);
  for (const rule of ['missing', 'wrong_length', 'width', 'rejected', 'unavailable', 'accepted', 'verified', 'failed']) {
    assert.ok(stdout.includes(`ensures ${rule} {`), stdout);
  }

  const file = join(made, 'src/webhook.rt');
  const source = readFileSync(file, 'utf8');
  const broken = source.replace('None => respond(Ok(false))', 'None => respond(Ok(true))');
  assert.notEqual(broken, source);
  writeFileSync(file, broken);
  isRefused(check(made), 'src/webhook.rt:', "the rule `missing` isn't proved");
});

test('proves rules, and refuses a false one', proves, (t) => {
  const { status, stdout, stderr } = check(repository, ['examples/rules/src/main.rs']);
  assert.equal(status, 0, stderr);

  const made = folder(t, {});
  cpSync(join(repository, 'examples/rules'), made, { recursive: true, filter: (path) => !path.endsWith('build') });
  const limits = readFileSync(join(made, 'src/limits.rt'), 'utf8');
  const line = text => limits.split('\n').findIndex(row => row.includes(text)) + 1;
  assert.ok(stdout.includes('examples/rules/src/limits.rt:' + line('ensures at_least_all') +
    ': `largest` ensures at_least_all { specs.IsAtLeastAll result numbers.now }'));
  for (const rule of ['minimum', 'maximum', 'rounded_discount', 'least_bound']) {
    assert.ok(stdout.includes(`ensures ${rule} {`), stdout);
  }
  writeFileSync(join(made, 'src/limits.rt'), limits.replace('asked.max(1).min(100)', 'asked.max(1).min(101)'));
  isRefused(check(made), "src/limits.rt:" + line('asked.max(1)') + ": the rule `in_range` isn't proved");
  // A proof can't assume what it has to show.
  writeFileSync(join(made, 'src/limits.rt'), limits);
  const proofs = readFileSync(join(made, 'proofs/Lib.antt'), 'utf8');
  writeFileSync(join(made, 'proofs/Lib.antt'), proofs.replace(/ known i number found =[^]*$/, ' = ?\n'));
  isRefused(check(made));
});

test('shows where a contract allows a panic, and takes none in the root', proves, (t) => {
  const rules = '#![dialect(Rust)]\npub fn first(bytes: &[u8]) -> u8\n    panics_only_if { ⊤ }\n{\n    bytes[0]\n}\n';
  isRefused(check(folder(t, { 'src/main.rs': worker('rules::first(&request.body[..])', 'mod rules;'), 'src/rules.rt': rules })), 'src/main.rs:6: this can panic');
  const unused = check(folder(t, { 'src/main.rs': worker('1', 'mod rules;'), 'src/rules.rt': rules }));
  assert.equal(unused.status, 0, unused.stderr);
  assert.match(unused.stdout, /NOT proved, as your own contracts allow it[^]*src\/rules\.rt:3: `first` panics_only_if \{ ⊤ \}/);
  isRefused(check(folder(t, { 'src/main.rs': 'fn main()\n    panics_only_if { ⊤ }\n{\n    panic!("x")\n}\n' })), "this doesn't compile");
});

test('proves again only what an edit reaches, and keeps no stale pass', proves, (t) => {
  const made = folder(t, { 'src/main.rs': worker('request.body.len()') });
  assert.equal(check(made).status, 0);
  const proved = () => readdirSync(join(cache, 'check')).filter((name) => name.startsWith('worker-'));
  const before = proved();
  assert.equal(before.length, 1);

  const again = check(made);
  assert.equal(again.status, 0);
  assert.match(again.stdout, /nothing changed since it was proved, so no proof ran/);

  writeFileSync(join(made, 'src/main.rs'), worker('request.url.len()'));
  const edited = check(made);
  assert.equal(edited.status, 0, edited.stderr);
  assert.doesNotMatch(edited.stdout, /no proof ran/);
  assert.equal(edited.stderr, '');

  writeFileSync(join(made, 'src/main.rs'), worker('request.body[0]'));
  isRefused(check(made), 'this index can be out of bounds');
  isRefused(check(made), 'this index can be out of bounds');
  assert.deepEqual(proved(), before);
  assert.deepEqual(readdirSync(join(cache, 'check')).filter((name) => name.startsWith('partial-')), []);
});

test('refuses everything if `worker` has an error', proves, (t) => {
  const tool = folder(t, { 'app/src/main.rs': worker('1') });
  for (const name of ['bin', 'check', 'worker', 'toolchain.json', 'package.json']) cpSync(join(repository, name), join(tool, name), { recursive: true });
  const wire = readFileSync(join(tool, 'worker/src/wire.rs'), 'utf8'), wrong = wire.replace('if reply.is_empty() {', 'if false {');
  assert.notEqual(wrong, wire);
  writeFileSync(join(tool, 'worker/src/wire.rs'), wrong);
  isRefused(check(join(tool, 'app'), [], { tool, env: { RATTLE_CLOUDFLARE_CACHE: join(tool, 'cache') } }), "the `worker` crate isn't proved", '`wire-decode` has goals');
});
