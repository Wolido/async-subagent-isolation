/**
 * Rex / OSC 7501 Program Status Protocol bridge.
 *
 * Why this module exists: pi core reports program status from its own
 * ProgramStatusReporter — `agent_start` -> working, and `agent_settled` ->
 * done (or idle / error). An async subagent is a separate process, so the main
 * agent's turn can settle while background tasks are still running; core has
 * already told the terminal "done", and a Rex block therefore reads pi as
 * finished. This module keeps a *shadow* copy of the core state and overrides
 * it with `working` while async subagent tasks are in flight, then restores the
 * main agent's resting state once the in-flight count reaches zero.
 *
 * Two deliberate design choices:
 * 1. Writes happen only at state transitions (dispatch, finish, run start /
 *    settle, dialog open / close). Nothing is re-written periodically and
 *    nothing is polled: a periodic re-write would race with core and could
 *    clobber its `blocked` ("waiting for the user") or its own `done` report.
 *    The only scheduling involved is a one-shot deferred flush
 *    (`setImmediate`), which moves the actual write past the current
 *    event-loop stack so core's same-tick report lands first.
 * 2. `@earendil-works/pi-tui@1.0.x` has no `formatProgramStatus` / ProgramStatus
 *    (they ship with pi 1.8.0's bundled pi-tui), so this module mirrors that
 *    implementation locally to stay compatible with the declared peer range.
 */

export const REX_STATUS_APP_NAME = "pi";

/** Local mirror of pi-tui's ProgramStatus (not imported: see module header). */
export interface ProgramStatus {
	state: "working" | "blocked" | "done" | "error" | "idle" | "clear";
	app?: string;
	kind?: string;
	message?: string;
}

/** Same app-name grammar as pi-tui: anything else is omitted from the report. */
const APP_PATTERN = /^[A-Za-z0-9_.+-]{1,32}$/;
/** Decoded `msg` limit; its base64 encoding stays under the 2732-byte encoded limit. */
const MAX_MESSAGE_BYTES = 2048;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]+/g;

/** Mirror of pi-tui's replaceControlCharacters: terminals drop reports containing control chars. */
function replaceControlCharacters(text: string): string {
	return text.replace(CONTROL_CHARACTERS, " ");
}

/** Truncate to at most `maxBytes` UTF-8 bytes without splitting a code point. */
function truncateUtf8(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	let bytes = 0;
	let end = 0;
	for (const char of text) {
		const size = Buffer.byteLength(char, "utf8");
		if (bytes + size > maxBytes) break;
		bytes += size;
		end += char.length;
	}
	return text.slice(0, end);
}

/**
 * Mirror of pi-tui's formatProgramStatus:
 * `\x1b]7501;state=<state>[:app=<app>][:kind=<kind>][:msg=<base64>]\x1b\\`.
 * `kind` is only emitted for `blocked`; `msg` is control-character scrubbed,
 * trimmed, UTF-8 truncated to 2048 bytes, base64 encoded, and omitted when empty.
 */
export function formatProgramStatus(status: ProgramStatus): string {
	const pairs = [`state=${status.state}`];
	if (status.app !== undefined && APP_PATTERN.test(status.app)) pairs.push(`app=${status.app}`);
	if (status.state === "blocked" && status.kind) pairs.push(`kind=${status.kind}`);
	const message = truncateUtf8(replaceControlCharacters(status.message ?? "").trim(), MAX_MESSAGE_BYTES);
	if (message) pairs.push(`msg=${Buffer.from(message, "utf8").toString("base64")}`);
	return `\x1b]7501;${pairs.join(":")}\x1b\\`;
}

/** The state core would rest in once the run settles. */
export type MainAgentRestingState = "done" | "idle" | "error";

/** Shadow copy of the bits of core state that decide whether we may override it. */
export interface MainAgentShadow {
	runActive: boolean;
	resting: MainAgentRestingState;
	restingMessage?: string;
	/** Nesting depth of blocking user-facing dialogs (0 == no dialog open). */
	blocked: number;
}

/** Core starts idle-to-report as "done" with no run and no dialog. */
export function createMainAgentShadow(): MainAgentShadow {
	return { runActive: false, resting: "done", restingMessage: undefined, blocked: 0 };
}

/**
 * Human-readable in-flight summary: `1 subagent running` /
 * `2 subagents running` before anything finished, then
 * `<completed>/<total> subagents · <running> running` once progress exists.
 */
export function buildSubagentStatusMessage(running: number, completed: number): string {
	if (running <= 0) return "";
	if (completed <= 0) return running === 1 ? "1 subagent running" : `${running} subagents running`;
	return `${completed}/${completed + running} subagents · ${running} running`;
}

