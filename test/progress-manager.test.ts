import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import { SubagentProgressManager, formatElapsed } from "../src/index.ts";

const WIDGET_KEY = "async-subagent-isolation-progress";

function createMockCtx(hasUI = true) {
	return {
		hasUI,
		ui: { setWidget: vi.fn() },
	} as any;
}

function createMockTheme() {
	return {
		fg: vi.fn((color: string, text: string) => text),
		bg: vi.fn((color: string, text: string) => text),
		bold: vi.fn((text: string) => text),
		italic: vi.fn((text: string) => text),
		underline: vi.fn((text: string) => text),
		inverse: vi.fn((text: string) => text),
		strikethrough: vi.fn((text: string) => text),
		getFgAnsi: vi.fn(() => ""),
		getBgAnsi: vi.fn(() => ""),
		getColorMode: vi.fn(() => "truecolor"),
		getThinkingBorderColor: vi.fn(() => (s: string) => s),
		getBashModeBorderColor: vi.fn(() => (s: string) => s),
	} as any;
}

function getLastFactory(setWidgetMock: ReturnType<typeof vi.fn>) {
	const calls = setWidgetMock.mock.calls.filter(
		([key, value]: [unknown, unknown]) => key === WIDGET_KEY && typeof value === "function",
	);
	expect(calls.length).toBeGreaterThan(0);
	return calls[calls.length - 1][1] as (tui: unknown, theme: unknown) => { render(width: number): string[]; invalidate(): void };
}

function renderLastWidget(setWidgetMock: ReturnType<typeof vi.fn>, theme: unknown, width = 80) {
	const factory = getLastFactory(setWidgetMock);
	const component = factory({}, theme);
	expect(typeof component.render).toBe("function");
	return component.render(width);
}

/** 每行 taskId 单元格前的前缀（`●` + 一个空格，2 个显示列）。 */
const TID_PREFIX = "● ";

/** 单行（同帧内前 8 位无冲突）的折叠标签：`slice(0, 8) + "..."`。 */
const shortLabel = (taskId: string) => `${taskId.slice(0, 8)}...`;

/** 同帧内存在前 8 位相同的行时，所有行统一改用的标签：`slice(0, 8) + "..." + slice(-4)`。 */
const conflictLabel = (taskId: string) => `${taskId.slice(0, 8)}...${taskId.slice(-4)}`;

/**
 * 渲染行中 taskId 单元格的文本（`● ` 之后、第一个空格之前）。
 * taskless（taskId 为空）的行返回空串。
 */
function tidCell(row: string): string {
	expect(row.startsWith(TID_PREFIX), `任务行应以 "● " 开头：${JSON.stringify(row)}`).toBe(true);
	return row.slice(TID_PREFIX.length).split(" ")[0] ?? "";
}

/** 实例化最近一次注册的 widget 工厂（点击会立即 refresh 并重注册工厂，需重新取用）。 */
function lastComponent(setWidgetMock: ReturnType<typeof vi.fn>, theme: unknown): any {
	return getLastFactory(setWidgetMock)({}, theme) as any;
}

/** 构造一次左键 click 事件（其余字段填齐，模拟 TuiMouseEvent）。 */
function makeClick(overrides: Record<string, unknown>) {
	return {
		type: "click",
		button: "left",
		x: 0,
		y: 1,
		screenX: 0,
		screenY: 0,
		width: 120,
		height: 24,
		shift: false,
		alt: false,
		ctrl: false,
		...overrides,
	} as any;
}

describe("formatElapsed", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("pads seconds on the left (5s -> 00:05)", () => {
		expect(formatElapsed(Date.now() - 5_000)).toBe("00:05");
	});

	it("formats minutes and seconds (65s -> 01:05)", () => {
		expect(formatElapsed(Date.now() - 65_000)).toBe("01:05");
	});

	it("clamps negative values to zero", () => {
		expect(formatElapsed(Date.now() + 5_000)).toBe("00:00");
	});
});

