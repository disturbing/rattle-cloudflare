// worker::Json and worker::JsonRef against JavaScript's JSON: a fixed set, and texts from a seeded generator, whole and damaged.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

// JSON_SEED=N runs the seed of a failure again.
const SEED = Number(process.env.JSON_SEED ?? 20261225);
const tool = fileURLToPath(new URL('../bin/rattle-cloudflare.mjs', import.meta.url));

// The body has the texts, each after its size. The answer has a line for each, as `write` puts no line break in its own.
const main = `use worker::{Error, Json, JsonRef, Request, Response, serve};
use std::borrow::Cow;

fn main() {
    serve(handle);
}

fn owned(value: &JsonRef) -> Json {
    match value {
        JsonRef::Null => Json::Null,
        JsonRef::Bool(value) => Json::Bool(*value),
        JsonRef::Number(number) => Json::Number(String::from(*number)),
        JsonRef::Text(text) => Json::text(text),
        JsonRef::List(items) => Json::List(items.iter().map(|item| owned(item)).collect()),
        JsonRef::Object(members) => {
            let mut all = Vec::new();
            for (name, value) in members.iter() {
                all.push((String::from(&name[..]), owned(value)));
            }
            Json::Object(all)
        }
    }
}

fn line(path: &str, text: &str) -> Result<String, Error> {
    match path {
        "/json" => Ok(Json::parse(text)?.write()),
        "/ref" => Ok(owned(&JsonRef::parse(text)?).write()),
        "/storage" => Ok(String::from(match JsonRef::parse(text)? {
            JsonRef::Text(Cow::Borrowed(_)) => "borrowed",
            JsonRef::Text(Cow::Owned(_)) => "owned",
            _ => "not a string",
        })),
        "/whole" => {
            let (one, other) = (Json::parse(text)?.as_i64(), JsonRef::parse(text)?.as_i64());
            Ok(if one == other { format!("{:?}", one) } else { String::from("they differ") })
        }
        _ => {
            let (one, other) = (Json::parse(text)?, JsonRef::parse(text)?);
            let mut found = Vec::new();
            for name in ["a", "b", "\\u{e9}\\n", "longer than most", "", "none"] {
                assert!(one.get(name).cloned() == other.get(name).map(|value| owned(value)));
                found.push(one.get(name).cloned().unwrap_or(Json::text("absent")));
            }
            let list = other.get("list").unwrap();
            assert!(one.at(0).is_none() && other.at(0).is_none() && list.get("a").is_none() && list.at(3).is_none());
            assert!(list.at(0).unwrap().as_bool() == Some(true) && list.at(1).unwrap().as_text() == Some("x\\"y"));
            assert!(list.at(0).unwrap().as_text().is_none() && list.at(1).unwrap().as_i64().is_none());
            Ok(Json::List(found).write())
        }
    }
}

fn handle(request: Request) -> Response {
    let mut out = String::new();
    let mut at = 0;
    while at < request.body.len() {
        let size = &request.body[at..at + 4];
        let size = u32::from_le_bytes([size[0], size[1], size[2], size[3]]) as usize;
        let text = String::from_utf8_lossy(&request.body[at + 4..at + 4 + size]).into_owned();
        match line(request.path(), &text) {
            Ok(value) => out.push_str(&value),
            Err(error) => out.push_str(&format!("error: {}", error.0)),
        }
        out.push('\\n');
        at += 4 + size;
    }
    Response::text(200, &out)
}
`;

let folder, worker;
before(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'rattle-cloudflare-')));
  mkdirSync(join(folder, 'src'));
  writeFileSync(join(folder, 'src/main.rs'), main);
  const build = join(folder, 'build/');
  const ended = spawnSync(process.execPath, [tool, 'build', join(folder, 'src/main.rs'), '--out', build],
    { encoding: 'utf8', env: { ...process.env, WRANGLER_COMMAND: '' } });
  assert.equal(ended.status, 0, ended.stderr);
  worker = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: build,
    modules: [
      { type: 'ESModule', path: `${build}shim.mjs` },
      { type: 'ESModule', path: `${build}host.mjs` },
      { type: 'CompiledWasm', path: `${build}app.wasm` },
    ],
    compatibilityDate: '2026-12-17',
    cf: {}, // No network lookup for this parser fixture.
  }));
});
after(async () => {
  await worker?.dispose();
  if (folder) rmSync(folder, { recursive: true, force: true });
});