/**
 * Whether we may write program status at all: TUI only (other modes have no
 * shared terminal), the `rexProgramStatus` setting on, and `PI_PROGRAM_STATUS=0`
 * off. `PI_PROGRAM_STATUS=1` needs no special handling — force-on only matters
 * to pi-tui's own terminal probe, and we never probe.
 */
export function isRexProgramStatusEnabled(input: {
	mode: string;
	settingEnabled: boolean;
	env: Record<string, string | undefined>;
}): boolean {
	if (input.mode !== "tui") return false;
	if (!input.settingEnabled) return false;
	if (input.env.PI_PROGRAM_STATUS === "0") return false;
	return true;
}

/**
 * Decide what (if anything) to write right now.
 *
 * Order matters: a disabled channel and core's own `blocked` / `working` both
 * mean "hands off" — we never overwrite a dialog status or an active run.
 * With tasks in flight we report working; once they drain we restore the
 * shadow resting state, but only if we were the ones who took the status over
 * (`ownsStatus`), so a run that never had tasks keeps core's own report.
 * While core is compacting, `compacting` silences us entirely: core reports
 * that phase itself (`working` / `Compacting context`).
 */
export function decideProgramStatus(input: {
	enabled: boolean;
	main: MainAgentShadow;
	running: number;
	completed: number;
	ownsStatus: boolean;
	compacting?: boolean;
}): ProgramStatus | null {
	if (!input.enabled) return null;
	if (input.compacting) return null;
	if (input.main.blocked > 0) return null;
	if (input.main.runActive) return null;
	if (input.running > 0) {
		return {
			state: "working",
			app: REX_STATUS_APP_NAME,
			message: buildSubagentStatusMessage(input.running, input.completed),
		};
	}
	if (!input.ownsStatus) return null;
	if (input.main.resting === "error") {
		return {
			state: "error",
			app: REX_STATUS_APP_NAME,
			...(input.main.restingMessage ? { message: input.main.restingMessage } : {}),
		};
	}
	return { state: input.main.resting, app: REX_STATUS_APP_NAME };
}

/**
 * Scheduler abstraction: production uses `setImmediate`, tests inject a manual
 * queue. `defer` returns whatever handle `cancel` needs.
 */
export interface RexStatusScheduler {
	defer(flush: () => void): unknown;
	cancel(handle: unknown): void;
}

/**
 * Default scheduler: `setImmediate`. Core writes its own OSC reports
 * synchronously in the same event-loop tick as the event we react to
 * (agent_start / agent_settled / dialog / compaction), so we must land after
 * it: `setImmediate` runs in Node's check phase, once the current stack AND the
 * microtask queue are drained, which — unlike `setTimeout(0)` — is not ordered
 * against other 0ms timers scheduled from the timers phase.
 */
const defaultScheduler: RexStatusScheduler = {
	defer: (flush) => setImmediate(flush),
	cancel: (handle) => clearImmediate(handle as ReturnType<typeof setImmediate>),
};

export interface RexStatusReporterOptions {
	/** Injected writer so tests never touch the real stdout. */
	write: (sequence: string) => void;
	isEnabled: () => boolean;
	/** Optional scheduler override (tests); defaults to `setImmediate`. */
	scheduler?: RexStatusScheduler;
}

export interface RexStatusReporter {
	markDispatched(taskId: string): void;
	markFinished(taskId: string): void;
	setRunActive(active: boolean): void;
	setResting(state: MainAgentRestingState, message?: string): void;
	beginBlocked(): void;
	endBlocked(): void;
	setCompacting(active: boolean): void;
	refresh(): void;
	reset(): void;
	lastStatus(): ProgramStatus | undefined;
}

/**
 * Build the status bridge. Every mutator updates the shadow state immediately
 * and then calls `refresh`; `refresh` only queues a write, which lands from a
 * deferred flush so core's same-tick report is written first. All writes go
 * through the injected writer, which swallows nothing on its own: a failing
 * `write` (closed stdout, EPIPE) aborts before the bookkeeping is updated.
 */
