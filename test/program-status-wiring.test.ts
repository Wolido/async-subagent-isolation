/**
 * Rex 程序状态上报（OSC 7501）接线级契约测试。
 *
 * 模块级用例（test/program-status.test.ts）只验证 reporter 自身；这里验证扩展
 * 工厂把 TUI 异步派发 / `agent_settled` / 任务完成真正接到 reporter 上：
 *   派单 -> agent_settled -> 子任务结束
 * 期间 stdout 上写出 `state=working:app=pi`，结束后写回 `state=done:app=pi`。
 *
 * 断言只筛出以 OSC 7501 开头的 stdout 写入，其它 stdout 输出忽略。
 */

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import extension, { taskRegistry } from "../src/index.ts";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

vi.mock("@earendil-works/pi-coding-agent", async () => {
	const actual = await vi.importActual("@earendil-works/pi-coding-agent");
	return {
		...actual,
		getAgentDir: vi.fn(),
	};
});

vi.mock("node:child_process", () => ({
	spawn: vi.fn(),
}));

const SESSION_ID = "019ffdd3-3eb5-733d-b481-a53e5292bd02";
const OSC_PREFIX = "\x1b]7501;";
const ENV_KEYS = [
	"PI_SUBAGENT_DEPTH",
	"PI_SUBAGENT_HARD_TIMEOUT_MS",
	"PI_SUBAGENT_ACTIVITY_TIMEOUT_MS",
	"PI_CURRENT_AGENT_NAME",
	"PI_CAN_DELEGATE",
	"PI_PROGRAM_STATUS",
];

type ExecuteFn = (
	toolCallId: string,
	params: Record<string, unknown>,
	signal: AbortSignal | undefined,
	onUpdate: unknown,
	ctx: unknown,
) => Promise<any>;

/** Fake ChildProcess that stays alive until the test ends it explicitly. */
function createControllableProc() {
	const proc = new EventEmitter() as any;
	proc.stdout = new EventEmitter();
	proc.stderr = new EventEmitter();
	proc.kill = vi.fn(() => true);
	proc.exitCode = null;
	proc.signalCode = null;
	proc.pid = 500001;
	proc.unref = vi.fn();
	return proc;
}

/** End the fake process so the task completes and the result promise resolves. */
function endProcess(proc: any, exitCode = 0) {
	proc.stdout.emit("end");
	proc.emit("exit", exitCode, null);
	proc.emit("close", exitCode, null);
}

/** Mock pi that captures tool/command/event registrations. */
function createMockPi() {
	const toolDefs: any[] = [];
	const eventHandlers: Map<string, Function[]> = new Map();
	return {
		registerTool: vi.fn((tool: any) => {
			toolDefs.push(tool);
		}),
		registerCommand: vi.fn(),
		on: vi.fn((event: string, handler: Function) => {
			if (!eventHandlers.has(event)) eventHandlers.set(event, []);
			eventHandlers.get(event)!.push(handler);
		}),
		sendMessage: vi.fn(),
		_toolDefs: toolDefs,
		_eventHandlers: eventHandlers,
	};
}

function createMockTuiCtx(cwd: string) {
	return {
		cwd,
		hasUI: true,
		mode: "tui" as const,
		ui: {
			setWidget: vi.fn(),
			confirm: vi.fn().mockResolvedValue(true),
		},
	};
}

function handlerFor(pi: ReturnType<typeof createMockPi>, event: string): (event: any, ctx: any) => void {
	const handlers = pi._eventHandlers.get(event) ?? [];
	expect(handlers.length, `未注册 ${event} handler`).toBeGreaterThan(0);
	return handlers[handlers.length - 1] as (event: any, ctx: any) => void;
}

/** base64 解码 OSC `msg` 字段（与模块级测试同一宽松口径）。 */
function decodeMsg(raw: string): string {
	const normalized = raw.replace(/-/g, "+").replace(/_/g, "/");
	const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
	return Buffer.from(padded, "base64").toString("utf8");
}

/** 从一条 OSC 报文中取 `msg` 的 base64 文本（无 msg 时返回 undefined）。 */
function msgField(sequence: string): string | undefined {
	const match = /:msg=([^:\x1b]+)/.exec(sequence);
	return match?.[1];
}