async function ask(path, texts) {
  const parts = texts.flatMap((text) => {
    const bytes = Buffer.from(text), size = Buffer.alloc(4);
    size.writeUInt32LE(bytes.length);
    return [size, bytes];
  });
  const reply = await worker.dispatchFetch(`http://worker${path}`, { method: 'POST', body: Buffer.concat(parts) });
  const answer = await reply.text();
  assert.equal(reply.status, 200, answer);
  const lines = answer.split('\n');
  assert.equal(lines.pop(), '');
  assert.equal(lines.length, texts.length);
  return lines;
}

// Half of a surrogate pair can't be in UTF-8.
const whole = (value) => JSON.parse(JSON.stringify(value), (_key, inner) => {
  if (typeof inner === 'string') return inner.toWellFormed();
  if (inner === null || typeof inner !== 'object' || Array.isArray(inner)) return inner;
  return Object.fromEntries(Object.entries(inner).map(([name, member]) => [name.toWellFormed(), member]));
});
const read = (text) => { try { return { value: JSON.parse(text) }; } catch { return null; } };

// Each text is refused by all, or gives all the same value.
async function compare(texts, note = '') {
  for (const path of ['/json', '/ref']) {
    const lines = await ask(path, texts);
    texts.forEach((text, index) => {
      const wanted = read(text), what = `${path} ${JSON.stringify(text)}${note}`;
      if (wanted === null) return assert.match(lines[index], /^error: not JSON, at byte \d+$/, what);
      assert.doesNotMatch(lines[index], /^error/, what);
      assert.deepEqual(whole(JSON.parse(lines[index])), whole(wanted.value), what);
    });
  }
}

test('a fixed set reads as in JavaScript', async () => {
  const valid = ['null', 'true', 'false', '0', '-0', '10', '-1.5', '1e5', '1E+5', '1.25e-7', '""', '"a"', '[]', '{}', ' [ ] ', '\t{\r\n}\n',
    '[[],{},[[]]]', '{"a":{"b":[1,{"c":null}]}}', '{"a":1,"a":2}', '{"":0}', '{"__proto__x":1}', '"\u007f\u2028\u2029é漢😀"', '"é"', '[1 , 2\n,3]',
    '"\\"\\\\\\/\\b\\f\\n\\r\\t"', '"\\u0041\\u00e9\\u6F22\\ud83d\\ude00"', '"\\u0000\\u001f"', '"a\\nb\\nc"', '"\\\\"', '"\\\\\\""', '"é\\né"',
    '"\\ud83d"', '"\\ude00"', '"\\ud83dx"', '"\\ud83d\\n"', '"\\ud83d\\ud83d\\ude00"', '"\\ud83d\\u0041"', '"\\ude00\\ud83d"', '{"\\u0061\\n":1}'];
  const invalid = ['', ' ', 'nul', 'nulll', 'True', 'undefined', 'NaN', '+1', '01', '-01', '-', '.5', '1.', '1.e5', '1e', '1e+', '--1', '0x10', '1 2',
    '[', ']', '[1', '[1,', '[1,]', '[,1]', '[1 2]', '[1}', '{', '}', '{"a"', '{"a":', '{"a":1', '{"a":1,', '{"a":1,}', '{,}', '{a:1}', '{1:1}',
    '{"a" 1}', '{"a":1 "b":2}', '{"a":1]', '"', '"a', '"\\', '"\\"', '"\\x"', '"\\u"', '"\\u12"', '"\\u12g4"', '"\\ud83d\\u"', '"\\ud83d\\u12"',
    '"\\ud83d\\', '"a\nb"', '"\t"', '"\u0000"', '\u0000', '1\u0000', '\u00a01', '\ufeff1', "'a'", '[1,2]x', '1é', '-é', '[nulé]', '{"a\\x":1}', '{"é\\',
    '"\\é"', '"\\u00é"', 'tru', 'truE', '/**/1', '\v1'];
  for (const text of valid) assert.ok(read(text), text);
  for (const text of invalid) assert.equal(read(text), null, text);
  await compare([...valid, ...invalid]);
});

test('a text that ends early is refused, wherever it ends', async () => {
  const text = '{"a\\u00e9\\n":[1.5e-3,"é\\ud83d\\ude00\\\\",true,null,{"b":false}],"c":-0}';
  await compare(Array.from(text, (_, end) => text.slice(0, end)).concat(text));
});