describe("SubagentProgressManager", () => {
	let mockTheme: ReturnType<typeof createMockTheme>;

	beforeEach(() => {
		vi.useFakeTimers();
		mockTheme = createMockTheme();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("should set a component factory widget on register and render horizontal separators", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();

		manager.register(ctx, "s1", "agent-a");

		expect(ctx.ui.setWidget).toHaveBeenCalledWith(WIDGET_KEY, expect.any(Function));
		const lines = renderLastWidget(ctx.ui.setWidget, mockTheme, 80);

		expect(lines.length).toBeGreaterThanOrEqual(3);
		expect(lines[0]).toContain("Subagents (1)");
		expect(lines[0]).not.toMatch(/[┌┐└┘│]/);
		expect(lines[lines.length - 1]).not.toMatch(/[┌┐└┘│]/);
		expect(lines[lines.length - 1].replace(/─/g, "")).toBe("");

		const dataLines = lines.slice(1, -1);
		expect(dataLines.length).toBe(1);
		expect(dataLines[0]).toContain("●");
		expect(dataLines[0]).toContain("agent-a");
		expect(dataLines[0]).toContain("00:00");

		manager.unregister("s1");
	});

	it("should update only in memory and render the new phase on the next tick", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();
		manager.register(ctx, "s1", "agent-a");
		ctx.ui.setWidget.mockClear();

		manager.update("s1", { phase: "thinking" });

		expect(ctx.ui.setWidget).not.toHaveBeenCalled();

		vi.advanceTimersByTime(1000);

		expect(ctx.ui.setWidget).toHaveBeenCalledTimes(1);
		expect(ctx.ui.setWidget).toHaveBeenCalledWith(WIDGET_KEY, expect.any(Function));
		const lines = renderLastWidget(ctx.ui.setWidget, mockTheme, 80);
		const dataLines = lines.slice(1, -1);
		expect(dataLines[0]).toContain("thinking");

		manager.unregister("s1");
	});

	it("should stop the timer and clear the widget when the last agent unregisters", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();
		manager.register(ctx, "s1", "agent-a");
		manager.unregister("s1");

		expect((manager as any).timer).toBeNull();
		expect(ctx.ui.setWidget).toHaveBeenLastCalledWith(WIDGET_KEY, undefined);
	});

	it("should share one timer across concurrent registrations and refresh on non-last unregister", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();
		manager.register(ctx, "s1", "agent-a");
		const timer = (manager as any).timer;

		manager.register(ctx, "s2", "agent-b");
		manager.register(ctx, "s3", "agent-c");

		expect((manager as any).timer).toBe(timer);

		ctx.ui.setWidget.mockClear();
		manager.unregister("s2");

		expect((manager as any).timer).toBe(timer);
		expect(ctx.ui.setWidget).toHaveBeenCalledWith(WIDGET_KEY, expect.any(Function));

		manager.unregister("s1");
		manager.unregister("s3");

		expect((manager as any).timer).toBeNull();
		expect(ctx.ui.setWidget).toHaveBeenLastCalledWith(WIDGET_KEY, undefined);
	});

	it("should include a green dot, name, phase, elapsed, and recent tool summary on each agent row", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();
		manager.register(ctx, "s1", "agent-a");
		manager.update("s1", {
			phase: "tooling:bash",
			recentTools: ["bash ls -la", "read ~/file.md"],
		});

		vi.advanceTimersByTime(1000);

		const lines = renderLastWidget(ctx.ui.setWidget, mockTheme, 80);
		const dataLines = lines.slice(1, -1);

		expect(dataLines[0]).toContain("●");
		expect(mockTheme.fg).toHaveBeenCalledWith("success", "●");
		expect(dataLines[0]).toContain("agent-a");
		expect(dataLines[0]).toContain("bash");
		expect(dataLines[0]).toContain("00:01");
		expect(dataLines[0]).toContain("read ~/file.md");

		manager.unregister("s1");
	});

	it("should sort agents by startedAt and truncate earliest-started agents when over line budget", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();
		const originalRows = process.stdout.rows;
		process.stdout.rows = 4;

		try {
			const names: string[] = [];
			for (let i = 0; i < 6; i++) {
				names.push(`agent-${i}`);
				manager.register(ctx, `s${i}`, `agent-${i}`);
				vi.advanceTimersByTime(1);
			}

			const lines = renderLastWidget(ctx.ui.setWidget, mockTheme, 80);
			const dataLines = lines.slice(1, -1);

			expect(dataLines.length).toBeLessThanOrEqual(4);
			expect(dataLines[dataLines.length - 1]).toContain("agent-5");
			expect(lines.some((line) => line.includes("agent-0"))).toBe(false);
		} finally {
			process.stdout.rows = originalRows;
		}

		for (let i = 0; i < 6; i++) {
			manager.unregister(`s${i}`);
		}
	});

	it("should keep every rendered line within the requested width even with wide characters", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();
		manager.register(ctx, "s1", "🚀 火箭");
		manager.update("s1", {
			phase: "tooling:bash",
			recentTools: ["bash 你好世界.md"],
		});

		vi.advanceTimersByTime(1000);

		const lines = renderLastWidget(ctx.ui.setWidget, mockTheme, 40);

		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(40);
		}

		manager.unregister("s1");
	});

	it("should reflect the current agent count in the top label", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();
		manager.register(ctx, "s1", "agent-a");
		manager.register(ctx, "s2", "agent-b");

		vi.advanceTimersByTime(1000);

		const lines = renderLastWidget(ctx.ui.setWidget, mockTheme, 80);
		expect(lines[0]).toContain("Subagents (2)");

		manager.unregister("s1");
		manager.unregister("s2");
	});
});

