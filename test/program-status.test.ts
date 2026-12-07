/**
 * Rex 程序状态上报（OSC 7501）契约测试。
 *
 * 目标行为：主 agent 回合已结束、但仍有在途异步子任务时，扩展向终端上报
 * working（带子任务数量/进度），在途归零后恢复主 agent 的 done / idle / error。
 * 测试全部注入 write 记录函数，绝不写真实 stdout。
 */

import { describe, expect, it, vi } from "vitest";
import {
	REX_STATUS_APP_NAME,
	buildSubagentStatusMessage,
	createMainAgentShadow,
	createRexStatusReporter,
	isRexProgramStatusEnabled,
} from "../src/program-status.ts";

const OSC_START = "\x1b]7501;";
const OSC_END = "\x1b\\";

interface ParsedSequence {
	state: string;
	app?: string;
	msg?: string;
}

/** base64 / base64url 的宽容解码（编码变体不应影响断言）。 */
function decodeMsg(raw: string): string {
	const normalized = raw.replace(/-/g, "+").replace(/_/g, "/");
	const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
	return Buffer.from(padded, "base64").toString("utf8");
}

/** 解析一条 OSC 7501 报文，并断言外层包装形态。 */
function parseSequence(sequence: string): ParsedSequence {
	expect(sequence.startsWith(OSC_START), `报文应以 ${JSON.stringify(OSC_START)} 开头`).toBe(true);
	expect(sequence.endsWith(OSC_END), `报文应以 ST 结尾`).toBe(true);

	const body = sequence.slice(OSC_START.length, sequence.length - OSC_END.length);
	const parsed: ParsedSequence = { state: "" };
	for (const field of body.split(":")) {
		const index = field.indexOf("=");
		expect(index, `字段应为 key=value 形态：${JSON.stringify(field)}`).toBeGreaterThan(0);
		const key = field.slice(0, index);
		const value = field.slice(index + 1);
		if (key === "state") parsed.state = value;
		else if (key === "app") parsed.app = value;
		else if (key === "msg") parsed.msg = value;
	}
	return parsed;
}

/** 可注入调度器的结构契约（与 src/program-status.ts 的 RexStatusScheduler 同形）。 */
interface TestScheduler {
	defer(flush: () => void): unknown;
	cancel(handle: unknown): void;
}

/** 立即执行调度器：保留既有 22 条用例的同步语义（断言写完即查条数）。 */
function createImmediateScheduler(): TestScheduler {
	return {
		defer(flush: () => void): unknown {
			flush();
			return undefined;
		},
		cancel(): void {},
	};
}

/**
 * 手控调度器：defer 只登记 flush，测试显式 `runScheduled()` 才落地。
 * `runScheduled` 循环 直到 队列排空（防御 flush 内再次排程），以 10 次为上限。
 */
function createManualScheduler() {
	const pending = new Map<number, () => void>();
	const cancelled: unknown[] = [];
	let nextHandle = 1;
	let deferCalls = 0;

	const scheduler: TestScheduler = {
		defer(flush: () => void): unknown {
			deferCalls += 1;
			const handle = nextHandle;
			nextHandle += 1;
			pending.set(handle, flush);
			return handle;
		},
		cancel(handle: unknown): void {
			cancelled.push(handle);
			pending.delete(handle as number);
		},
	};

	return {
		scheduler,
		deferCalls: () => deferCalls,
		cancelled: () => cancelled,
		pendingCount: () => pending.size,
		runScheduled(): void {
			let guard = 0;
			while (pending.size > 0 && guard < 10) {
				guard += 1;
				const callbacks = [...pending.values()];
				pending.clear();
				for (const callback of callbacks) callback();
			}
		},
	};
}

/** 构造注入式上报器：write 只记录报文，isEnabled 可切换，调度器可注入。 */
function createReporter(enabled: boolean | (() => boolean) = true, scheduler: TestScheduler = createImmediateScheduler()) {
	const write = vi.fn<(sequence: string) => void>();
	const reporter = createRexStatusReporter({
		write,
		isEnabled: typeof enabled === "function" ? enabled : () => enabled,
		scheduler,
	});
	const sequences = () => write.mock.calls.map(([sequence]) => sequence);
	return { reporter, write, sequences };
}

function lastWritten(sequences: () => string[]): string {
	const all = sequences();
	expect(all.length).toBeGreaterThan(0);
	return all[all.length - 1];
}