test('an error says where it is', async () => {
  const wanted = { 'nul': 0, '[1,]': 3, '[1 2]': 3, '{"a":tru}': 5, '{"a" 1}': 5, '{1}': 1, '-x': 1, '1.x': 2, '1e+': 3, '1 x': 2, '"a': 2, '"é\n"': 3, '"a\\x"': 4, '"\\u00g0"': 5, '': 0, '"\\': 3 };
  for (const path of ['/json', '/ref']) {
    assert.deepEqual(await ask(path, Object.keys(wanted)), Object.values(wanted).map((at) => `error: not JSON, at byte ${at}`));
  }
});

test('numbers and names stay as they are written, and control characters are escaped', async () => {
  const same = ['-0', '1.0', '1E+05', '0.1000', '123456789012345678901234567890.5e-400', '{"b":1,"a":2,"b":3}', '"\\"\\\\\\n/é😀\u007f"', '"\\u0000\\u0008\\u0009\\u000d\\u001f"'];
  for (const path of ['/json', '/ref']) assert.deepEqual(await ask(path, same), same);
});

test('every control character has the same spelling in object keys and values', async () => {
  const controls = Array.from({ length: 32 }, (_, code) => String.fromCharCode(code)).join('');
  const input = JSON.stringify({ [controls]: 'é' + controls + ' 😀' });
  // Newline uses the short escape. Even tab, backspace, form feed and CR use four hex digits.
  const escaped = String.raw`\u0000\u0001\u0002\u0003\u0004\u0005\u0006\u0007\u0008\u0009\n\u000b\u000c\u000d\u000e\u000f`
    + String.raw`\u0010\u0011\u0012\u0013\u0014\u0015\u0016\u0017\u0018\u0019\u001a\u001b\u001c\u001d\u001e\u001f`;
  const expected = `{"${escaped}":"é${escaped} 😀"}`;
  for (const path of ['/json', '/ref']) assert.deepEqual(await ask(path, [input]), [expected]);
});

test('plain strings stay borrowed up to an escape, a control byte or the end', async () => {
  const prefix = 'é漢😀 '.repeat(1024);
  const plain = JSON.stringify(prefix);
  const escaped = `"${prefix}\\u0061"`;
  assert.deepEqual(await ask('/storage', ['""', plain, escaped]), ['borrowed', 'borrowed', 'owned']);
  const end = 1 + Buffer.byteLength(prefix);
  for (const path of ['/json', '/ref']) {
    assert.deepEqual(await ask(path, [plain, escaped]), [plain, JSON.stringify(prefix + 'a')]);
    const truncated = `"${prefix}`;
    const error = `error: not JSON, at byte ${end}`;
    assert.deepEqual(await ask(path, [truncated, truncated + '\0"', truncated + '\\']), [
      error, error, `error: not JSON, at byte ${end + 2}`,
    ]);
  }
});

test('128 levels are read, and no more', async () => {
  const deep = (levels, inner) => '['.repeat(levels) + inner + ']'.repeat(levels);
  const objects = (levels, inner) => '{"a":'.repeat(levels) + inner + '}'.repeat(levels);
  const fits = [deep(129, ''), deep(128, '1'), deep(128, '"a"'), objects(128, '1'), objects(128, '"a"')];
  const none = [deep(130, ''), deep(129, '1'), deep(129, '"a"'), objects(129, '1'), objects(129, '"a"'), '['.repeat(100_000)];
  for (const path of ['/json', '/ref']) {
    assert.deepEqual(await ask(path, fits), fits);
    assert.deepEqual(await ask(path, none), none.map(() => 'error: this JSON is nested too deeply'));
  }
});

test('whole numbers', async () => {
  const some = (n) => `Some(${n})`;
  const wanted = { '0': some(0), '-0': some(0), '7': some(7), '-12': some(-12), '99999999999999999': some('99999999999999999'),
    '999999999999999999': some('999999999999999999'), '-99999999999999999': some('-99999999999999999'), '-999999999999999999': some('-999999999999999999'),
    '1000000000000000000': some('1000000000000000000'), '9223372036854775807': some('9223372036854775807'), '-9223372036854775808': some('-9223372036854775808'),
    '9223372036854775808': 'None', '-9223372036854775809': 'None', '100000000000000000000000': 'None', '1.0': 'None', '1e3': 'None', '-1.5': 'None', '"1"': 'None', 'null': 'None' };
  const texts = Object.keys(wanted);
  assert.deepEqual(await ask('/whole', texts), texts.map((text) => wanted[text]));
});