describe("SubagentProgressManager — taskId 在 widget 行内默认折叠显示", () => {
	let mockTheme: ReturnType<typeof createMockTheme>;

	beforeEach(() => {
		vi.useFakeTimers();
		mockTheme = createMockTheme();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("should render the taskId collapsed to its first 8 chars plus '...' for a registered agent", () => {
		const taskId = "019ffdd3-3eb5-733d-b481-a53e5292bd40";
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();

		manager.register(ctx, taskId, "researcher");

		vi.advanceTimersByTime(1000);

		const lines = renderLastWidget(ctx.ui.setWidget, mockTheme, 120);
		const dataLines = lines.slice(1, -1);

		expect(dataLines.length).toBe(1);
		expect(dataLines[0]).toContain("019ffdd3...");
		expect(dataLines[0]).not.toContain(taskId);

		manager.unregister(taskId);
	});

	it("should display each agent's own collapsed taskId when multiple agents share the first 8 chars", () => {
		const taskId1 = "019ffdd3-3eb5-733d-b481-a53e5292bd41";
		const taskId2 = "019ffdd3-3eb5-733d-b481-a53e5292bd42";
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();

		manager.register(ctx, taskId1, "alpha");
		vi.advanceTimersByTime(1000);
		manager.register(ctx, taskId2, "beta");

		vi.advanceTimersByTime(1000);

		const lines = renderLastWidget(ctx.ui.setWidget, mockTheme, 120);
		const dataLines = lines.slice(1, -1);

		expect(dataLines.length).toBe(2);

		// Each row must carry its own label (prefix conflict -> slice(-4) suffix).
		const rowWithAlpha = dataLines.find((line) => line.includes("alpha"));
		const rowWithBeta = dataLines.find((line) => line.includes("beta"));
		expect(rowWithAlpha).toBeDefined();
		expect(rowWithBeta).toBeDefined();
		expect(rowWithAlpha!).toContain("019ffdd3...bd41");
		expect(rowWithBeta!).toContain("019ffdd3...bd42");

		manager.unregister(taskId1);
		manager.unregister(taskId2);
	});

	it("should still render a valid UUID v7 taskId as an 8-char prefix plus '...'", () => {
		const taskId = "019ffdd3-3eb5-733d-b481-a53e5292bd43";
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();

		manager.register(ctx, taskId, "worker");

		vi.advanceTimersByTime(1000);

		const lines = renderLastWidget(ctx.ui.setWidget, mockTheme, 120);
		const dataLines = lines.slice(1, -1);

		expect(dataLines.length).toBe(1);
		expect(tidCell(dataLines[0])).toMatch(/^[0-9a-f]{8}\.\.\.$/);

		manager.unregister(taskId);
	});
});

describe("SubagentProgressManager — full agent name display (red phase)", () => {
	let mockTheme: ReturnType<typeof createMockTheme>;

	beforeEach(() => {
		vi.useFakeTimers();
		mockTheme = createMockTheme();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("should display full agent name when name exceeds 8 characters (currently truncated)", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();
		const longName = "diagrammer"; // 10 chars, exceeds 8-char limit

		manager.register(ctx, "019ffdd3-3eb5-733d-b481-a53e5292bd50", longName);

		vi.advanceTimersByTime(1000);

		const lines = renderLastWidget(ctx.ui.setWidget, mockTheme, 120);
		const dataLines = lines.slice(1, -1);

		// Red phase: should contain the FULL name "diagrammer", not truncated
		// Currently FAILS because name is truncated to 8 chars
		expect(dataLines[0]).toContain(longName);

		manager.unregister("019ffdd3-3eb5-733d-b481-a53e5292bd50");
	});

	it("should display full agent name for very-long-agent-name (currently truncated)", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();
		const longName = "very-long-agent-name"; // 20 chars

		manager.register(ctx, "019ffdd3-3eb5-733d-b481-a53e5292bd51", longName);

		vi.advanceTimersByTime(1000);

		const lines = renderLastWidget(ctx.ui.setWidget, mockTheme, 120);
		const dataLines = lines.slice(1, -1);

		// Red phase: should contain the FULL name, not truncated
		// Currently FAILS because name is truncated to 8 chars
		expect(dataLines[0]).toContain(longName);

		manager.unregister("019ffdd3-3eb5-733d-b481-a53e5292bd51");
	});

	it("should keep the collapsed taskId label visible alongside the full agent name (regression lock)", () => {
		const taskId = "019ffdd3-3eb5-733d-b481-a53e5292bd52";
		const longName = "diagrammer";
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();

		manager.register(ctx, taskId, longName);

		vi.advanceTimersByTime(1000);

		const lines = renderLastWidget(ctx.ui.setWidget, mockTheme, 120);
		const dataLines = lines.slice(1, -1);

		// Green: the collapsed taskId label stays fully visible (single row -> short form).
		expect(tidCell(dataLines[0])).toBe(shortLabel(taskId));

		manager.unregister(taskId);
	});

	it("should respect width constraint even with long agent names", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();
		const longName = "very-long-agent-name";
		const taskId = "019ffdd3-3eb5-733d-b481-a53e5292bd52";

		manager.register(ctx, taskId, longName);

		vi.advanceTimersByTime(1000);

		const lines = renderLastWidget(ctx.ui.setWidget, mockTheme, 80);

		// Green: width constraint should still be respected
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(80);
		}

		manager.unregister(taskId);
	});
});

