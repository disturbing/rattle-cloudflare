# Benchmarks

The same Worker in Rattle, JavaScript, Rust, Go (TinyGo) and Python, asked the same five things. Every answer is checked: a Worker that gives
a wrong one ends the run.

| Request | What it does |
|---|---|
| `hello` | Answers with a fixed text: what a request costs before any work |
| `kv` | Reads 1 KB from KV |
| `json` | Parses 100 orders (27 KB), adds up what each of 10 customers spent, and answers with JSON |
| `primes` | Counts the primes below 1,000,000 with a sieve: whole numbers and memory |
| `mandelbrot` | 200 × 200 points, at most 100 steps each: floating point |

## Results

**On Cloudflare**, 2026-12-24: median / 90th percentile of the CPU time that it recorded, from 100 to 103 requests for each cell.

| ms of CPU for a request | hello | kv | json | primes | mandelbrot | Upload, gzipped | Startup |
|---|--:|--:|--:|--:|--:|--:|--:|
| JavaScript | < 1 / < 1 | < 1 / < 1 | < 1 / 1 | 6 / 11 | 3 / 3 | 1 KiB | not stated |
| **Rattle** | < 1 / 1 | 1 / 1 | 1 / 4 | 13 / 22 | 3 / 5 | 75 KiB | 29 ms |
| Rust | < 1 / < 1 | < 1 / 1 | < 1 / 1 | 4 / 6 | 3 / 4 | 82 KiB | 3 ms |
| Go (TinyGo) | 5 / 8 | 5 / 9 | 11 / 19 | 9 / 16 | 8 / 12 | 564 KiB | 17 ms |
| Python | 2 / 6 | 3 / 6 | 4 / 9 | 302 / 529 | 296 / 500 | 32 KiB | 524 ms |

**On one computer**, where a request can be measured more finely. Medians of five rounds in `workerd` 1.20261217.1 on an Apple M5 Max on 2026-12-24. The computer was busy with other work (load 70 to 65 on 18 cores).

| ms of CPU for a request | hello | kv | json | primes | mandelbrot | Upload, gzipped |
|---|--:|--:|--:|--:|--:|--:|
| JavaScript | 0.04 | 0.08 | 0.17 | 3.50 | 2.03 | 1 KiB |
| **Rattle** | 0.14 | 0.20 | 0.45 | 7.53 | 2.27 | 75 KiB |
| Rust | 0.06 | 0.11 | 0.18 | 2.62 | 2.07 | 82 KiB |
| Go (TinyGo) | 1.48 | 1.13 | 2.96 | 4.45 | 3.49 | 564 KiB |
| Python | 0.41 | 0.86 | 1.22 | 170 | 192 | 39 KiB |

The figures and every sample are in [`results`](results).

**All figures above are from before 2026-12-25,** when the compiler had another WebAssembly backend. Rattle alone, before and after, on the same
computer under load (54 to 62 on 18 cores), medians of five rounds:

| ms of CPU for a request | hello | kv | json | primes | mandelbrot | Upload, gzipped |
|---|--:|--:|--:|--:|--:|--:|
| Earlier backend | 0.16 | 0.23 | 0.45 | 7.53 | 2.29 | 75 KiB |
| Present backend | 0.14 | 0.20 | 0.37 | 3.73 | 2.15 | 101 KiB |

### Compact heap

