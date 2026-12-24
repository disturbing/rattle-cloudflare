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

**On Cloudflare**, 2026-12-24: median / 90th percentile of the CPU time that it recorded, from 35 to 109 requests for each cell.

| ms of CPU for a request | hello | kv | json | primes | mandelbrot |
|---|--:|--:|--:|--:|--:|
| JavaScript | < 1 / < 1 | < 1 / < 1 | < 1 / 1 | 8 / 14 | 3 / 7 |
| **Rattle** | 2 / 31 | 1 / 3 | 4 / 24 | 12 / 26 | 5 / 7 |
| Rust | < 1 / 3 | 1 / 2 | 1 / 2 | 4 / 8 | 3 / 5 |
| Go (TinyGo) | 6 / 18 | 6 / 12 | 12 / 33 | 13 / 26 | 8 / 17 |
| Python | 4 / 10 | 4 / 11 | 9 / 14 | 306 / 455 | 307 / 516 |

**On one computer**, where a request can be measured more finely. Medians of five rounds in `workerd` 1.20261217.1 on an Apple M5 Max on 2026-12-24. The computer was busy with other work (load 91 to 60 on 18 cores).

| ms of CPU for a request | hello | kv | json | primes | mandelbrot | Upload, gzipped |
|---|--:|--:|--:|--:|--:|--:|
| JavaScript | 0.05 | 0.10 | 0.15 | 3.60 | 2.07 | 1 KiB |
| **Rattle** | 0.15 | 0.24 | 0.79 | 7.79 | 2.28 | 73 KiB |
| Rust | 0.07 | 0.15 | 0.21 | 2.71 | 2.19 | 82 KiB |
| Go (TinyGo) | 1.60 | 1.25 | 3.12 | 4.92 | 3.37 | 564 KiB |
| Python | 0.50 | 0.88 | 1.25 | 180 | 195 | 39 KiB |

The figures and every sample are in [`results`](results).

## How it is measured

- **CPU time, not requests a second.** It is what Cloudflare bills and limits, and it depends less on what else the computer does.
- **The bundles are those that `wrangler deploy` uploads,** built as each language's own tools do for release: `wasm-opt -O3` for Rattle and Rust,
  TinyGo `-opt 2`.
- **Same algorithm, own libraries.** The two computations are written the same way everywhere. For JSON each language uses what its
  programmers would: `JSON.parse`, `serde_json`, `encoding/json`, `json`, and `worker::JsonRef` for Rattle.
- **On Cloudflare**, Wrangler's log has the CPU time of each request, in whole milliseconds. All five Workers are asked at the same time, 4 requests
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
node bench/live.mjs load      # about a minute and a half; writes bench/results/live.json
node bench/live.mjs delete
```
