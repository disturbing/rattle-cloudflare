# Goals

New goals are small Rattle crates in this directory, one for each goal. The earlier goals, with numbers such as G-001, are in [GOALS.md](../GOALS.md), which the [roadmap](https://roadmap.rattled.dev/disturbing/rattle-cloudflare?view=progress) reads. It doesn't read this directory yet.

A goal is approved by merging it. Propose it as a draft pull request with nothing else in it.

## A goal

`goals/stream_uploads/src/lib.rt` says what is true in the end, and names the parts in the order of the work.

```rattle
//! A Worker can pass a large upload on to R2 without holding it in memory.
pub const PRIORITY: u32 = 1;

pub mod body;

pub mod example; // needs body
```

Each part has a file, such as `goals/stream_uploads/src/body.rt`.

```rattle
//! Reads the body of a request piece by piece.
//! Scope: worker/src/request.rs, runtime/host.mjs
pub fn tested() {
    todo!("`node --test test/goals/stream_uploads_body.test.mjs`")
}
```

`goals/stream_uploads/BUILD.bazel` lists the open parts. Bazel isn't used here, but programs read this list.

```python
rattle_library(
    name = "stream_uploads_goal",
    unproved = [
        "body",

        "example",
    ],
    deps = [],
)
```

- **The test comes with the goal,** in `test/goals/`, and fails until the part is done. `npm test` doesn't run that directory. If the test needs a built Worker, it builds it.
- **`Scope`** names the files where the work happens. Leave out files that many parts touch with a line, such as `docs/guide.md`.
- **A mark** may stand behind a module: `// needs A, B`, `// a person` or `// paused`.
- The empty lines between two names let two finished parts merge.
- A contract with `ensures` can't be a part yet, because nothing here proves a goal crate. See `prove` in [SETTINGS](SETTINGS).

## Finish a part

Do the work and run the part's command. Then remove its file, its line in `lib.rt`, its name behind each `needs` and its name in `unproved`. When a goal has no parts left, another pull request removes its directory and moves its tests from `test/goals/` to `test/`.