/** 断言核心事件转移点此刻没有新增报文（去重缓存失效不等于必须重写）。 */
function expectNoNewWrite(sequences: () => string[], expectedCount: number): void {
	expect(sequences()).toHaveLength(expectedCount);
}

describe("buildSubagentStatusMessage", () => {
	it("should use singular wording when one subagent is running", () => {
		expect(buildSubagentStatusMessage(1, 0)).toBe("1 subagent running");
	});

	it("should use plural wording when several subagents are running without progress", () => {
		expect(buildSubagentStatusMessage(2, 0)).toBe("2 subagents running");
	});

	it("should include completed/total progress when some subagents already finished", () => {
		expect(buildSubagentStatusMessage(1, 3)).toBe("3/4 subagents · 1 running");
	});

	it("should return an empty string when no subagent is running", () => {
		expect(buildSubagentStatusMessage(0, 2)).toBe("");
	});
});

describe("isRexProgramStatusEnabled", () => {
	it("should be disabled when mode is not tui", () => {
		expect(isRexProgramStatusEnabled({ mode: "print", settingEnabled: true, env: {} })).toBe(false);
	});

	it("should be enabled by default in tui mode", () => {
		expect(isRexProgramStatusEnabled({ mode: "tui", settingEnabled: true, env: {} })).toBe(true);
	});

	it("should be disabled when PI_PROGRAM_STATUS is 0", () => {
		expect(isRexProgramStatusEnabled({ mode: "tui", settingEnabled: true, env: { PI_PROGRAM_STATUS: "0" } })).toBe(false);
	});

	it("should be disabled when the setting is turned off", () => {
		expect(isRexProgramStatusEnabled({ mode: "tui", settingEnabled: false, env: {} })).toBe(false);
	});
});

describe("createMainAgentShadow", () => {
	it("should start with no run, done resting state and no blocked dialogs", () => {
		expect(createMainAgentShadow()).toEqual({
			runActive: false,
			resting: "done",
			restingMessage: undefined,
			blocked: 0,
		});
	});
});

describe("RexStatusReporter in-flight status", () => {
	it("should report working with app pi and singular message when one subagent is dispatched", () => {
		const { reporter, sequences } = createReporter();

		reporter.markDispatched("t1");

		expect(sequences()).toHaveLength(1);
		const sequence = sequences()[0];
		expect(sequence).toMatch(/^\x1b\]7501;state=working:app=pi:msg=[^\x1b]+\x1b\\$/);
		const parsed = parseSequence(sequence);
		expect(parsed.state).toBe("working");
		expect(parsed.app).toBe("pi");
		expect(parsed.app).toBe(REX_STATUS_APP_NAME);
		expect(decodeMsg(parsed.msg as string)).toBe(buildSubagentStatusMessage(1, 0));
	});

	it("should keep working with progress after the first of two finishes, then restore done when in-flight hits zero", () => {
		const { reporter, sequences } = createReporter();

		reporter.markDispatched("t1");
		reporter.markDispatched("t2");

		expect(sequences()).toHaveLength(2);
		const bothRunning = parseSequence(lastWritten(sequences));
		expect(bothRunning.state).toBe("working");
		expect(bothRunning.app).toBe("pi");
		expect(decodeMsg(bothRunning.msg as string)).toBe(buildSubagentStatusMessage(2, 0));

		reporter.markFinished("t1");

		expect(sequences()).toHaveLength(3);
		const stillRunning = parseSequence(lastWritten(sequences));
		expect(stillRunning.state).toBe("working");
		expect(decodeMsg(stillRunning.msg as string)).toBe(buildSubagentStatusMessage(1, 1));

		reporter.markFinished("t2");

		expect(sequences()).toHaveLength(4);
		const restored = parseSequence(lastWritten(sequences));
		expect(restored.state).toBe("done");
		expect(restored.app).toBe("pi");
		expect(restored.msg).toBeUndefined();
	});

	it("should not write while the main agent run is active and write working once it settles", () => {
		const { reporter, sequences } = createReporter();

		reporter.setRunActive(true);
		reporter.markDispatched("t1");
		expect(sequences()).toHaveLength(0);

		reporter.setResting("done");
		reporter.setRunActive(false);

		expect(sequences()).toHaveLength(1);
		expect(parseSequence(lastWritten(sequences)).state).toBe("working");
	});

	it("should restore idle when the previous run was aborted", () => {
		const { reporter, sequences } = createReporter();

		reporter.setResting("idle");
		reporter.markDispatched("t1");
		expect(parseSequence(lastWritten(sequences)).state).toBe("working");

		reporter.markFinished("t1");

		const restored = parseSequence(lastWritten(sequences));
		expect(restored.state).toBe("idle");
		expect(restored.app).toBe("pi");
	});
});

