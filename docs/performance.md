# Performance

The same Worker in five languages, on Cloudflare: the CPU time that it recorded for a request, median / 90th percentile, in whole milliseconds. About 100
requests for each cell. Lower is better.

| ms of CPU for a request | hello | kv | json | primes | mandelbrot | Upload, gzipped | Startup |
|---|--:|--:|--:|--:|--:|--:|--:|
| JavaScript | < 1 / < 1 | < 1 / < 1 | < 1 / 1 | 6 / 11 | 3 / 3 | 1 KiB | not stated |
| **Rattle** | < 1 / 1 | 1 / 1 | 1 / 4 | 13 / 22 | 3 / 5 | 75 KiB | 29 ms |
| Rust | < 1 / < 1 | < 1 / 1 | < 1 / 1 | 4 / 6 | 3 / 4 | 82 KiB | 3 ms |
| Go (TinyGo) | 5 / 8 | 5 / 9 | 11 / 19 | 9 / 16 | 8 / 12 | 564 KiB | 17 ms |
| Python | 2 / 6 | 3 / 6 | 4 / 9 | 302 / 529 | 296 / 500 | 32 KiB | 524 ms |

**These were measured with the compiler's earlier WebAssembly backend.** With the present one, on one Mac, `primes` takes half the time (3.7 ms
instead of 7.5), `json` a fifth less and `mandelbrot` about the same, and the upload has 101 KiB instead of 75.

- **Requests that do little** cost about what they do in Rust.
- **JSON** takes more time than in JavaScript and Rust, most of all in the slowest requests.
- **Whole-number loops with many index checks,** as in `primes`, are the weak spot: 2 times JavaScript's time and 3 times Rust's.
- **Floating point** is on a par with both.
- **TinyGo and Python** need more CPU time, except that TinyGo is faster in `primes`.
- **Startup** is longer than in Rust, since a Worker runs once before its first request. That request is then as fast as in Rust.

CPU time is not the time until the answer, where the network counts most. The [roadmap](../GOALS.md) has what should make Rattle faster. Finer
figures from one computer, every sample, the code, and how to run it again are in [`bench`](../bench/README.md).
