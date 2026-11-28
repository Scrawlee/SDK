# scrawlee (the package)

What Scrawls use to talk to Scrawlee, published on npm as `scrawlee` and served by Scrawlee at `https://www.scrawlee.com/sdk/v1.js`. Today it holds cloud data and rooms; other features go next to it as their own export (`import { cloud, other } from 'scrawlee'`), never inside `cloud`. `README.md` is the creators' documentation (what npm shows); this file is for agents working on the code.

Everything is in English: code, comments, docs, errors.

## Commands

- `npm ci` (Node 22.18 or newer to work on the package: the tests run TypeScript directly; the package itself runs anywhere)
- `npm run check` (TypeScript), `npm test` (unit tests with Node's runner, types stripped), `npm run build` (`dist/`)
- `node test/browser.mjs` after a build: the local mode in two tabs and the bridge, in Chromium (needs Playwright, not a dependency).

## Code map (`src/`)

- `index.ts`: the exports (`cloud`, the classes, the types). `react.ts`, `vue.ts`: `useCloud` and `useCloudMe` (React through `useSyncExternalStore`; React and Vue are optional peer dependencies, never bundled).
- `cloud/client.ts`: `Cloud` (`ready`, `ask`, `data`, `room`, `on`, `configure`), `Data` (a variable: `get`, `set`, `add`, `delete`, `watch`, `entries`, `ranking`, and the Svelte store contract), `Room` and `RoomState`. Chooses the link at the first call: the Scrawl page (iframe whose parent answers `hello`), outside (`<id>.scrawlee.me`), local (development hosts), or unavailable.
- `cloud/links.ts`: `BridgeLink` (`postMessage` with the parent at the site's origin only, messages marked `scrawlee: 'cloud'`) and `RemoteLink` (outside Scrawlee: reads with CORS and the read-only socket).
- `cloud/local.ts`: `LocalLink`, a Scrawlee in the browser for development (localStorage, BroadcastChannel between tabs, a person per tab in sessionStorage). Loaded only when used: a chunk on npm, `v1-local.js` next to `v1.js`.
- `cloud/consent.ts`: the local stand-in for the consent panel (shadow root).
- `cloud/rules.ts`: value checks and write rules. `cloud/yaml.ts`: `scrawlee.yml` read as Scrawlee reads it (local mode only).
- `cloud/types.ts`: the shapes (a checked config as Scrawlee sends it, `Me`, `Person`). `cloud/errors.ts`: `CloudError` and the error codes.

## The protocol

The frames are Scrawlee's cloud socket's (Scrawlee's `api/AGENTS.md`, § Cloud data), relayed by the Scrawl page (`web/src/lib/cloud.svelte.ts` in Scrawlee's repository): `hello`, `ask`, `grant`, `status`, `erased`, the socket commands (`sub`, `unsub`, `write`, `join`, `leave`, `send`, `state`) and `read {id, path}` for the reads the socket has no command for. Commands with an `id` get `{t: 'ok', id, ...}` or `{t: 'error', id, error: {code, message, details, retry_after}}`. A change on either side goes to both repositories in step, and stays compatible with the other side's previous release (Scrawlee and published Scrawls update at different times).

## Rules

- No runtime dependency. Dev dependencies pinned exactly.
- Nothing runs at import (pages are rendered on servers and at build time): the first call connects, in a browser only.
- `v1` changes only in compatible ways: a breaking change is a new major and a new `/sdk/v2.js`.
- The checks mirror Scrawlee's (`api/src/cloud/config.rs` `check` and `parse`, `api/src/cloud/data.rs` `apply`), with the same messages; Scrawlee checks everything again. `test/fixtures/*.expected.json` come from Scrawlee's own parser: when the file format changes there, add a fixture and generate its expected result with Scrawlee's code, never by hand.
- Copy stays generic: Scrawls are tools, apps and games; no "player", "save" or "score" in the package's own text.
- After a release, copy `dist/cdn/v1.js` and `dist/cdn/v1-local.js` into Scrawlee's `api/src/sdk/` (it serves them).

## Release

`npm version <patch|minor>`, then `npm publish` (runs check, tests and build first). The npm account and the `scrawlee` name belong to Scrawlee.