test('members and items are found', async () => {
  const text = '{"b":[1],"\\u00e9\\n":2,"a":"\\t","a":4,"longer than most":{"none":0},"":null,"list":[true,"x\\"y",1]}';
  assert.deepEqual(await ask('/find', [text]), ['["\\u0009",[1],2,{"none":0},null,"absent"]']);
});

// ---- Texts from a generator

// mulberry32: the same numbers for the same seed, everywhere.
function random(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  const below = (n) => Math.floor(next() * n);
  return { below, pick: (all) => all[below(all.length)] };
}

const CHARACTERS = [...'abcXYZ019 /{}[]:,\'', '"', '\\', '\n', '\r', '\t', '\b', '\f', '\0', '\x1f', '\x7f', 'é', 'ß', '漢', '\u2028', '\uffff', '😀', '𝄞'];
const SHORT = { '"': '\\"', '\\': '\\\\', '/': '\\/', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\b': '\\b', '\f': '\\f' };

// Gives a text in two ways: as someone may write it, and as `write` does.
function generate({ below, pick }, depth) {
  const space = () => (below(4) === 0 ? pick([' ', '\n', '\r\n', '\t', '  ']) : '');
  const escaped = (char) => char.split('').map((unit) => {
    const code = unit.charCodeAt(0).toString(16).padStart(4, '0');
    return `\\u${below(2) ? code : code.toUpperCase()}`;
  }).join('');
  const string = () => {
    let source = '', written = '';
    for (let left = below(5) === 0 ? below(40) : below(9); left > 0; left--) {
      const char = pick(CHARACTERS), must = char < ' ' || char === '"' || char === '\\';
      source += must || below(8) === 0 ? (SHORT[char] && below(3) ? SHORT[char] : escaped(char)) : char;
      written += !must ? char : char >= ' ' || char === '\n' ? SHORT[char] : `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
    }
    return [`"${source}"`, `"${written}"`];
  };
  const digits = () => Array.from({ length: 1 + below(below(6) === 0 ? 25 : 4) }, () => below(10)).join('');
  const kind = below(depth === 0 ? 5 : 9);
  if (kind === 0) return Array(2).fill(pick(['null', 'true', 'false']));
  if (kind <= 2) {
    const number = `${pick(['', '-'])}${below(4) === 0 ? '0' : 1 + below(9) + (below(2) ? digits() : '')}${below(3) ? '' : `.${digits()}`}${below(4) ? '' : pick(['e', 'E']) + pick(['', '+', '-']) + digits()}`;
    return [number, number];
  }
  if (kind <= 4) return string();
  const [open, close] = kind <= 6 ? '[]' : '{}', sources = [], all = [];
  for (let left = below(7); left > 0; left--) {
    const name = kind <= 6 ? null : string(), value = generate({ below, pick }, depth - 1);
    sources.push(`${space()}${name ? `${name[0]}${space()}:${space()}` : ''}${value[0]}${space()}`);
    all.push(`${name ? `${name[1]}:` : ''}${value[1]}`);
  }
  return [`${open}${sources.join(',') || space()}${close}`, `${open}${all.join(',')}${close}`];
}

const note = `\nRun it again with JSON_SEED=${SEED}`;

test('generated texts are written as they were read', async () => {
  const source = random(SEED), pairs = Array.from({ length: 1500 }, () => generate(source, 5));
  for (const path of ['/json', '/ref']) {
    const lines = await ask(path, pairs.map(([text]) => text));
    pairs.forEach(([text, written], index) => assert.equal(lines[index], written, `${path} ${JSON.stringify(text)}${note}`));
  }
  await compare(pairs.map(([text]) => text), note);
});

test('damaged texts are refused when JavaScript refuses them', async () => {
  const source = random(SEED + 1), texts = [];
  while (texts.length < 4000) {
    const all = [...generate(source, 3)[0]];
    for (let left = 1 + source.below(2); left > 0; left--) {
      const at = source.below(all.length + 1);
      all.splice(at, source.below(2), ...(source.below(3) ? [source.pick([...CHARACTERS, ...'-+.eEtfnu'])] : []));
    }
    texts.push(all.join('').toWellFormed());
  }
  const refused = texts.filter((text) => read(text) === null).length;
  assert.ok(refused > 400 && refused < 3600, `${refused} of them are damaged${note}`);
  await compare(texts, note);
});
