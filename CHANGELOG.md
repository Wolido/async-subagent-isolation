# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.16.0] - 2026-12-07

### Added

- Rex / OSC 7501 program status bridge (`src/program-status.ts`): pi core reports `done` at `agent_settled`, so while async subagent tasks are still in flight a Rex terminal block read pi as finished. The extension now shadows core's program status and takes over the root record: while the main agent is settled and background tasks remain it reports `working` — with `N subagents running` (or `1 subagent running`), and `completed/total subagents · N running` once some tasks have finished — then restores the main agent's own `done` / `idle` / `error` (carrying the first line of the error text) once the in-flight count reaches zero. A new top-level `rexProgramStatus: false` in `subagent-isolation.json` (user and project level, same lookup as `dispatch`) turns the bridge off, as does `PI_PROGRAM_STATUS=0`; both default to enabled, the bridge is TUI-only, and all wiring is best-effort: a failing status write can never break dispatch, completion or shutdown.

### Fixed

- Program status writes are deferred and coalesced instead of inline: the actual `stdout` write lands from a one-shot `setImmediate` flush, after the current event-loop stack and microtasks are drained, so core's own same-tick `agent_start` / `agent_settled` report is written first and the extension's `working` overwrites it afterwards. Previously the extension wrote synchronously inside the same event handler and core's `done` immediately overwrote it, leaving a Rex block on `done` for the whole background run. Several status transitions inside one tick coalesce into a single write of the final status, and disabling the channel or `reset()` drops any queued report without leaving a handle behind.

- Boundary notes: nothing is written while a run is active, while a **blocking** dialog opened by an extension is open (`ui_prompt_start` / `ui_prompt_end`), or while core is compacting (writes happen only at state transitions — dispatch, task finish, run start / settle, compaction, dialog open / close — with no periodic re-writes and no polling). Non-blocking pickers (`/subagent-config` select / input wrappers, task pickers) produce no core `blocked` report but are still treated as an open dialog, so the in-flight count may stay briefly stale while one is open and is written back as soon as the picker closes; read-only full-screen viewers (`/subagent-result`, `/subagent-watch`) are excluded from that window.

## [1.15.2] - 2026-11-17

### Changed

- **Breaking:** omitting the `skills` field from an agent definition's frontmatter now loads no skills, identical to `skills: []`. The child process now always passes `--no-skills`, and each listed skill is loaded with its own `--skill`. Previously a missing `skills` field skipped `--no-skills`, so the child fell back to pi's default full skill discovery and received every available skill. To give a subagent any skill, list it explicitly in `skills`. Docs (README and ADVANCED, both languages) now state the new semantics, including that deleting the `skills` key line through `/subagent-config` leaves the agent with no skills instead of restoring the default full set.

## [1.15.1] - 2026-11-16

### Changed

- The progress widget now collapses each row's taskId by default: a row shows the first 8 characters plus `...` (e.g. `019ffdd3...`) instead of the full 36-character id. A taskId is a uuid v7, so its first 8 hex characters are the high 32 bits of the 48-bit millisecond timestamp — tasks dispatched within the same ~65.5-second window necessarily share that prefix, and parallel dispatch is the norm. When two visible rows collide, every row in that frame switches to the first 8 characters plus `...` plus the last 4 (e.g. `019ffdd3...bd60`), so labels stay distinguishable and equal length. Left-clicking the uuid cell toggles that row between collapsed and the full 36-character id; the expansion is keyed by taskId, survives the 1 Hz refresh, and is cleared when the task is unregistered. Left-clicking the agent name still opens the task in the web viewer. Docs (README and ADVANCED, both languages) now show the collapsed row and explain that the full id must be expanded before copying it for `/subagent-watch`, `/subagent-result` or `/subagent-cancel`.

## [1.15.0] - 2026-11-05

### Added

