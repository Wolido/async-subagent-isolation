<div align="right"><a href="README.md">中文</a></div>

<div align="center"><img src="logo.svg" alt="async-subagent-isolation logo" width="150"></div>

# async-subagent-isolation

<div align="center">

[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)]()
[![Pi Package](https://img.shields.io/badge/Pi_Package-8B5CF6)]()
[![npm version](https://img.shields.io/npm/v/@wolido/async-subagent-isolation)](https://www.npmjs.com/package/@wolido/async-subagent-isolation)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

</div>

Does your AI agent start "forgetting" after long sessions — output quality dropping, files changed that you never asked for? These are classic symptoms of context explosion, context rot, and context pollution. **async-subagent-isolation** is an extension for [Pi Agent](https://github.com/earendil-works/pi) and the **async evolution** of [subagent-isolation](https://github.com/Wolido/subagent-isolation) (the synchronous version), fixing them by isolating every subagent in its own process.

The core constraint is unchanged: **the main agent can't touch code**. No `write`, no `edit`, no `bash` — only the four read-only tools `read`, `grep`, `find`, `ls`, plus a `subagent` tool for delegation; all file changes, shell commands, and execution logic go to subagents. Two selling points follow. First, **skill-level prompt isolation**: every subagent runs in its own `pi` process with its own agent definition file (e.g. `coder.md`) and a skill whitelist, inheriting neither the main agent's prompt nor its skills — not a single one of the main agent's skills gets in. Second, **a division-of-labor model**: the main agent only splits, dispatches, and reviews; `coder` writes code, `writer` writes docs, `reviewer` reviews, and each subagent receives only the slice of context in its own domain. The key difference is **async**: in TUI mode, dispatch returns an **immediate receipt** (`Dispatched <agent>. taskId: <taskId>`), the subagent runs in the background, and the result arrives as a **[subagent-result] system notification**; the main agent never blocks and can dispatch multiple tasks in parallel while it keeps working.

---

## Legion Mode: write "who may dispatch whom" as one DAG roster

Legion mode does exactly one thing: it writes "who may dispatch whom" into a roster, so the whole picture grows into a directed acyclic graph (DAG).

- **Hierarchy is a result of the roster, not a premise.** Who sits under whom is decided by the edges in the roster; adding a role means adding one line to the roster.
- **Context goes entirely to decisions, not to control.** The main agent keeps only "what to do" and "what came back"; process and detail stay inside each subagent's own process. The context you save is spent entirely on judgment and decision.
- **Discipline is written into the structure.** A manager must be read-only (decision and execution are separated — no `write`, no `edit`); a dispatch outside the roster is rejected; a config mistake blocks at startup (fail-closed).
- **A DAG is not a tree:** the same agent can be referenced by several rows — one node, one capability. In the example below, `executor` is shared by two legions, while `writer` is referenced by the main agent and two legions at once.
- **Async is the perfect complement:** in TUI mode, dispatch returns immediately and the result arrives as a system notification — the main path is never blocked; in non-TUI (print/json) it automatically falls back to synchronous, with the result returned right at the call site — perfect for scripts. This design is especially handy in legion mode, where delegation is multi-layer.
- **See it live:** the whole roster can be watched in a browser — `/subagent-web` serves a loopback-only page with every subagent's live transcript and breadcrumb drill-down from the main agent to any depth (see *Browser view (`/subagent-web`)* below).

<img src="assets/legion-mode-example.svg" alt="Example: a real legion roster — 16 roles, 19 dispatch edges" width="560">

*Example: one real configuration — 16 roles, 19 dispatch edges (`executor` and `writer` are shared multi-parent nodes).*

For the mechanics in detail, see "Dispatch roster: `dispatch`" and "Sync vs async" below.

---

## Is your agent showing these symptoms

All five symptoms trace back to structural root causes, and each has a structural fix:

| Symptom | Root cause | How this project fixes it |
|---------|------------|---------------------------|
| Output quality drops after long sessions; early agreements get forgotten | Context rot (also called context degradation): the context balloons over the session and early details get buried | Context partitioning: the main agent keeps only "what to do" and "what came back"; execution trails stay in the subagent's process |
| The context fills up with irrelevant tool output | Context pollution: verbose subtask output flows back into the main agent | Context isolation: a subagent receives only the delegated task, never sees the main agent's execution trail, and sends back just the result |
| The agent modifies files or runs unauthorized commands | The main agent holds write/edit/bash, too much power in one place | Least privilege: the main agent loses write/edit/bash and keeps only four read-only tools plus delegation |
| Multiple subtasks interfere with each other | No process isolation: subagents reuse the main agent's prompt and skills | Process isolation: every subagent runs in its own pi process, with its own prompt, skills, and execution ability |
| The main agent blocks while waiting on subtasks, with no parallelism | Synchronous delegation semantics: every call blocks until the subagent finishes | Async subagent delegation: dispatch returns a receipt immediately; the subagent runs in the background and reports back via notification |

---

## Why common workarounds fall short

The usual responses to context rot take three routes: compaction, retrieval, and longer windows. All three buy time; none changes the mechanism by which rot sets in.

- **`/compact`-style compaction is after-the-fact repair.** You compress once the context has already degraded, and compression itself loses information: early agreements and the reasoning behind decisions are often exactly what you need later. After compacting, the context swells again and the next round loses more. The rhythm of rot is unchanged — the clock just restarts from the last compaction point.
- **RAG / retrieval memory turns the problem into tuning.** Storing history in a vector database and fetching on demand is a reasonable idea, but "what to fetch, how much, and when" becomes a new tuning burden. Fetching the wrong fragment is worse than fetching nothing: context that looks relevant but isn't will derail the main agent's judgment more easily than a clean context.
- **A longer context window only moves the wall.** Double the window and filling it is a matter of time; every turn sends the entire history to the model, so cost climbs with length first. Nor does a bigger window cure rot: Chroma's Context Rot study measured this — performance starts degrading well before the window is full.

All three routes share one default premise: a single agent carries the entire context. With that premise fixed, every solution amounts to giving the agent more: a longer window, a bigger memory, more tools. async-subagent-isolation replaces the premise itself — cut the context into slices, let each subagent handle its own, and let the main agent keep only "what to do" and "what came back".

---

## Who this is for

This project fits if any of these describe you:

- Indie developers who live in long agent sessions, and want to prevent context rot and context bloat so the main agent stays clear-headed over the long run
- Heavy users running many subtasks in parallel, who need subagent context isolation so verbose subtask output never becomes context pollution
- Tech leads who hold the line on permission discipline, and want the main agent under least privilege (no write/edit/bash) so touching files or running commands is structurally impossible
- Architects building multi-agent systems, who need agent process isolation for reliable workflows
- Throughput-minded developers who want async subagent delegation without synchronous blocking

---

## Prerequisites: install Pi Agent

Install Pi Agent first (Node.js >= 20 required):

```bash
curl -fsSL https://pi.dev/install.sh | sh
# or via npm:
npm install -g --ignore-scripts @earendil-works/pi-coding-agent
```

---

## Quick start

### 1. Install the extension

```bash
pi install npm:@wolido/async-subagent-isolation
```

### 2. Copy the example agents and skills

```bash
cp examples/pi/agent/agents/*.md ~/.pi/agent/agents/
cp examples/pi/agent/master.md ~/.pi/agent/master.md
cp -r examples/pi/agent/skills/* ~/.pi/agent/skills/
```

### 3. Start the main agent

```bash
pi --tools read,grep,find,ls,subagent \
   --no-skills \
   --append-system-prompt ~/.pi/agent/master.md \
   --skill ~/.pi/agent/skills/brainstorming/
```

This restricts the main agent to read-only tools plus `subagent` delegation (no `write`/`edit`/`bash`), and loads the main agent prompt and brainstorming skill. For daily use, add an alias:

```bash
alias pp='pi --tools read,grep,find,ls,subagent --no-skills --append-system-prompt ~/.pi/agent/master.md --skill ~/.pi/agent/skills/brainstorming/'
```

Then just say what you need — for example, "Refactor the auth middleware to use async/await." The main agent dispatches the `coder` subagent automatically. A subagent loads only the skills listed explicitly in its frontmatter `skills:` field — no CLI flag needed. Omitting the field is identical to `skills: []`: the subagent loads no skill at all. To give a subagent a skill, list it in `skills`. For project-scoped agents, place them in `.pi/agents/`.

---

## How this differs from plain subagents: why context isolation goes deeper than prompt isolation

Many subagent implementations are just "spawn a tool call inside the main agent": the subagent still reuses the main agent's prompt and skills, and the main agent keeps write and shell access — isolation is optional and partial.

async-subagent-isolation enforces complete isolation:

- **Process isolation**: every subagent starts in its own `pi` process.
- **Prompt isolation**: each subagent has its own agent definition file (e.g. `coder.md`), not the main agent's `master.md`.
- **Skill isolation**: the main agent and each subagent load only their own skills, with no cross-contamination.
- **Execution isolation (least privilege)**: the main agent loses `write`, `edit`, and `bash`; it can only delegate.
- **Independent configuration**: each agent defines its own `tools` and `skills`, controlling exactly what it can and cannot do.

Beyond that, a subagent sees only the one task it was delegated — not the main agent's execution trail (context isolation). Delegation ability differs by mode: in legacy mode (neither config level defines a `dispatch` field) a subagent cannot delegate further, with recursion depth capped at 1; in list mode a subagent whose own roster is non-empty can keep dispatching nested subagents (see "Dispatch roster: `dispatch`").

Two mutually reinforcing design decisions make this isolation the default behavior.

**Async by default.** Dispatch delivers a task: the call returns a receipt immediately, the task runs in an independent process in the background, and the result is pushed back as a `[subagent-result]` system notification. Async is the default semantics with no optional switch — the main agent never blocks, can dispatch in parallel and keep planning, and the user always faces the dispatcher alone.

**Exclusive skill isolation.** A subagent's skills load from a whitelist: everything is off by default, and only individually listed skills can enter its context. Isolation happens at the process level: each subagent is its own `pi` process, and none of the main agent's skills can get in. Isolation is therefore a structural fact: a subagent knows only what it is allowed to know, and its domain of focus is precisely controllable.

**Why it matters: context partitioning.** The main agent keeps only "what to do" and "what came back"; the subagent's long execution trail stays in its own process and session, never flowing back to the main agent. Context is cut into small slices, each handled by its own agent — the main agent stays clear-headed over the long run, and planning and review are never drowned in detail. Async and isolation are both defaults, so the division of labor does not depend on discipline.

Plain subagents split work. async-subagent-isolation splits everything.

---

## Sync vs async

This project is the async evolution of [subagent-isolation](https://github.com/Wolido/subagent-isolation). Both share the same goal — strip execution from the main agent and run it in isolated `pi` processes. The only difference is delegation semantics:

| | Sync (original) | Async (this project) |
|---|---|---|
| After dispatch | Blocks until the subagent finishes | **Returns a receipt immediately** (with `taskId`) |
| Result delivery | Inlined in the tool return value | Arrives as a `[subagent-result]` system notification |
| Parallelism | Each call blocks — serial only | Multiple tasks can be dispatched in parallel |
| Waiting period | Main agent's turn is occupied | Main agent continues other work |
| Result blocks the turn | Yes | No |

**The original project continues to be maintained as the synchronous version.** Use the original for synchronous, blocking semantics (results returned in place); use this project for async parallelism, background execution, and dispatch-and-return.

---

## Face the dispatcher, not the cluster

In the sync version, every delegation blocks, so the experience feels like facing a "swarm of agents": the main agent dispatches and goes silent until the subagent finishes, leaving you with stretches of relayed execution. The async version flips this — **your conversation is always with the main agent alone**.

The main agent is the dispatcher: it understands the request, splits it into tasks, dispatches them, and summarizes the results. Subagents are behind-the-scenes workers, each running in its own background process and reporting back through a `[subagent-result]` notification. You never talk to a subagent directly, and you shouldn't need to: read results with `/subagent-result`, watch a running task live with `/subagent-watch`, read the live transcript in a browser with `/subagent-web`, cancel with `/subagent-cancel`, and leave everything in between to the dispatcher.

More important is **the freedom after dispatch**. While a task runs in the background, you keep talking to the main agent — refine the requirements, adjust the plan, discuss next steps, or raise a new task. The main agent doesn't wait idle; it can keep planning and even dispatch more tasks in parallel. Foreground conversation and background work move forward together.

Finally, **review when the result returns**. The subagent finishes, the notification arrives, and the main agent processes it and reports back. While you wait, you can check the progress widget, but you never have to watch.

In one line: sync traps you in the "swarm execution" block; async keeps you facing a single dispatcher while background work runs alongside your own pace.

---

## Async workflow

This is the biggest difference from the sync version, and the primary way to use it (TUI mode).

### 1. Dispatch (the `subagent` tool)

The main agent calls `subagent`, which spawns an isolated `pi` process. Non-TUI modes (print/json) automatically fall back to synchronous — they wait for the subagent and return the result directly, with no notification.

### 2. Receipt (returns immediately)

In TUI mode, `subagent` **returns a dispatch receipt immediately** and does not block:

```
Dispatched coder. taskId: 01912345-6789-7abc-8def-0123456789ab
```

The `taskId` is the session ID; reuse it later to continue the same task. **The receipt is not the result** — do not fabricate results.

### 3. Background execution + progress widget

The subagent runs in a background process. A progress widget appears above the TUI editor, listing all in-flight tasks (taskId, agent, phase, elapsed time):

```
● 019ffdd3... coder    ⚡ read...         01:23
```

The uuid is collapsed to its first 8 characters plus `...` by default; click the uuid to toggle expand/collapse. Click an agent's name in the bottom panel to open that task's browser view (fullscreen TUI only; in non-TUI mode use the command).

### 4. Result notification (`[subagent-result]`)

When the subagent finishes, its result is pushed as a **`[subagent-result]` system notification** (a system message, not a user request):

- If the main agent is **idle**, the notification triggers a new turn immediately.
- If the main agent is **busy**, it is queued and delivered with steer semantics — after the current assistant turn's tool calls finish, before the next LLM call — without waiting for the whole turn to end.
- Either way, the envelope carries a fixed **trigger line** right under the title, reminding the main agent that this is a completion notification rather than a new user instruction, and to anchor its current mainline task and progress before digesting it (see "Notification envelope and card" for the format).

Results arrive automatically — **no polling**. In-flight task information is provided directly by the `[subagent-result]` notification envelope; when you need a one-shot snapshot use `action="peek"` (next section), but never use it to wait or to poll in a loop. `action="status"` was removed as a cleanup in v1.2.0.

### 4.1 Mid-flight snapshot (`action="peek"`)

When a background subagent is still running and you don't want to sit idle, `action="peek"` on the `subagent` tool returns a **single** read-only snapshot: with a `taskId` it shows one task (**at most 8 lines** with `detail: "brief"`, the default; `detail: "tail"` appends an `— original —` section on top of that, 3 extra lines); without one it lists every task one line each (running plus finished in this process, ascending by startedAt). It never waits, never polls, and never judges whether the task is drifting — it reports facts and leaves the judgment to the main agent. Durations are relative only (seconds/minutes/hours/days); no clock face appears.

```
#01a1aa26 engineer-legion · elapsed 3m 4s · idle 12s · 10 rounds · running
Dispatch: read through and organize the uncommitted changes in async-subagent-isolation, then produce a commit plan
Self-report: first read the diff with codemode myself, then dispatch executor to run typecheck and test
Recent: codemode(read the diff of src/index.ts) → subagent(executor)
Touched: src/index.ts ×3 · test/peek.test.ts ×1
Failures: 2
Status: running subagent
Warning: same file edited 3 times in a row
```

The single-task block has a fixed line order and skips missing items: `Dispatch` is the task text, capped at 120 characters; `Self-report` is the text of the last assistant message (falling back to the first sentence of its thinking when there is no text), truncated to 60 characters, and the whole line is omitted when empty; `Recent` is the last 3 tool calls with an argument summary (values truncated to 40 characters); `Touched` lists the files tool calls touched with counts; `Failures` is the number of tool results with `isError`, and the line is omitted at 0; `Status` is `running <name>` or `idle`.

The `Warning` line lists only deterministic hits (the same file edited N times in a row / read-only streak / N distinct files touched / idle over 5 minutes / silent ending); when nothing hits, the line is omitted entirely. If the registry is empty after a restart or `/reload`, peek falls back to the task's session file (reading only the 64KB head and 2MB tail) and prints the same shape, omitting memory-only fields, with `Status` reported as `unknown (no in-memory data)`. A task that finished inside this process is looked up in the completed records first: `Dispatch`, `Status` (e.g. `succeeded`) and the relative durations come from the in-memory record, while `Self-report` / `Recent` / `Touched` / `Failures` are still read from the on-disk session file — the two are merged into one block. For a finished task the time column shows when it ended (`结束 X 前`, i.e. ended X ago) instead of idle time, in the list shape as well, and the `idle over 5 minutes` / `silent ending` warnings are not evaluated for it. The disk fallback (no in-memory data) skips those two liveness warnings as well, since nothing there confirms the task is still running.

The `detail` parameter is only meaningful for peek and defaults to `"brief"`; `detail: "tail"` appends an `— original —` section after the brief with the last 2 messages, 150 characters each. peek still reports deterministic facts only, with no LLM summarization.

### 5. Read the full result (`/subagent-result`)

The notification card shows only a summary. Use `/subagent-result <taskId>` to read the full output in a full-screen viewer: `↑↓`/`jk` scroll, `Space`/`b` page, `g`/`G` top/bottom, `Enter`/`Esc`/`q` close. The viewer keeps a persistent key bar at the bottom whose text is verbatim `↑↓/jk line · b/PgUp & Space/PgDn page · g/G top/bottom · Enter/Esc/q close`; `Home`/`End` work too (jump to top/bottom) but are **deliberately left off** the key bar, and `Shift+Q` closes the viewer just like `q`. With no argument (TUI mode), an interactive picker lists the 5 most recently finished tasks and `Enter` opens the selected one; the full-screen viewer and the no-argument picker are TUI-only — in non-TUI mode the full result is printed to the terminal with `console.log`.

### 6. Watch a running task live (`/subagent-watch`)

When a subagent runs long, you don't have to wait for it to finish to see what it is doing. `/subagent-watch <taskId>` opens a full-screen live viewer that refreshes every second: the body starts with the `Original task` section (the task as dispatched by the main agent), followed by the `Conversation log` section — completed content in the same shape as `/subagent-result` (`[assistant]` text, `→` tool calls), with the in-progress stream appended as `[streaming]`. Key habits match (`↑↓`/`jk` scroll, `Space`/`b` page, `g`/`G` top/bottom, `Enter`/`Esc`/`q` close), with a persistent key bar at the bottom whose text is verbatim `↑↓/jk line · b/PgUp & Space/PgDn page · g/G top/bottom · Enter/Esc/q close` (`Home`/`End` work but are **deliberately left off** the key bar, and `Shift+Q` closes the viewer just like `q`), anchored to the newest output. The live viewer is TUI-only.

The viewer **serves running tasks only**: a finished or unknown taskId is refused with a pointer to `/subagent-result`; with no argument it opens a picker that lists running tasks only (TUI), while a non-TUI invocation with no argument prints the usage hint `Usage: /subagent-watch <taskId> — watch a running subagent task live.`. If the watched task finishes while you watch, refreshing stops and a fixed line stays at the bottom — `Task finished — live updates stopped. Final result: /subagent-result <taskId>` — and the viewer stays open until you close it.

### 7. Browser view (`/subagent-web`)

`/subagent-watch` and `/subagent-result` are full-screen TUI viewers; `/subagent-web` moves the same subagent sessions into the browser. The registered command description is verbatim `Open the live subagent web view in the browser (usage: /subagent-web [taskId] [--stop] [--no-open])`.

- `/subagent-web`: starts the local server and opens the browser at the list of tasks dispatched directly by this session.
- `/subagent-web <taskId>`: opens that task directly, running or finished.
- `/subagent-web --stop`: stops the server.
- `/subagent-web --no-open`: starts the server and prints the URL only, without launching a browser.

The sidebar lists only the tasks this session dispatched directly, in log order: oldest first, newest last. Each row shows a status dot, the status word, the agent, the first 8 characters of the taskId, the elapsed time and the task text. A task text longer than 200 code points is cut. A row whose children were scanned carries an aggregate badge at the tail, such as `3 children · 2 running · 1 failed`. On open the page scrolls to the newest running task, or to the last row when none is running; a manual scroll stops that, and a deep link leaves the selection in charge. When top-level entries were dropped the sidebar shows `显示最新 N / 共 M`. The sidebar collapses, expands and drags to resize (minimum 200px); below 700px of window width it collapses automatically.

Six statuses exist: running, recent, pending, rejected, failed, finished. The priority is fixed: in-process registry running > pointer without a newer sync receipt > sync receipt > completion record > the child session's last entry timestamp inside a 10-second window. An async receipt only means the task was dispatched and is never a completion signal; `pending` means no receipt or pointer has landed yet; a rejected or failed outcome follows the latest event.

Every `subagent` dispatch call in the transcript is a clickable nav item showing `→ open <agent> (<status>)`. Clicking it switches to that subtask's transcript in the same page (`#/t/<taskId>`). The subtask id resolves through the receipt in the parent session first, then through the task's `children.jsonl` pointer (an exact match on the agent and the task text); when neither exists, the item shows `waiting for receipt`, and it becomes clickable once the receipt lands. A deeper page carries breadcrumbs `ancestors › current` (every section clickable, with a status dot, and the current section marked `aria-current="page"`); `← Back` only appears at depth ≥ 2 (with ancestors) and steps up to the direct parent, while at depth ≤1 it is not shown and `Alt+←` does nothing. When `#/t/<taskId>` points to a task that does not exist or is unreachable, the page shows "未找到该任务" with a back-to-list entry (`#/`). The status pill sits at the top-right of the transcript area (sticky) and shows `status | duration`. The sidebar rows support keyboard navigation: `↑`/`↓` move focus, `Home`/`End` jump to the first/last row, `Enter` (or `Space`) opens the selected task (a row with a rejection/failure reason expands/collapses its reason panel instead), and `Alt+←` goes back one level; see "Browser view (/subagent-web)" in [ADVANCED.en.md](ADVANCED.en.md).

The top-level list is rebuilt on every request. Running and recently finished nodes have their children scanned immediately; a finished node returns counts only (`childCount` / `childSummary`) and fetches its subtree on demand through `?expand=`, which the server caches. Assistant text in the transcript renders as Markdown while tool results render as plain text (whitespace and newlines preserved; Markdown structure is not parsed, though backticks and ``` fences still render as code snippets), with the shipped `marked` (MIT) and `highlight.js` (BSD-3-Clause) files inlined into the page; the page makes no external request. Thinking and tool results fold, code blocks are syntax-highlighted, and `mermaid` code blocks stay ordinary code blocks. Images load on demand through `/api/image`; inline `data:image/...;base64,...` payloads in text (including Markdown image syntax) become a `[图片已省略：…]` placeholder and are never sent; external images never auto-load and become a placeholder with a clickable link. Raw HTML inside Markdown displays as text, and link targets outside `http(s)` / `#` are rewritten to plain text. The transcript is not truncated: the first screen comes from the server's tail window, and the client backfills earlier chunks automatically until the start of the session.

The server listens on `127.0.0.1` only, on a random port, with a fresh random token in the URL's `t` parameter. Every request is validated in the order method → `Host` → `Origin` → token, and a taskId must stay inside the subagent sessions root (a lexical check first, then a realpath check). In non-TUI (print/json) mode it launches no browser and prints one line: `[subagent-web] http://127.0.0.1:<port>/?t=<token>`. When the API `apiVersion` and the page disagree, a top banner asks for a refresh (⌘⇧R); on a failed fetch the top-right corner states the reason in red (nothing is shown there while healthy). For the security model, lifecycle, status resolution and read strategy, see "Browser view (/subagent-web)" in [ADVANCED.en.md](ADVANCED.en.md).

### The flow at a glance

```
Main agent dispatches subagent
      │ immediate receipt (Dispatched <agent>. taskId: <id>)
      ▼
Subagent runs in a background process (progress widget updates live)
      │
      ▼
On completion, a [subagent-result] notification is pushed ──► processed now if idle, queued if busy
      │
      ▼
User runs /subagent-result <taskId> to read the full output
```

---

## Rex / terminal status

In a terminal that supports the Program Status Protocol (OSC 7501), such as a Rex block, a program can tell the terminal whether it is working, waiting on the user, done, or failed. pi reports `done` as soon as an agent turn settles; but an async subagent is a separate process, so background tasks are usually still running when the main agent's turn ends, and the terminal reads pi as finished. The extension therefore overwrites that status with `working` whenever the main agent is idle and async tasks are still in flight:

| Reported state | When it is written |
|----------------|--------------------|
| `working` | The main agent's turn has settled (or has not started yet) and async tasks are in flight; the msg is `1 subagent running` / `N subagents running`, or `completed/total subagents · N running` once some tasks have finished |
| `done` / `idle` / `error` | Restores the main agent's own resting state when the in-flight count reaches zero: `done` for a normal end, `idle` for an interrupted run, `error` for a failed turn (the msg is the first line of the error) |
| `blocked` | Reported by pi core while a dialog is open; the extension does not overwrite it |

Writes happen only at state transitions: dispatch, task end (success/failure/cancel/timeout), run start and settle, compaction end, and extension dialog open/close. Nothing is re-written periodically and nothing is polled — a periodic re-write would clobber core's own `blocked` (waiting for authorization) and `done`; the only scheduling is a one-shot `setImmediate` deferred write (see below), which lands after the current event-loop stack drains once a transition has queued it.

The write itself is deferred until the current event-loop stack has drained (Node `setImmediate`): core writes its own report synchronously in the same tick, so we have to land after it — otherwise core's `agent_settled` `done` overwrites our `working`. Several transitions inside one tick coalesce into a single write of the final status, and turning the channel off or calling `reset` drops any queued report. The terminal status therefore lags by at most one event-loop tick.

Switch and preconditions:

- Effective in TUI mode only; `print` / `json` / `rpc` modes write nothing.
- Enabled by default. A top-level `"rexProgramStatus": false` in `subagent-isolation.json` (user level `~/.pi/agent/` and the nearest project level `.pi/`, the same file and lookup as `dispatch`) turns it off; the project level wins over the user level.
- `PI_PROGRAM_STATUS=0` turns it off too. When unset the extension still writes: a terminal that does not understand OSC 7501 ignores unknown sequences.

Known blind spots:

- Only **blocking** dialogs the extension itself opens are observable through `ui_prompt_start` / `ui_prompt_end`; pi's built-in dialogs emit no such event, so while one is open the extension does not know the main agent is blocked.
- Conversely, `/subagent-result` and `/subagent-watch` open read-only fullscreen viewers (no `blockedKind`), and core never reports `blocked` for them, so the extension excludes them from blocked windows: while a viewer is open, in-flight tasks still show `working`.
- The extension's own **non-blocking** prompts (the select / input wrappers in `/subagent-config`, the task picker, and other `ui.custom` calls without a `blockedKind`) also fire `ui_prompt_start` / `ui_prompt_end`. Core never reports `blocked` for them, yet the extension currently still treats them as a dialog being open: no status is updated while they are open, so the running count / progress may be briefly stale, and the next write happens as soon as they close. Read-only fullscreen viewers (`/subagent-result`, `/subagent-watch`) are explicitly excluded and unaffected.
- The restore report carries only `state` and `app=pi`, never core's session-name msg (e.g. a restored `done` omits the `msg` field). This is deliberate: we only own the state itself; the session-name wording is left for core's next report.
- That is why the strategy is "write only on transitions, never periodically". At every transition where core may have written the terminal itself (run start/settle, dialog open/close, compaction) the extension invalidates its dedupe cache, so the next event re-writes even an identical status — if core re-wrote its resting state after a dialog closed, the next transition puts `working` back. While compaction runs the extension stays completely silent and lets core report `working` / `Compacting context`, then refreshes right after it ends.
- All status reporting is best-effort — a failed write never affects dispatch or completion.

---

## Tools and commands

### Tools (for the main agent)

| Tool | Purpose | Key constraint |
|------|---------|----------------|
| `subagent` | Single-entry tool (`action` parameter); `action="dispatch"` (default) dispatches asynchronously (TUI mode), falls back to sync in non-TUI | Receipt ≠ result; results arrive as notifications, don't poll; in list mode you can only dispatch agents on this process's roster (an empty roster at startup registers no `subagent` tool at all; a roster that shrinks to empty at runtime keeps the tool and rejects every dispatch), and legacy mode has no roster restriction |
| `subagent` `action="cancel"` | Main agent cancels one in-flight task (two-step confirmation: first call returns a challenge; `confirm:true` + a non-empty `reason` executes) | Only when clearly wrong or no longer needed; never for being slow |
| `subagent` `action="peek"` | One-shot mid-flight snapshot (`taskId` optional; omit to list every task; `detail: "tail"` appends the last two messages verbatim); never waits, never polls | Output is facts only (relative durations, recent tools with arguments, touched files, failure count, deterministic warnings), at most 8 lines with `detail: "brief"` (the default) and 3 extra lines of `— original —` with `detail: "tail"`, and makes no "drifting" judgment; the disk fallback reads only the session file's head and tail, and reports `Status` as `unknown (no in-memory data)` |

> **v1.2.0 note**: the `subagent` tool's `action="status"` has been removed as a cleanup. In-flight task information is provided by the `[subagent-result]` notification envelope's in-flight block; since v1.15.0 `action="peek"` additionally offers a one-shot read-only snapshot, but do not use it to wait or to poll.

### Commands (for the user)

| Command | Purpose |
|---------|---------|
| `/subagent-cancel <taskId>` | Cancel one running background task (no argument opens an interactive picker of running tasks; Enter cancels the selection; the interactive picker is TUI-only — in non-TUI mode the running task ids are listed in a notification instead) |
| `/subagent-cancel-all` | Cancel all running background tasks at once |
| `/subagent-result <taskId>` | Read a task's full result in a full-screen viewer (no argument opens an interactive picker of the 5 most recent finished tasks; the full-screen viewer and the no-argument picker are TUI-only — in non-TUI mode the full result is printed to the terminal with `console.log`) |
| `/subagent-watch <taskId>` | Watch a running task's output live (full-screen, 1s refresh; no argument opens an interactive picker of running tasks; the live viewer is TUI-only, and a non-TUI invocation with no argument prints a usage hint) |
| `/subagent-web [taskId] [--stop] [--no-open]` | View live subagent sessions in the browser: no argument opens the list of tasks this session dispatched directly, `<taskId>` opens that task directly (running or finished), `--stop` closes the server, `--no-open` starts the server and prints the URL only; non-TUI mode prints one `[subagent-web] <url>` line and launches no browser; the page provides a log-ordered sidebar list, breadcrumb drill-down, `→ open <agent> (<status>)` transcript navigation, assistant Markdown rendering, on-demand image loading and automatic full backfill of the transcript |
| `/subagent-dispatch` | Print the effective dispatch roster (the S × C intersection) and validation findings from subagent-isolation.json; the command stays available for troubleshooting even when startup validation fail-closes |
| `/subagent-config [agent]` | The single interactive config entry: the agent picker annotates each agent's effective model/thinking; edit the five fields description/tools/skills/body/model & thinking (name is read-only) and manage the available model list (with an argument, jumps straight to that agent) |

---

## Example agents

The GitHub repo ships three ready-to-reference agents in [`examples/pi/agent/agents/`](https://github.com/Wolido/async-subagent-isolation/tree/main/examples/pi/agent/agents):

| Agent | Purpose | Tools | Skill |
|-------|---------|-------|-------|
| [`coder`](https://github.com/Wolido/async-subagent-isolation/blob/main/examples/pi/agent/agents/coder.md) | Write, modify, and validate code | `read, write, edit, bash, grep, find, ls` | `systematic-debugging` |
| [`reviewer`](https://github.com/Wolido/async-subagent-isolation/blob/main/examples/pi/agent/agents/reviewer.md) | Read-only review with actionable feedback | `read, grep, find, ls` | _(none)_ |
| [`writer`](https://github.com/Wolido/async-subagent-isolation/blob/main/examples/pi/agent/agents/writer.md) | Write docs, READMEs, commit messages | `read, write, edit, grep, find, ls` | `writing-clearly-and-concisely` |

Copy the ones you need into `~/.pi/agent/agents/` (user-scoped) or `.pi/agents/` (project-scoped; project overrides user on name collisions). Feel free to modify them or create your own. After modifying or adding agent files, in legacy mode run `/reload` to refresh the subagent roster injected into the main agent's prompt (in list mode the roster is rebuilt every turn, so no `/reload` is needed; a `dispatch` edit, however, is not always a `/reload` matter: as long as C still carries the field, tightening (removing entries) takes effect immediately, while widening (adding entries) is immediate only for entries already in the same row of the startup snapshot S and otherwise requires `/reload` — see "Configuration management").

---

## Per-subagent model configuration

Model configuration has three sources: the `model:` / `thinking:` fields in an agent file's frontmatter, `subagent-isolation.json` (user/project level), and process memory-level temporary overrides (effective in the current pi window only). Of the first two, the JSON file is the recommended one: all model settings live in one file instead of scattered across agent files, `/subagent-config` edits and writes it back interactively, and JSON overrides take precedence over frontmatter — a field set in JSON shadows the same frontmatter field, so a frontmatter value stops applying silently once an override exists. The process memory layer sits at the top of the priority chain, for temporary per-window adjustments when multiple windows share one config file (see below).

Use `subagent-isolation.json` to assign a model and thinking level per subagent (the file name is retained from the sync original, so both projects can share the same config):

```json
{
  "$models": ["deepseek/deepseek-v4-pro", "deepseek/deepseek-v4-flash"],
  "coder": { "model": "deepseek/deepseek-v4-pro", "thinking": "high" },
  "writer": "deepseek/deepseek-v4-flash"
}
```

Put it in `~/.pi/agent/subagent-isolation.json` (user-level) or `.pi/subagent-isolation.json` (project-level, which overrides user-level keys of the same name). A complete example with all three override formats is in `examples/pi/agent/subagent-isolation.json`.

**Process memory-level temporary overrides.** When multiple pi windows share the same `subagent-isolation.json`, a window can temporarily write one subagent's `model`/`thinking` to `this process` via `/subagent-config`: the override lives only in the current process's memory, nothing is written to disk, and it disappears when the process exits or on `/reload` — other windows are unaffected. The priority chain is process memory > project JSON > user JSON > frontmatter, with the same whole-key shadowing as the file layers: a process entry shadows lower-level entries of the same agent key wholesale. While a process override is active, the `/subagent-config` menu annotations append a `[saved: ...]` fragment showing the config-file original (see the next section). `$models` is unaffected — the available-model list stays file-level (its write targets are `user`/`project` only).

The optional top-level `$models` array is the available-model list (the `$` prefix avoids collisions with agent names): model overrides are picked from this list, with free-text input as the fallback when the list is empty or unconfigured. A valid project-level `$models` shadows the user-level list wholesale; `"$models": []` blanks it explicitly. No hand-editing required: `/subagent-config` has a list-management entry (see the next section).

Thinking levels, priority, and merge rules are in [ADVANCED.en.md](ADVANCED.en.md).

---

## Dispatch roster: `dispatch`

**Why a roster**: the old depth lock can only express "how many levels"; a roster expresses "A may dispatch B but not C". There is no notion of level or depth in a roster — hierarchy is a consequence of the roster, not a premise — and adding a role means adding a name to the relevant row, not restructuring the global config. On the permission model, a manager (an intermediate layer) must be a read-only persona: decision and execution are separated, and an executor that can modify files never gets dispatch rights — read-only plus `subagent` declared in `tools` is what allows dispatching. Capabilities are built from zero: no row = leaf (the `subagent` tool is not registered); a config mistake blocks at startup and registers no tool rather than falling back to the more permissive legacy behavior (fail-closed); an agent in no roster gets a notice, not an error. The structure is a roster (a DAG), not a tree: the same agent may be referenced by several rows — the same node, with a single copy of its capability — and removing a row affects only that row. The safety motivation for the S×C intersection: tightening either source takes effect — the startup snapshot S or the runtime config C; a runtime that cannot read `dispatch` never falls back to legacy pass-through. For compatibility: neither config level defining a `dispatch` field means behavior identical to before this change (zero migration cost).

The top-level `dispatch` field in `subagent-isolation.json` writes "who can dispatch whom" explicitly as a roster table shaped like `{ "manager": ["dispatchable subagent", ...] }`, whose values are string arrays:

```json
{
  "dispatch": {
    "main": ["coder", "reviewer"],
    "coder": ["reviewer"]
  }
}
```

Field semantics:

- **`main` is the entry row**: the main agent's dispatch roster is `dispatch.main`.
- **A missing row = leaf**: an agent that never appears on the left side of a row is a leaf and cannot dispatch further.
- **The same agent name may be referenced by several rows**: they point at the same node, whose capability exists only once (it is not copied per row).
- **Shape rule**: `dispatch` must be an object, every row's value must be an array, and elements must be non-blank strings.

Config lookup matches model config: the user-level `~/.pi/agent/subagent-isolation.json` plus the nearest project-level `.pi/subagent-isolation.json` walking up from cwd. Replacement semantics differ, though: a project-level `dispatch` **replaces the user-level one wholesale** (not merged per key); if the project-level file has no such field, the user-level one is used.

**S×C composition**: S is the snapshot read at startup (or `/reload`), C is the runtime config read against the current cwd on every dispatch/injection. An agent's (or `main`'s) effective roster is the **intersection** of that row across the present sources (a present source that lacks the row participates as an empty row; a source absent wholesale does not participate), the order follows S when S exists (C when S does not), and the result is deduplicated. So in the main process, editing the `dispatch` field works out as follows: as long as C still carries the field, tightening (removing entries) takes effect immediately (C is re-read on every dispatch/injection, so the intersection shrinks at once), whereas widening (adding entries) is immediate only for entries already in the same row of the startup snapshot S and otherwise requires `/reload` (S is fixed at startup). For the edges — removing/corrupting the whole field or file, an invalid `dispatch` shape, a session that fail-closed at startup, and the child-process `PI_SUBAGENT_ALLOWED` roster — see "Reload semantics" in [ADVANCED.en.md](ADVANCED.en.md).

**Empty roster = fail-closed**: the registration gate is decided at factory time — a process whose effective roster is empty at startup does not register the `subagent` tool and cannot dispatch any agent; if the roster only shrinks to empty at runtime, the tool stays registered and every dispatch is rejected by the call gate. Dispatches outside the roster are rejected with the verbatim error `Cannot dispatch "X". Allowed subagents: a, b.` (X is the target agent name; the allowed list is comma+space separated, and it is empty when the roster is empty, i.e. `Cannot dispatch "X". Allowed subagents: .`).

**legacy fallback**: neither config level defining a `dispatch` field means legacy mode, whose behavior is exactly as before the change (still bounded by the depth lock).

Startup validation (blocking items ①-⑦ and the non-blocking notice), fail-closed consequences, nested dispatch, and the `/subagent-dispatch` troubleshooting command are covered in "Security and permission discipline"; for the full details — the S×C composition algorithm and child-process `PI_SUBAGENT_ALLOWED` propagation — see "Dispatch roster (dispatch)" in [ADVANCED.en.md](ADVANCED.en.md).

---

## Configuration management: `/subagent-config`

In TUI mode, `/subagent-config` manages all subagent configuration interactively, with no manual file editing:

1. Pick an agent: each entry carries a `(user)` / `(project)` source marker plus its effective model/thinking annotation (`<name> (<source>) — <model> (<thinking>)`, `not set` when unset; an agent with a process-level override gets a `(process)` badge plus a `[saved: <model> (<source>) / <thinking> (<source>)]` fragment (the config-file original below the process layer; `not set` for empty slots) at the end of its line; effective values follow the whole-key merge — a process-memory entry shadows the project/user entries of the same key, a project-level entry shadows the user-level entry of the same key, with unset fields falling back to frontmatter, identical to dispatch); the fixed last entry `Manage available model list ($models)` opens the available-model list management (view the current list with its source, add, remove, and choose user/project as the write target). With zero agents the picker degrades to just this entry, and `$models` stays manageable.
2. Pick a field to edit: selecting an agent goes straight to the field select, whose options carry the current-value annotations (no detail notice — information comes from the menu annotations). Five fields: `description`, `tools`, `skills`, `body`, `model & thinking` (model and thinking merged into one edit item that writes both fields); `name` is a read-only identity and is not among them.

How each field is edited:

| Field | How it is edited |
|-------|------------------|
| `description` | Single-line input prefilled with the current value; a successful edit asks for `/reload` to rebuild the injected roster (legacy mode caches the roster at startup; in list mode the roster is rebuilt every turn, so no reload is needed) |
| `tools` / `skills` | Comma-separated input; an empty input removes the key from the frontmatter. Once the `skills` key is gone, that agent loads no skills (identical to `skills: []`); it does not fall back to the default full skill discovery |
| `body` | Opens in an external editor (`$EDITOR`, falling back to `$VISUAL`, then `vi`); cancel, unchanged, or whitespace-only results write nothing |
| `model & thinking` | Merged into one edit item: the subflow opens with an action layer — `edit model & thinking` (annotated with the current effective values and their sources) / `clear model & thinking (reset to frontmatter)`; the edit branch walks the model value step (`$models` select when the list is non-empty, free input prefilled with the effective value otherwise) → thinking value step (pi's official 7 levels plus a `not set` option, the currently effective one marked `(current)`) → write target (`this process` / `user` / `project`) → one write-back for both fields; the clear branch picks a write target, removes the whole override entry and reports each field's fallback |

`name` is a read-only identity and cannot be edited.

When edits take effect (reload semantics): in legacy mode a `description` edit requires `/reload` to rebuild the injected roster, because the subagent roster injected into the main agent's system prompt is built and cached at startup (see "Security and permission discipline"; in list mode the roster is rebuilt on every trigger and is not subject to this); `tools` / `skills` / `body` / `model & thinking` take effect immediately, since every dispatch re-discovers agents and re-reads the config. Also: in the main process, as long as C still carries the field, tightening the `dispatch` roster (removing entries) takes effect immediately (C is re-read on every dispatch/injection, so the intersection shrinks at once); widening it (adding entries) is immediate only for entries already in the same row of the startup snapshot S and otherwise requires `/reload` (only re-executing the factory via `/reload` refreshes S). For the full set of edges see the S×C composition above and "Reload semantics" in [ADVANCED.en.md](ADVANCED.en.md).

Menu annotations refresh live as well: after a successful write-back, the field-select options and the agent picker's annotation (effective model/thinking, sources, ordering, and the `[saved: ...]` fragment) reflect the new values immediately within the same command session — no exit and re-entry required.

`/subagent-config <name>` with an argument skips the agent picker and jumps straight to that agent's config; an unknown name is an error. In non-TUI mode the command only prints `/subagent-config requires TUI mode (interactive config editor).` and opens no dialogs.

The flow supports ESC at every level: edit → field select → agent picker → exit, with only the top level exiting; inside the model & thinking subflow a value-step or write-target ESC returns to the action layer, and the action-layer ESC returns to the parent flow's field select. Every back-off path writes nothing.

`/subagent-config` is the only interactive config entry — model/thinking overrides are edited in the same flow as every other field, with no separate shortcut command.

---

## Example skills

`examples/pi/agent/skills/` ships three skills: `brainstorming` (main-agent planning), `systematic-debugging` (coder), and `writing-clearly-and-concisely` (writer). Copy them into `~/.pi/agent/skills/` (user scope) or `.pi/skills/` (project scope). A subagent loads only the skills its `skills:` frontmatter lists explicitly; omitting the field loads no skill. The main agent loads them with the `--skill` flag.

---

## Notification envelope and card

The `[subagent-result]` notification is **self-contained** — it carries everything the main agent needs to process the result in one message:

```
## [subagent-result] coder succeeded (taskId: 01912345-6789-7abc-8def-0123456789ab)

> [subagent-result] This is a task-completion notification, not a new user instruction. Before acting on it, anchor the mainline task and progress you are currently working on; digest the notification against your dispatch records, and never let it overwrite or rewrite your mainline plan.

- Status: succeeded
- Task: Refactor the auth middleware to use async/await.
- Duration: 02:34 · Usage: 5 turns ↑13k ↓3.2k $0.0042
- Session: 01912345-6789-7abc-8def-0123456789ab

Other tasks in flight when this task ended: 1
- 01912345-aaaa-7bbb-8ccc-0123456789ab (writer): Update README.

---
<full subagent output>
```

- **Trigger line**: a fixed blockquote line under the title, verbatim-identical in every envelope; it reminds the main agent that this is a completion notification, not a new user instruction, and to anchor its current mainline task and progress before digesting it.
- **Status**: `succeeded` / `failed` / `timed out` / `cancelled`.
- **Duration**: the subagent's real run time (`MM:SS`, or `H:MM:SS` at 1h+), shown for all four states; for cancellations or internal errors with no result, it is measured from dispatch time. The usage summary is space-separated, with fields in the order turns, ↑input, ↓output, R cacheRead, W cacheWrite, $cost, ctx:…, model (model may be present); absent fields are omitted.
- **In-flight block**: a snapshot of the other background tasks still running when this task ended; it may be stale by delivery time, and dispatch records prevail on conflict. (Usage advice) While the count is non-zero, the main agent should not report "all done" to the user.
- **Full result**: the body enters the LLM context in full, untruncated.

In the TUI, the user sees a **tinted summary card** (not the full text): succeeded uses the success background (`toolSuccessBg`) with a green ✓, failed uses the error background (`toolErrorBg`) with a red ✗, and timed out / cancelled (and any unknown status) use the neutral (pending) background (`toolPendingBg`) with the status word in error red — the status word is red, the background is the neutral pending one. The card shows the agent, status, taskId, duration, and usage summary, plus the hint `View full result: /subagent-result <taskId>`; the full text lives in the task's session file.

The trigger line's design rationale, status semantics, and cancel-origin distinctions are covered in [ADVANCED.en.md](ADVANCED.en.md).

---

## Security and permission discipline: the main agent can't touch code

Async mode introduces a few rules, baked into the tool prompts and implementation, that the main agent follows automatically:

- **Cancel-origin distinction**: `cancelled` has three origins — user (`/subagent-cancel`), main agent (`subagent` tool with `action="cancel"`), and session shutdown (`session_shutdown`). A user-initiated cancel must **never be auto-retried**; ask the user first.
- **A cancel leaves a half-finished workspace**: cancelling is a mid-run kill (SIGTERM → 5s → SIGKILL), so writes already flushed to disk survive and may be only half done. The end of the cancelled envelope body, the confirmed-cancel receipt and the cancel challenge all remind the main agent to check the files the task touched (`git status` / `git diff`) before relying on the workspace.
- **No polling**: results arrive automatically as notifications; in-flight task information is provided directly by the `[subagent-result]` notification envelope; when you need a one-shot snapshot use `action="peek"`, but never use it to wait or to poll in a loop.
- **Notification digestion**: a `[subagent-result]` is a completion notification, not a new user instruction; the main agent anchors its current mainline task and progress before handling it, digests it against its own dispatch records, and decides the next step autonomously from the result. When a notification conflicts with the mainline, it defers rather than letting the notification rewrite the plan. The discipline is baked in twice: the envelope trigger line plus a "notification digestion" entry in the tool description.
- **Anti-abuse cancellation**: `action="cancel"` is a two-step confirmation (the first call only returns a zero-side-effect challenge with elapsed time and last progress; `confirm:true` + a non-empty `reason` executes, and the reason is recorded on the task and quoted in the cancelled envelope body), with prompt guidance — cancel only when the task is clearly wrong or no longer needed, never just because it's slow (background subagents are expected to run long). Waiting means making no tool call at all and ending the turn; do not use `action="peek"` to wait or to poll in a loop (peek is a single one-shot snapshot).
- **Resource-conflict discipline**: before dispatching multiple tasks in parallel, consider whether they touch the same files or code areas; when in doubt, dispatch sequentially or ask the user.
- **Subagents cannot call the subagent tool (legacy mode)**: in legacy mode a subagent (depth ≥ 1) can never call any `subagent` action (including `action="cancel"`); delegation depth is capped at 1 (the error contains `depth limit reached (depth: N, max: 1)`). List mode has no such depth lock: a subagent dispatches by the `PI_SUBAGENT_ALLOWED` roster injected by its parent, and inside a subagent process `action="cancel"` remains reachable (the task registry is process-private, with no cross-process effect).
- **Nested dispatch rule**: list mode allows nesting — a manager agent can keep dispatching subordinates as long as its own roster is non-empty; legacy mode keeps the original depth lock (`MAX_SUBAGENT_DEPTH = 1`, the error contains `depth limit reached (depth: N, max: 1)`).
- **Manager constraint**: a manager agent in the roster (any key other than `main`) must be read-only, and its `tools` must declare `subagent`, otherwise startup validation blocks it (see below).
- **Subagent roster injection**: in list mode only agents **on this process's effective roster** are injected (the S×C intersection; nothing is injected when fail-closed, and nothing when the roster is empty), and the roster is **rebuilt every turn** (it comes from env/config, not from cached agent files); a subagent process also gets the roster of its own list (via `PI_SUBAGENT_ALLOWED` injected by the parent). In legacy mode, at startup the extension appends every discovered subagent (user + project scope) to the main agent's system prompt as a `name — description` list with user/project source markers, so the main agent sees every subagent's role each turn and `master.md` no longer needs a hand-written agent table; the list is built and cached at startup (or `/reload`): after editing an agent file's `name` / `description`, `/reload` is required to refresh it; a `dispatch` edit is not always a `/reload` matter: as long as C still carries the field, tightening (removing entries) takes effect immediately, while widening (adding entries) is immediate only for entries already in the same row of the startup snapshot S and otherwise requires `/reload` to recompute the effective roster (the S snapshot is fixed at startup; the full edges are in "Reload semantics" of [ADVANCED.en.md](ADVANCED.en.md)). Nothing is injected inside legacy subagent processes (a subagent has no `subagent` tool surface, so the roster would be pure pollution).
- **Startup validation and fail-closed**: when a `dispatch` field is configured, validation runs at startup. Blocking items: ① invalid `dispatch` shape (not an object / a row that is not an array / an element that is not a string or is blank); ② a missing `main` row (the entry point); ③ a name in the table with no matching agent `.md`; ④ a manager agent that is not read-only (no `tools` declared, or `tools` containing `write`/`edit`; `bash` does not count as write/edit); ⑤ a manager agent whose `tools` is declared and non-empty but does not declare `subagent` (the `--tools` whitelist also governs extension tools, so without it dispatch is impossible; a missing or empty `tools` is covered by ④); ⑥ a cycle in the table (self-loops included); ⑦ a name unreachable from `main` along roster edges. Non-blocking notice: a discovered agent that appears in no roster (notice only). Fail-closed consequences: any blocking item → per-line `console.warn("[async-subagent-isolation] …")` at startup, **the `subagent` tool is not registered**, and the whole roster-injection block is skipped in the system prompt; `/subagent-dispatch` stays available for troubleshooting.
- **TUI async / non-TUI sync fallback**: only TUI mode takes the async path; print/json and other non-TUI modes fall back to synchronous blocking.

---

## Advanced usage

Manual `subagent` calls, `sessionId` reuse, envelope and in-flight block details, `action="cancel"` cancellation, roster-injection caching, config write-back guarantees, and environment variables are covered in [ADVANCED.en.md](ADVANCED.en.md).

- **Liveness heartbeat**: while synchronously dispatching, the parent process reports liveness through the tool progress channel while it waits on the child, plus a periodic heartbeat during silence, so the upstream activity timeout does not kill it by mistake; the heartbeat period is H = clamp(activity timeout / 3, 5s, 30s). Full description in "Timeouts and termination" in [ADVANCED.en.md](ADVANCED.en.md).
- **Timeout termination order**: timeout/cancel kills are SIGTERM-first throughout — `SIGTERM` first, then a **fixed 5000ms grace** (the source constant `SIGTERM_GRACE_MS`, not affected by any environment variable) before the follow-up `SIGKILL`. The environment variable `PI_SUBAGENT_SHUTDOWN_KILL_GRACE_MS` (default 5000, 24h upper bound) only controls the grace period before the detached helper's follow-up `SIGKILL` during session_shutdown. Details in "Timeouts and termination" in [ADVANCED.en.md](ADVANCED.en.md).

---

## Project structure

- `src/index.ts` — main extension source (command wiring and lifecycle)
- `src/web/` — the local server and page behind `/subagent-web` (`server.ts` server and routes, `tail.ts` incremental reader, `tree.ts` session tree, `tree-view.ts` sidebar view helpers, `session-source.ts` parse cache, `children.ts` dispatch pointers, `images.ts` on-demand image loading, `markdown.ts` Markdown rendering, `page.ts` self-contained page, `api-version.ts` API version, `vendor.ts` vendored browser bundles)
- `examples/pi/agent/` — example agent and skill definitions (`master.md`, `agents/`, `skills/`)
- `package.json` — npm package manifest
- `tsconfig.json` — TypeScript configuration
- `README.md` / `README.en.md` — documentation
- `ADVANCED.md` / `ADVANCED.en.md` — advanced reference
- `LICENSE` — MIT license

---

## License

MIT