describe("SubagentProgressManager — aligned columns in widget rows", () => {
	let mockTheme: ReturnType<typeof createMockTheme>;

	// Same-length (36-char) UUID-like taskIds so only the name length varies
	// between rows and cannot skew the column-position assertions below.
	const TASK_1 = "019ffdd3-3eb5-733d-b481-a53e5292bd53";
	const TASK_2 = "019ffdd3-3eb5-733d-b481-a53e5292bd54";
	const TASK_3 = "019ffdd3-3eb5-733d-b481-a53e5292bd55";

	beforeEach(() => {
		vi.useFakeTimers();
		mockTheme = createMockTheme();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	/** Column (0-based) where the phase text starts in a rendered row. */
	const phaseIndex = (row: string) => row.indexOf("⚡");

	/** The raw text between the end of `name` and the phase column. */
	const gapAfterName = (row: string, name: string) => {
		const nameStart = row.indexOf(name);
		return row.slice(nameStart + name.length, phaseIndex(row));
	};

	/** The raw text between the end of `taskId` and the phase glyph (padded name column + one separator space). */
	const nameRegion = (row: string) => {
		// 标签长度随帧变化（折叠/展开、是否冲突兜底），因此按渲染结果定位而非写死。
		const taskEnd = TID_PREFIX.length + tidCell(row).length;
		return row.slice(taskEnd + 1, row.indexOf("⚡"));
	};

	/**
	 * Display column (0-based, in visibleWidth units) where the phase text
	 * starts in a rendered row. Unlike `phaseIndex` (a raw string offset), this
	 * is correct even when the name column contains wide chars (CJK/emoji).
	 */
	const phaseDisplayCol = (row: string) => visibleWidth(row.slice(0, row.indexOf("⚡")));

	it("should align the phase column and elapsed column across rows with different name lengths", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();
		const names = ["coder", "magi-sage", "diagrammer"];
		const taskIds = [TASK_1, TASK_2, TASK_3];

		taskIds.forEach((id, i) => manager.register(ctx, id, names[i]));
		taskIds.forEach((id) => manager.update(id, { phase: "tooling:read" }));

		vi.advanceTimersByTime(1000);

		const lines = renderLastWidget(ctx.ui.setWidget, mockTheme, 120);
		const dataLines = lines.slice(1, -1);

		expect(dataLines.length).toBe(3);

		const phaseColumns = dataLines.map(phaseIndex);
		const elapsedColumns = dataLines.map((row) => row.indexOf("00:01"));

		for (const col of phaseColumns) expect(col).toBeGreaterThanOrEqual(0);
		for (const col of elapsedColumns) expect(col).toBeGreaterThanOrEqual(0);

		// Red phase: the raw, unpadded name column shifts the phase text (and
		// therefore the elapsed MM:SS) to a different column on every row.
		expect(new Set(phaseColumns).size).toBe(1);
		expect(new Set(elapsedColumns).size).toBe(1);

		taskIds.forEach((id) => manager.unregister(id));
	});

	it("should pad short names with spaces so the phase column aligns with the longest name", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();

		manager.register(ctx, TASK_1, "coder");
		manager.register(ctx, TASK_2, "magi-sage");
		manager.register(ctx, TASK_3, "diagrammer");
		[TASK_1, TASK_2, TASK_3].forEach((id) => manager.update(id, { phase: "tooling:read" }));

		vi.advanceTimersByTime(1000);

		const lines = renderLastWidget(ctx.ui.setWidget, mockTheme, 120);
		const dataLines = lines.slice(1, -1);

		const diagrammerRow = dataLines.find((row) => row.includes("diagrammer"))!;
		const coderRow = dataLines.find((row) => row.includes("coder"))!;

		// The longest name stays fully visible (10 chars, well under the cap).
		expect(diagrammerRow).toContain("diagrammer");
		// Exactly one separator space between the full name and the phase column.
		expect(gapAfterName(diagrammerRow, "diagrammer")).toBe(" ");

		// The short name is padded with spaces up to the longest name's width, so
		// both rows start their phase text at the same column.
		expect(phaseIndex(coderRow)).toBe(phaseIndex(diagrammerRow));

		// The padding is real: the gap after "coder" is wider than one separator.
		const gap = gapAfterName(coderRow, "coder");
		expect(gap).toMatch(/^ *$/);
		expect(gap.length).toBeGreaterThan(1);

		[TASK_1, TASK_2, TASK_3].forEach((id) => manager.unregister(id));
	});

	it("should not leave a large fixed-width gap after a single short name", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();

		manager.register(ctx, TASK_1, "coder");
		manager.update(TASK_1, { phase: "tooling:read" });

		vi.advanceTimersByTime(1000);

		const lines = renderLastWidget(ctx.ui.setWidget, mockTheme, 120);
		const dataLines = lines.slice(1, -1);
		const row = dataLines[0];

		// The name column width derives from the visible agents (here: only
		// "coder"), so the phase glyph must sit right after "coder" + one
		// separator — not after a fixed width like 20 chars (which would leave a
		// ~16-char blank run). Already holds pre-fix; it is a regression lock
		// against a naive fixed-width name column.
		const gap = gapAfterName(row, "coder");
		expect(gap).toMatch(/^ *$/);
		expect(gap.length).toBeLessThanOrEqual(2);

		manager.unregister(TASK_1);
	});

	it("should widen the name column dynamically when a longer agent is added and keep rows aligned", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();

		manager.register(ctx, TASK_1, "coder");
		manager.update(TASK_1, { phase: "tooling:read" });
		vi.advanceTimersByTime(1000);

		const linesBefore = renderLastWidget(ctx.ui.setWidget, mockTheme, 120);
		const gapBefore = gapAfterName(linesBefore.slice(1, -1)[0], "coder");

		manager.register(ctx, TASK_2, "diagrammer");
		manager.update(TASK_2, { phase: "tooling:read" });
		vi.advanceTimersByTime(1000);

		const linesAfter = renderLastWidget(ctx.ui.setWidget, mockTheme, 120);
		const dataLinesAfter = linesAfter.slice(1, -1);

		const coderRow = dataLinesAfter.find((row) => row.includes("coder"))!;
		const diagrammerRow = dataLinesAfter.find((row) => row.includes("diagrammer"))!;

		// The name column grows with the longest visible name...
		const gapAfter = gapAfterName(coderRow, "coder");
		expect(gapAfter.length).toBeGreaterThan(gapBefore.length);

		// ...and both rows stay aligned on the phase column.
		expect(phaseIndex(coderRow)).toBe(phaseIndex(diagrammerRow));

		[TASK_1, TASK_2].forEach((id) => manager.unregister(id));
	});

	it("should truncate over-long names with an ellipsis and keep remaining rows aligned", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();
		const longName = "a-very-very-long-agent-name-exceeding-limit"; // 42 chars

		manager.register(ctx, TASK_1, longName);
		manager.register(ctx, TASK_2, "coder");
		[TASK_1, TASK_2].forEach((id) => manager.update(id, { phase: "tooling:read" }));

		vi.advanceTimersByTime(1000);

		const lines = renderLastWidget(ctx.ui.setWidget, mockTheme, 120);
		const dataLines = lines.slice(1, -1);

		const longRow = dataLines.find((row) => row.includes(longName.slice(0, 10)))!;
		const coderRow = dataLines.find((row) => row.includes("coder"))!;

		// The over-long name must NOT appear in full...
		expect(longRow).not.toContain(longName);
		// ...it must be cut down with an ellipsis (… or ...).
		expect(longRow).toMatch(/\.\.\.|…/);
		// The truncated row still aligns with the other rows.
		expect(phaseIndex(longRow)).toBe(phaseIndex(coderRow));

		[TASK_1, TASK_2].forEach((id) => manager.unregister(id));
	});

	it("should keep every rendered line within the requested width in all alignment scenarios", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();
		const longName = "a-very-very-long-agent-name-exceeding-limit";

		manager.register(ctx, TASK_1, "coder");
		manager.register(ctx, TASK_2, "magi-sage");
		manager.register(ctx, TASK_3, longName);
		[TASK_1, TASK_2, TASK_3].forEach((id) => manager.update(id, { phase: "tooling:read" }));

		vi.advanceTimersByTime(1000);

		// Regression lock: the alignment fix (dynamic name column + truncation
		// cap) must never push a rendered line past the requested widget width.
		for (const width of [120, 80, 40]) {
			const lines = renderLastWidget(ctx.ui.setWidget, mockTheme, width);
			for (const line of lines) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		}

		[TASK_1, TASK_2, TASK_3].forEach((id) => manager.unregister(id));
	});

	it("should fully display a 30-char name and truncate a 31-char name to 27 chars plus ellipsis at the MAX_NAME_WIDTH=30 cap", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();
		const name30 = "a".repeat(30);
		const name31 = "b".repeat(31);

		manager.register(ctx, TASK_1, name30);
		manager.register(ctx, TASK_2, name31);
		manager.register(ctx, TASK_3, "coder");
		[TASK_1, TASK_2, TASK_3].forEach((id) => manager.update(id, { phase: "tooling:read" }));

		vi.advanceTimersByTime(1000);

		const lines = renderLastWidget(ctx.ui.setWidget, mockTheme, 120);
		const dataLines = lines.slice(1, -1);

		const row30 = dataLines.find((row) => row.includes(name30))!;
		const row31 = dataLines.find((row) => row.includes("b".repeat(27)))!;
		const coderRow = dataLines.find((row) => row.includes("coder"))!;

		// Regression lock for MAX_NAME_WIDTH=30: a 30-char name fits the cap in
		// full, with no ellipsis and (being exactly the cap width) no padding —
		// the name region is just the name plus the separator space.
		expect(row30).toContain(name30);
		// The name region is the name plus the separator space — no ellipsis,
		// no padding. (Scoped to the name region, not the whole row: the phase
		// column itself ends with "...", e.g. "⚡ read...".)
		expect(nameRegion(row30)).toBe(name30 + " ");

		// A 31-char name exceeds the cap: cut to 27 chars + "..." (30 cols in
		// total), never shown in full.
		expect(nameRegion(row31)).toBe("b".repeat(27) + "..." + " ");
		expect(row31).not.toContain(name31);

		// Mixed with a short name, all rows still start their phase text at the
		// same column (pure ASCII: raw offset == display column).
		expect(phaseIndex(row30)).toBe(phaseIndex(row31));
		expect(phaseIndex(row31)).toBe(phaseIndex(coderRow));

		[TASK_1, TASK_2, TASK_3].forEach((id) => manager.unregister(id));
	});

	it("should align the phase column by display width across emoji and CJK names and keep truncated rows aligned", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();
		const cjkName = "中".repeat(20); // 40 display cols > MAX_NAME_WIDTH=30

		manager.register(ctx, TASK_1, "coder");
		manager.register(ctx, TASK_2, "🚀 火箭"); // emoji 2 cols, CJK 2 cols, space 1 col
		manager.register(ctx, TASK_3, cjkName);
		[TASK_1, TASK_2, TASK_3].forEach((id) => manager.update(id, { phase: "tooling:read" }));

		vi.advanceTimersByTime(1000);

		const lines = renderLastWidget(ctx.ui.setWidget, mockTheme, 120);
		const dataLines = lines.slice(1, -1);

		expect(dataLines.length).toBe(3);

		const coderRow = dataLines.find((row) => row.includes("coder"))!;
		const emojiRow = dataLines.find((row) => row.includes("🚀 火箭"))!;
		const cjkRow = dataLines.find((row) => row.includes("中"))!;

		// The narrow emoji name (7 display cols) fits in full.
		expect(emojiRow).toContain("🚀 火箭");

		// The over-wide CJK name (40 display cols) is truncated with an ellipsis
		// and padded back up to the cap: every name region is exactly 30 display
		// cols plus the separator space.
		const cjkRegion = nameRegion(cjkRow);
		expect(cjkRegion).toMatch(/^中+\.\.\. +$/);
		expect(visibleWidth(cjkRegion)).toBe(31);
		expect(cjkRow).not.toContain(cjkName);

		// The phase column aligns by *display* column across all rows. Raw
		// offsets differ (a CJK char occupies 2 display cols), so this must use
		// visibleWidth-based positioning, not indexOf.
		const phaseCols = dataLines.map(phaseDisplayCol);
		for (const col of phaseCols) expect(col).toBeGreaterThanOrEqual(0);
		expect(new Set(phaseCols).size).toBe(1);

		// The truncated row keeps the same name-region width as the untruncated
		// rows, so truncation does not break display-column alignment.
		expect(visibleWidth(nameRegion(coderRow))).toBe(31);
		expect(visibleWidth(nameRegion(emojiRow))).toBe(31);
		expect(visibleWidth(cjkRegion)).toBe(31);

		// No rendered line may exceed the requested widget width.
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(120);
		}

		[TASK_1, TASK_2, TASK_3].forEach((id) => manager.unregister(id));
	});
});

