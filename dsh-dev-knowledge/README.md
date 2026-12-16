# dsh-dev-knowledge

> Adapted from dsh-knowledge-canvas (MIT, Copyright (c) 2026 NeoHotaru).

**English** · [简体中文](README.zh.md)

A knowledge base for DeepSeek Harness that the model retrieves from **by judgement, not by similarity** — browsed as a library of bases, read as articles, and edited on a canvas from the left sidebar.

## Features

- Edit knowledge on a canvas: parent/child relationships, associations, four layouts, and resizable nodes.
- Collapse branches and reveal the path to search results. Long notes scroll; title-only nodes offer a reading preview.
- Choose full-text or on-demand injection per base, with individual node overrides.
- Review model edits and inspect which nodes were read, written or removed.
- Read session-scoped diaries as a notebook and reply from the sidebar.
- Attach images and files; choose on-demand or required attachment reading per workspace.
- Classify nodes into five content types (doc-rag / memory / rule / structured / code), four ownership layers (project / standard / global / rejected) and a verification state (unverified / verified / doubted / expired); layer keywords L1/L2/L3 are generated automatically.
- Two-tier retrieval: filter by layer/type/state/tag/keyword and prefilter on title/keywords/tags/aliases, then rank with BM25. Results carry type/layer/state badges, keywords, matched terms and snippets, and say whether the scan was complete.
- Ingest documents (`.md/.txt/.json/.csv/.html` or Office files) as one `doc-rag` node with the original stored under `assets/`.
- Write pipeline: content-hash dedup, same-layer/same-type conflicts queued in `pending.json`, append-only hash-chained event log (`events.jsonl`) and verification reviews.