describe("Rex program status wiring", () => {
	let tmpBase: string;
	let agentDir: string;
	let defaultCwd: string;
	let savedEnv: Record<string, string | undefined>;
	let procRef: ReturnType<typeof createControllableProc> | null;
	let stdoutSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		vi.useFakeTimers();
		taskRegistry.clear();

		tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "async-subagent-isolation-rex-status-test-"));
		agentDir = path.join(tmpBase, "agent-dir");
		defaultCwd = path.join(tmpBase, "default-cwd");
		fs.mkdirSync(path.join(defaultCwd, ".pi", "agents"), { recursive: true });
		fs.mkdirSync(agentDir, { recursive: true });
		vi.mocked(getAgentDir).mockReturnValue(agentDir);
		fs.writeFileSync(
			path.join(defaultCwd, ".pi", "agents", "tester.md"),
			`---\nname: tester\ndescription: Test agent\n---\n`,
			"utf-8",
		);

		procRef = null;
		vi.mocked(spawn).mockImplementation((() => {
			procRef = createControllableProc();
			return procRef;
		}) as any);

		savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
		process.env.PI_SUBAGENT_DEPTH = "0";
		delete process.env.PI_PROGRAM_STATUS;
	});

	afterEach(() => {
		stdoutSpy?.mockRestore();
		for (const key of ENV_KEYS) {
			if (savedEnv[key] === undefined) delete process.env[key];
			else process.env[key] = savedEnv[key];
		}
		taskRegistry.clear();
		fs.rmSync(tmpBase, { recursive: true, force: true });
		vi.clearAllMocks();
		vi.useRealTimers();
	});

	/** 刷新异步链路（fake timers 下的微任务 + 0ms 定时器）。 */
	async function flushAsync(): Promise<void> {
		await vi.advanceTimersByTimeAsync(0);
		await Promise.resolve();
	}

	it("should report working after agent_settled while the task runs, then done when it finishes", async () => {
		const pi = createMockPi();
		stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		extension(pi as any);
		const executeTool = pi._toolDefs[0].execute as ExecuteFn;
		const oscWrites = () =>
			stdoutSpy.mock.calls
				.map(([chunk]: [any]) => String(chunk))
				.filter((sequence: string) => sequence.startsWith(OSC_PREFIX));

		const executePromise = executeTool(
			"call-1",
			{ agent: "tester", task: "test task", sessionId: SESSION_ID },
			undefined,
			undefined,
			createMockTuiCtx(defaultCwd),
		);
		await executePromise;
		expect(procRef, "派单应 spawn 子进程").not.toBeNull();

		// 主 agent 回合结束（核心此刻已向终端报 done，子任务仍在跑）。
		handlerFor(pi, "agent_settled")({ aborted: false }, { mode: "tui" });
		await flushAsync();

		const working = oscWrites().filter((sequence: string) => sequence.includes("state=working:app=pi"));
		expect(working.length, `应写出 working，实际：${JSON.stringify(oscWrites())}`).toBeGreaterThan(0);
		const lastWorkingMsg = msgField(working[working.length - 1]);
		expect(lastWorkingMsg).toBeDefined();
		expect(decodeMsg(lastWorkingMsg as string)).toBe("1 subagent running");

		endProcess(procRef as any);
		await flushAsync();
		await flushAsync();

		const all = oscWrites();
		expect(all.length).toBeGreaterThan(0);
		expect(all[all.length - 1]).toBe(`${OSC_PREFIX}state=done:app=pi\x1b\\`);
	});

	it("should suppress status while an extension prompt is open and restore it once the prompt ends", async () => {
		const pi = createMockPi();
		stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		extension(pi as any);
		const executeTool = pi._toolDefs[0].execute as ExecuteFn;
		const oscWrites = () =>
			stdoutSpy.mock.calls
				.map(([chunk]: [any]) => String(chunk))
				.filter((sequence: string) => sequence.startsWith(OSC_PREFIX));

		const executePromise = executeTool(
			"call-1",
			{ agent: "tester", task: "test task", sessionId: SESSION_ID },
			undefined,
			undefined,
			createMockTuiCtx(defaultCwd),
		);
		await executePromise;
		expect(procRef, "派单应 spawn 子进程").not.toBeNull();

		// 基线：主 agent 回合结束后已替核心接管为 working。
		handlerFor(pi, "agent_settled")({ aborted: false }, { mode: "tui" });
		await flushAsync();
		const baseline = oscWrites();
		expect(baseline.length, `应已写出 working，实际：${JSON.stringify(baseline)}`).toBeGreaterThan(0);

		// 扩展自己的对话框打开：核心会自己报 blocked，我们不得覆盖。
		handlerFor(pi, "ui_prompt_start")({}, { mode: "tui" });
		await flushAsync();
		expect(oscWrites(), "beginBlocked 不应写出任何报文").toHaveLength(baseline.length);

		// blocked 期间任务结束：仍处于对话框区间，不得用 done 盖掉核心的 blocked。
		endProcess(procRef as any);
		await flushAsync();
		await flushAsync();
		expect(oscWrites(), "blocked 期间任务完成不应写出任何报文").toHaveLength(baseline.length);

		// 对话框关闭：核心会重报 resting 状态，我们必须补回恢复报文。
		handlerFor(pi, "ui_prompt_end")({}, { mode: "tui" });
		await flushAsync();
		const afterPromptEnd = oscWrites();
		expect(afterPromptEnd).toHaveLength(baseline.length + 1);
		expect(afterPromptEnd[afterPromptEnd.length - 1]).toBe(`${OSC_PREFIX}state=done:app=pi\x1b\\`);
	});
});
