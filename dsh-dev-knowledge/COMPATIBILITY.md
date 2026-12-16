# Compatibility

## Which DSH versions this works on

**Floor: `0.0.1-rc.1`** — the earliest published version, measured rather than assumed.

Measured with `probe-compat.py` over **all 35 published versions** of `@deepseek-ai/dsh-tools`
(DSH publishes its whole monorepo at one version, so the tool package carries the real series).
Every member this plugin uses is present from the first release:

| member | where it is declared | evidence at `0.0.1-rc.1` |
|---|---|---|
| `ctx.tools.register` | `@deepseek-ai/dsh-tools` | `register(definition: ToolDefinition): () => void;` |
| `ctx.on('tools/post-execute')` | `@deepseek-ai/dsh-tools` | `'tools/post-execute'(this: Scoped<ToolRegistry>, exec: ToolExecution, result: …, next: …)` |
| `ctx.systemPrompt.section` | `@deepseek-ai/dsh-system-prompt` | *"Unique name — a duplicate registration throws (see `SystemPrompt.section`)"* |
| `ctx.systemPrompt.context` | `@deepseek-ai/dsh-system-prompt` | declared alongside `section` |
| `ctx.sessions.get` | `@deepseek-ai/dsh-session` | present in the service's declarations |
| `ctx.effect` · `ctx.get` | `@deepseek-ai/cordis` | core cordis plugin API |

**This plugin calls no internal method.** It reached that state by removing a debug probe that had been
reading `ctx.tools.dispatchToolBody`, `contentProjectors`, `prepareExecution` and `finishScheduledExecution`.
Those are not part of any published contract, and their presence would have made the table above impossible:
you cannot state a floor for a method whose signature may change without notice.
`dsh-read-animation` documents the same hazard, and it *does* wrap internals — so its floor is a far weaker
claim than this one.

## Verified on DSH 0.3 (`0.3.0-rc.2`)

Measured on 2026-12-16 against the running DSH `0.3.0-rc.2` host and client bundles, from the plugin's own
source and the Web GUI at `http://127.0.0.1:61366`. Each row is guarded by `test/test-compat-03.mjs`
(run by `npm run check:all`, 26 checks + 10 deliberately broken samples):

| area | 0.3 contract observed | plugin handling |
|---|---|---|
| workspace directory | `workingDirectory` service exposes `get(session)` and returns the live directory; `session.header.cwd` stays the directory the Session was created in | `sessionWorkspace(subject, ctx)` in `lib/session.js` prefers `ctx.get('workingDirectory').get(session)` and falls back to `header.cwd` (service missing, throwing, or empty). Used by `lib/tools.js`, `lib/routes.js`, and `index.js` warmers / `systemPrompt` providers |
| SessionStore | `ctx.sessions` has only `get(id)` and `list()`; no `create` / `resume` / `fork` | plugin calls only `get` and `list` (route workspace lists and state) |
| tools lifecycle | tool registrations should be tied to the plugin scope; `tools/post-execute` receives an execution whose tool name and arguments are `exec.name` / `exec.arguments` | all 13 `ctx.tools.register` calls are wrapped in `ctx.effect(..., 'dev-knowledge: tool <name>')`; the post-execute rule reads `describeArgs([exec?.name, exec?.arguments])` (the 0.2 `[exec]` shape no longer matches) |
| WebRoute auth | `webServer.register` routes default to `auth: 'required'` | the `/dsh-dev-knowledge` prefix route states `auth: 'required'` explicitly; an unauthenticated GET of `/` or `/dsh-dev-knowledge/state` returns HTTP 401 |
| slots and standard props | `sidebar.panellist` (list), `main` (keyed), `settings.section` (list) still exist; `useSessions` is `SnapshotSelectorHook<SessionListState>` | slots registered as before (entry id `zhongshu-suda`, order 30, label 「中枢苏达」); `MainPanel` resolves the main-retained Session and renders `/dsh-dev-knowledge/panel?session=<id>` |
| workspaceFiles | `list` / `read` / `changes` signatures unchanged | calls unchanged; only the `changes` frame consumer changed |
| changes stream | frames are `{kind:'ready'}` then `{kind:'change', change:{absolutePath, version\|absent:true}}`; older hosts sent flat `{kind:'changed'}` | accepts `change` and legacy `changed`, ignores `ready` and unknown frames; 250 ms coalesce then `setTick`; directory watch does not dedupe by `version`; prefers `remote.$stream({ name, open, ended })` and falls back to iterating `changes()` when unavailable/throwing |
| RemoteResult | `ok: false` carries an `error`; older shape may return the value directly | `unwrap()` throws `result.error` on `ok: false` and keeps the legacy shape working |

Verified behaviour in the real GUI: the left entry 「中枢苏达」 opens the main panel; a base created with
`devkb_create_base` (written to `<workspace>/.dsh-dev-knowledge/`) is read back by `devkb_read` and appears
in the panel after the iframe remounts. The `/panel` iframe loads once per mount and does not remount on
knowledge-file changes; its edit/new buttons are demo-only (in-memory), while real writes go through the
host routes or `devkb_*` tools. Subagent sessions are still refused by `devkb_write`'s subagent guard.

## What this does not claim

- **Type declarations present ≠ same behaviour.** The probe reads `.d.ts` files. A version can declare a
  member and implement it differently; nothing here would see that.
- **One version had no data**: `0.2.1-alpha.4` failed to download (an SSL error, not a missing member). It is
  reported as NO DATA rather than as a pass — a version that could not be fetched is not a version that
  passed.
- **No upper bound.** There is no promise about future DSH versions. The members above are published API, so
  breakage should be announced rather than silent — but that is an expectation, not a guarantee.

## If a DSH release breaks it

First run the plugin's own suite and the 0.3 regression guards:

```sh
npm run check:all               # static checks + all tests
node test/test-compat-03.mjs    # 0.3 contract guards + negative controls
```

Then re-run the probe:

```sh
python probe-compat.py            # walks every published version
python probe-compat.py --from 0.2.1   # or from a given version onward
```

It prints one line per version — `OK`, `missing` with the member names, or `NO DATA` — and the first version
where every member is present.