For small JSON requests, try `rattle-cloudflare build --compact-heap`.
The single-thread allocator grows by small consecutive ranges. That leaves
less memory to clear between events. The host still resets the entire
instance. Keep the standard heap for the prime sieve and the incremental
development loop. See the [build and proof limits](../CONTRIBUTING.md#try-a-smaller-heap).

| Rattle | Standard JSON | Primes | Local startup | Gzipped bundle |
|---|--:|--:|--:|--:|
| Standard | 715 µs | 4,203 µs | 40 ms | 107,939 B |
| Compact | 483 µs | 4,574 µs | 30 ms | 95,711 B |

These measurements are for [v0.22.0](https://github.com/disturbing/rattle-cloudflare/releases/tag/v0.22.0),
before the benchmark added checked arithmetic. Current builds reject an order
with out-of-range totals with HTTP 400 and sort the orders to group customers.
Run the comparison again for current timings.

The compact build used **33% less CPU** for the standard orders, winning
all 19 comparisons. The sieve used **9% more CPU** in the compact build
and lost all 19. Both builds gave the same answers on all five workloads.

These are medians from [GitHub Actions](https://github.com/disturbing/rattle-cloudflare/actions/runs/52201707579)
on Linux x64, using Rattle `22a629a34`, Binaryen 134 and workerd 1.20261217.1.
The runner reversed the order each round. Startup measures process CPU
through the first correct `/hello` on 19 fresh processes per build, in
10 ms increments. The [samples](results/compact.json) call the compact
bundle `rattle`. Results depend on the machine. An Apple M5 Max under heavy
load had a smaller median JSON change, from 438 to 414 µs in 11 rounds.
These measurements describe local workerd only.

Run **Compare Worker heaps** in GitHub Actions, or run this from a clean
checkout after `npm ci`. The builds replace the generated benchmark bundles.

```sh
bash bench/build.sh rattle
mkdir -p bench/standard
cp -R bench/rattle/dist bench/standard/
bash bench/build.sh --compact-heap rattle
node bench/run.mjs --startup --rounds 19 --save comparison.json standard rattle
```

### Plain JSON strings

The parser now inlines the scan for the closing quote. It uses the zero
returned by `byte` at the end of the input to stop scanning. Sizing and
allocating a buffer for escapes happens in a separate function.

| Rattle | Standard JSON | Primes | Local startup | Gzipped Wasm |
|---|--:|--:|--:|--:|
| Before (`0c26687`) | 176 µs | 2,148 µs | 20 ms | 91,922 B |
| Inlined scan | 171 µs | 2,187 µs | 20 ms | 91,677 B |

These are medians of nine local rounds on an Apple M5 Max (load 2.7–2.8)
with Rattle `22a629a34`, Binaryen 134 and workerd 1.20261217.1. Startup is
process CPU through the first correct `/hello` in nine fresh processes per
build, at 10 ms resolution. The sieve code was unchanged and its sample
ranges overlapped.

The JSON difference was small, so we repeated just the standard orders,
targeting two seconds of CPU per sample and alternating which build ran first.
The new build used less CPU in 14 of 15 pairs, with a median of 167 µs
per request versus 172 µs before (about 3% less).

### JSON control escapes

The standard JSON response contains no control characters. To exercise the
escape writer, we also ran `/json` with 100 distinct customers, each with
one 100-cent item. Each name was a three-digit index (000–099) followed by
16 copies of `\tfield\tvalue\r\n`. That puts 4,800 tabs and carriage returns
in each response. Writing their hex escapes directly saved **37%** of the
request CPU time on this synthetic case.

| Rattle | Standard JSON | JSON with controls | Primes | Local startup¹ | Gzipped bundle |
|---|--:|--:|--:|--:|--:|
| Before (`51a533d`) | 422 µs | 1,188 µs | 3,446 µs | 30 ms | 100.8 KiB |
| Direct escapes | 401 µs | 750 µs | 3,375 µs | 30 ms | 100.3 KiB |

Request times are medians of seven local rounds on a busy Apple M5 Max with
Rattle `22a629a34`, Binaryen 134 and workerd 1.20261217.1. The standard JSON
and primes samples overlapped across builds, so we can't conclude those
workloads got faster. The gzipped Wasm module shrank from 92,444 to 91,922 bytes.

¹ Median process CPU through the first correct `/hello` response in nine
fresh workerd processes per build, with 10 ms resolution. This includes
server startup and doesn't measure Cloudflare isolate startup.

### Prime sieve

The sieve still counts all 78,498 primes below a million and crosses out
multiples starting at each prime's square. In the [Rattle Worker](rattle/src/main.rs),
`while let Some(slot) = composite.get_mut(multiple)` gives the loop both its
stopping condition and the slot to mark. The outer loop uses `get` the same
way. With this compiler, each loop now checks the index once in Wasm.

| Rattle | Primes | Standard JSON | Local startup¹ | Gzipped Wasm |
|---|--:|--:|--:|--:|
| Before (`0c26687`) | 4,527 µs | 574 µs | 30 ms | 91,922 B |
| Checked lookups | 3,551 µs | 528 µs | 30 ms | 91,870 B |

Median request CPU over nine rounds on an Apple M5 Max (load 87 to 98),
Rattle `22a629a34`, Binaryen 134 and workerd 1.20261217.1. The sieve used
less CPU in all nine pairs, with a **22% lower median**. The JSON code
was unchanged and its timings varied considerably. Compare builds within
this run because machine load differed from the earlier runs.

¹ Process CPU through the first correct `/hello`, measured as above.

## How it is measured

- **CPU time, not requests a second.** It is what Cloudflare bills and limits, and it depends less on what else the computer does.
- **The bundles are those that `wrangler deploy` uploads,** built as each language's own tools do for release: `wasm-opt -O3` for Rattle and Rust,
  TinyGo `-opt 2`.
- **Same algorithm, own libraries.** The two computations are written the same way everywhere. For JSON each language uses what its
  programmers would: `JSON.parse`, `serde_json`, `encoding/json`, `json`, and `worker::JsonRef` for Rattle.
- **On Cloudflare**, Wrangler's log has the CPU time of each request, in whole milliseconds. All five Workers are asked at the same time, 3 requests
  at once each. The log doesn't show every request, and which machines answer is up to Cloudflare, so a millisecond of difference means little.
- **Locally**, each bundle runs in plain `workerd`. The languages take turns for five rounds, and each sample is at least about half a second of CPU. KV is a stand-in
  that answers at once, and its cost counts for every language alike.

Read them with care:

- Local figures leave out costs that only Cloudflare's machines have. A new WebAssembly instance, for one, costs about 1 ms there and
  0.05 ms on a Mac.
- None of the figures say anything about the time until the answer, where the network counts most, nor about memory.
- Rattle panics on overflow, which Rust's release build and Go don't check. All of the compiled ones check indexes.
- Five small programs are not your Worker.

## Run it

Needs `npm install` in the repository, and for the other languages: `cargo install worker-build@0.9.0 --locked` with the
`wasm32-unknown-unknown` target, Go 1.26, TinyGo 0.45.0, and uv.

```sh
bench/build.sh                                   # all, or: bench/build.sh rattle javascript
node bench/run.mjs --save bench/results/local.json   # all, or: node bench/run.mjs rattle javascript
```

On Cloudflare, under names that start with `rattle-trial-bench`:

```sh
node bench/live.mjs deploy
node bench/live.mjs load      # up to five minutes; writes bench/results/live.json
node bench/live.mjs delete
```