describe("SubagentProgressManager — 最近进度时间（cancel 质询的 lastActivity 来源，红阶段契约 6）", () => {
	// API 形状说明：契约只锁行为语义（update 后可查询到 lastActivity 类信息；
	// 从未 update 的任务返回"无进度"语义），具体 API 由实现定。测试以
	// getLastActivityAt(sessionId): number | undefined 为建议形状钉住语义；
	// 若实现选用其他名字/形状，需同步改这些断言（行为语义不得变）。

	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("update() 后应可查询到最近进度时间戳（≈ update 时刻，RED：当前无此查询能力）", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();
		manager.register(ctx, "s1", "agent-a");

		const before = Date.now();
		manager.update("s1", { phase: "thinking" });
		const after = Date.now();

		const query = (manager as any).getLastActivityAt;
		expect(typeof query, "进度管理器应暴露最近进度时间查询方法").toBe("function");
		const ts = query.call(manager, "s1");
		expect(typeof ts, "update 后应能查询到时间戳").toBe("number");
		expect(ts).toBeGreaterThanOrEqual(before);
		expect(ts).toBeLessThanOrEqual(after);

		manager.unregister("s1");
	});

	it("从未 update 的已注册任务应返回「无进度」语义（undefined，RED）", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();
		manager.register(ctx, "s1", "agent-a");

		const query = (manager as any).getLastActivityAt;
		expect(typeof query, "进度管理器应暴露最近进度时间查询方法").toBe("function");
		expect(query.call(manager, "s1"), "从未 update 的任务不得有进度时间戳").toBeUndefined();

		manager.unregister("s1");
	});

	it("再次 update 应推进最近进度时间戳（RED）", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();
		manager.register(ctx, "s1", "agent-a");

		const query = (manager as any).getLastActivityAt;
		expect(typeof query, "进度管理器应暴露最近进度时间查询方法").toBe("function");

		manager.update("s1", { phase: "thinking" });
		const first = query.call(manager, "s1");

		vi.advanceTimersByTime(5000);
		manager.update("s1", { phase: "tooling:bash" });
		const second = query.call(manager, "s1");

		expect(typeof first).toBe("number");
		expect(typeof second).toBe("number");
		expect(second).toBeGreaterThan(first);

		manager.unregister("s1");
	});

	it("unregister 后查询应回到「无进度」语义（不泄漏已注销任务的时间戳，RED）", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();
		manager.register(ctx, "s1", "agent-a");

		const query = (manager as any).getLastActivityAt;
		expect(typeof query, "进度管理器应暴露最近进度时间查询方法").toBe("function");

		manager.update("s1", { phase: "thinking" });
		manager.unregister("s1");

		expect(query.call(manager, "s1")).toBeUndefined();
	});
});