describe("RexStatusReporter core re-report invalidation", () => {
	it("should rewrite working after the main agent run starts and settles while subagents stay in flight", () => {
		const { reporter, sequences } = createReporter();

		reporter.markDispatched("t1");
		expect(sequences()).toHaveLength(1);

		reporter.setRunActive(true);
		expectNoNewWrite(sequences, 1);
		reporter.setResting("done");
		expectNoNewWrite(sequences, 1);

		reporter.setRunActive(false);

		expect(sequences()).toHaveLength(2);
		const rewritten = parseSequence(lastWritten(sequences));
		expect(rewritten.state).toBe("working");
		expect(rewritten.app).toBe("pi");
		expect(decodeMsg(rewritten.msg as string)).toBe(buildSubagentStatusMessage(1, 0));
	});

	it("should rewrite working after a dialog closes while subagents stay in flight", () => {
		const { reporter, sequences } = createReporter();

		reporter.markDispatched("t1");
		expect(sequences()).toHaveLength(1);

		reporter.beginBlocked();
		expectNoNewWrite(sequences, 1);

		reporter.endBlocked();

		expect(sequences()).toHaveLength(2);
		expect(parseSequence(lastWritten(sequences)).state).toBe("working");
	});
});

describe("RexStatusReporter compacting shadow state", () => {
	it("should keep quiet while compacting and restore the resting state right after it ends", () => {
		const { reporter, sequences } = createReporter();

		reporter.markDispatched("t1");
		expect(sequences()).toHaveLength(1);

		reporter.setCompacting(true);
		reporter.markFinished("t1");
		expectNoNewWrite(sequences, 1);

		reporter.setCompacting(false);

		expect(sequences()).toHaveLength(2);
		const restored = parseSequence(lastWritten(sequences));
		expect(restored.state).toBe("done");
		expect(restored.app).toBe("pi");
	});
});

describe("RexStatusReporter blocked shadow state", () => {
	it("should not write working while a dialog is open and write it after the dialog closes", () => {
		const { reporter, sequences } = createReporter();

		reporter.beginBlocked();
		reporter.markDispatched("t1");
		expect(sequences()).toHaveLength(0);

		reporter.endBlocked();

		expect(sequences()).toHaveLength(1);
		expect(parseSequence(lastWritten(sequences)).state).toBe("working");
	});

	it("should reset the blocked counter when a run starts so a lost prompt end cannot silence status forever", () => {
		const { reporter, sequences } = createReporter();

		reporter.beginBlocked();
		reporter.beginBlocked();
		reporter.setRunActive(true);
		reporter.markDispatched("t1");
		expectNoNewWrite(sequences, 0);
		reporter.setResting("done");

		reporter.setRunActive(false);

		expect(sequences()).toHaveLength(1);
		const written = parseSequence(lastWritten(sequences));
		expect(written.state).toBe("working");
		expect(written.app).toBe("pi");
	});

	it("should not overwrite the core blocked status when a task finishes during a dialog", () => {
		const { reporter, sequences } = createReporter();

		reporter.markDispatched("t1");
		expect(sequences()).toHaveLength(1);

		reporter.beginBlocked();
		reporter.markFinished("t1");

		expect(sequences()).toHaveLength(1);
		expect(parseSequence(lastWritten(sequences)).state).toBe("working");
	});
});

describe("RexStatusReporter disabled channel", () => {
	it("should never write when the channel is disabled", () => {
		const { reporter, write, sequences } = createReporter(false);

		reporter.markDispatched("t1");
		reporter.markFinished("t1");
		reporter.setRunActive(true);
		reporter.setResting("idle");
		reporter.setRunActive(false);
		reporter.beginBlocked();
		reporter.endBlocked();
		reporter.refresh();

		expect(write).not.toHaveBeenCalled();
		expect(sequences()).toHaveLength(0);
		expect(reporter.lastStatus()).toBeUndefined();
	});
});