export function createRexStatusReporter(options: RexStatusReporterOptions): RexStatusReporter {
	const main = createMainAgentShadow();
	const scheduler = options.scheduler ?? defaultScheduler;
	/** Task ids we saw dispatched; also the in-flight count. */
	const inflight = new Set<string>();
	let completed = 0;
	let ownsStatus = false;
	let compacting = false;
	let lastStatus: ProgramStatus | undefined;
	let lastKey: string | undefined;
	/** Status queued for the next flush (the *latest* one wins). */
	let pendingStatus: ProgramStatus | undefined;
	let hasScheduled = false;
	let scheduledHandle: unknown;

	/**
	 * Stable serialization of the whole report, used to skip redundant writes:
	 * every field participates (state / app / kind / message), so a changed
	 * in-flight count in the message counts as a change, while two identical
	 * refreshes serialize equal and write nothing.
	 */
	function statusKey(status: ProgramStatus): string {
		return JSON.stringify([status.state, status.app ?? null, status.kind ?? null, status.message ?? null]);
	}

	/**
	 * Invalidate the dedupe cache at transitions where core itself may have just
	 * written the terminal status (run start / settle, dialog open / close,
	 * compaction). After such a transition the terminal no longer displays our
	 * `lastKey` report, so the next `refresh` must be allowed to re-write even an
	 * identical computed status. Without this, the primary scenario breaks for
	 * good: dispatch a task, keep talking, core reports `done` when the turn
	 * settles — and the in-flight `working` would be swallowed as a duplicate.
	 */
	function invalidate(): void {
		lastKey = undefined;
	}

	/** Drop the queued report and any scheduled flush; no handle is left behind. */
	function cancelPending(): void {
		if (hasScheduled) {
			scheduler.cancel(scheduledHandle);
			hasScheduled = false;
			scheduledHandle = undefined;
		}
		pendingStatus = undefined;
	}

	/**
	 * Write the latest queued status, if it still differs from what is already on
	 * the terminal. Runs in a later event-loop phase than the shadow transition
	 * that queued it, so core's own same-tick report lands first.
	 */
	function flush(): void {
		hasScheduled = false;
		scheduledHandle = undefined;
		const status = pendingStatus;
		pendingStatus = undefined;
		if (!status) return;
		// The channel may have been switched off after this report was queued:
		// a stale sequence must not land late.
		if (!options.isEnabled()) return;
		const key = statusKey(status);
		if (key === lastKey) return;
		options.write(formatProgramStatus(status));
		lastStatus = status;
		lastKey = key;
		if (status.state === "working") {
			ownsStatus = true;
			return;
		}
		// Restored the main agent's own state: hand the status back.
		ownsStatus = false;
		completed = 0;
	}

	/**
	 * Recompute what the terminal should show and queue it. The shadow state
	 * (inflight / completed / main / compacting) is always already applied by the
	 * caller; only the write is deferred, and repeated calls in one tick coalesce
	 * into a single flush that writes the final status.
	 */
	function refresh(): void {
		if (!options.isEnabled()) {
			// Channel off: drop any queued report (it must not land late) and forget
			// ownership/progress; dropping the dedupe key lets a re-enabled channel
			// write immediately.
			cancelPending();
			ownsStatus = false;
			completed = 0;
			lastKey = undefined;
			return;
		}
		const status = decideProgramStatus({
			enabled: true,
			main,
			running: inflight.size,
			completed,
			ownsStatus,
			compacting,
		});
		if (!status) {
			// Nothing may be reported right now (run active, dialog open, compacting,
			// no ownership): a queued report for an earlier instant is stale.
			cancelPending();
			return;
		}
		pendingStatus = status;
		if (hasScheduled) return;
		hasScheduled = true;
		scheduledHandle = scheduler.defer(flush);
	}

	return {
		markDispatched(taskId: string): void {
			inflight.add(taskId);
			refresh();
		},
		markFinished(taskId: string): void {
			// Only ids we saw dispatched count as progress; an unknown id (a task
			// from before a /reload) must not inflate the completed total.
			if (!inflight.delete(taskId)) return;
			completed += 1;
			refresh();
		},
		setRunActive(active: boolean): void {
			if (active) {
				// A dialog cannot survive the start of a new run: core resets its own
				// blocked state there, and if a `ui_prompt_end` was lost this shadow
				// counter would otherwise silence status reporting forever.
				main.blocked = 0;
			}
			main.runActive = active;
			invalidate();
			refresh();
		},
		setResting(state: MainAgentRestingState, message?: string): void {
			main.resting = state;
			main.restingMessage = state === "error" ? message : undefined;
			refresh();
		},
		beginBlocked(): void {
			main.blocked += 1;
			invalidate();
			refresh();
		},
		endBlocked(): void {
			main.blocked = Math.max(0, main.blocked - 1);
			invalidate();
			refresh();
		},
		setCompacting(active: boolean): void {
			// While core compacts it reports the phase itself; stay quiet, then let
			// the next refresh re-write whatever is current (hence the invalidation).
			compacting = active;
			invalidate();
			refresh();
		},
		refresh,
		reset(): void {
			cancelPending();
			inflight.clear();
			completed = 0;
			ownsStatus = false;
			compacting = false;
			lastStatus = undefined;
			lastKey = undefined;
			main.runActive = false;
			main.resting = "done";
			main.restingMessage = undefined;
			main.blocked = 0;
		},
		lastStatus(): ProgramStatus | undefined {
			return lastStatus;
		},
	};
}