- The `subagent` tool gains `action="peek"`: a one-shot, read-only snapshot of mid-flight state that never waits and never polls. With a `taskId` it prints at most 8 lines for that task, in a fixed order with missing items skipped — relative elapsed/idle durations and rounds in the header, a 120-character `派单` dispatch summary, a `自述` self-report (the last assistant message's text, falling back to the first sentence of its thinking, truncated to 60 characters, omitted when empty), the last three tool calls with an argument summary (values truncated to 40 characters), touched files with counts, a `失败` failure count (tool results with `isError`, omitted at 0), the current status word, and deterministic warnings (the same file edited 3+ times in a row, a read-only streak past 20 rounds, more than 8 distinct files touched, idle over 5 minutes, a silent tool-result ending). Without a `taskId` it lists every running task plus every task finished in this process, one line each, ascending by `startedAt`. Output is facts only: peek never says whether a task is drifting and never calls an LLM to summarize. When the in-process registry is empty after a restart or `/reload`, a `taskId` falls back to the task's on-disk session file, reading only the 64KB head and 2MB tail, and reports the status word as `未知（无内存数据）`. The old "no query, nag or status action" wording was replaced by "do not use peek to wait or to poll", and peek is added to the action list in the tool description and prompt guidelines.
- Peek gains a `detail` parameter (peek only, default `"brief"`); `detail: "tail"` appends an `— 原文 —` section after the brief with the last 2 messages, 150 characters each.

### Changed

- Peek with a `taskId` now prefers the in-memory completed-task records before falling back to disk: a task that finished inside this process is found in `completedTasks`, so its `派单`, status word (e.g. `succeeded` instead of `未知（无内存数据）`) and relative durations come from memory while the behavioural lines (`自述` / `最近` / `已碰` / `失败`) still come from the session file. Also in peek: the "same file N times in a row" warning now counts write tools only (three reads of one file no longer read as three edits), `bash` in the recent window now suppresses the "read-only streak" warning (a shell command may well be writing), and a leading markdown marker (`## `, `**`, `- `, `> `) is stripped from the self-report line.
- Peek no longer reports a finished task as idle: the header (and each list line) shows a completion time (`结束 X 前`) instead of `空闲 X`, and the `空闲超过 5 分钟` / `结尾无回音` warnings are skipped for terminal tasks, since a finished task's last activity is its end time and both thresholds would fire on every finished task. Behaviour warnings (`同一文件连续改` / `只读不写` / `触及 N 个文件`) and running tasks stay as they were. The self-report line also no longer leaves the closing `**` of a bold lead-in behind: `**结论**：x` now renders as `结论：x`, while markup in the body (e.g. a leading `**/*.ts` glob) is kept verbatim.
- Peek's disk-fallback status word is now `未知（无内存数据）` (the registry path keeps `正在执行 <name>` / `空闲`), so a memory-less snapshot can no longer be mistaken for a live status.
- Peek no longer reports liveness warnings on the disk fallback: `空闲超过 5 分钟` / `结尾无回音` now fire only when memory confirms the task is still running, since a memory-less snapshot cannot tell a stuck task from one that ended before the reload; the behavioural warnings and the neutral `空闲 X` time column stay.
- Documentation aligned with the new peek behavior: README (both languages) shows the 8-line example and describes `detail: "tail"`, ADVANCED now describes the notification envelope's in-flight block plus a one-shot `action="peek"` snapshot instead of denying any query surface, and `examples/pi/agent/master.md` allows a one-shot mid-flight look while keeping the no-polling discipline.

## [1.14.4] - 2026-10-21

### Changed

- Cancelling a subagent now says out loud that a cancel is a mid-run kill: the end of a `cancelled` envelope body, the confirmed-cancel receipt and the cancel challenge each carry the same filesystem-state warning — work stops wherever it was, writes already flushed to disk stay there, possibly as a half-written edit, an already-applied change, or just the first step of a multi-step change — and tell the main agent to check the files the task touched (`git status` / `git diff`) before relying on the workspace. The `/subagent-cancel` and `/subagent-cancel-all` user notifications use short sentences with the same semantics. Rationale: the main agent tended to read `cancelled` as "the workspace was never touched" and would build straight on a half-finished tree; the wording now lives in one constant (`CANCELLED_TASK_EFFECTS_WARNING`) so the three surfaces cannot drift apart. The envelope `details` and `details.output` stay warning-free.

## [1.14.3] - 2026-10-21

### Fixed

- Child `pi` invocation now decides the runtime kind before looking at `process.argv[1]`. A compiled single-file build reports `process.argv[1]` as Bun's virtual `/$bunfs/root/pi` path, for which `fs.existsSync()` answers true, so the old entry-script-first order passed that path to the child as a script argument: the subagent session opened with a bogus `/$bunfs/root/pi` user message and `usage.turns` read 2. Non-generic runtimes now hand their own args through untouched, while a generic `node`/`bun` runtime with a real entry script still prepends it and a missing entry script still falls back to the bare `pi` command (#3).

## [1.14.2] - 2026-10-20

### Fixed

- `/subagent-web` transcript backfill no longer stalls when the cursor sits immediately after an oversized JSONL line: `readBefore()` returns the examined window start as a strictly backward cursor when a trimmed head leaves no complete entry, so the client no longer mistakes zero progress for the start of the session.
- `/subagent-web` can now backfill single JSONL lines larger than 9 MiB: `/api/session?before=` retries once with a 32 MiB window when the default window yields no complete entry, returning the oversized line and the complete lines before it. Oversized subagent tool results no longer disappear from the transcript; their structured image parts keep using the existing `imageRef` lazy-load path.
- Inline `data:image/...;base64,...` payloads embedded in transcript strings (including Markdown image syntax) are now replaced server-side with a `[图片已省略：<type>，<size>]` placeholder; base64 is never sent to the browser. Structured image parts still load through `/api/image`.

## [1.14.1] - 2026-10-15

### Fixed

- Tool results in the `/subagent-web` transcript are no longer parsed as Markdown: shell output containing two `~` characters no longer renders as a GFM strikethrough, and newlines in tool output are no longer collapsed into soft line breaks.
- Fenced code blocks (``` / ~~~) in the plain-text tool-result path are now also highlighted with `highlight.js` (previously only the Markdown path highlighted them).

## [1.14.0] - 2026-10-13

### Added

- Clicking an agent's name in the bottom progress panel opens that task's browser view (`#/t/<taskId>`), reusing the same process-level web server and platform opener as `/subagent-web` (fullscreen TUI only; in non-TUI mode the command still works and a copyable taskId remains the keyboard path).

## [1.13.0] - 2026-10-13

### Added

- `/subagent-web [taskId] [--stop] [--no-open]` adds a browser view of live subagent sessions. With no argument it opens the list of tasks this session dispatched directly; `<taskId>` opens that task directly (running or finished); `--stop` stops the server; `--no-open` starts the server and prints the URL only. In non-TUI (print/json) mode no browser launches and the command prints one line, `[subagent-web] http://127.0.0.1:<port>/?t=<token>`.
  - Server: binds `127.0.0.1` only on a random port with a random per-start token in the URL's `t` parameter; validates every request in the order method → `Host` → `Origin` → token (the Host and Origin pinning defend against DNS rebinding; GET only); keeps a taskId inside the subagent sessions root with a lexical check first and a realpath check second, so `../` traversal and symlink escapes are rejected; answers with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`, and negotiates `ETag` / `If-None-Match` (304) on `/api/tree`; starts lazily on first use, lives on a process-level singleton so a `/reload` takes over the same port and token, closes idempotently on `session_shutdown`, and runs no timers or reads while idle. `/api/session` serves the transcript incrementally by byte offset with base64 stripped and `links` for navigation; `/api/image` serves one image on demand.
  - Page: one self-contained HTML file that makes no external request. The sidebar is a flat log list of the main session's direct dispatches, oldest first, each row showing a status dot, the status word, the agent, the taskId prefix, the elapsed time, the task text (truncated to 200 code points) and an aggregate child badge such as `3 children · 2 running · 1 failed`; on open it scrolls to the newest running task (the last row when none is running), a manual scroll disables that, and a deep link leaves the selection in charge. A click applies the selection style immediately and the following refresh only corrects it. An extreme `.elapsed` duration is capped with an ellipsis (`max-width: 6em; overflow: hidden; text-overflow: ellipsis`) instead of overflowing the 32px single-line row. The sidebar collapses, expands and resizes (minimum 200px), with the state kept in browser local storage. Six statuses — running, recent, pending, rejected, failed, finished — follow a fixed priority: in-process registry running > pointer without a newer sync receipt > sync receipt > completion record > last-entry timestamp within 10 s, with a depth ≥ 1 node that has neither a sync receipt nor a pointer reported as `pending`; a later dispatch over a reused taskId flips a rejected/failed outcome.
  - Navigation and content: every `subagent` dispatch call renders as a clickable `→ open <agent> (<status>)` item that switches to that subtask's transcript in the same page (`#/t/<taskId>`), resolving the id through the parent session's receipt first and the `children.jsonl` pointer second (`waiting for receipt` until either lands); deeper pages carry breadcrumbs `ancestors › current` (each section clickable with a status dot), with `← Back` and `Alt+←` acting only at depth ≥ 2. Assistant text and tool results render as Markdown with syntax-highlighted code blocks (the shipped `marked`, MIT, and `highlight.js`, BSD-3-Clause, are inlined; see `assets/vendor/NOTICE`), thinking and tool output fold, `mermaid` code blocks stay ordinary code blocks, images load on demand through `/api/image` while external images become clickable placeholders, and the transcript backfills to the start of the session automatically. Safe http(s) body links in rendered Markdown open in their own tab via `target="_blank"` with `rel="noopener noreferrer"` while page-internal `#` anchors stay in the page. The top-level list is rebuilt from the main session on every request. Running and recently finished nodes have their children scanned immediately, while a finished node returns only counts (`childCount` / `childSummary`) and is fetched on demand through `?expand=` with a server-side cache. `/api/tree` reports `truncated {total, showing, dropped}` and the sidebar shows `显示最新 N / 共 M` while entries were dropped. When the API `apiVersion` and the page disagree, a top banner asks for a refresh (⌘⇧R). On a failed fetch the top bar's top-right corner states the failure reason in red (nothing is shown while healthy). The view lives in `src/web/` (`server.ts`, `tail.ts`, `tree.ts`, `tree-view.ts`, `session-source.ts`, `children.ts`, `images.ts`, `markdown.ts`, `page.ts`, `api-version.ts`, `vendor.ts`), while `src/index.ts` keeps command wiring and lifecycle. Zero runtime dependencies and no build step are unchanged.

### Changed

- `/subagent-dispatch` output rework: the section labels and the legacy-mode line are English (`Dispatch roster (from subagent-isolation.json):`, `Validation findings:`, `Not yet active (in subagent-isolation.json, needs /reload):`; the finding text itself keeps its existing wording), the reverse-lookup section is removed, findings are deduplicated by message text (identical sets print without a prefix; when the sets differ, only findings unique to one side get an `[S <cwd>]` / `[C <cwd>]` prefix), and the `Not yet active` section appears only when the on-disk config carries entries the effective roster does not expose yet (they need `/reload`). The command description is now `Show the effective dispatch roster from subagent-isolation.json with validation findings`.

## [1.12.2] - 2026-10-06

### Changed

- The `subagent` tool definition now declares `exposure: "model-only"`, so pi's `codemode` scripts can never call it through `ctx.executeTool()`: `subagent` is asynchronous (a call returns only a dispatch receipt and the real result arrives later as a `[subagent-result]` notification), so a script calling it would silently miss the result. The four `@earendil-works/*` development dependencies (`pi-agent-core`, `pi-ai`, `pi-coding-agent`, `pi-tui`) move from `^0.85.1` to `^1.0.4`, which provides the `exposure` tool-definition type and matches the pi runtime version.

## [1.12.1] - 2026-10-06

### Changed

- `/subagent-result` and `/subagent-watch` no longer render tool-result lines (`← <tool>: <summary>`) in the conversation log: the transcript keeps the `[assistant]` text and the `→` tool-call lines (plus `/subagent-watch`'s `[streaming]` line), so tool output no longer floods the viewer.

## [1.12.0] - 2026-10-06

### Added

- `subagent-isolation.json` gains an optional top-level `dispatch` roster (`{ "manager": ["dispatchable", ...] }`) that replaces the depth lock with "who may dispatch whom": `main` is the entry row, a name absent from the left side of every row is a leaf that cannot dispatch further, and an agent referenced by several rows is one node with a single copy of its capability, so the roster forms a DAG rather than a tree. The effective roster for a row is the line-by-line intersection of the startup snapshot S and the runtime config C: every present source contributes its row to the intersection, a wholly absent config does not participate, a present source missing that row participates as an empty row, order follows S when S exists, duplicates are dropped, either side being present selects roster mode, and processes at depth ≥ 1 skip the synthesis and follow the `PI_SUBAGENT_ALLOWED` value injected by their parent. An empty roster fails closed: a process whose startup snapshot carries a `dispatch` field and whose startup roster — the snapshot's `main` row at main depth, or the injected `PI_SUBAGENT_ALLOWED` value inside a subagent, an empty `main` row included — is empty registers no `subagent` tool; when the effective roster (the S × C intersection at main depth, `PI_SUBAGENT_ALLOWED` inside a subagent) is empty, the system prompt injection is skipped and every dispatch is rejected. A setup where neither level carries a `dispatch` field behaves exactly as before the rework, still limited by the depth lock.
- Startup validation runs whenever the startup snapshot carries a `dispatch` field and blocks on: a malformed roster shape (a non-object field, a row that is not an array, an element that is not a string or is blank), a missing `main` row, a name with no matching agent `.md`, a manager agent that is not read-only, a manager agent whose `tools` do not declare `subagent` (the `--tools` allowlist governs extension tools as well), a cycle in the roster (self-cycles included), and a name unreachable from `main` along roster edges. A discovered agent that appears in no roster only produces a non-blocking notice. Any blocking item fails closed at startup: each finding is printed line-by-line as `console.warn("[async-subagent-isolation] …")`, the `subagent` tool is not registered, the `before_agent_start` roster injection is skipped entirely, and `/subagent-dispatch` stays available for diagnosis.
- New `/subagent-dispatch` command prints the effective roster (the S × C synthesis, one `<agent> → <roster>` line per agent or `main`), the reverse lookup (`<child> ← <parents>`), and the validation findings of each source prefixed `[S <cwd>]` / `[C <cwd>]`; it notifies in TUI mode and prints via console.log otherwise.
- Nested dispatching: when the parent dispatches an agent it writes that agent's synthesized roster into the child process environment variable `PI_SUBAGENT_ALLOWED` (comma-separated, the variable deleted when the roster is empty), and a child process whose own config carries a `dispatch` field takes that variable as the source of its effective roster, so a non-empty roster lets it dispatch the next level down.
- Liveness heartbeat: while a synchronous (nested) dispatch waits, the parent continuously reports liveness over the tool progress channel (child progress plus a periodic heartbeat during silence), so an intermediate manager waiting on its own child is no longer mistaken for silent by the upstream activity timeout. The heartbeat period H is one third of the activity timeout clamped into the 5s to 30s range (an activity timeout that is not a positive value yields the 30s bound), and the activity-timeout semantics are unchanged: it still only looks at whether the direct child's stdout/stderr has genuinely gone silent.
- `/subagent-result` and `/subagent-watch` now share a persistent bottom key bar (the shared `VIEWER_KEY_BAR_TEXT` constant, verbatim `↑↓/jk line · b/PgUp & Space/PgDn page · g/G top/bottom · Enter/Esc/q close`), and the viewer body gets the terminal row count minus the four overhead rows (top border, title, key bar, bottom border) as its content lines, and one row less once a watched task ends and the finish line is pinned.

### Changed

- Timeout kills are now SIGTERM-first, matching the cancel path: `SIGTERM` followed by a 5000ms grace and then `SIGKILL`, with the two paths sharing `SIGTERM_GRACE_MS = 5000`, finalize deferred until after the process exits, and the first timeout to fire clearing its sibling timers.
- The rejection message for a target outside the roster is English: `Cannot dispatch "X". Allowed subagents: a, b.`, where X is the target agent name and the allowed list is separated by comma and space (an empty list when the roster is empty).
- The system-prompt roster injection narrows in roster mode: it injects only the agents inside the process's effective roster (the S × C intersection in the main process, `PI_SUBAGENT_ALLOWED` in child processes), it is rebuilt every turn because the roster comes from env/config rather than cached agent files, and nothing is injected when the roster is empty or startup validation blocked; legacy mode keeps the original build-once-then-cache behavior together with the depth guard.

### Removed

- The `cwd` parameter of the `subagent` tool: dispatching no longer accepts a working directory — the child process always runs in the caller's session cwd (`resolveAgentCwd` was removed along with it).
- Why: dispatching with an explicit `cwd` could place the child outside the pi project-config tree (e.g. a nested repo), so the project config — including the ASI extension registration — never loaded and the child had no `subagent` tool (only read/grep/find/ls). Reusing the session cwd keeps the child inside the config tree.

## [1.11.0] - 2026-09-28

### Added

- `/subagent-watch [taskId]`: watch a running background subagent task live in a full-screen overlay that refreshes every second, showing the dispatched task under `Original task` plus the `Conversation log` (completed transcript entries — `[assistant]` text, tool calls, tool results — and the in-progress stream, `[streaming]`). The viewer serves running tasks only: a finished or unknown id is refused with a pointer to `/subagent-result`, while no argument opens a picker of running tasks; when the watched task ends, refreshing stops and a fixed line points to `/subagent-result`. Enter/Esc/q close the viewer and clear the refresh timer; non-TUI modes print one line and open nothing.

## [1.10.1] - 2026-09-14

### Changed

- The `subagent` tool's model-facing text uses semicolons, commas, and parentheses in place of em dashes: the tool description, every `promptGuidelines` entry, and the parameter descriptions. `package.json` moves to 1.10.1; no behavior change.

## [1.10.0] - 2026-09-12

### Changed

- `session_shutdown` no longer `SIGKILL`s in-flight subagent processes immediately when a session goes away (quit / session switch / reload). The handler now sends `SIGTERM` first, giving the child a chance to reap the processes it spawned (pi's bash tool processes run in detached process groups, so killing the child instantly used to orphan them), and a `detached: true` + `stdio: "ignore"` + `unref()` escalation helper sends the `SIGKILL` after a grace period — because the helper is a separate OS process, the SIGKILL escalation outlives the exiting main process, so a `SIGTERM`-ignoring child is still guaranteed to die. Already-cancelled tasks still inside their `SIGTERM` grace window are covered by the same backstop.

### Added

- `PI_SUBAGENT_SHUTDOWN_KILL_GRACE_MS`: injects the shutdown escalation grace period in milliseconds (default 5000ms, matching the in-process `SIGTERM → SIGKILL` escalation delay). Only a strict positive integer decimal literal up to the usable bound of 86400000ms (24h) is accepted; every other value — empty, non-numeric, negative, decimal, scientific notation, whitespace/sign/radix prefixes, or above the bound — falls back to the default. The 24h bound keeps the helper's `sleep` operand at or below 86400s, safely under the ~2^32s macOS `sleep` operand ceiling.

### Fixed

- A late-born subagent process (spawned after `session_shutdown` fired, during the prompt-temp-file window) now has its escalation helper armed synchronously in the same stack as the spawn callback. The previous one-macrotask deferral meant the helper was never armed at all when the main process hard-exited before that macrotask (pi's shutdown paths call `process.exit` directly), leaving a `SIGTERM`-ignoring late-born child orphaned.
- Huge or out-of-range grace values no longer degrade into an instant `SIGKILL`: a value like `5000000000000` produced `sleep 5000000000`, which exceeds the macOS `sleep` operand limit and fails immediately, and very large values produced scientific-notation operands (`sleep 1e+19`) that fail the same way — in both cases the script fell through to `kill -9` at once, bypassing the grace entirely. Both shapes are rejected by the strict parser and fall back to the default.
- The escalation helper now exits as soon as its target dies instead of sleeping out the full grace period: a background `sleep <grace>` acts as the deadline while a foreground loop re-checks `kill -0 <pid>` every 100ms, so a target that died at t=0.01s no longer leaves the helper lingering until t=grace. The pid-reuse exposure window is reduced from the whole grace period to the target's actual lifetime; the background sleeper is killed and reaped before the helper exits, leaving no residue.

### Known limitations

- If a child ignores `SIGTERM`, it is `SIGKILL`ed after the grace without a cleanup window, and its own detached grandchildren can still be orphaned — the backstop guarantees the direct child dies, not the whole tree.
- The pid-reuse window is narrowed but not eliminated: the helper's final `kill -0 <pid>` re-check before `kill -9` cannot distinguish a still-running target from a dead one whose pid the OS has already recycled, so a SIGKILL could in theory land on an unrelated process that inherited the pid.

## [1.9.0] - 2026-09-09

### Changed

- `/subagent-result` now opens positioned at the end of the result rather than at the top, and trailing blank lines in the rendered markdown are trimmed; the legacy scroll tests were updated to this open-at-end semantics.
- The four `@earendil-works/*` development dependencies (`pi-agent-core`, `pi-ai`, `pi-coding-agent`, `pi-tui`) are pinned from `*` to `^0.85.1`. No runtime dependency was added or removed — the large `package-lock.json` churn is the re-resolved transitive tree that follows from pinning those devDependencies.

### Fixed

- `/subagent-result` no longer clips the bottom of long results, which used to make the final answer unreachable even when scrolled to the end. pi mounts a non-overlay `ui.custom` component into `editorContainer`, a plain `Container` (a layout leaf): the fullscreen layout engine only calls its `render(width)` and never feeds a nested `ScrollView`, so the viewer's bottom rows were cut off by the dock allocation. The viewer is now mounted as an overlay (`width`/`maxHeight` 100%, top-left, no margin) and sized to `process.stdout.rows`. Adds `test/result-viewer-layout.test.ts`.

## [1.8.0] - 2026-08-30

### Changed

- The model-facing prompt surface drops every `sessionId` construction hint: the parameter description, the tool description's `- sessionId:` line, and the `promptGuidelines` entry no longer mention `UUID v7`, `lowercase`, `slug`, or `UUID v4`, and state only the two dispatch rules (omit `sessionId` to auto-generate a fresh id; pass it only to resume the id from a previous dispatch receipt). The literal example id previously embedded in `promptGuidelines` is removed: it was shape-valid and passed every check, so a model copying it verbatim could land on and resume someone else's real session.
- The `sessionId` reuse section of `ADVANCED.md` / `ADVANCED.en.md` gains two notes: the rejection message itself states the dispatch rules, and the lowercase UUID v7 requirement is documented as this plugin's internal discipline — the single canonical form for registry keys and session directories — alongside pi's actual acceptance behavior (`assertValidSessionId` only requires `[A-Za-z0-9._-]` with alphanumeric ends; a `--session-id` that matches an existing session is silently opened for resume, and a miss creates a new session under that id after a warning). The human-facing docs keep the shape details; the de-shaping applies to the model-facing surface only.

### Fixed

- An illegal `sessionId` no longer fails at the schema layer with a bare `must match pattern "<regex>"` error that dragged the full `Received arguments` JSON into the model-visible text. pi's `validateToolArguments` runs before `execute()`, so with the `pattern` in place the plugin's rule-bearing rejection (`validateSessionId`) was unreachable on the production path. The format `pattern` is removed from the `sessionId` schema declaration, and format-class illegal values now reach `execute()` and are rejected there with the rule-bearing message. Format strictness is unchanged: `UUID_V7_PATTERN` and the `validateSessionId` branches are untouched — slugs, uppercase ids, UUID v4, wrong version nibbles, empty strings, and `.`/`..` are all still rejected — the path-traversal guard in `getSubagentSessionDir` remains the last line of defense, and no new validation (such as a session-existence check) was added.
- The model-visible rejection for an illegal `sessionId` no longer describes the id's shape: the message is now `Invalid sessionId: pass sessionId only to resume the id from a previous dispatch receipt; omit it to generate a new one.`, replacing the previous wording that contained `expected a lowercase UUID v7`. Any "what the value should look like" hint invites the model to fabricate a compliant id, and pi silently creates a new session for a format-valid but nonexistent id (a stderr warning only, no error back to the model), so shape information is a pure attack surface with zero legitimate use.

## [1.7.0] - 2026-08-28

### Added

- Structured pre-dispatch validation of the agent process launch: before `spawn`, the `cwd` and the executable are probed and failures surface as typed errors — `CWD_MISSING` (directory does not exist), `CWD_NOT_DIR` (path exists but is not a directory), `CWD_INACCESSIBLE` (directory cannot be accessed), and `EXEC_MISSING` (launch command not executable) — each carrying `errno` plus `command`/`cwd`/`cwdExists` fields and a message naming the `cwd` source (the dispatch argument or the session cwd) and the suggested next step.
- `SubagentResultDetails` gains an `errorMessage` field holding the recorded failure cause (truncated with a truncation marker), present on failed tasks whose run recorded an upstream error; the field is additive, so consumers of previous versions are unaffected.

### Changed

- A missing `cwd` is now a hard error (`CWD_MISSING`) and the directory is never auto-created — if it is genuinely needed, create it first and re-dispatch. The `cwd` parameter now expands `~/…` and bare `~` to the home directory and resolves relative paths against the session cwd; `~user/…` is not expanded and is treated as missing.
- The success criteria for a finished run are tightened, and the same predicate now decides the async terminal status, the sync-mode `isError` flag, and the result rendering, so the two paths can no longer disagree. A run counts as `succeeded` only when all of the following hold: exit code 0, the last assistant message has a normal terminal `stopReason` (`length` and `deferred` now count as failure because the answer was cut off or postponed), and the last assistant message carries non-empty text. In particular, a subagent that exits cleanly but produces no final output was previously recorded as a success and now reports failed.
- Error events no longer kill the subprocess immediately: the extension waits for pi's auto-retry to finish (up to 3 retries with 2s/4s/8s backoff by default) before deciding the terminal state. Transient rate limits that pi can recover from are no longer escalated to permanent failures; the trade-off is that failure feedback for a genuinely failing run arrives 2–14 seconds later than before.
- The subprocess stderr is now presented verbatim as a `- Stderr:` metadata line in the `[subagent-result]` envelope (trimmed, capped to the last 1000 characters) instead of being passed off as the answer body; `details.output` carries only the real final text. Previously, stderr noise such as the per-dispatch `Warning: No project session found…` line could impersonate the result when the run produced no output.
- The `cwd` description in the `subagent` tool schema now states that the directory must already exist and is never auto-created, matching the enforced behavior.

### Fixed

- A nonexistent `cwd` previously reached `spawn` unchecked, and Node's resulting message printed the executable path (`spawn <node path> ENOENT`), which read like a Node/Homebrew installation fault; the structured preflight now reports the actual missing directory with its source and next step.
- A long-lived pi process holding a stale `process.execPath` after a Homebrew node upgrade no longer fails with an opaque spawn error: the launch now reports `EXEC_MISSING` and advises restarting pi.
- Upstream errors such as 429 rate_limit / engine overloaded now reach the main agent: the recorded `errorMessage` appears on the envelope's `- Error:` line and in `details.errorMessage` (truncated with a marker when overlong), covering both `message_end(error)` and `auto_retry_end{finalError}` sources. Previously the cause was displaced by the previous round's greeting text or stderr noise, so the main agent could not see why the run failed.

## [1.6.2] - 2026-08-19

### Changed

- `/subagent-config` merges `model` and `thinking` into a single field: the field select goes from six entries to five (`description`, `tools`, `skills`, `body`, `model & thinking`), and the merged option annotates both slot values with their sources (`model & thinking — <model> (<source>) / <thinking> (<source>)`, `not set` placeholder for unset slots). Selecting it opens the reworked model/thinking subflow:
  - An action layer offers `edit model & thinking` (annotated with the current effective values and their sources) and `clear model & thinking (reset to frontmatter)`. The edit branch walks the model value step (`$models` select when the list is non-empty, free-text input prefilled with the effective value otherwise) → thinking value step (pi's official 7 levels plus a `not set` option; the currently effective level or the unset state is marked `(current)`; picking `not set` writes `thinking: null`, dropping the key from the entry) → write target (`this process` / `user` / `project`, the governing source marked `(current)`) → one patch writes both fields, so a UI write always produces a complete entry and can no longer accidentally shadow the other field into `not set` at a lower level. The clear branch picks a write target and removes the whole override entry, then reports the recomputed fallback for each field separately, with sources.
  - ESC semantics simplify to one rule inside the subflow: any value-step or write-target ESC returns to the action layer (collected values discarded, zero writes), and the action-layer ESC returns to the parent flow's field select.
- The underlying whole-key shadowing merge is unchanged: the UI now writes complete entries, so the shadowing pitfall is no longer reachable through the UI; a hand-edited JSON entry that omits a field still shadows the lower layers' entries of the same key wholesale, as before.
- All user- and main-agent-visible UI copy is now English (previously Chinese-primary with mixed Chinese/English): the envelope status words, the dispatch receipt, envelope labels and the in-flight block, slash-command prompts, the result viewer, the whole `/subagent-config` flow, and the tool description/promptGuidelines. The unset placeholder changes from `（未配置）` to `not set`.

### Added

- The agent picker now marks process-level overrides: an agent with a `this process` entry gets a ` (process)` badge at the end of its picker line (`<name> (<source>) — <model> (<thinking>) (process)`), so the memory layer's presence is visible before entering the edit flow.
- The saved fragment: when an agent has a process-level override (single-field or complete entry alike), the picker overview, the field-select `model & thinking` option, and the subflow's `edit model & thinking` option append `[saved: <model> (<source>) / <thinking> (<source>)]` showing the config-file original — the effective values recomputed without the process layer (project > user > frontmatter chain); a slot without a value renders as `not set` with no source annotation. Like the other menu annotations it is appended text that never enters a written value, and it refreshes with the live annotations after a write-back.

### Fixed

- Writing only one of `model`/`thinking` through `/subagent-config` could shadow the other field into `not set` at the same agent key: a single-field patch produced an entry that hid the other field's lower-level value under the whole-key merge. The merged edit always writes both fields with explicit choices, so UI writes keep entries complete and the pitfall is gone from the UI path.

## [1.6.1] - 2026-08-19

### Fixed

- `/subagent-config` menu annotations did not refresh after a write-back: the field-select options and the agent picker's overview annotation kept the pre-edit values until the command was exited and re-entered. After every successful write-back, `editAgentConfig` now recomputes the effective view — re-reading the user/project override files plus the process memory layer — and the live field values, so the field-select annotations and the agent picker's overview (source attribution, the `this process` memory layer, clear fallbacks, and picker ordering as JSON keys update) reflect the new values immediately within the same command session, with no exit and re-entry required:
  - Field-select options are rebuilt before every prompt, and picker options with their ordering are recomputed each round instead of once at command start, so a model/thinking write, a clear, or a text-field edit updates the annotations in place.
  - The no-write ESC back-off paths stay deterministic: they trigger no recompute, so their options and ordering stay identical to the previous build, pinned by the existing `toEqual` regression assertions.

## [1.6.0] - 2026-08-18

### Added

- Subagent roster injection into the main agent's system prompt: the extension now registers a `before_agent_start` hook that appends every discovered subagent (user + project scope) as a `name — description (source)` line (U+2014 em dash, source marker `user`/`project`) under an `## Available Subagents` heading, so the main agent sees what it can delegate to without a hand-written agent table in `master.md`.
  - The injection text is built lazily on the first hook trigger (`ctx.cwd` is unavailable at factory time) and cached in the factory closure: mid-session agent file edits do not change the injection, and `/reload` re-executes the factory to rebuild it. An empty build is cached the same way (an "attempted" sentinel), so agent files added afterwards only appear after `/reload`.
  - Depth guard: nothing is injected inside a subagent process (`PI_SUBAGENT_DEPTH >= 1`), where the `subagent` tool surface does not exist and the roster would be pure pollution. A missing/invalid `ctx.cwd` or a build failure settles the cache to an empty injection silently (no throw, no retry within the same factory instance); with no agents discovered, the system prompt is returned unchanged.
  - Multi-line descriptions (e.g. from YAML block scalars) are flattened to a single line with all whitespace runs collapsed to single spaces, so name, description and source marker always stay on one line.
- `/subagent-config [agent]`: the single interactive config entry (TUI) — the former `/subagent-models` command is removed, since `model`/`thinking` are two of its six fields. Agent picker with `(user)`/`(project)` source markers plus a per-agent effective model/thinking annotation (`<name> (<source>) — <model> (<thinking>)`, full-width `（未配置）` placeholder when unset; effective values follow the whole-key merge — a project-level entry shadows the user-level entry of the same key, unset fields fall back to frontmatter — identical to dispatch) → field editor for six fields: `description`, `tools`, `skills`, `body`, `model`, `thinking` (`name` is a read-only identity and not editable; field options carry current-value annotations).
  - `name` is read-only: any patch containing `name` is rejected outright (rename support was removed; the `name?` parameter remains in `updateAgentFile`'s signature only for type compatibility).
  - `body` opens in an external editor (`$EDITOR`, falling back to `$VISUAL`, then `vi`) via a temp file; cancel, unchanged (trailing-newline-only diffs included) and whitespace-only results write nothing. Editor launch failures and non-zero exits surface as distinguishable errors, separate from "unchanged".
  - Reload semantics: `description` edits hint that `/reload` is required (the injected roster is cached); `tools`/`skills`/`body`/`model`/`thinking` take effect immediately, because every dispatch re-discovers agents and re-reads the config.
  - ESC walks back one level at a time: edit → field select → agent picker → exit (only the top level exits; the picker level is skipped with a preselect argument). Inside the model/thinking subflow the field-level ESC returns to the parent flow's field select. Every back-off path writes nothing.
  - Text inputs prefill the current value (a custom prefilled input — `ui.custom` + pi-tui `Input` — in real TUI: Enter submits, an unchanged submit keeps the original value, Esc cancels); free-text model input prefills the current effective model.
  - `model`/`thinking` edits include `clear model (reset to frontmatter)` / `clear thinking (reset to frontmatter)` options. A file-layer clear re-reads the override files and recomputes the effective value under the whole-key merge for the result notice (with dual-level config the value falls back to the other level's JSON or stays unchanged — "frontmatter" is only claimed when the recomputed source really is frontmatter, or the chain reached frontmatter with no value, i.e. unconfigured); clearing the last field removes the whole agent key from the JSON.
  - `/subagent-config <name>` preselects an agent (unknown names are an error). Non-TUI mode falls back to a usage notify.
  - Agent file writes are surgical line-level edits (`updateAgentFile`): untouched frontmatter lines (unknown keys included) and the body stay byte-identical; an orphan-continuation guard refuses to patch keys whose current value is multi-line (block scalar or indented continuation) before any write, since line-level rewriting would orphan the continuation lines.
- `$models` available-model list: `subagent-isolation.json` gains a top-level `$models` array (the `$` prefix avoids collisions with agent names). The project never read an extensionless `subagent-models` plain-text file; the available-model list is carried solely by the `$models` field.
  - Read semantics (`loadAvailableModels`): a valid project-level `$models` array shadows the user-level list wholesale — an explicit `[]` included, so a project can blank the user list; a non-array `$models` counts as absent. Entries are cleaned (strings only, trimmed, blanks dropped, first-occurrence dedupe). `loadModelOverridesFile` ignores `$models`, so it never becomes an agent override.
  - Editing a model override now selects from `$models` when the list is non-empty (the chosen ID itself is written) and falls back to free-text input when empty or unconfigured.
  - `/subagent-config` carries a `Manage available model list ($models)` entry: view the current list with its source, add or remove entries, and choose the write target (user/project). Removing the last entry keeps `"$models": []` so a project level can explicitly shadow the user list; writes preserve every other top-level key verbatim and refuse to overwrite invalid JSON.
- Process memory-level temporary overrides: `/subagent-config`'s `model`/`thinking` edits (clear options included) now offer a three-way write target — `this process` (in-memory), `user`, `project` — so multiple pi windows sharing the same `subagent-isolation.json` can adjust one agent's model/thinking for the current window only, without touching the shared file.
  - The `this process` target keeps the override in a module-level in-memory singleton: no file is written or read, only the current process sees it, and it disappears on process exit or `/reload` (other windows are unaffected). The write notice reads `written to this process (memory only — no file written; disappears when the process exits)`.
  - The priority chain is now process memory > project JSON > user JSON > frontmatter, with the same whole-key shadowing as the file layers (`{...user, ...project, ...process}`): a process entry shadows lower-level entries of the same agent key wholesale.
  - Effective-value source attribution (field options) reports the literal `process` source (e.g. `model — deepseek/deepseek-v4-pro (process)`); the write-target select labels the option `this process` and marks the currently governing source with `(current)`.
  - Clearing at the memory layer removes that agent's in-memory override (a last-field clear drops the whole key; a missing entry is a no-op) and the result notice recomputes the effective value under the whole-key merge — falling back to the file configs (project/user) or frontmatter.
  - `$models` is unaffected: the available-model list stays file-level with its two write targets (`user`/`project`).
  - Extension-developer API: `setProcessOverride(agentName, patch)` (same patch semantics as `writeModelOverride`: string sets, null clears, undefined leaves untouched; reserved keys rejected), `getProcessOverrides()` (returns a copy), `clearProcessOverride(agentName)`, and `resetProcessOverridesForTests()` (test-isolation hook that empties the layer, simulating process exit/reload).
- Config write-back hardening (`writeModelOverride`): unknown top-level keys (`$schema`, `$models`, ...) and unknown in-entry fields are preserved verbatim; all validation runs before any IO, so invalid values or an unreadable/invalid target file are rejected as a whole without a half-written state; UTF-8 BOM prefixes are tolerated on read; reserved keys (`__proto__`, `constructor`, `prototype`) are rejected outright as prototype-pollution vectors.

### Changed

- Zero-agent behavior of `/subagent-config`: the command no longer exits early when no agents are discovered — the picker still opens with the `$models` management entry, so the available-model list stays manageable.
- Unified entry: `/subagent-config` is now the only interactive config command; the `/subagent-models` shortcut is removed (model/thinking are two of its six fields, so a separate command was redundant).
- Rename support removed: editing `name` is gone — the name is a read-only identity, and `updateAgentFile` rejects any patch containing `name` outright (even a valid new name, with no half-written mixed patch).
- Detail-view notification removed: selecting an agent no longer prints a configuration summary to the chat; the picker and field-select annotations carry the effective values and sources instead.
- The example master agent prompt (`examples/pi/agent/master.md`) now notes that its hand-written "可用子 Agent" table can be replaced by the automatically injected roster (the table is kept for its tools column).

## [1.5.1] - 2026-08-17

### Added

- The `[subagent-result]` envelope now opens with a fixed trigger line (a blockquoted meta-instruction), inserted verbatim right after the title line (`## [subagent-result] <agent> <status> (taskId: ...)`), before the metadata and in-flight blocks: `> [subagent-result] 任务完成通知，非用户新指令。处理前先锚定你当前正在执行的主线任务与进度；对照派发记录消化本通知，勿让通知覆盖或改写你的主线计划。`
  - Motivation: with steer delivery a notification lands mid-turn (after the current turn's tool calls, before the next LLM call), which can break the continuity of the main agent's in-flight turn plan. The line does three jobs in one pass — identity correction (this is a completion notification, not a new user instruction), mainline retention (anchor the mainline task and progress currently in flight before processing), and processing order (anchor the mainline first, then digest the notification against dispatch records).
  - The wording is deliberately unconditional, leaving no "the result is important, so interrupting the mainline is fine" loophole.
- New "notification digestion" entry in the `subagent` tool's `promptGuidelines`, carrying the same semantics into the tool description: a `[subagent-result]` is a completion notification, not a new user instruction; anchor the current mainline task and progress before handling it; digest it against your dispatch records; decide the next step autonomously from the result; when it conflicts with the mainline, defer rather than letting the notification rewrite your mainline plan.

### Changed

- The example master agent prompt (`examples/pi/agent/master.md`) now documents the digestion flow in its notification-handling rule (core rule 4) and async-work discipline: anchor the current mainline task and progress before digesting a `[subagent-result]` notification, and defer when it conflicts with the mainline.

## [1.5.0] - 2026-08-17

### Changed

- Agent-initiated cancellation (`subagent` tool, `action="cancel"`) is now a two-step confirmation, adding structural friction against the main agent reflexively cancelling healthy in-flight tasks: the first `action="cancel"` call (no `confirm`, or `confirm` not `true`) has zero side-effects and only returns a challenge receipt (`details.confirmRequired: true`) spelling out the agent name, task summary, elapsed time and last progress age (or "尚无进度上报" when the task never reported), plus a warning that cancelling discards all in-flight progress and cannot be undone. To actually cancel, call again with the same `taskId` + `confirm: true` + a non-empty `reason`.
  - New optional tool parameters: `confirm` (boolean, default `false`) and `reason` (string). With `confirm: true`, a missing or blank `reason` is an error with zero side-effects; the task-existence check still runs first, so an unknown taskId keeps returning the "无此运行中任务" error.
  - A confirmed cancel records the reason on the task record (`cancelReason`, full value) and quotes it in the `[subagent-result]` envelope body ("取消理由: ...", single-lined and capped at 200 chars).
  - `SubagentProgressManager` now tracks the last progress timestamp per task (`getLastActivityAt(sessionId)`), feeding the challenge's "最近进度距今" line.
  - Tool description / promptGuidelines updated: two-step cancel guidance, plus explicit waiting semantics — waiting means making no tool call at all and ending the turn; there is deliberately no query/nag/status action for in-flight tasks.
  - User paths (`/subagent-cancel`, `/subagent-cancel-all`, interactive picker) are unchanged: single-step, no confirmation required.

### Fixed

- `[subagent-result]` completion notifications could lag behind work dispatched later in the same turn, and the envelope's in-flight block used the absolute wording "当前无在途任务" for a build-time snapshot that may already be stale at delivery:
  - Notifications are now sent with `deliverAs: "steer"` (previously `"followUp"`; `triggerTurn: true` unchanged): pi delivers them after the current assistant turn's tool calls finish, before the next LLM call, instead of waiting for the entire agent run to end.
  - The in-flight block is now event-anchored to the envelope task's end event — "本任务结束时无其他在途任务。" / "本任务结束时，其他在途任务: N" — with no absolute "当前/此刻" claims and no clock times, so the main agent can order the snapshot against its own dispatch records.
  - New `promptGuidelines` entry: the in-flight block is a build-time snapshot that may be stale by delivery; when it conflicts with dispatch records the main agent issued itself this turn, the dispatch records prevail.
  - The `action="cancel"` confirmation receipt keeps its remaining-tasks list but with wording anchored to the cancel request (no task has ended at that point), no longer sharing the envelope's "本任务结束" anchor.

## [1.4.0] - 2026-08-16

### Added

- `/subagent-result` without a taskId (TUI mode) now opens an interactive picker listing the 5 most recently finished subagent tasks, latest first: `↑↓` moves the selection and `Enter` opens the same full-screen result viewer as the with-argument path. The picker is backed by a new in-memory record of finished tasks (capped at 50 entries), so the list starts empty after a pi restart or a new session; looking up an explicit taskId is unaffected.
- `/subagent-cancel` without a taskId (TUI mode) now opens an interactive picker listing all running tasks (no count limit): `Enter` cancels the selected task through the same cancel flow as the with-argument path.
- Both pickers dismiss on `Esc` / `q` / `Q` / `Ctrl+C` without taking any action or emitting a notification. (The selector is built on `ctx.ui.custom()` with a SelectList because the built-in `ctx.ui.select` cannot exit on `q`.) The with-taskId usage, `/subagent-cancel-all`, and the non-TUI fallbacks are unchanged.

### Fixed

- When a reused sessionId makes the same taskId finish more than once, the finished-task record is now deduplicated by taskId (the newest record replaces the older one), so a single task can no longer occupy multiple slots of the 50-entry history.

## [1.3.0] - 2026-08-15

### Added

- Added `formatDuration` for finished runs: milliseconds → `MM:SS`, or `H:MM:SS` at one hour and beyond (hours not zero-padded); 0/negative input renders as `00:00`.
- Added a required `durationMs` field (run time in milliseconds) to `SubagentResultDetails`: the real run time (`finishedAt - startedAt`) when a result exists, measured from dispatch time when the result is null (cancel or internal error).

### Changed

- The `[subagent-result]` envelope's `耗时` line now shows the real run duration (`formatDuration(durationMs)`) instead of the time since dispatch (`formatElapsed`). `formatElapsed` remains for the progress widget's live "alive since" clock; the two coexist with different semantics.
- The TUI notification card and the sync-mode rich rendering now show the run duration for all terminal states: success, failure, timeout, and cancelled.
- The example master agent prompt (`examples/pi/agent/master.md`) has been rewritten in a "task commander" style: the role is upgraded to team lead and quality gatekeeper with full ownership of deliverable quality (substandard results are never delivered), and new general-purpose management sections cover task orchestration principles, context handoff conventions, leaving solution design to subagents, async work discipline, and quality review with iteration. All plugin mechanics (the agent table, tool surface, the 8 core rules, dispatch examples, and isolation notes) are preserved verbatim, and the additions are generic rather than tied to any personal environment.

## [1.2.0] - 2026-08-14

### Removed

- Removed the `status` action from the `subagent` tool. In-flight task information is now provided only by the `[subagent-result]` notification envelope's in-flight block. Prompt/workflow authors who reference `action="status"` should remove those references; see README migration notes.

### Changed

- Updated tool schema, prompts, and documentation to reflect the `dispatch` / `cancel` action surface only.
- The `subagent` tool's `sessionId` parameter now strictly requires a lowercase UUID v7. The plugin previously accepted any string matching `^[A-Za-z0-9_.-]+$`, which let slug values like `"tester-status-remove"` slip through and render as opaque taskIds in the progress widget. The parameter is reserved for resuming a previously dispatched task, so it must be the UUID v7 returned in the dispatch receipt. Any other input (slug, UUID v4, uppercase, etc.) is rejected with an error message explaining the constraint. Omit `sessionId` to start a new task — the system auto-generates a UUID v7.

## [1.1.1] - 2026-08-14

### Fixed

- Wrapped agent frontmatter parsing in error handling so a single malformed agent Markdown file no longer prevents every other agent in the same directory from loading.
- Validated that agent `name` and `description` are non-empty strings; objects, arrays, numbers, booleans, null, and whitespace-only values are now skipped with a clear warning instead of being silently coerced.

## [1.1.0] - 2026-08-13

### Changed

- Merged the standalone `subagent_status` and `subagent_cancel` tools into the single `subagent` tool via an `action` parameter (`dispatch` by default, plus `status` and `cancel`); one `--tools` allowlist entry now exposes the full capability.
- Subagents can no longer invoke any `subagent` action (previously only dispatch was blocked).

### Removed

- Removed the separate `subagent_status` and `subagent_cancel` tool registrations; migrate allowlists and prompts to `subagent` with `action=status` / `action=cancel`.

### Fixed

- Fell back to plain-text rendering for status/cancel receipts that lack a results array.

## [1.0.1] - 2026-08-13

### Fixed

- Aligned the subagent name column in the progress widget.

## [1.0.0] - 2026-08-13

First stable npm release. No functional changes since 0.1.0.

## [0.1.0] - 2026-08-12

### Added

- Asynchronous evolution of subagent-isolation: background dispatch in TUI mode with `[subagent-result]` notifications.
- `subagent_status` and `subagent_cancel` tools, plus `/subagent-cancel`, `/subagent-cancel-all`, and `/subagent-result` commands.
- In-flight task ledger for tracking dispatched subagents.
- `/subagent-result` viewer rendering the original task and the full session transcript (assistant turns, tool calls, tool results) with vim/less-style keybindings (space/b/j/k/g/G, q to close).
- Status-colored `[subagent-result]` notification cards matching the dispatch receipt look.
- Full TDD test suite (180 tests).