describe("RexStatusReporter dedupe and reset", () => {
	it("should write only once when refresh is called twice with an unchanged status", () => {
		const { reporter, sequences } = createReporter();

		reporter.markDispatched("t1");
		expect(sequences()).toHaveLength(1);

		reporter.refresh();
		reporter.refresh();

		expect(sequences()).toHaveLength(1);
	});

	it("should drop ownership and counters on reset so no recovery status is written", () => {
		const { reporter, sequences } = createReporter();

		reporter.markDispatched("t1");
		expect(sequences()).toHaveLength(1);

		reporter.reset();
		reporter.markFinished("t1");
		reporter.refresh();

		expect(sequences()).toHaveLength(1);
		expect(reporter.lastStatus()).toBeUndefined();
	});
});

describe("RexStatusReporter deferred writes", () => {
	it("should defer the in-flight working write so core's same-tick done lands first", () => {
		const manual = createManualScheduler();
		const { reporter, write, sequences } = createReporter(true, manual.scheduler);

		reporter.setRunActive(true);
		reporter.markDispatched("t1");
		expect(write).not.toHaveBeenCalled();
		expect(manual.deferCalls()).toBe(0);

		reporter.setResting("done");
		reporter.setRunActive(false);

		expect(write, "宿主 agent_settled 同 tick 内不得同步写出").not.toHaveBeenCalled();
		expect(manual.deferCalls()).toBe(1);

		manual.runScheduled();

		expect(sequences()).toHaveLength(1);
		const parsed = parseSequence(sequences()[0]);
		expect(parsed.state).toBe("working");
		expect(parsed.app).toBe("pi");
		expect(decodeMsg(parsed.msg as string)).toBe("1 subagent running");
	});

	it("should coalesce several refreshes in one tick into a single deferred write", () => {
		const manual = createManualScheduler();
		const { reporter, write, sequences } = createReporter(true, manual.scheduler);

		reporter.markDispatched("t1");
		reporter.markDispatched("t2");
		reporter.markDispatched("t3");

		expect(write).not.toHaveBeenCalled();
		expect(manual.deferCalls()).toBe(1);

		manual.runScheduled();

		expect(sequences()).toHaveLength(1);
		expect(decodeMsg(parseSequence(sequences()[0]).msg as string)).toBe("3 subagents running");
	});

	it("should drop a pending deferred write when disabled", () => {
		const manual = createManualScheduler();
		let enabled = true;
		const { reporter, write, sequences } = createReporter(() => enabled, manual.scheduler);

		reporter.markDispatched("t1");
		expect(manual.pendingCount()).toBe(1);

		enabled = false;
		reporter.refresh();

		expect(manual.cancelled().length).toBeGreaterThan(0);
		expect(manual.pendingCount()).toBe(0);

		manual.runScheduled();

		expect(write).not.toHaveBeenCalled();
		expect(sequences()).toHaveLength(0);
	});

	it("should drop a queued working write when a dialog opens in the same tick", () => {
		const manual = createManualScheduler();
		const { reporter, write, sequences } = createReporter(true, manual.scheduler);

		reporter.markDispatched("t1");
		expect(manual.pendingCount()).toBe(1);

		reporter.beginBlocked();

		expect(manual.cancelled().length, "beginBlocked 应取消已排程的 flush").toBeGreaterThan(0);
		expect(manual.pendingCount()).toBe(0);

		manual.runScheduled();

		expect(write, "陈旧的 working 不得迟到盖掉核心的 blocked").not.toHaveBeenCalled();
		expect(sequences()).toHaveLength(0);
	});

	it("should drop a queued working write when a run starts in the same tick", () => {
		const manual = createManualScheduler();
		const { reporter, write, sequences } = createReporter(true, manual.scheduler);

		reporter.markDispatched("t1");
		expect(manual.pendingCount()).toBe(1);

		reporter.setRunActive(true);

		manual.runScheduled();

		expect(write, "核心会自己报 working，排队报文必须作废").not.toHaveBeenCalled();
		expect(sequences()).toHaveLength(0);
	});

	it("should drop a pending deferred write on reset", () => {
		const manual = createManualScheduler();
		const { reporter, write, sequences } = createReporter(true, manual.scheduler);

		reporter.markDispatched("t1");
		expect(manual.pendingCount()).toBe(1);

		reporter.reset();

		expect(manual.cancelled().length).toBeGreaterThan(0);
		expect(manual.pendingCount()).toBe(0);

		manual.runScheduled();

		expect(write).not.toHaveBeenCalled();
		expect(sequences()).toHaveLength(0);
	});
});