describe("SubagentProgressManager — uuid 折叠标签与点击展开（红阶段契约）", () => {
	let mockTheme: ReturnType<typeof createMockTheme>;

	// 36 字符 uuid v7 形 taskId：TASK_A / TASK_B 前 8 位相同（并行派发的常态），
	// TASK_C 前 8 位不同。
	const TASK_A = "019ffdd3-3eb5-733d-b481-a53e5292bd60";
	const TASK_B = "019ffdd3-3eb5-733d-b481-a53e5292bd61";
	const TASK_C = "019ffdd4-2ac6-744e-9f6d-8de1c3e4bd70";

	/** uuid 命中区的起点（0-based 显示列）。 */
	const uuidHitStart = () => visibleWidth(TID_PREFIX);

	beforeEach(() => {
		vi.useFakeTimers();
		mockTheme = createMockTheme();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	/** 注册单个任务并推进到首帧。 */
	function setupSingle(taskId: string, name = "researcher") {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();
		manager.register(ctx, taskId, name);
		vi.advanceTimersByTime(1000);
		return { manager, ctx };
	}

	it("should render the uuid collapsed to its first 8 chars plus '...' by default", () => {
		const { manager, ctx } = setupSingle(TASK_A);

		const row = renderLastWidget(ctx.ui.setWidget, mockTheme, 120)[1];

		expect(row).toContain(`${TASK_A.slice(0, 8)}...`);
		expect(row).not.toContain(TASK_A);

		manager.unregister(TASK_A);
	});

	it("should render exactly '019ffdd3...' for a single row with no prefix conflict", () => {
		const { manager, ctx } = setupSingle(TASK_A);

		const row = renderLastWidget(ctx.ui.setWidget, mockTheme, 120)[1];

		expect(tidCell(row)).toBe("019ffdd3...");
		expect(tidCell(row)).toBe(shortLabel(TASK_A));

		manager.unregister(TASK_A);
	});

	it("should use 'slice(0,8)...slice(-4)' on every row when two rows share the first 8 chars", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();
		manager.register(ctx, TASK_A, "alpha");
		vi.advanceTimersByTime(1000);
		manager.register(ctx, TASK_B, "beta");
		vi.advanceTimersByTime(1000);

		const dataLines = renderLastWidget(ctx.ui.setWidget, mockTheme, 120).slice(1, -1);
		const cells = dataLines.map(tidCell);

		expect(cells).toEqual(["019ffdd3...bd60", "019ffdd3...bd61"]);
		expect(cells).toEqual([conflictLabel(TASK_A), conflictLabel(TASK_B)]);
		// 同一帧内所有标签等长，列位置不会错位。
		expect(new Set(cells.map((c) => visibleWidth(c))).size).toBe(1);

		manager.unregister(TASK_A);
		manager.unregister(TASK_B);
	});

	it("should keep the short label on both rows when their first 8 chars differ", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();
		manager.register(ctx, TASK_A, "alpha");
		vi.advanceTimersByTime(1000);
		manager.register(ctx, TASK_C, "gamma");
		vi.advanceTimersByTime(1000);

		const dataLines = renderLastWidget(ctx.ui.setWidget, mockTheme, 120).slice(1, -1);

		expect(dataLines.map(tidCell)).toEqual([shortLabel(TASK_A), shortLabel(TASK_C)]);

		manager.unregister(TASK_A);
		manager.unregister(TASK_C);
	});

	it("should keep the taskId cell empty for a taskless row", () => {
		const { manager, ctx } = setupSingle("");

		const row = renderLastWidget(ctx.ui.setWidget, mockTheme, 120)[1];

		expect(tidCell(row)).toBe("");

		manager.unregister("");
	});

	it("should expand the row to the full taskId on a uuid-cell click and refresh immediately", () => {
		const { manager, ctx } = setupSingle(TASK_A);
		const width = 120;
		const component = lastComponent(ctx.ui.setWidget, mockTheme);
		expect(tidCell(component.render(width)[1])).toBe(shortLabel(TASK_A));

		ctx.ui.setWidget.mockClear();
		const result = component.handleMouse?.(makeClick({ x: uuidHitStart(), y: 1, width }));

		expect(result, "uuid 区点击应被消费").toEqual({ handled: true });
		// 点击后立即 refresh（不等 1Hz 定时器），因此已重注册 widget 工厂。
		expect(ctx.ui.setWidget).toHaveBeenCalledWith(WIDGET_KEY, expect.any(Function));
		expect(tidCell(renderLastWidget(ctx.ui.setWidget, mockTheme, width)[1])).toBe(TASK_A);

		manager.unregister(TASK_A);
	});

	it("should collapse back to the short label when the expanded row's uuid cell is clicked again", () => {
		const { manager, ctx } = setupSingle(TASK_A);
		const width = 120;

		lastComponent(ctx.ui.setWidget, mockTheme).handleMouse?.(makeClick({ x: uuidHitStart(), y: 1, width }));
		expect(tidCell(renderLastWidget(ctx.ui.setWidget, mockTheme, width)[1])).toBe(TASK_A);

		const expanded = lastComponent(ctx.ui.setWidget, mockTheme);
		const result = expanded.handleMouse?.(makeClick({ x: uuidHitStart(), y: 1, width }));

		expect(result, "展开态的 uuid 区点击应被消费").toEqual({ handled: true });
		expect(tidCell(renderLastWidget(ctx.ui.setWidget, mockTheme, width)[1])).toBe(shortLabel(TASK_A));

		manager.unregister(TASK_A);
	});

	it("should keep the row expanded across 1Hz refreshes", () => {
		const { manager, ctx } = setupSingle(TASK_A);
		const width = 120;
		expect(tidCell(renderLastWidget(ctx.ui.setWidget, mockTheme, width)[1]), "首帧应折叠").toBe(shortLabel(TASK_A));

		lastComponent(ctx.ui.setWidget, mockTheme).handleMouse?.(makeClick({ x: uuidHitStart(), y: 1, width }));
		expect(tidCell(renderLastWidget(ctx.ui.setWidget, mockTheme, width)[1])).toBe(TASK_A);

		vi.advanceTimersByTime(1000);
		expect(tidCell(renderLastWidget(ctx.ui.setWidget, mockTheme, width)[1])).toBe(TASK_A);

		vi.advanceTimersByTime(1000);
		expect(tidCell(renderLastWidget(ctx.ui.setWidget, mockTheme, width)[1])).toBe(TASK_A);

		manager.unregister(TASK_A);
	});

	it("should collapse again after unregister and re-register of the same taskId", () => {
		const { manager, ctx } = setupSingle(TASK_A);
		const width = 120;

		lastComponent(ctx.ui.setWidget, mockTheme).handleMouse?.(makeClick({ x: uuidHitStart(), y: 1, width }));
		expect(tidCell(renderLastWidget(ctx.ui.setWidget, mockTheme, width)[1])).toBe(TASK_A);

		manager.unregister(TASK_A);
		manager.register(ctx, TASK_A, "researcher");
		vi.advanceTimersByTime(1000);

		expect(tidCell(renderLastWidget(ctx.ui.setWidget, mockTheme, width)[1])).toBe(shortLabel(TASK_A));

		manager.unregister(TASK_A);
	});

	it("should not toggle when the click lands on the separator space right after the uuid cell", () => {
		const { manager, ctx } = setupSingle(TASK_A);
		const width = 120;
		const separatorX = uuidHitStart() + visibleWidth(shortLabel(TASK_A));

		const result = lastComponent(ctx.ui.setWidget, mockTheme).handleMouse?.(
			makeClick({ x: separatorX, y: 1, width }),
		);

		expect(result, "uuid 区之后的分隔空格不得被消费").toBeUndefined();
		expect(tidCell(renderLastWidget(ctx.ui.setWidget, mockTheme, width)[1])).toBe(shortLabel(TASK_A));

		manager.unregister(TASK_A);
	});

	it("should toggle when the click lands on the last cell of the collapsed uuid label", () => {
		const { manager, ctx } = setupSingle(TASK_A);
		const width = 120;
		const lastCellX = uuidHitStart() + visibleWidth(shortLabel(TASK_A)) - 1;

		const result = lastComponent(ctx.ui.setWidget, mockTheme).handleMouse?.(
			makeClick({ x: lastCellX, y: 1, width }),
		);

		expect(result, "折叠标签末格（区间的右开端点 - 1）应命中").toEqual({ handled: true });
		expect(tidCell(renderLastWidget(ctx.ui.setWidget, mockTheme, width)[1])).toBe(TASK_A);

		manager.unregister(TASK_A);
	});

	it("should expand only the clicked row when several rows share the same first 8 chars", () => {
		const manager = new SubagentProgressManager();
		const ctx = createMockCtx();
		const width = 120;
		manager.register(ctx, TASK_A, "alpha");
		vi.advanceTimersByTime(1000);
		manager.register(ctx, TASK_B, "beta");
		vi.advanceTimersByTime(1000);
		const dataLinesBefore = renderLastWidget(ctx.ui.setWidget, mockTheme, width).slice(1, -1);
		expect(dataLinesBefore.map(tidCell)).toEqual([conflictLabel(TASK_A), conflictLabel(TASK_B)]);

		lastComponent(ctx.ui.setWidget, mockTheme).handleMouse?.(makeClick({ x: uuidHitStart(), y: 1, width }));

		const dataLinesAfter = renderLastWidget(ctx.ui.setWidget, mockTheme, width).slice(1, -1);
		expect(tidCell(dataLinesAfter[0])).toBe(TASK_A);
		expect(tidCell(dataLinesAfter[1])).toBe(conflictLabel(TASK_B));

		manager.unregister(TASK_A);
		manager.unregister(TASK_B);
	});
});