[Usage manual](MANUAL.md) · [Changelog](CHANGELOG.md) · [GitHub Releases](https://github.com/Minamier/DSH-Plugin/releases)

## The problem

**You explain something, and the next conversation still does not know it — or worse, it thinks it does, and the note is stale.**

This is not a context-window problem. Measured in one workspace:

```
$ node report-kb-use.mjs
50 tool call(s) in the log, 1 session(s)
  写 13 次（ops / …）
  读 1 次（read-animation）
  ⚠ 先写后读：第一次写入之前没有读过
```

**13 writes, 1 read** — and that read was from a different base. Knowledge was *recorded* and never *used*. Recording is free: the model does it in passing. Using is the hard part: you have to know the entry exists, and which one still holds.

## What makes this different

Every node ends with a line beginning 「什么时候该想起它：」 — "when should this come to mind". That line is what the outline shows, so the model matches a situation rather than an embedding. When it picks wrong, you see the wrong node on the canvas and fix the sentence that misled it.

## On the panel

The panel has two levels: a **library** (a grid of base cards) and a **detail** view (reading / canvas).

| Where | What |
| --- | --- |
| Left sidebar 「中枢苏达」 | the entry; it takes over the main panel (the old right-pane 「知识库」 tab is gone) |
| Page header | eyebrow, title, one-line description; actions on the right (mark all read / next unread / revert / refresh) and a small activity dot |
| Toolbar | search (two-tier), upload document |
| Filter row | layer / type / verification state / base / keyword; on the right, the scope of the switches (default / this conversation) and the diary switch |
| One card per base | 16:10 cover (title + body preview), name, node count and update time, summary, tags, unreviewed count; hold to drag a card to reorder |
| `⋯` on a card | rename, delete (delete asks first) |
| Detail view | back → base name + meta + "show to model" switch + reading/canvas toggle; the reading view has a node list on the left and the article on the right |
| Canvas toolbar | zoom, fit, **width** (the whole base's default width), shape, locate-by-id |

| Gesture | Result |
| --- | --- |
| click a node | opens the editor; click again to close |
| Enter / Space (focused) | same, from the keyboard |
| Shift+Enter | start a link; Enter on the target finishes it |
| drag a node | moves it; the drop is written to `layout.json` |
| hold ~0.26 s then drag | draws a **link** (orange), not a re-parent |
| **Alt + drag a node** | makes the target its parent (grey line) |
| right-click a node | fold/expand, injection policy, new child, change history |
| title arrow on a branch | collapse or expand its descendants |
| right-click empty canvas | menu: new top-level node |
| drag a node out to the input box | hands that node to the conversation |
| the three handles | width, height, both |

Node size means three things in order: this node → the base's default → the canvas zoom. The toolbar's 「宽度」 is the second one.

**Reading** is the default view of a base: a node list indented by parent/child on the left, the full body on the right; the article header offers edit, send to conversation, revision history, mark read, retire or purge. On narrow panes the list stacks above the article.

**Canvas** keeps the original node graph: four layouts (layers, radial, staircase, compact), switching recomputes default placement, manual positions stay under your control. The canvas opens at 100%; press "fit" when the tree is larger — it no longer shrinks the whole base to unreadable.

Collapse a branch using its title arrow or context menu. Nested folds are remembered; search, locate and unread navigation reveal the target's ancestor path. The toolbar can expand everything or arrange visible nodes. Folding affects the canvas only, not model access or injection.

Long note bodies scroll independently and offer an Edit action. At title-only zoom levels, hovering or focusing a node opens a reading preview.

Search, filter and ingest: the search box calls the host two-tier search; a query or any filter switches the body to a result list with **base name, type/layer/state, keywords and a snippet**; clicking a result opens that base and locates the node. The filter row covers **layer**, **type**, **verification state**, **base** and **keyword**. **Upload document** ingests `.md/.txt/.json/.csv/.html` or Office files, storing the original under `assets/` and creating a `doc-rag` node. Node meta (type, layer, state, tags, keywords) is shown in the detail header and editable from the canvas node editor.

## Install

```bash
pnpm add dsh-dev-knowledge@latest
```

Run the command in the intended DSH profile directory. For manual installation, also add `dsh-dev-knowledge` to `dsh.profile.bundles` in that profile's package.json, preserving existing entries. A dependency alone does not apply the bundle patch. The DSH Add Plugin UI is the recommended installation path.

Source links also use the package name `dsh-dev-knowledge`. The bundle id, left-entry id, route prefix and data directory all use the new identifiers: `dsh-dev-knowledge`, `zhongshu-suda` and `.dsh-dev-knowledge`.

The entry is now the left sidebar item 「中枢苏达」 plus a main panel; the old right-pane 「知识库」 tab has been removed. The panel framework follows the Minimalism & Swiss Style visual language with host theme tokens, so it follows light and dark themes.

Restart DSH once after installing; the 「中枢苏达」 entry appears in the left sidebar. Panel-side changes need only a page reload; host-side changes (`index.js`, `lib/*`) need a restart — that distinction decides what you do after editing.

The first time you open a workspace, a base called 「怎么用这个知识库」 is seeded with everything the panel can do. It upgrades with each release, and nodes you edited are never overwritten.

Verified against DSH `0.3.0-rc.2`: workspace resolution prefers the `workingDirectory` service and falls back to `header.cwd`; the panel follows the 0.3 `ready`/`change` stream frames (old `changed` still accepted); the `/dsh-dev-knowledge` route declares `auth: 'required'`; and tools are registered inside `ctx.effect`. Details and the 0.3 contract table are in [COMPATIBILITY.md](COMPATIBILITY.md).

## Model tools

| Tool | What it does |
| --- | --- |
| `devkb_read` | read a base or a node; without `base`, list the bases |
| `devkb_search` | two-tier search (`query` + `layer`/`type`/`state`/`tag`/`keyword` filters); an empty query lists hot nodes |
| `devkb_list` | enumerate without keywords, filter by layer/type/state/tag/keyword, sorted by updated/created/title/hits |
| `devkb_create_base` | create a base with a root node. **Usable immediately** — no `devkb_select` needed |
| `devkb_write` | write or edit a node through the pipeline (dedup, conflict queue, classification, layer, state, keywords). The return carries the id it just created, ready to use as `parent` |
| `devkb_ingest` | ingest a workspace file (`path`) or text (`text`) as a `doc-rag` node, storing the original as an attachment |
| `devkb_verify` | record a verification verdict on a node (needs `by` and `evidence`); without `node`, verify the event chain and list the pending queue |
| `devkb_link` | connect two nodes, and say in one line why they are related |
| `devkb_remove_node` | mark a node removed (recoverable, not deleted) |
| `devkb_unlink` | remove an association; the nodes stay, the dashed line goes |
| `devkb_select` | switch a base on or off for this conversation |
| `devkb_remove_base` | mark a base removed (recoverable; the file is not deleted) |
| `devkb_show_images` | Hands a node's pictures to the model as images |

## Settings, per workspace

Settings → 知识库, one block per workspace: the workspace's path, a **记录调用过程** switch (off by default; when on, every tool call is logged and the panel shows 「正在检索 n3（…）」), and per-base index/full switches.

Each base has a full-text or on-demand default. A node may inherit that default or override it in the editor/context menu. Overrides are shared within the workspace and affect only that node. Indexes still consume context; full-text limits and large-base behavior are described in [the manual](MANUAL.md). Attachment reading is a separate setting.

The workspace list is **the directories in the session list ∪ the directories on disk that have `.dsh-dev-knowledge/`** — the second set is recovered from `$DSH_HOME/sessions/`, where each session has a directory named after its workspace path with separators turned into `-`.

## Diary mode (optional)

For people who do not want to organise notes — they want something to remember. A switch at the top of the panel, **per conversation**.

With it on, that conversation writes an entry of its own when a stretch of talk reaches a place worth keeping. Not daily. Not in other conversations.

- **One per conversation**: `diary-<hash>.json`. The switch is per conversation and so is the data — another conversation in the same workspace neither sees it nor can read it.
- **Stored sealed** (AES-256-GCM). A model that `cat`s the file gets base64.
- **The prompt gives conventions, not a voice.** The persona is yours; the plugin does not write letters on your behalf.

Diaries open as a notebook with a monthly catalog, page navigation and revision history. Switch to the canvas to edit. A sidebar reply sends your text and an excerpt of that page to the current conversation, without replacing the composer draft; reply records are stored separately from the diary.

## What it will not do

- **It is not a chat log.** Nothing is captured automatically; only what you or the model explicitly write.
- **It does not sync anywhere.** Everything is under `<workspace>/.dsh-dev-knowledge/`, plain JSON: open it in Notepad, commit it, copy the folder. No account, no server.
- **The diary's sealing stops accidents, not readers.** The key is derived from the base name, so anyone who reads this source can decrypt. Stopping a model that goes looking needs a key that never touches the disk — a password or an OS credential — which is a different design.
- **It does not write a persona.** Diary mode injects writing conventions, not a tone.
- **No vector search.** Search is a two-stage prefilter + BM25 inverted index (Chinese tokens are single chars and bigrams); no embeddings, no vector store. The model can still retrieve by trigger lines and hierarchy.

## Where the files are

```
<workspace>/.dsh-dev-knowledge/
├── <base id>.json        one file per base: nodes (type/layer/state/keywords), links, seed fingerprint
├── events.jsonl          append-only hash-chained write/review events (source of truth)
├── pending.json          deferred conflict queue (not a base; the panel and tools ignore it)
├── selection.json        which bases this workspace reads, how they are injected, call logging
├── layout.json           positions, widths, shapes, colours
├── .sessions/<id>.json   this conversation's own switches (including the diary and names)
├── assets/               attachments and ingested document originals
└── activity.log          tool-call records, only while call logging is on
```

- **Host** (`index.js`, `lib/*`): injection, tools, routes, the seeded tutorial, the diary conventions.
- **Panel** (`client.js`): canvas, gestures, editor, settings. **It reads those JSON files directly**, not through the host — so when the panel "cannot see a base", check what it read, not what the host answered.
- In on-demand mode, the outline carries titles, summaries and trigger lines; bodies are fetched with `devkb_read`. Full-text mode includes the selected bodies within its limits.

### For contributors

- `npm run check:all` runs the static checks (client loading, scope, action cross-check, identifiers, TDZ, props, promise, duplicate keys, placement), the public-tree check, and every test script (`test-store`, `test-brain`, `test-tools`, notebook, diary, canvas, cold-session, mixed-injection, state-locks, subtrees, left-entry, bundle-install, panel-listing, panel-route, demo-seed, and `test-compat-03`; the count is what the run prints). `test-compat-03` is the DSH 0.3 regression suite and pairs every key check with a deliberately broken sample. Design and verification standards live in [DESIGNER.md](DESIGNER.md).
- **Change a gesture, change the tutorial line that describes it** (`lib/seed.js`, the table at the top), or the tutorial describes something that does not exist.
- The tutorial is recognised **by content** (whichever base shares most of the seed's node ids), not by file name — that rule came from three workspaces keeping it under three different names.

## Development

```bash
npm run check:all     # static checks + public tree + every test
npm run check         # static checks only
npm test              # tests only (including test-brain / test-tools / test-compat-03)
node scripts/prepublish-check.mjs   # publish preconditions
```

Publishing needs a real terminal (2FA needs a TTY), and after publishing the version stays `Validating` until npm's automated review finishes:

```bash
cd <this repo>
npm publish --registry https://registry.npmjs.org
```

While it is `Validating`, `registry.npmjs.org/.../<version>.tgz` returns 404 — that is not a failed publish.

## License

MIT

## Attachment reading policy

DSH Settings → Knowledge base offers a per-workspace choice, independent of index/full-body injection:

- **On demand (default):** reading a node or base lists attachment paths and sizes, without file content or images. Pass `attachment` to `devkb_read` with `base` and `node` to fetch one referenced file. Text supports `offset` and `limit`, measured in characters, up to 8,000 per call. `devkb_show_images` remains available.
- **Required:** reading a node or base includes supported text and Office content (up to 8,000 characters per file) and up to 6 pictures per call. Continuation instructions identify omitted content. This uses more tokens and does not guarantee model attention.

Unsupported formats, including PDFs and archives, retain their paths for another reader. Missing files and image delivery failures are reported. This policy affects knowledge tools; manually dragging nodes into chat still sends session attachments. Preferences survive restarts and other knowledge settings changes.
