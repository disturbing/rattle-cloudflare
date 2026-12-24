# A Cloudflare Worker in Rattle

The code is `src/main.rs`: Rattle, which is like Rust, but without crates or `async`. Before you change it or `wrangler.jsonc`, read the skill
`rattle-worker`, in `.agents/skills/rattle-worker/SKILL.md`.

- `npm run dev` runs it here, and takes each change in `src` without a restart.
- `npx wrangler deploy --dry-run` checks it.
- `npm run deploy` puts it on Cloudflare. Ask first.
