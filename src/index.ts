/**
 * Subagent Tool - Delegate tasks to specialized agents
 *
 * Spawns a separate `pi` process for each subagent invocation,
 * giving it an isolated context window.
 *
 * Supports single mode: { agent: "name", task: "..." }
 *
 * Uses JSON mode to capture structured output from subagents.
 *
 * Modified: per-agent skill directory isolation via --no-skills --skill args.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	DynamicBorder,
	type ExtensionAPI,
	type ExtensionContext,
	getMarkdownTheme,
	withFileMutationQueue,
	getAgentDir,
	parseFrontmatter,
} from "@earendil-works/pi-coding-agent";
import { Box, Container, Input, Key, Markdown, matchesKey, SelectList, type SelectItem, Spacer, Text, truncateToWidth, visibleWidth, sliceByColumn } from "@earendil-works/pi-tui";
import type { TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { createRexStatusReporter, isRexProgramStatusEnabled, type RexStatusReporter } from "./program-status.ts";
import { appendChildPointer, CHILDREN_FILE_NAME } from "./web/children.ts";
import { getGlobalServer, startWebServer } from "./web/server.ts";
import type { WebServerHandle } from "./web/server.ts";

// ===== UUID v7 helper =====

/** Generate a UUID v7 (timestamp + random) without external dependencies. */
function uuidv7(): string {
	const timestamp = Date.now();
	const rand = crypto.randomBytes(10);
	const bytes = new Uint8Array(16);
	const view = new DataView(bytes.buffer);
	// high 16 bits of the 48-bit millisecond timestamp
	view.setUint16(0, Math.floor(timestamp / 0x100000000));
	// low 32 bits of the 48-bit millisecond timestamp
	view.setUint32(2, timestamp & 0xffffffff);
	// version = 7 (high nibble)
	bytes[6] = (rand[0] & 0x0f) | 0x70;
	bytes[7] = rand[1];
	// variant = 10xxxxxx
	bytes[8] = (rand[2] & 0x3f) | 0x80;
	bytes.set(rand.subarray(3), 9);

	let hex = "";
	for (const b of bytes) {
		hex += b.toString(16).padStart(2, "0");
	}
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ===== Inlined agents.ts with skills support =====

export type AgentScope = "user" | "project" | "both";

/** Minimal model info for passing current model to subagents */
interface CurrentModel {
	provider: string;
	id: string;
}

interface AgentConfig {
	name: string;
	description: string;
	tools?: string[];
	model?: string;
	thinking?: string;
	skills?: string[];
	systemPrompt: string;
	source: "user" | "project";
	filePath: string;
}

interface AgentDiscoveryResult {
	agents: AgentConfig[];
	projectAgentsDir: string | null;
}

function parseListField(value: unknown): string[] | undefined {
	if (value === undefined || value === null) return undefined;
	if (Array.isArray(value)) {
		return (value as unknown[]).map(s => String(s).trim()).filter(Boolean);
	}
	if (typeof value === "string") {
		return value.split(",").map(s => s.trim()).filter(Boolean);
	}
	return undefined;
}

export function loadAgentsFromDir(dir: string, source: "user" | "project"): AgentConfig[] {
	const agents: AgentConfig[] = [];
	if (!fs.existsSync(dir)) return agents;
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return agents;
	}
	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;
		const filePath = path.join(dir, entry.name);
		let content: string;
		try {
			content = fs.readFileSync(filePath, "utf-8");
		} catch {
			continue;
		}
		let frontmatter: Record<string, unknown>;
		let body: string;
		try {
			({ frontmatter, body } = parseFrontmatter<Record<string, unknown>>(content));
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			console.warn(`[async-subagent-isolation] failed to parse frontmatter in ${entry.name}: ${msg.slice(0, 200)}`);
			continue;
		}
		if (typeof frontmatter.name !== "string" || frontmatter.name.trim() === "") {
			console.warn(`[async-subagent-isolation] ${entry.name}: name must be a non-empty string, skipping.`);
			continue;
		}
		if (typeof frontmatter.description !== "string" || frontmatter.description.trim() === "") {
			console.warn(`[async-subagent-isolation] ${entry.name}: description must be a string (watch YAML flow objects like {foo:bar} or null/~), skipping.`);
			continue;
		}
		const tools = parseListField(frontmatter.tools);
		const hasSkills = "skills" in frontmatter;
		const skills = hasSkills ? parseListField(frontmatter.skills) ?? [] : undefined;
		const rawThinking = frontmatter.thinking;
		const thinking =
			typeof rawThinking === "string" && isThinkingLevel(rawThinking)
				? rawThinking
				: undefined;
		agents.push({
			name: frontmatter.name as string,
			description: frontmatter.description as string,
			tools: tools && tools.length > 0 ? tools : undefined,
			model: frontmatter.model as string | undefined,
			thinking,
			skills,
			systemPrompt: body,
			source,
			filePath,
		});
	}
	return agents;
}

function isDirectory(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

// ===== Subagent spawn preflight (cwd / command validation) =====

export type PreflightCode = "CWD_MISSING" | "CWD_NOT_DIR" | "EXEC_MISSING" | "CWD_INACCESSIBLE";

export interface PreflightResult {
	ok: boolean;
	code?: PreflightCode | null;
	message?: string;
	fields?: {
		command?: string;
		cwd?: string;
		cwdExists?: boolean;
		source?: "session";
	};
}

/** Facts gathered by (a)sync fs probes; decision itself is pure. */
interface PreflightFacts {
	command: string;
	cwd: string;
	source?: "session";
	/** true = 任一 cwd 探针（checkExists/isDir）抛错。"探测失败"与"探测为否"
	 *  是两种不同事实，必须独立记录——压成同一个（cwdErrno=undefined）正是
	 *  ENOENT-vs-EACCES 误判与 fail-open 的根因。 */
	cwdProbeFailed?: boolean;
	/** errno of a failed cwd probe, recorded verbatim (e.g. "ENOENT", "EACCES");
	 *  "EUNKNOWN" when the throw carried no `.code` — 可辨识占位值，不冒充任何
	 *  真实 errno。 */
	cwdErrno?: string;
	cwdExists: boolean;
	/** undefined when the isDir probe was not reached or itself threw
	 *  （未探测/探测失败 ≠ 探针确定为 false）。 */
	cwdIsDir?: boolean;
	/** undefined when the exec check does not apply (non-absolute command). */
	executable?: boolean;
	/** errno of the failed exec probe, surfaced verbatim in the EXEC_MISSING message. */
	execErrno?: string;
}

function decidePreflight(f: PreflightFacts): PreflightResult {
	// 判定优先级是刻意的：cwd 先判、command 后判——两者同时异常时只报 cwd。
	const fields = { command: f.command, cwd: f.cwd, source: f.source };
	if (f.cwdProbeFailed === true) {
		// 探针抛错 = "我无法判定"，绝不能读作"探针确定为否"。errno 分类（全局
		// 仅此一处）：ENOENT/ENOTDIR 带原生语义（路径上无此物 / 父级分量是文件）
		// ——checkExists 先 true、随后 isDir 抛 ENOENT 属两次探测之间目录被删
		// （TOCTOU），此时"不存在"才是诚实且可行动的答案；其余 errno
		// （EACCES/ELOOP/ENAMETOOLONG/…）与"无 errno 的抛错"（记作 EUNKNOWN）=
		// 无法判定存在性，绝不谎称"不存在"。
		if (f.cwdErrno === "ENOENT" || f.cwdErrno === "ENOTDIR") {
			return {
				ok: false,
				code: "CWD_MISSING",
				message: `[CWD_MISSING] 子代理工作目录不存在: ${f.cwd}（来源: session cwd）。不会自动创建该目录；如确需使用，请先创建该目录后重试。`,
				fields: { ...fields, cwdExists: false },
			};
		}
		// CWD_INACCESSIBLE 语义 = "目录存在但无法访问"，故 fields.cwdExists 恒为 true。
		return {
			ok: false,
			code: "CWD_INACCESSIBLE",
			message: `[CWD_INACCESSIBLE] 子代理工作目录存在但无法访问: ${f.cwd}（errno=${f.cwdErrno ?? "EUNKNOWN"}）。请检查目录权限/链接环路后重试。`,
			fields: { ...fields, cwdExists: true },
		};
	}
	if (!f.cwdExists) {
		// checkExists 未抛错且返回 false = 探针确定"不存在"（非探测失败）。
		return {
			ok: false,
			code: "CWD_MISSING",
			message: `[CWD_MISSING] 子代理工作目录不存在: ${f.cwd}（来源: session cwd）。不会自动创建该目录；如确需使用，请先创建该目录后重试。`,
			fields: { ...fields, cwdExists: false },
		};
	}
	if (f.cwdIsDir === false) {
		return {
			ok: false,
			code: "CWD_NOT_DIR",
			message: `[CWD_NOT_DIR] 子代理工作目录已存在但不是目录: ${f.cwd}。请改为传入一个目录路径。`,
			fields: { ...fields, cwdExists: true },
		};
	}
	if (f.executable === false) {
		return {
			ok: false,
			code: "EXEC_MISSING",
			message: `[EXEC_MISSING] 子代理启动命令不可执行: ${f.command}（errno=${f.execErrno ?? "EUNKNOWN"}）。长生命周期 pi 进程持有的 node 路径可能已因 Homebrew 升级被删除，请重启 pi 后重试。`,
			fields: { ...fields, cwdExists: true },
		};
	}
	// 正向判定：ok:true 只在 cwdIsDir === true（探针确定"是目录"）时成立。
	// `!== false` 是 bug——探针抛错留下的 undefined 不是"是"。
	if (f.cwdIsDir === true) {
		return { ok: true };
	}
	// 兜底（按采集逻辑不可达：cwdExists 为 true 且探针未抛错时 isDir 必写下
	// boolean）。存在仅为保证任何事实组合都 fail-closed，绝不静默放行。
	return {
		ok: false,
		code: "CWD_INACCESSIBLE",
		message: `[CWD_INACCESSIBLE] 子代理工作目录存在但无法访问: ${f.cwd}（errno=${f.cwdErrno ?? "EUNKNOWN"}）。请检查目录权限/链接环路后重试。`,
		fields: { ...fields, cwdExists: true },
	};
}

/**
 * Pre-spawn validation (async contract form). Returns a structured result
 * instead of throwing so callers can propagate code/fields through the
 * normal result channel. fs checks are injected for testability.
 *
 * 公共 API：注入式事实采集的官方接缝，供需要自定义探针的调用方（含测
 * 试）使用。纯适配器：只负责"await 注入的探针采集事实、如实记录 errno 与
 * 探测失败 → 交给 decidePreflight → 返回"，内部无任何独立判定分支（判定逻
 * 辑全局仅 decidePreflight 一处）。生产路径走同步入口 preflightSpawnSync
 * 以保证 spawn 时序（异步入口曾因引入 microtask 导致 107 个既有用例失败）。
 * The executable check applies only to absolute command paths — bare names
 * like "pi" resolve via PATH at spawn time and must not be access()-checked.
 */
export async function preflightSpawn(opts: {
	command: string;
	cwd: string;
	source?: "session";
	checkExists: (p: string) => Promise<boolean>;
	isDir: (p: string) => Promise<boolean>;
	hasExec: (p: string) => Promise<boolean>;
}): Promise<PreflightResult> {
	const facts: PreflightFacts = { command: opts.command, cwd: opts.cwd, source: opts.source, cwdExists: false };
	try {
		facts.cwdExists = await opts.checkExists(opts.cwd);
	} catch (err) {
		// 探针抛错 = 探测失败（独立事实），无 .code 时记可辨识占位值 EUNKNOWN。
		facts.cwdProbeFailed = true;
		facts.cwdErrno = (err as NodeJS.ErrnoException).code ?? "EUNKNOWN";
	}
	if (facts.cwdExists) {
		try {
			facts.cwdIsDir = await opts.isDir(opts.cwd);
		} catch (err) {
			facts.cwdProbeFailed = true;
			facts.cwdErrno = (err as NodeJS.ErrnoException).code ?? "EUNKNOWN";
		}
	}
	if (facts.cwdExists && facts.cwdIsDir === true && path.isAbsolute(opts.command)) {
		try {
			facts.executable = await opts.hasExec(opts.command);
		} catch (err) {
			facts.executable = false;
			facts.execErrno = (err as NodeJS.ErrnoException).code;
		}
	}
	return decidePreflight(facts);
}

/**
 * Synchronous preflight for runSingleAgent: spawn must stay reachable
 * within the same synchronous segment as before the preflight existed
 * (async fs probes would delay spawn past callers that assert immediately).
 * 纯适配器：statSync/accessSync 采集事实（如实记录 errno）→ decidePreflight
 * 统一判定，内部无独立判定分支。
 */
function preflightSpawnSync(input: { command: string; cwd: string; source?: "session" }): PreflightResult {
	const facts: PreflightFacts = { command: input.command, cwd: input.cwd, source: input.source, cwdExists: false };
	try {
		const stat = fs.statSync(input.cwd);
		facts.cwdExists = true;
		facts.cwdIsDir = stat.isDirectory();
	} catch (err) {
		// 与异步入口同一纪律：抛错 = 探测失败，无 .code 时记 EUNKNOWN。
		facts.cwdProbeFailed = true;
		facts.cwdErrno = (err as NodeJS.ErrnoException).code ?? "EUNKNOWN";
	}
	if (facts.cwdExists && facts.cwdIsDir === true && path.isAbsolute(input.command)) {
		try {
			fs.accessSync(input.command, fs.constants.X_OK);
			facts.executable = true;
		} catch (err) {
			facts.executable = false;
			facts.execErrno = (err as NodeJS.ErrnoException).code;
		}
	}
	return decidePreflight(facts);
}

function findNearestProjectAgentsDir(cwd: string): string | null {
	let currentDir = cwd;
	while (true) {
		const candidate = path.join(currentDir, ".pi", "agents");
		if (isDirectory(candidate)) return candidate;
		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) return null;
		currentDir = parentDir;
	}
}

// ===== Thinking level / model override config =====

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** Check whether a value is a valid thinking level (case-sensitive). */
export function isThinkingLevel(value: string): boolean {
	return typeof value === "string" && THINKING_LEVELS.has(value);
}

export interface ModelOverride {
	model?: string;
	thinking?: string;
}

/**
 * Normalize a raw override value from the config file.
 * - Non-empty string -> { model: value } (legacy format)
 * - Object -> keep only valid `model` (non-empty string) and `thinking`
 *   (valid thinking level) fields
 * - Anything else -> undefined
 */
export function normalizeOverride(value: unknown): ModelOverride | undefined {
	if (typeof value === "string") {
		const trimmed = value.trim();
		return trimmed ? { model: trimmed } : undefined;
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	const result: ModelOverride = {};
	if (typeof record.model === "string") {
		const modelTrimmed = record.model.trim();
		if (modelTrimmed) result.model = modelTrimmed;
	}
	if (typeof record.thinking === "string" && isThinkingLevel(record.thinking)) result.thinking = record.thinking;
	return result.model !== undefined || result.thinking !== undefined ? result : undefined;
}

/**
 * Load a single model-overrides JSON file. Returns {} on any error
 * (missing/unreadable file, invalid JSON, or invalid values), logging a
 * warning to help troubleshoot configuration problems.
 */
export function loadModelOverridesFile(filePath: string): Record<string, ModelOverride> {
	try {
		const content = fs.readFileSync(filePath, "utf-8");
		const parsed: unknown = JSON.parse(content.replace(/^\uFEFF/, "")); // strip a BOM prefix before parsing
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			console.warn(`[async-subagent-isolation] ${filePath}: expected a JSON object, ignoring.`);
			return {};
		}
		const overrides: Record<string, ModelOverride> = {};
		for (const [key, value] of Object.entries(parsed)) {
			const normalized = normalizeOverride(value);
			if (normalized) overrides[key] = normalized;
		}
		return overrides;
	} catch (err) {
		if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) {
			console.warn(`[async-subagent-isolation] failed to load ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
		}
		return {};
	}
}

/**
 * Load model overrides from the user-level config
 * (~/.pi/agent/subagent-isolation.json) merged with the nearest project-level
 * config (.pi/subagent-isolation.json found by walking up from cwd).
 * Project-level entries override user-level entries by key.
 */
export function loadModelOverrides(cwd: string): Record<string, ModelOverride> {
	const userOverrides = loadModelOverridesFile(path.join(getAgentDir(), "subagent-isolation.json"));
	let currentDir = cwd;
	let projectOverrides: Record<string, ModelOverride> = {};
	while (true) {
		const candidate = path.join(currentDir, ".pi", "subagent-isolation.json");
		if (fs.existsSync(candidate)) {
			projectOverrides = loadModelOverridesFile(candidate);
			break;
		}
		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) break;
		currentDir = parentDir;
	}
	// 进程内存级临时覆盖并入派发读取处（最高优先级、整 key 语义、不落盘）。
	return { ...userOverrides, ...projectOverrides, ...getProcessOverrides() };
}

// ===== Dispatch roster config (派发名单制) =====

/**
 * Effective `dispatch` config for one cwd. `present` distinguishes list mode
 * (a `dispatch` field exists at the user or project level) from legacy mode
 * (no field anywhere). `roster` maps a dispatcher name to the child names it
 * may dispatch; a missing key means "leaf".
 */
interface DispatchConfig {
	present: boolean;
	roster: Record<string, string[]>;
	/** Shape violations found while normalizing `dispatch` (blocking at startup). */
	shapeErrors: string[];
}

/**
 * Normalize a raw `dispatch` value: keep string entries (trimmed, non-empty)
 * and collect shape violations (a non-object dispatch, a non-array row, a
 * non-string/empty element). Violating entries are dropped from the roster but
 * still reported, so startup validation can fail closed on them.
 */
function normalizeDispatchRoster(value: unknown): { roster: Record<string, string[]>; shapeErrors: string[] } {
	const roster: Record<string, string[]> = {};
	const shapeErrors: string[] = [];
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		shapeErrors.push("dispatch 必须是一个对象：{ 管事的: [可派子 agent, ...] }");
		return { roster, shapeErrors };
	}
	for (const [rawName, children] of Object.entries(value as Record<string, unknown>)) {
		const name = rawName.trim();
		if (!Array.isArray(children)) {
			shapeErrors.push(`dispatch["${name}"] 的值必须是数组`);
			continue;
		}
		const cleaned: string[] = [];
		for (const child of children) {
			if (typeof child !== "string" || child.trim() === "") {
				shapeErrors.push(`dispatch["${name}"] 含非字符串或空白的 agent 名`);
				continue;
			}
			cleaned.push(child.trim());
		}
		roster[name] = cleaned;
	}
	return { roster, shapeErrors };
}

/**
 * Read one config file's top-level `dispatch` field. Returns undefined when
 * the file cannot be read (treated like a missing file). A JSON parse failure
 * warns and counts as "no dispatch field" (legacy fallback, never
 * fail-closed); otherwise `present` reports whether the field exists (even
 * when invalid) and `roster`/`shapeErrors` are the normalized table plus its
 * shape violations.
 */
function readDispatchField(
	filePath: string,
): { present: boolean; roster: Record<string, string[]>; shapeErrors: string[] } | undefined {
	let content: string;
	try {
		content = fs.readFileSync(filePath, "utf-8");
	} catch {
		return undefined;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(content.replace(/^\uFEFF/, ""));
	} catch (err) {
		console.warn(
			`[async-subagent-isolation] ${filePath}: JSON 解析失败，按未配置 dispatch 处理（${err instanceof Error ? err.message : String(err)}）`,
		);
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return { present: false, roster: {}, shapeErrors: [] };
	}
	const record = parsed as Record<string, unknown>;
	if (!Object.prototype.hasOwnProperty.call(record, "dispatch")) {
		return { present: false, roster: {}, shapeErrors: [] };
	}
	const { roster, shapeErrors } = normalizeDispatchRoster(record.dispatch);
	return { present: true, roster, shapeErrors };
}

/**
 * Resolve the effective dispatch config for cwd, using the same two-level
 * lookup as the model overrides: user-level
 * (~/.pi/agent/subagent-isolation.json) plus the nearest project-level
 * (.pi/subagent-isolation.json walking up from cwd). A project-level
 * `dispatch` replaces the user-level one as a whole; a project file without
 * the field leaves the user-level roster in effect. No field at either level
 * -> legacy mode (present === false).
 */
function loadDispatchConfig(cwd: string): DispatchConfig {
	type Field = { present: boolean; roster: Record<string, string[]>; shapeErrors: string[] };
	let userField: Field | undefined;
	try {
		const userDir = getAgentDir();
		if (typeof userDir === "string" && userDir) {
			userField = readDispatchField(path.join(userDir, "subagent-isolation.json"));
		}
	} catch {
		userField = undefined;
	}
	let projectField: Field | undefined;
	try {
		let currentDir = cwd;
		while (true) {
			const candidate = path.join(currentDir, ".pi", "subagent-isolation.json");
			if (fs.existsSync(candidate)) {
				projectField = readDispatchField(candidate);
				break;
			}
			const parentDir = path.dirname(currentDir);
			if (parentDir === currentDir) break;
			currentDir = parentDir;
		}
	} catch {
		projectField = undefined;
	}
	if (projectField?.present) return { present: true, roster: projectField.roster, shapeErrors: projectField.shapeErrors };
	if (userField?.present) return { present: true, roster: userField.roster, shapeErrors: userField.shapeErrors };
	return { present: false, roster: {}, shapeErrors: [] };
}

/**
 * Read one config file's top-level `rexProgramStatus` boolean field. Returns
 * undefined when the file is missing/unreadable, when its JSON is invalid, or
 * when the field is absent/not a boolean — every one of those means "no
 * opinion" and falls through to the next level (default: enabled).
 */
function readRexProgramStatusField(filePath: string): boolean | undefined {
	let content: string;
	try {
		content = fs.readFileSync(filePath, "utf-8");
	} catch {
		return undefined;
	}
	try {
		const parsed: unknown = JSON.parse(content.replace(/^\uFEFF/, ""));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
		const value = (parsed as Record<string, unknown>).rexProgramStatus;
		return typeof value === "boolean" ? value : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Resolve the `rexProgramStatus` switch for cwd with the same two-level lookup
 * as the dispatch config: user-level (~/.pi/agent/subagent-isolation.json) plus
 * the nearest project-level (.pi/subagent-isolation.json walking up from cwd).
 * The project level wins; anything missing or invalid defaults to true.
 */
function loadRexProgramStatus(cwd: string): boolean {
	let projectValue: boolean | undefined;
	try {
		let currentDir = cwd;
		while (true) {
			const candidate = path.join(currentDir, ".pi", "subagent-isolation.json");
			if (fs.existsSync(candidate)) {
				projectValue = readRexProgramStatusField(candidate);
				break;
			}
			const parentDir = path.dirname(currentDir);
			if (parentDir === currentDir) break;
			currentDir = parentDir;
		}
	} catch {
		projectValue = undefined;
	}
	if (projectValue !== undefined) return projectValue;
	let userValue: boolean | undefined;
	try {
		const userDir = getAgentDir();
		if (typeof userDir === "string" && userDir) {
			userValue = readRexProgramStatusField(path.join(userDir, "subagent-isolation.json"));
		}
	} catch {
		userValue = undefined;
	}
	return userValue ?? true;
}

/** Parse the PI_SUBAGENT_ALLOWED roster (comma-separated; unset == empty). */
function parseAllowedList(raw: string | undefined): string[] {
	return (raw ?? "")
		.split(",")
		.map((name) => name.trim())
		.filter(Boolean);
}

/**
 * The roster of the current process: inside a subagent (depth >= 1) the
 * parent-injected PI_SUBAGENT_ALLOWED environment variable is authoritative;
 * at main depth it is the config's `main` row.
 */
function resolveActiveAllowedList(config: DispatchConfig): string[] {
	if (parseEnvInt(process.env.PI_SUBAGENT_DEPTH, 0) >= 1) {
		return parseAllowedList(process.env.PI_SUBAGENT_ALLOWED);
	}
	return config.roster.main ?? [];
}

/**
 * Compose the effective roster of one actor (main or a child agent name) from
 * the factory snapshot S and the runtime config C: every present source
 * contributes its row for the actor (a missing row counts as an empty row),
 * and the result is the intersection of those rows, ordered by S when S is
 * present and by C otherwise. No present source -> [] (legacy callers must not
 * derive a roster at all).
 */
function composeEffectiveRoster(snapshot: DispatchConfig, runtime: DispatchConfig, actor: string): string[] {
	const sources: string[][] = [];
	if (snapshot.present) sources.push(snapshot.roster[actor] ?? []);
	if (runtime.present) sources.push(runtime.roster[actor] ?? []);
	if (sources.length === 0) return [];
	const [ordered, ...rest] = sources;
	// Intersect preserving the S (or C) row order and drop duplicates: the
	// rejection text and the child env must never repeat a name.
	const composed: string[] = [];
	const seen = new Set<string>();
	for (const name of ordered) {
		if (seen.has(name) || !rest.every((row) => row.includes(name))) continue;
		seen.add(name);
		composed.push(name);
	}
	return composed;
}

/** One startup-validation finding; blocking findings make the factory fail closed. */
interface DispatchIssue {
	message: string;
	blocking: boolean;
}

/**
 * Validate one effective dispatch config against the discovered agents
 * (user-level agents/ plus the config tree's .pi/agents/):
 * - blocking: shape violations, missing `main`, table names without an agent
 *   file, managers that are not read-only (tools missing/empty counts as not
 *   read-only), cycles (self-loops included), names unreachable from main;
 * - non-blocking hint: a discovered agent that no roster mentions.
 */
function validateDispatchConfig(config: DispatchConfig, agents: AgentConfig[]): DispatchIssue[] {
	const issues: DispatchIssue[] = [];
	const report = (message: string, blocking = true) => {
		issues.push({ message, blocking });
	};

	for (const shapeError of config.shapeErrors) report(`dispatch 形状非法：${shapeError}`);

	const roster = config.roster;
	const hasMain = Object.prototype.hasOwnProperty.call(roster, "main");
	if (!hasMain) report('dispatch 缺少 "main" 行（入口）');

	// Every name in the table (manager keys except main, plus every child) must
	// have a corresponding .md.
	const tableNames = new Set<string>();
	for (const [manager, children] of Object.entries(roster)) {
		if (manager !== "main") tableNames.add(manager);
		for (const child of children) tableNames.add(child);
	}
	const agentsByName = new Map(agents.map((agent) => [agent.name, agent]));
	for (const name of tableNames) {
		if (!agentsByName.has(name)) report(`dispatch 里的 "${name}" 找不到对应的 agent 文件`);
	}

	// Managers (every key except main) must be read-only: tools declared and
	// free of write/edit (bash does not count), and they must declare the
	// `subagent` tool — it is forwarded via `--tools` to the spawned process,
	// and that whitelist also governs extension tools, so without it the
	// manager cannot dispatch at all.
	for (const manager of Object.keys(roster)) {
		if (manager === "main") continue;
		const agent = agentsByName.get(manager);
		if (!agent) continue; // the missing file was already reported above
		if (!agent.tools || agent.tools.includes("write") || agent.tools.includes("edit")) {
			report(`管事的 agent "${manager}" 的工具面含 write/edit（或未声明 tools），不是只读人设`);
		}
		// tools missing/empty is already covered by the read-only check above;
		// only a declared-but-subagent-less tool surface is reported here.
		if (agent.tools && agent.tools.length > 0 && !agent.tools.includes("subagent")) {
			report(`管事的 agent "${manager}" 的 tools 未声明 subagent，无法派发`);
		}
	}

	// Cycles anywhere in the table (self-loops included).
	const visiting = new Set<string>();
	const visited = new Set<string>();
	const stack: string[] = [];
	const visit = (node: string) => {
		if (visiting.has(node)) {
			const start = stack.indexOf(node);
			report(`dispatch 存在环：${[...stack.slice(start), node].join(" → ")}`);
			return;
		}
		if (visited.has(node)) return;
		visiting.add(node);
		stack.push(node);
		for (const child of roster[node] ?? []) visit(child);
		stack.pop();
		visiting.delete(node);
		visited.add(node);
	};
	for (const manager of Object.keys(roster)) visit(manager);

	// Reachability from main along the roster edges.
	if (hasMain) {
		const reachable = new Set<string>();
		const queue = ["main"];
		while (queue.length > 0) {
			const node = queue.shift() as string;
			for (const child of roster[node] ?? []) {
				if (!reachable.has(child)) {
					reachable.add(child);
					queue.push(child);
				}
			}
		}
		for (const name of tableNames) {
			if (!reachable.has(name)) report(`agent "${name}" 从 main 沿名单到达不了`);
		}
	}

	// Non-blocking hint: a discovered agent that no roster mentions.
	for (const agent of agents) {
		if (!tableNames.has(agent.name)) report(`agent "${agent.name}" 不在任何名单里，不会被派到`, false);
	}
	return issues;
}

// ===== Process memory-level overrides (进程内存级临时覆盖) =====
// 多个 pi 窗口共享同一 subagent-isolation.json：某窗口工作过程中临时调整某
// 个 subagent 的 model/thinking，只在该进程生效、不落盘、退出即消失。模块
// 级单例（与 progressManager 同模式），测试经 resetProcessOverridesForTests
// 隔离。
let processOverrides: Record<string, ModelOverride> = {};

/**
 * 写内存层覆盖。patch 语义与 writeModelOverride 一致：string 设 / null 清
 * 字段 / undefined 不动；末字段清空删整 key；保留字拒绝（原型污染防护）。
 * 不落盘、不读文件。
 */
export function setProcessOverride(
	agentName: string,
	patch: { model?: string | null; thinking?: string | null },
): { ok: true } | { ok: false; error: string } {
	if (agentName === "__proto__" || agentName === "constructor" || agentName === "prototype") {
		return { ok: false, error: `invalid agent name ${JSON.stringify(agentName)} (reserved key)` };
	}
	if (patch.model !== undefined && patch.model !== null) {
		if (typeof patch.model !== "string" || patch.model.trim() === "") {
			return { ok: false, error: `model must be a non-empty string, got ${JSON.stringify(patch.model)}` };
		}
	}
	if (patch.thinking !== undefined && patch.thinking !== null) {
		if (typeof patch.thinking !== "string" || !isThinkingLevel(patch.thinking)) {
			return {
				ok: false,
				error: `invalid thinking level ${JSON.stringify(patch.thinking)} (must be one of: ${[...THINKING_LEVELS].join(", ")})`,
			};
		}
	}

	const entry = Object.prototype.hasOwnProperty.call(processOverrides, agentName)
		? { ...processOverrides[agentName] }
		: {};
	if (patch.model === null) delete entry.model;
	else if (patch.model !== undefined) entry.model = patch.model.trim();
	if (patch.thinking === null) delete entry.thinking;
	else if (patch.thinking !== undefined) entry.thinking = patch.thinking;
	if (Object.keys(entry).length === 0) delete processOverrides[agentName];
	else processOverrides[agentName] = entry;
	return { ok: true };
}

/** 读内存层覆盖（返回副本：调用方修改不影响内存层）。 */
export function getProcessOverrides(): Record<string, ModelOverride> {
	const copy: Record<string, ModelOverride> = {};
	for (const [name, entry] of Object.entries(processOverrides)) {
		copy[name] = { ...entry };
	}
	return copy;
}

/** 删除指名 agent 的整条内存覆盖（无 entry 时 no-op）。 */
export function clearProcessOverride(agentName: string): void {
	delete processOverrides[agentName];
}

/**
 * 测试隔离钩子（参照 resetProgressManagerForTests）：清空模块级内存覆盖层，
 * 模拟进程退出/reload。生产代码不调用。
 */
export function resetProcessOverridesForTests(): void {
	processOverrides = {};
}

/** One agent's effective model/thinking with the source each value comes from. */
export interface EffectiveModelConfig {
	name: string;
	model?: string;
	modelSource?: "process" | "project" | "user" | "frontmatter";
	thinking?: string;
	thinkingSource?: "process" | "project" | "user" | "frontmatter";
}

/**
 * Merge the view of what model/thinking actually applies to each agent.
 * Priority: process memory > project json > user json > frontmatter. Mirrors
 * loadModelOverrides' runtime merge exactly: whole-key replacement
 * ({...user, ...project, ...process}), NOT field-wise — when a higher layer's
 * entry exists for a key, lower layers' other fields are invisible to
 * dispatch, so they must be invisible here too.
 */
export function computeEffectiveModelConfigs(
	agents: AgentConfig[],
	userOverrides: Record<string, ModelOverride>,
	projectOverrides: Record<string, ModelOverride>,
	processOverrides?: Record<string, ModelOverride>,
): EffectiveModelConfig[] {
	const merged: Record<string, ModelOverride> = {
		...userOverrides,
		...projectOverrides,
		...processOverrides,
	};
	return agents.map((agent) => {
		const result: EffectiveModelConfig = { name: agent.name };
		// hasOwnProperty guards: an agent named e.g. "constructor" must not pick
		// up inherited Object.prototype members as if they were overrides.
		const override = Object.prototype.hasOwnProperty.call(merged, agent.name) ? merged[agent.name] : undefined;
		const jsonSource = Object.prototype.hasOwnProperty.call(processOverrides ?? {}, agent.name)
			? "process"
			: Object.prototype.hasOwnProperty.call(projectOverrides, agent.name)
				? "project"
				: "user";
		if (override?.model !== undefined) {
			result.model = override.model;
			result.modelSource = jsonSource;
		} else if (agent.model !== undefined) {
			result.model = agent.model;
			result.modelSource = "frontmatter";
		}
		if (override?.thinking !== undefined) {
			result.thinking = override.thinking;
			result.thinkingSource = jsonSource;
		} else if (agent.thinking !== undefined) {
			result.thinking = agent.thinking;
			result.thinkingSource = "frontmatter";
		}
		return result;
	});
}

/**
 * Write one agent's model/thinking override into a subagent-isolation.json file.
 * patch semantics: string sets, null clears, undefined leaves untouched.
 * Clearing the last field removes the whole key (no empty objects left behind).
 * Reads the raw JSON and writes it back with unknown top-level keys and unknown
 * in-entry fields preserved verbatim — deliberately NOT via normalizeOverride,
 * which would drop them. All validation happens before any write; invalid
 * values or an unreadable/invalid target file are rejected as a whole
 * ({ ok: false, error }) without producing a half-written state.
 */
export function writeModelOverride(
	filePath: string,
	agentName: string,
	patch: { model?: string | null; thinking?: string | null },
): { ok: true } | { ok: false; error: string } {
	// Reserved keys (prototype-pollution vectors) are rejected outright,
	// before any validation or IO.
	if (agentName === "__proto__" || agentName === "constructor" || agentName === "prototype") {
		return { ok: false, error: `invalid agent name ${JSON.stringify(agentName)} (reserved key)` };
	}
	if (patch.model !== undefined && patch.model !== null) {
		if (typeof patch.model !== "string" || patch.model.trim() === "") {
			return { ok: false, error: `model must be a non-empty string, got ${JSON.stringify(patch.model)}` };
		}
	}
	if (patch.thinking !== undefined && patch.thinking !== null) {
		if (typeof patch.thinking !== "string" || !isThinkingLevel(patch.thinking)) {
			return {
				ok: false,
				error: `invalid thinking level ${JSON.stringify(patch.thinking)} (must be one of: ${[...THINKING_LEVELS].join(", ")})`,
			};
		}
	}

	const setsModel = typeof patch.model === "string";
	const setsThinking = typeof patch.thinking === "string";

	let raw: Record<string, unknown> = {};
	if (fs.existsSync(filePath)) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(fs.readFileSync(filePath, "utf-8"));
		} catch (err) {
			return {
				ok: false,
				error: `${filePath}: invalid JSON (${err instanceof Error ? err.message : String(err)}), refusing to overwrite`,
			};
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			return { ok: false, error: `${filePath}: expected a JSON object, refusing to overwrite` };
		}
		raw = parsed as Record<string, unknown>;
	}

	const existing = Object.prototype.hasOwnProperty.call(raw, agentName) ? raw[agentName] : undefined;
	// Clearing an agent with no entry is a no-op: create neither key nor file.
	if (!setsModel && !setsThinking && existing === undefined) {
		return { ok: true };
	}

	// Upgrade a legacy string entry ("name": "model-id") to object form in
	// place; copy object entries so unknown fields survive verbatim. An entry
	// of any other (invalid) type — number, array, null — is replaced wholesale
	// by a normalized object rather than merged or preserved.
	let entry: Record<string, unknown>;
	if (typeof existing === "string") {
		entry = { model: existing };
	} else if (typeof existing === "object" && existing !== null && !Array.isArray(existing)) {
		entry = { ...(existing as Record<string, unknown>) };
	} else {
		entry = {};
	}
	if (setsModel) entry.model = (patch.model as string).trim();
	if (setsThinking) entry.thinking = patch.thinking;
	if (patch.model === null) delete entry.model;
	if (patch.thinking === null) delete entry.thinking;
	if (Object.keys(entry).length === 0) delete raw[agentName];
	else raw[agentName] = entry;

	try {
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		fs.writeFileSync(filePath, `${JSON.stringify(raw, null, 2)}\n`, "utf-8");
	} catch (err) {
		return { ok: false, error: `failed to write ${filePath}: ${err instanceof Error ? err.message : String(err)}` };
	}
	return { ok: true };
}

/**
 * Resolve which subagent-isolation.json a scope writes to. user → the file
 * under getAgentDir(); project → the nearest .pi/subagent-isolation.json found
 * walking up from cwd (the same file that governs reads for that cwd), falling
 * back to cwd/.pi/subagent-isolation.json when none exists yet.
 */
export function resolveModelOverridePath(scope: "user" | "project", cwd: string): string {
	if (scope === "user") return path.join(getAgentDir(), "subagent-isolation.json");
	let currentDir = cwd;
	while (true) {
		const candidate = path.join(currentDir, ".pi", "subagent-isolation.json");
		if (fs.existsSync(candidate)) return candidate;
		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) break;
		currentDir = parentDir;
	}
	return path.join(cwd, ".pi", "subagent-isolation.json");
}

// ===== $models: available-model list stored in subagent-isolation.json =====

/** Clean a raw $models value: non-arrays count as absent; string items are trimmed, blanks dropped, deduped (first occurrence wins). */
function cleanModelsList(raw: unknown): string[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const seen = new Set<string>();
	const models: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const trimmed = item.trim();
		if (trimmed === "" || seen.has(trimmed)) continue;
		seen.add(trimmed);
		models.push(trimmed);
	}
	return models;
}

/** Read the raw $models list from a subagent-isolation.json file; undefined on any read/parse/shape error. */
function readModelsListFromFile(filePath: string): string[] | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(filePath, "utf-8").replace(/^\uFEFF/, "")); // strip a BOM prefix before parsing
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	return cleanModelsList((parsed as Record<string, unknown>).$models);
}

/**
 * Load the effective available-model list ($models). Governance mirrors
 * loadModelOverrides: the governing project file (nearest
 * .pi/subagent-isolation.json walking up from cwd, same as
 * resolveModelOverridePath's project branch) shadows the user-level file
 * wholesale when its $models is a valid array — an explicit [] included, so a
 * project can blank the user list. A non-array $models counts as absent.
 */
export function loadAvailableModels(cwd: string): {
	models: string[];
	source?: "user" | "project";
	filePath?: string;
} {
	const projectFile = resolveModelOverridePath("project", cwd);
	const projectModels = readModelsListFromFile(projectFile);
	if (projectModels !== undefined) return { models: projectModels, source: "project", filePath: projectFile };
	const userFile = path.join(getAgentDir(), "subagent-isolation.json");
	const userModels = readModelsListFromFile(userFile);
	if (userModels !== undefined) return { models: userModels, source: "user", filePath: userFile };
	return { models: [] };
}

/**
 * Add or remove one entry of the $models list in a subagent-isolation.json
 * file. patch must contain exactly one of add/remove. All validation runs
 * before any IO; result-object style mirrors writeModelOverride (never
 * throws). add: trimmed, whitespace-free, deduped (existing → idempotent
 * ok:true), appended in order; a non-array $models is rewritten as a fresh
 * single-item list. remove: missing target (not in list / no $models / no
 * file) is an ok:true no-op; emptying the list keeps "$models": [] so a
 * project level can explicitly shadow the user list. Write-back preserves
 * every other top-level key (agent entries, unknown keys) verbatim.
 */
export function updateAvailableModels(
	filePath: string,
	patch: { add?: string; remove?: string },
): { ok: true } | { ok: false; error: string } {
	const hasAdd = patch.add !== undefined;
	const hasRemove = patch.remove !== undefined;
	if (hasAdd === hasRemove) {
		return { ok: false, error: 'patch must contain exactly one of "add" or "remove"' };
	}
	let addValue = "";
	if (hasAdd) {
		addValue = typeof patch.add === "string" ? patch.add.trim() : "";
		if (addValue === "" || /\s/.test(addValue)) {
			return {
				ok: false,
				error: `invalid model id ${JSON.stringify(patch.add)} (must be non-empty and contain no whitespace)`,
			};
		}
	}

	let raw: Record<string, unknown> = {};
	if (fs.existsSync(filePath)) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(fs.readFileSync(filePath, "utf-8"));
		} catch (err) {
			return {
				ok: false,
				error: `${filePath}: invalid JSON (${err instanceof Error ? err.message : String(err)}), refusing to overwrite`,
			};
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			return { ok: false, error: `${filePath}: expected a JSON object, refusing to overwrite` };
		}
		raw = parsed as Record<string, unknown>;
	}

	const current = cleanModelsList(raw.$models);
	if (hasRemove) {
		const target = typeof patch.remove === "string" ? patch.remove.trim() : "";
		if (current === undefined || !current.includes(target)) return { ok: true };
		raw.$models = current.filter((m) => m !== target); // keeps "$models": [] when emptied
	} else {
		const list = current ?? [];
		if (list.includes(addValue)) return { ok: true }; // idempotent: no duplicate append
		raw.$models = [...list, addValue];
	}

	try {
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		fs.writeFileSync(filePath, `${JSON.stringify(raw, null, 2)}\n`, "utf-8");
	} catch (err) {
		return { ok: false, error: `failed to write ${filePath}: ${err instanceof Error ? err.message : String(err)}` };
	}
	return { ok: true };
}

// ===== Unconfigured placeholder + saved-fragment helpers =====

/** Placeholder for an unconfigured model/thinking slot in menu annotations. */
const UNCONFIGURED_PLACEHOLDER = "not set";

/**
 * Build the `[saved: <model> (<modelSource>) / <thinking> (<thinkingSource>)]`
 * fragment from a no-process effective config (the "config-file original").
 * A slot without a value renders as `not set` with no source annotation.
 */
function buildSavedFragment(eff: EffectiveModelConfig): string {
	const model = eff.model !== undefined ? `${eff.model} (${eff.modelSource})` : UNCONFIGURED_PLACEHOLDER;
	const thinking = eff.thinking !== undefined ? `${eff.thinking} (${eff.thinkingSource})` : UNCONFIGURED_PLACEHOLDER;
	return `[saved: ${model} / ${thinking}]`;
}

/**
 * Whether an agent's annotations should carry the saved fragment: the agent has
 * any process-level override entry (single-field or complete). The saved
 * fragment surfaces the config-file original (excluding the process layer) so
 * a live tweak's replaced value stays visible.
 */
function agentHasSavedFragment(processOverrides: Record<string, ModelOverride>, agentName: string): boolean {
	return Object.prototype.hasOwnProperty.call(processOverrides, agentName);
}

/** Minimal UI surface the model-config editor flow needs (structurally compatible with pi's ctx.ui). */
export interface ModelConfigEditorUI {
	select(title: string, options: string[]): Promise<string | undefined>;
	input(title: string, placeholder?: string, initial?: string): Promise<string | undefined>;
	/** 确认对话框（如 $models 删除防误删）；返回 false/undefined = 拒绝/取消。 */
	confirm(title: string, message?: string): Promise<boolean>;
	notify(message: string, type?: "info" | "warning" | "error"): void;
}

/**
 * model & thinking 覆盖编辑子流程（/subagent-config 的 model & thinking 合
 * 并项进入；agentName 由父流程预选，必传，不存在独立的 agent 选择步）。
 * 流程：动作选择层（edit model & thinking / clear model & thinking，edit
 * 选项标注当前生效 model+thinking 与各自来源，未配置槽位全角占位符）→
 * edit 分支：model 值步（$models 非空从列表 select、空/未配置回退自由
 * input 并预填生效值）→ thinking 值步（官方 7 级别 select + （未配置）选
 * 项，当前生效级别/未配置标 (current)）→ 写入目标 select（this process /
 * user / project，标当前生效来源）→ 一次 patch 两字段写回 → 确认提示。
 * clear 分支：写入目标 select → 整条 entry 两字段 null 清除 → 反馈重算的
 * model/thinking 各自回退值（含来源）。合并编辑一次写入整条 entry，杜绝
 * “只写一个字段 → 整 key 遮蔽把另一个字段变（未配置）”的坑。
 *
 * ESC 逐级回退（统一，无调用方差异）：edit 分支的 model 值步 ESC / thinking
 * 值步 ESC / 写入目标 ESC、clear 分支的写入目标 ESC → 都回动作选择层（丢
 * 弃已收集值，零写入）；动作选择 ESC → 返回 undefined 交回调用方（父流程
 * 继续其字段选择循环；独立调用即结束）。成功写入返回结果对象并结束流程。
 */
export async function editAgentModelConfig(deps: {
	ui: ModelConfigEditorUI;
	cwd: string;
	agents: AgentConfig[];
	/** 必传：父流程已选好 agent（子流程内无任何 agent picker）。 */
	agentName: string;
}): Promise<unknown> {
	const { ui, cwd, agents, agentName } = deps;

	// 运行时装甲（JS/any 调用绕过类型必传时）：未知/缺失 agentName → 报错并
	// 直接返回，绝不退化为 agent picker。
	const agent = agents.find((a) => a.name === agentName);
	if (!agent) {
		ui.notify(`Unknown agent "${agentName}" — not among the discovered subagents.`, "error");
		return undefined;
	}

	// Effective values drive the action-option annotations, the thinking-level
	// (current) marker, the write-target (current) marker, and the prefilled
	// model input initial (user/project overrides read separately for correct
	// source attribution).
	const effective = computeEffectiveModelConfigs(
		agents,
		loadModelOverridesFile(resolveModelOverridePath("user", cwd)),
		loadModelOverridesFile(resolveModelOverridePath("project", cwd)),
		getProcessOverrides(),
	).find((v) => v.name === agentName);

	// 动作选择层两个选项：edit 选项标注当前生效 model+thinking 与各自来源
	// （未配置槽位占位符）；clear 选项附 reset 说明。标注为追加内容，经
	// indexOf 映射回动作，永不进入写入值。存在进程级覆盖（单字段/双字段一致）
	// 时 edit 选项末尾追加 saved 片段（低层生效值，与字段选择/picker 同规则）。
	const savedEffective = computeEffectiveModelConfigs(
		agents,
		loadModelOverridesFile(resolveModelOverridePath("user", cwd)),
		loadModelOverridesFile(resolveModelOverridePath("project", cwd)),
	).find((v) => v.name === agentName);
	const savedSuffix = agentHasSavedFragment(getProcessOverrides(), agentName) && savedEffective
		? buildSavedFragment(savedEffective)
		: "";
	const actionOptions = [
		`edit model & thinking — ${
			effective?.model !== undefined ? `${effective.model} (${effective.modelSource})` : UNCONFIGURED_PLACEHOLDER
		} / ${effective?.thinking !== undefined ? `${effective.thinking} (${effective.thinkingSource})` : UNCONFIGURED_PLACEHOLDER}${savedSuffix}`,
		"clear model & thinking (reset to frontmatter)",
	];

	// Mark the write target that currently governs the merged entry
	// (frontmatter/unconfigured → no marker). 整 key 合并下两字段同源：生效值
	// 来自同一覆盖层（或回退 frontmatter），故取任一非 frontmatter 来源即可。
	const pickTarget = async (): Promise<"process" | "user" | "project" | undefined> => {
		const currentSource =
			effective?.modelSource !== undefined && effective?.modelSource !== "frontmatter"
				? effective.modelSource
				: effective?.thinkingSource !== undefined && effective?.thinkingSource !== "frontmatter"
					? effective.thinkingSource
					: undefined;
		const targets: Array<"process" | "user" | "project"> = ["process", "user", "project"];
		// process 选项带英文 key "this process"（与 user/project 裸 key 并列）；
		// 经并行数组 indexOf 映射回 "process"。
		const targetLabels = targets.map((t) => (t === "process" ? "this process" : t));
		const targetOptions = targetLabels.map((label, i) => (targets[i] === currentSource ? `${label} (current)` : label));
		const pickedTarget = await ui.select(`Agent "${agentName}" — write to which config level`, targetOptions);
		if (pickedTarget === undefined) return undefined;
		return targets[targetOptions.indexOf(pickedTarget)];
	};

	// 一次 patch 两字段（model & thinking 合并编辑核心）：整条 entry 完整写
	// 入，杜绝“只写一个字段 → 整 key 遮蔽把另一个字段变（未配置）”的坑。
	// thinking 为 null 即清该字段（API 已支持）；clear 分支两字段 null → 整
	// 条 entry 移除（无 entry 时 no-op）。
	const writePatch = (
		isClear: boolean,
		patch: { model: string | null; thinking: string | null },
		target: "process" | "user" | "project",
	): unknown => {
		let filePath: string | undefined;
		let result: { ok: true } | { ok: false; error: string };
		if (target === "process") {
			// 内存层：string/null 直通 setProcessOverride，不落盘、不读文件。
			result = setProcessOverride(agentName, patch);
		} else {
			filePath = resolveModelOverridePath(target, cwd);
			result = writeModelOverride(filePath, agentName, patch);
		}
		if (!result.ok) {
			ui.notify(`Agent "${agentName}": ${result.error}`, "error");
			return undefined;
		}
		if (isClear) {
			// Clear 完成反馈 = 清除目标整条 entry 后【重算】的 model 与 thinking
			// 各自回退值（含来源）：写盘后重读 user/project 覆盖记录（内存层含
			// getProcessOverrides），按运行时整 key 合并重算视图（process >
			// project > user，未配字段回退 frontmatter）。frontmatter 字样仅当
			// 重算来源确为 frontmatter（或回退链已到 frontmatter 仍无值 → 未配
			// 置语义）。
			const recomputed = computeEffectiveModelConfigs(
				agents,
				loadModelOverridesFile(resolveModelOverridePath("user", cwd)),
				loadModelOverridesFile(resolveModelOverridePath("project", cwd)),
				getProcessOverrides(),
			).find((v) => v.name === agentName);
			const modelFallback =
				recomputed?.model !== undefined
					? `${recomputed.model} (${recomputed.modelSource})`
					: `${UNCONFIGURED_PLACEHOLDER} (frontmatter)`;
			const thinkingFallback =
				recomputed?.thinking !== undefined
					? `${recomputed.thinking} (${recomputed.thinkingSource})`
					: `${UNCONFIGURED_PLACEHOLDER} (frontmatter)`;
			ui.notify(
				target === "process"
					? `Agent "${agentName}": model & thinking override cleared from this process (memory only) — falls back to model: ${modelFallback}, thinking: ${thinkingFallback}.`
					: `Agent "${agentName}": model & thinking override cleared from ${target}-level config (${filePath}) — falls back to model: ${modelFallback}, thinking: ${thinkingFallback}.`,
				"info",
			);
			return { agentName, field: "model & thinking", model: null, thinking: null, scope: target, filePath };
		}
		ui.notify(
			target === "process"
				? `Agent "${agentName}": model & thinking override written to this process (memory only — no file written; disappears when the process exits).`
				: `Agent "${agentName}": model & thinking override written to ${target}-level config (${filePath}).`,
			"info",
		);
		return { agentName, field: "model & thinking", model: patch.model, thinking: patch.thinking, scope: target, filePath };
	};

	// 动作选择层循环：edit/clear 分支的任一步 ESC → 回本层（丢弃已收集值，
	// 零写入）；动作选择 ESC → 返回 undefined 交回调用方。
	while (true) {
		const pickedAction = await ui.select(`Agent "${agentName}" — select action`, actionOptions);
		if (pickedAction === undefined) return undefined; // 动作选择 ESC → 交回调用方
		const actionIndex = actionOptions.indexOf(pickedAction);
		if (actionIndex < 0) return undefined;

		if (actionIndex === 1) {
			// clear 分支（无值步）：写入目标 ESC → 回动作选择（clear 未执行）。
			const target = await pickTarget();
			if (target === undefined) continue;
			const written = writePatch(true, { model: null, thinking: null }, target);
			if (written !== undefined) return written;
			return undefined; // 写失败：错误已提示，结束流程
		}

		// edit 分支：model 值步 → thinking 值步 → 写入目标 → 一次 patch 两字段。
		let modelValue: string | undefined;
		const available = loadAvailableModels(cwd).models;
		if (available.length > 0) {
			// $models: a non-empty list turns the value step into a select over
			// the list (the chosen model ID itself is written); an empty list
			// falls back to free-text input prefilled with the current effective
			// model (empty string when none).
			modelValue = await ui.select(`Agent "${agentName}" — select model`, available);
		} else {
			while (true) {
				modelValue = await ui.input(
					`Agent "${agentName}" — new model`,
					"provider/model-id",
					effective?.model ?? "",
				);
				if (modelValue === undefined) break; // 值步 ESC → 回动作选择
				if (modelValue.trim() === "") {
					// Invalid value is rejected at the UI layer: error + re-ask the value step.
					ui.notify(`Agent "${agentName}": model must be a non-empty string — nothing written.`, "error");
					continue;
				}
				modelValue = modelValue.trim();
				break;
			}
		}
		if (modelValue === undefined) continue; // model 值步 ESC → 回动作选择

		// thinking 值步：官方 7 级别 select（当前生效级别标 (current)）+ 未配置
		// 选项（thinking 未配置时标 (current)）。选 7 级 → thinking=级别；选未配
		// 置选项 → thinking=null（清字段）。
		const levels = [...THINKING_LEVELS];
		const levelOptions = [
			...levels.map((l) => (l === effective?.thinking ? `${l} (current)` : l)),
			effective?.thinking === undefined ? `${UNCONFIGURED_PLACEHOLDER} (current)` : UNCONFIGURED_PLACEHOLDER,
		];
		const pickedLevel = await ui.select(`Agent "${agentName}" — select thinking level`, levelOptions);
		if (pickedLevel === undefined) continue; // thinking 值步 ESC → 回动作选择
		const thinkingValue: string | null = levels[levelOptions.indexOf(pickedLevel)] ?? null;

		const target = await pickTarget();
		if (target === undefined) continue; // 写入目标 ESC → 回动作选择（丢弃已收集值）
		const written = writePatch(false, { model: modelValue, thinking: thinkingValue }, target);
		if (written !== undefined) return written;
		return undefined; // 写失败：错误已提示，结束流程
	}
}

/**
 * $models management subflow of /subagent-config: 动作选择菜单即列表——选
 * 项 = 当前生效列表（每项带来源标记、保持列表顺序）+ "add model" + "back"
 * （空列表时菜单恰为 ["add model", "back"]，无独立查看选项）。选中列表项
 * → 删除确认（指名模型 ID）→ 写入目标 → 写回；"add model" → input → 写入
 * 目标 → 写回。每次回到动作选择都重新 loadAvailableModels（菜单即列表，
 * 实时反映增删结果）；写回成功后回动作选择（可连续增删）；动作选择 ESC 或
 * 选中 "back" → 返回 undefined 交回调用方（agent 选择）。回退/拒绝全程零写入。
 */
async function editAvailableModelsList(deps: {
	ui: ModelConfigEditorUI;
	cwd: string;
}): Promise<void> {
	const { ui, cwd } = deps;
	// Write-target select marking the source that currently governs the list
	// (no marker when no list is configured anywhere); re-reads on every call.
	const pickTarget = async (): Promise<"user" | "project" | undefined> => {
		const current = loadAvailableModels(cwd);
		const targets: Array<"user" | "project"> = ["user", "project"];
		const options = targets.map((t) => (t === current.source ? `${t} (current)` : t));
		const picked = await ui.select("Write to which config level", options);
		if (picked === undefined) return undefined;
		return targets[options.indexOf(picked)];
	};
	while (true) {
		// 每次回到动作选择重新读取列表（菜单即列表，实时反映增删结果）。
		const current = loadAvailableModels(cwd);
		const listOptions = current.models.map((m) => `${m} (${current.source})`);
		const options = [...listOptions, "add model", "back"];
		const picked = await ui.select("Available model list — select action", options);
		if (picked === undefined || picked === "back") return; // ESC / back → 回 agent 选择
		if (picked === "add model") {
			// 值步层循环：写入目标 ESC 回退到本层（重输入覆盖先前收集值）；
			// 写回成功退出本层 → 回动作选择（可连续 add）。
			while (true) {
				const value = await ui.input("Add available model", "provider/model-id");
				if (value === undefined) break; // 值步 ESC → 回动作选择
				const trimmed = value.trim();
				if (trimmed === "" || /\s/.test(trimmed)) {
					ui.notify(
						`Invalid model id ${JSON.stringify(value)} (must be non-empty, no whitespace) — nothing written.`,
						"error",
					);
					continue; // 无效输入 → 错误提示后重问值步
				}
				const target = await pickTarget();
				if (target === undefined) continue; // 写入目标 ESC → 回值步
				const filePath = resolveModelOverridePath(target, cwd);
				const result = updateAvailableModels(filePath, { add: trimmed });
				if (!result.ok) {
					ui.notify(result.error, "error");
					return;
				}
				ui.notify(`Added "${trimmed}" to the available model list (${target}-level: ${filePath}).`, "info");
				break; // 写回成功 → 回动作选择
			}
			continue;
		}
		// 删除分支：动作 = 选中列表中的模型项（经 indexOf 映射回模型 ID，来源
		// 标记永不进入写入值）。确认（指名模型 ID）通过才进写入目标；拒绝/取
		// 消 → 回动作选择（重读列表），零写入。
		const modelIndex = listOptions.indexOf(picked);
		if (modelIndex < 0) continue;
		const modelId = current.models[modelIndex];
		const confirmed = await ui.confirm(
			`Delete model "${modelId}"?`,
			`Remove "${modelId}" from the available model list.`,
		);
		if (!confirmed) continue;
		const target = await pickTarget();
		if (target === undefined) continue; // 写入目标 ESC → 回动作选择
		const filePath = resolveModelOverridePath(target, cwd);
		const result = updateAvailableModels(filePath, { remove: modelId });
		if (!result.ok) {
			ui.notify(result.error, "error");
			return;
		}
		ui.notify(`Removed "${modelId}" from the available model list (${target}-level: ${filePath}).`, "info");
		// 写回成功 → 回动作选择（循环顶部重读列表，菜单反映删除结果）
	}
}

/** Label of the agent-picker entry that opens $models list management (M4). */
const MODELS_LIST_ENTRY_LABEL = "Manage available model list ($models)";

/**
 * Adapt a command-context ui to ModelConfigEditorUI. select 双路径：
 * ui.custom 可用时改用 pi-tui SelectList（q/Q 与 Esc 同路关闭，复用
 * pickTaskInteractively 的 q/Esc 处理模式；Enter 提交所选选项原串）；
 * 不可用时回退原生 ui.select。input 路径不变（预填 Input：q 是普通字符）。
 * confirm 直接转发命令上下文。
 */
function adaptModelConfigEditorUI(ui: ExtensionContext["ui"]): ModelConfigEditorUI {
	return {
		select: (title, options) => {
			if (typeof ui.custom !== "function") {
				// 回退路径：无 custom 的环境（假 UI 命令级用例）原样走原生 select。
				return ui.select(title, options);
			}
			return ui.custom<string | undefined>((tui, theme, _kb, done) => {
				const container = new Container();
				container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
				container.addChild(new Text(theme.fg("accent", theme.bold(title)), 1, 0));
				// 选项原串即 SelectItem 的 label 与 value：选中回传原 option 串，与
				// 原生 select 语义一致（调用方经 indexOf 映射回本体）。列宽放宽以防
				// 长选项（如 $models 管理入口标签）被默认列宽截断。
				const selectList = new SelectList(
					options.map((option) => ({ label: option, value: option })),
					Math.min(options.length, 10),
					{
						selectedPrefix: (t) => theme.fg("accent", t),
						selectedText: (t) => theme.fg("accent", t),
						description: (t) => theme.fg("muted", t),
						scrollInfo: (t) => theme.fg("dim", t),
						noMatch: (t) => theme.fg("warning", t),
					},
					{ minPrimaryColumnWidth: 80, maxPrimaryColumnWidth: 80 },
				);
				selectList.onSelect = (item) => done(item.value);
				selectList.onCancel = () => done(undefined);
				container.addChild(selectList);
				container.addChild(new Text(theme.fg("dim", "↑↓ navigate · Enter confirm · Esc/q quit"), 1, 0));
				container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
				return {
					render: (w) => container.render(w),
					invalidate: () => container.invalidate(),
					handleInput: (data) => {
						// Key.shift("q") covers Shift+q / Caps Lock "Q"; matchesKey
						// lowercases its keyId, so "Q" alone would be a no-op alias.
						if (matchesKey(data, "q") || matchesKey(data, Key.shift("q"))) {
							done(undefined);
							return;
						}
						selectList.handleInput(data);
						tui.requestRender();
					},
				};
			});
		},
		input: (title, placeholder, initial) => {
			if (initial === undefined || typeof ui.custom !== "function") {
				return ui.input(title, placeholder);
			}
			return ui.custom<string | undefined>((tui, theme, _kb, done) => {
				const container = new Container();
				container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
				container.addChild(new Text(theme.fg("accent", theme.bold(title)), 1, 0));
				const input = new Input();
				if (initial !== "") input.setValue(initial);
				input.onSubmit = (value) => done(value);
				input.onEscape = () => done(undefined);
				container.addChild(input);
				if (placeholder) container.addChild(new Text(theme.fg("dim", placeholder), 1, 0));
				container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
				return {
					render: (w) => container.render(w),
					invalidate: () => container.invalidate(),
					handleInput: (data) => {
						input.handleInput(data);
						tui.requestRender();
					},
				};
			});
		},
		notify: (message, type) => ui.notify(message, type),
		confirm: (title, message) => ui.confirm(title, message ?? ""),
	};
}

/**
 * agent picker 选项排序（显示层，用户需求：显示顺序 = subagent-isolation.json
 * 的 key 顺序）：配置过的 agent 按覆盖记录的 key 顺序排列——
 * {...userOverrides, ...projectOverrides} 合并保序（user 先出现的 key 在
 * 前；同名 key 位置不变；project 新 key 追加在后）；$models 已被
 * normalizeOverride 过滤（数组 → undefined），天然不在 key 集合中，不参与
 * 排序。未配置的 agent 按 agents 原序（discoverAgents 的文件序）追加在后。
 * 仅用于 editAgentConfig 的 picker 构造；discoverAgents 返回顺序与派发逻辑
 * 不受影响。
 */
function orderAgentsForPicker(
	agents: AgentConfig[],
	userOverrides: Record<string, ModelOverride>,
	projectOverrides: Record<string, ModelOverride>,
): AgentConfig[] {
	const byName = new Map(agents.map((a) => [a.name, a]));
	const configured: AgentConfig[] = [];
	for (const key of Object.keys({ ...userOverrides, ...projectOverrides })) {
		const agent = byName.get(key);
		if (agent !== undefined) configured.push(agent);
	}
	const configuredNames = new Set(configured.map((a) => a.name));
	return [...configured, ...agents.filter((a) => !configuredNames.has(a.name))];
}

/**
 * Unified config flow (/subagent-config 的唯一入口): agent picker（每个
 * 选项带生效 model/thinking 总览标注；含 $models 列表管理入口）→ 选中后
 * 直接进入字段选择（无详情 notify；信息获取靠字段选项标注）→ 5 字段（name
 * 只读身份标识不可编辑；description/tools/skills/body/model & thinking，
 * 选项标注当前值；model & thinking 合并为一项，一次编辑一次写入）→ 编辑
 * → 写回 → 提示。description 提示 /reload（注入花名册被 before_agent_start
 * 缓存）；tools/skills/body/model & thinking 即时生效。
 *
 * 连续编辑语义：每个字段写回成功后回字段选择，可在一个流程内修改多个字
 * 段；本函数不返回写回结果，仅在用户逐级 ESC 后结束。
 *
 * ESC 逐级回退：文本编辑 ESC → 回字段选择（可重选其它字段）；字段选择 ESC
 * → 回 agent 选择（agentName 预选时无该层 → 直接完全退出）；agent 选择 ESC
 * → 完全退出。body 取消（read undefined）→ 回字段选择。回退全程零写入。
 */
export async function editAgentConfig(deps: {
	ui: ModelConfigEditorUI;
	cwd: string;
	agents: AgentConfig[];
	agentName?: string;
	editBody?: (
		filePath: string,
	) => Promise<{ ok: true; changed: boolean; cancelled?: boolean } | { ok: false; error: string }>;
}): Promise<unknown> {
	const { ui, cwd, agents } = deps;
	const editBody = deps.editBody ?? ((filePath: string) => editAgentBodyWithEditor({ filePath }));

	// 字段选项标注共用的生效视图：入口计算一次，写回成功后经 refreshView 重
	// 算（重读 user/project 覆盖文件 + 进程内存层，来源归属与 dispatch 一
	// 致：project 按整 key 遮蔽 user）。无写入的 ESC 回退不触发重算 → 选项
	// 保持确定不变。
	let userOverrides = loadModelOverridesFile(resolveModelOverridePath("user", cwd));
	let projectOverrides = loadModelOverridesFile(resolveModelOverridePath("project", cwd));
	let effectiveView = computeEffectiveModelConfigs(agents, userOverrides, projectOverrides, getProcessOverrides());
	// saved 视图 = 排除进程层后的生效链（project > user > frontmatter），供
	// 进程级覆盖时的 [saved: ...] 标注读取低层原值。
	let savedView = computeEffectiveModelConfigs(agents, userOverrides, projectOverrides);
	const effectiveOf = (name: string) => effectiveView.find((v) => v.name === name);
	const savedOf = (name: string) => savedView.find((v) => v.name === name);
	// 写回成功后的生效视图刷新（model/thinking 及 clear 经子流程写回成功后调
	// 用）。effectiveOf 闭包读 let 变量，重算后所有标注立即见新值（含来源）。
	const refreshView = (): void => {
		userOverrides = loadModelOverridesFile(resolveModelOverridePath("user", cwd));
		projectOverrides = loadModelOverridesFile(resolveModelOverridePath("project", cwd));
		effectiveView = computeEffectiveModelConfigs(agents, userOverrides, projectOverrides, getProcessOverrides());
		savedView = computeEffectiveModelConfigs(agents, userOverrides, projectOverrides);
	};

	// 文本字段（description/tools/skills/body）的 live 内存副本：写回成功后
	// 就地更新，标注即时刷新且跨 editFields 调用存活（ESC 回退后再进同一
	// agent 仍见新值）；picker 只取 name/source/model/thinking，不受影响。
	const liveAgents = new Map<string, AgentConfig>(agents.map((a) => [a.name, { ...a }]));

	/**
	 * 字段选择层循环（预选 agent 的编辑循环）：每个字段编辑完成（写回成功）
	 * 后回到字段选择，可连续修改多个字段；仅字段选择 ESC 返回 undefined
	 * （调用方回上一层：agent 选择 / 完全退出）。
	 */
	const editFields = async (agent: AgentConfig): Promise<void> => {
		const live = liveAgents.get(agent.name) ?? agent;
		// Field select annotated with current values (appended text only; the
		// field key stays the leading word). Mapping back goes through the
		// parallel arrays' index, so annotations never leak into the written value.
		// name 是只读身份标识（不可编辑）；字段顺序使 description 为首项。
		const fields = ["description", "tools", "skills", "body", "model & thinking"] as const;
		const truncate = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s);
		while (true) {
			// fieldOptions 每次提问前基于当前生效视图 + live 字段值重算：任何
			// 写回成功后回到本层，标注立即反映新值（无写入则结果与上次一致）。
			const effective = effectiveOf(agent.name);
			const saved = savedOf(agent.name);
			const bodySummary = live.systemPrompt.replace(/\s+/g, " ").trim();
			// 存在进程级覆盖（单字段/双字段一致）时模型槽位标注末尾追加 saved 片段
			// （低层原值 + 来源，经 refreshView 实时刷新）。
			const savedSuffix =
				agentHasSavedFragment(getProcessOverrides(), agent.name) && saved
					? buildSavedFragment(saved)
					: "";
			const fieldOptions: string[] = [
				`description — ${truncate(live.description.replace(/\s+/g, " ").trim(), 60)}`,
				`tools — ${live.tools && live.tools.length > 0 ? live.tools.join(", ") : "(all)"}`,
				`skills — ${live.skills && live.skills.length > 0 ? live.skills.join(", ") : "(none)"}`, // 无 skills 键 = 不加载任何 skill
				`body — ${truncate(bodySummary, 60) || "(empty)"}`,
				// model & thinking 合并为一项：同一选项含两 key、两槽位值与各自来
				// 源（未配置槽位占位符）；经 indexOf 映射回 fields，永不进入写入值。
				`model & thinking — ${effective?.model !== undefined ? `${effective.model} (${effective.modelSource})` : UNCONFIGURED_PLACEHOLDER} / ${effective?.thinking !== undefined ? `${effective.thinking} (${effective.thinkingSource})` : UNCONFIGURED_PLACEHOLDER}${savedSuffix}`,
			];
			const pickedField = await ui.select(`Agent "${agent.name}" — select field to edit`, fieldOptions);
			if (pickedField === undefined) return; // 字段选择 ESC → 回上一层（agent 选择 / 完全退出）
			const fieldIndex = fieldOptions.indexOf(pickedField);
			if (fieldIndex < 0) return;
			const field: string = fields[fieldIndex];

			switch (field) {
				case "description": {
					// Prefill with the current value so the user edits on top of it.
					const value = await ui.input(`Agent "${agent.name}" — new description`, live.description, live.description);
					if (value === undefined) continue; // 编辑 ESC → 回字段选择
					const result = updateAgentFile(agent.filePath, { description: value });
					if (!result.ok) {
						ui.notify(`Agent "${agent.name}": ${result.error}`, "error");
						continue; // 非法值/写失败 → 错误提示后回字段选择
					}
					ui.notify(
						`Agent "${agent.name}": description updated. Run /reload to rebuild the injected agent list.`,
						"info",
					);
					live.description = value.trim(); // 写回成功 → live 副本即时刷新（与落盘一致）
					continue; // 写回成功 → 回字段选择（可继续修改其它字段）
				}
				case "tools":
				case "skills": {
					// Prefill with the current comma-joined list (empty string when the
					// key is absent — the caller never null-checks initial).
					const value = await ui.input(
						`Agent "${agent.name}" — ${field} (comma-separated, empty clears the key)`,
						live[field]?.join(", "),
						live[field]?.join(", ") ?? "",
					);
					if (value === undefined) continue; // 编辑 ESC → 回字段选择
					const patch = field === "tools" ? { tools: value } : { skills: value };
					const result = updateAgentFile(agent.filePath, patch);
					if (!result.ok) {
						ui.notify(`Agent "${agent.name}": ${result.error}`, "error");
						continue;
					}
					ui.notify(`Agent "${agent.name}": ${field} updated — takes effect immediately.`, "info");
					// 写回成功 → live 副本按与落盘一致的解析结果刷新（空串清 key → undefined）
					const items = parseListField(value) ?? [];
					live[field] = items.length > 0 ? items : undefined;
					continue; // 写回成功 → 回字段选择
				}
				case "body": {
					const result = await editBody(agent.filePath);
					if (!result.ok) {
						// 编辑器失败 → 错误提示后回字段选择（用户可重试或换字段）
						ui.notify(`Agent "${agent.name}": body edit failed — ${result.error}`, "error");
						continue;
					}
					if (!result.changed) {
						// 未修改（vim :q）与取消（cancelled）同路：提示后回字段选择
						ui.notify(`Agent "${agent.name}": body unchanged.`, "info");
						continue;
					}
					ui.notify(`Agent "${agent.name}": body updated — takes effect immediately.`, "info");
					// 保存成功：流程拿不到新正文文本 → 重读 agent 文件刷新 live 副本
					// （读失败保持原副本不崩溃）。
					const reread = readAgentFile(agent.filePath);
					if (reread.ok) {
						live.description = reread.description;
						live.tools = reread.tools;
						live.skills = reread.skills;
						live.systemPrompt = reread.body;
					}
					continue; // 保存成功 → 回字段选择
				}
				default: {
					// model & thinking 合并项: delegate to the stage-2 subflow (its
					// own action layer offers edit / clear model & thinking). 子流程
					// 动作选择 ESC 返回 undefined、写回成功返回结果对象——两种结果
					// 都回本字段选择（可继续修改其它字段，不退出、不重启子流程）。
					// 写回成功（含 clear）→ refreshView 重算生效视图，本层标注即时
					// 刷新（含来源）；ESC/失败不刷新（无写入，选项保持确定不变）。
					const written = await editAgentModelConfig({ ui, cwd, agents, agentName: agent.name });
					if (written !== undefined) refreshView();
					continue;
				}
			}
		}
	};

	if (deps.agentName !== undefined) {
		// agentName 预选：无 agent 选择层，字段选择 ESC = 完全退出。
		const agent = agents.find((a) => a.name === deps.agentName);
		if (!agent) {
			ui.notify(`Unknown agent "${deps.agentName}" — not among the discovered subagents.`, "error");
			return undefined;
		}
		await editFields(agent);
		return undefined;
	}

	// agent 选择层循环：每个选项直接带生效 model/thinking 总览标注（格式
	// `<name> (<source>) — <model> (<thinking>)`，未配置槽位用全角占位符
	// （未配置）；标注为追加内容，经 indexOf 映射回 agent 本体，永不进入写
	// 入值）。取值统一走 computeEffectiveModelConfigs 的整 key 合并（与
	// dispatch 一致：project entry 存在时遮蔽 user 级同 key entry，未配字段
	// 回退 frontmatter）。选项顺序 = subagent-isolation.json 的 key 顺序
	// （orderAgentsForPicker，未配置的 agent 按发现顺序追加在后）；排序只作
	// 用于显示层，indexOf 映射作用于排序后的数组。picker 还携带 $models 列
	// 表管理入口。
	while (true) {
		// 每次回到 picker 基于刷新后的视图与覆盖文件重算（标注与排序随 json
		// key 变化自动更新；无写入的 ESC 回退不触发 → 结果与上次一致）。
		const orderedAgents = orderAgentsForPicker(agents, userOverrides, projectOverrides);
		const processOverrides = getProcessOverrides();
		const agentOptions = orderedAgents.map((a) => {
			const eff = effectiveOf(a.name);
			const saved = savedOf(a.name);
			// 进程内存级覆盖标识：该 agent 存在 process entry 时选项行尾追加
			// (process)（格式 `<name> (<source>) — <model> (<thinking>) (process)`）；
			// 无进程覆盖时格式不变（标记在行尾，首 token 提取不受影响）。
			const hasProcessOverride = Object.prototype.hasOwnProperty.call(processOverrides, a.name);
			const processBadge = hasProcessOverride ? " (process)" : "";
			// saved 片段：存在进程级覆盖（单字段/双字段一致）时紧跟 (process) 标
			// 记，展示低层原值（savedOf 读排除进程层后的视图；写回/clear 后经
			// refreshView 刷新）。
			const savedSuffix = hasProcessOverride && saved ? buildSavedFragment(saved) : "";
			return `${a.name} (${a.source}) — ${eff?.model ?? UNCONFIGURED_PLACEHOLDER} (${eff?.thinking ?? UNCONFIGURED_PLACEHOLDER})${processBadge}${savedSuffix}`;
		});
		const pickerOptions = [...agentOptions, MODELS_LIST_ENTRY_LABEL];
		const picked = await ui.select("Configure subagent — select agent", pickerOptions);
		if (picked === undefined) return undefined; // 顶层 ESC → 完全退出
		if (picked === MODELS_LIST_ENTRY_LABEL) {
			// $models 子流程：动作层 ESC 或写回成功后都回 agent 选择（可连续
			// 管理列表或改选其它 agent）。
			await editAvailableModelsList({ ui, cwd });
			continue;
		}
		const agent = orderedAgents[pickerOptions.indexOf(picked)];
		if (!agent) return undefined;
		await editFields(agent);
		// 字段选择层 ESC → 回 agent 选择（循环继续）
	}
}

export function discoverAgents(cwd: string, scope: AgentScope): AgentDiscoveryResult {
	const userDir = path.join(getAgentDir(), "agents");
	const projectAgentsDir = findNearestProjectAgentsDir(cwd);
	const userAgents = scope === "project" ? [] : loadAgentsFromDir(userDir, "user");
	const projectAgents =
		scope === "user" || !projectAgentsDir ? [] : loadAgentsFromDir(projectAgentsDir, "project");
	const agentMap = new Map<string, AgentConfig>();
	if (scope === "both") {
		for (const agent of userAgents) agentMap.set(agent.name, agent);
		for (const agent of projectAgents) agentMap.set(agent.name, agent);
	} else if (scope === "user") {
		for (const agent of userAgents) agentMap.set(agent.name, agent);
	} else {
		for (const agent of projectAgents) agentMap.set(agent.name, agent);
	}
	return { agents: Array.from(agentMap.values()), projectAgentsDir };
}

/**
 * Build the system-prompt injection block listing every discovered subagent as
 * `name — description` (U+2014 em dash) with its source marker (user/project)
 * on the same line. Returns "" when no agents are discovered.
 */
export function buildAgentPromptInjection(cwd: string, scope: AgentScope, allowedNames?: ReadonlySet<string>): string {
	const { agents } = discoverAgents(cwd, scope);
	// List mode narrows the injection to the roster; legacy injects every agent.
	const visibleAgents = allowedNames ? agents.filter((agent) => allowedNames.has(agent.name)) : agents;
	if (visibleAgents.length === 0) return "";
	const lines = visibleAgents.map(
		// Flatten whitespace so name, description and source marker always stay on one line.
		(agent) => `- ${agent.name} \u2014 ${agent.description.replace(/\s+/g, " ").trim()} (${agent.source})`,
	);
	return [
		"## Available Subagents",
		"",
		"Delegate tasks to these specialized subagents via the `subagent` tool:",
		"",
		...lines,
	].join("\n");
}

// ===== Agent file read/write (stage 3: surgical frontmatter editing) =====

/**
 * Serialize a frontmatter scalar. Plain when safely round-trippable,
 * double-quoted (with escapes) otherwise — YAML-significant characters
 * (": ", "#", quotes, CJK, leading digits, true/false/null lookalikes)
 * must survive a real-parser round trip exactly.
 */
function yamlScalar(value: string): string {
	const plainSafe =
		/^[A-Za-z0-9_][A-Za-z0-9_.\-/, ]*$/.test(value) &&
		!/^(true|false|null|~)$/i.test(value) &&
		!/^[0-9]/.test(value);
	if (plainSafe) return value;
	return `"${value
		.replace(/\\/g, "\\\\")
		.replace(/"/g, '\\"')
		.replace(/\n/g, "\\n")
		.replace(/\r/g, "\\r")
		.replace(/\t/g, "\\t")}"`;
}

/**
 * Parse an agent definition file. Same semantics as loadAgentsFromDir
 * (parseFrontmatter + non-empty name/description; skills key present-but-empty
 * means [], absent means undefined), but returns a result object instead of
 * warn-and-skip, and never throws. 两种形态都不加载任何 skill：spawn 时恒定
 * 传 --no-skills，只有非空列表才逐条附加 --skill。
 */
export function readAgentFile(
	filePath: string,
):
	| { ok: true; name: string; description: string; tools?: string[]; skills?: string[]; body: string }
	| { ok: false; error: string } {
	let content: string;
	try {
		content = fs.readFileSync(filePath, "utf-8");
	} catch (err) {
		return { ok: false, error: `cannot read ${filePath}: ${err instanceof Error ? err.message : String(err)}` };
	}
	let frontmatter: Record<string, unknown>;
	let body: string;
	try {
		({ frontmatter, body } = parseFrontmatter<Record<string, unknown>>(content));
	} catch (err) {
		return {
			ok: false,
			error: `${filePath}: invalid frontmatter (${err instanceof Error ? err.message : String(err)})`,
		};
	}
	if (typeof frontmatter.name !== "string" || frontmatter.name.trim() === "") {
		return { ok: false, error: `${filePath}: name must be a non-empty string` };
	}
	if (typeof frontmatter.description !== "string" || frontmatter.description.trim() === "") {
		return { ok: false, error: `${filePath}: description must be a non-empty string` };
	}
	const tools = parseListField(frontmatter.tools);
	const hasSkills = "skills" in frontmatter;
	// undefined（无 skills 键）与 []（键存在但为空）等价：都不加载任何 skill。
	const skills = hasSkills ? parseListField(frontmatter.skills) ?? [] : undefined;
	return {
		ok: true,
		name: frontmatter.name,
		description: frontmatter.description,
		tools: tools && tools.length > 0 ? tools : undefined,
		skills,
		body,
	};
}

/**
 * Surgically patch an agent definition file: replace the `^key:` line value,
 * delete the line (tools/skills patched with "" — for skills an absent key now
 * means "load no skill", not a fallback to pi's default discovery), or append
 * at the end of the frontmatter block — never a whole-file re-serialization, so untouched
 * frontmatter lines (including unknown keys) and the body section stay
 * byte-identical. name 是只读身份标识（改名功能已移除）：任何含 name 的
 * patch 整体拒绝（合法新名也拒绝、混合 patch 不半写、字节不变、目录零改
 * 动）；签名保留 name? 仅为类型兼容。所有校验先于任何写入。
 */
export function updateAgentFile(
	filePath: string,
	patch: { name?: string; description?: string; tools?: string; skills?: string; body?: string },
): { ok: true; filePath: string } | { ok: false; error: string } {
	// ---- validate everything before touching the filesystem ----
	// 改名功能移除：任何 name patch 整体拒绝（不触发任何文件系统改动）。
	if (patch.name !== undefined) {
		return {
			ok: false,
			error: "agent name is read-only (rename support removed); name patches are rejected outright",
		};
	}
	let newDescription: string | undefined;
	if (patch.description !== undefined) {
		newDescription = patch.description.trim();
		if (newDescription === "") {
			return { ok: false, error: "description must be a non-empty string" };
		}
	}

	let content: string;
	try {
		content = fs.readFileSync(filePath, "utf-8");
	} catch (err) {
		return { ok: false, error: `cannot read ${filePath}: ${err instanceof Error ? err.message : String(err)}` };
	}
	const fmMatch = content.match(/^---\n([\s\S]*?)\n---\n/);
	if (!fmMatch) return { ok: false, error: `${filePath}: no frontmatter block found` };

	const fmLines = fmMatch[1].split("\n");
	// Collect the frontmatter edits (null = delete the key line).
	const fmEdits: Array<[string, string | null]> = [];
	if (newDescription !== undefined) fmEdits.push(["description", newDescription]);
	for (const key of ["tools", "skills"] as const) {
		const rawValue = patch[key];
		if (rawValue === undefined) continue;
		const items = parseListField(rawValue) ?? [];
		fmEdits.push([key, items.length > 0 ? items.join(", ") : null]);
	}
	// P0-1 orphan-continuation guard: line-level rewriting of a key whose
	// current value is multi-line (block scalar `key: |` / `key: >`, or a YAML
	// list / indented continuation on following lines) would orphan the
	// continuation lines. Refuse the whole patch in that case (before any
	// write); unpatched multi-line keys do not affect other keys.
	// Fail-closed trade-offs (deliberate, not bugs — do not "fix"):
	//  - An indented comment line immediately after a single-line scalar also
	//    trips the continuation check: conservative refusal (safe but
	//    conservative). 宁可拒绝，不可损坏。
	//  - A column-0 flow-style multi-line value (e.g. `key: [a,
	//    b]`) would slip through — a theoretical miss, accepted because the
	//    round-trip stays parseable and no known fixture uses that style.
	for (const [key] of fmEdits) {
		const re = new RegExp(`^${key}:`);
		const idx = fmLines.findIndex((l) => re.test(l));
		if (idx < 0) continue;
		const blockScalar = /[|>][+-]?[ \t]*$/.test(fmLines[idx]);
		let continuation = false;
		for (let i = idx + 1; i < fmLines.length; i++) {
			if (fmLines[i].trim() === "") continue;
			continuation = /^[ \t]/.test(fmLines[i]);
			break;
		}
		if (blockScalar || continuation) {
			return {
				ok: false,
				error: `${filePath}: cannot patch "${key}" — its current value is multi-line (block scalar or list); edit the file manually`,
			};
		}
	}
	const setKey = (key: string, value: string | null): void => {
		const re = new RegExp(`^${key}:`);
		const idx = fmLines.findIndex((l) => re.test(l));
		if (value === null) {
			if (idx >= 0) fmLines.splice(idx, 1);
			return;
		}
		const line = `${key}: ${yamlScalar(value)}`;
		if (idx >= 0) fmLines[idx] = line;
		else fmLines.push(line);
	};
	for (const [key, value] of fmEdits) setKey(key, value);

	const newFrontmatter = `---\n${fmLines.join("\n")}\n---\n`;
	const newContent =
		patch.body !== undefined ? `${newFrontmatter}${patch.body}\n` : `${newFrontmatter}${content.slice(fmMatch[0].length)}`;

	if (newContent === content) {
		return { ok: true, filePath }; // no-op
	}
	try {
		fs.writeFileSync(filePath, newContent, "utf-8");
	} catch (err) {
		return { ok: false, error: `failed to write ${filePath}: ${err instanceof Error ? err.message : String(err)}` };
	}
	return { ok: true, filePath };
}

/** Default body editor: write the body to a temp file, spawn $EDITOR (fallback vi), read it back. */
async function openBodyInExternalEditor(currentBody: string): Promise<string | undefined | { ok: false; error: string }> {
	const editor = process.env.EDITOR || process.env.VISUAL || "vi";
	const tmpFile = path.join(os.tmpdir(), `subagent-body-${process.pid}-${Date.now()}.md`);
	fs.writeFileSync(tmpFile, currentBody, "utf-8");
	try {
		const result = spawnSync(editor, [tmpFile], { stdio: "inherit" });
		// Launch failures (command missing etc.) and non-zero exits are reported
		// as distinguishable errors, not conflated with a user cancel.
		if (result.error) return { ok: false, error: `editor failed to launch (${editor}): ${result.error.message}` };
		if (result.status !== 0) return { ok: false, error: `editor exited with code ${result.status}` };
		return fs.readFileSync(tmpFile, "utf-8");
	} finally {
		try {
			fs.unlinkSync(tmpFile);
		} catch {
			/* ignore cleanup errors */
		}
	}
}

/**
 * Edit an agent's body in an external editor. The read callback (default:
 * spawn $EDITOR on a temp file) receives the current body and returns the
 * edited text; undefined (cancel), unchanged (trailing-newline-only
 * differences included), or whitespace-only results write nothing. A read
 * result of { ok: false, error } (editor failed to launch / exited non-zero)
 * is propagated as-is so the caller can show a distinguishable failure. The
 * write callback defaults to a surgical body-only write back to filePath
 * (frontmatter block stays byte-identical).
 */
export async function editAgentBodyWithEditor(deps: {
	filePath: string;
	read?: (currentBody: string) => Promise<string | undefined | { ok: false; error: string }>;
	write?: (filePath: string, newBody: string) => unknown;
}): Promise<{ ok: true; changed: boolean; cancelled?: boolean } | { ok: false; error: string }> {
	const parsed = readAgentFile(deps.filePath);
	if (!parsed.ok) return { ok: false, error: parsed.error };
	const readFn = deps.read ?? openBodyInExternalEditor;
	let edited: string | undefined | { ok: false; error: string };
	try {
		edited = await readFn(parsed.body);
	} catch (err) {
		return { ok: false, error: `editor failed: ${err instanceof Error ? err.message : String(err)}` };
	}
	if (typeof edited === "object" && edited !== null) return edited; // { ok: false, error } from a failed launch
	// cancelled 判别位：调用方（editAgentConfig）据此区分「取消 → 回字段选择」
	// 与「无变化 → 结束流程」（A5 既有断言只钉 ok/changed 两字段，追加兼容）。
	if (edited === undefined) return { ok: true, changed: false, cancelled: true };
	const newBody = edited;
	// Editors often append a final newline on save: a trailing-newline-only
	// difference counts as unchanged.
	if (newBody.replace(/\n+$/, "") === parsed.body.replace(/\n+$/, "")) return { ok: true, changed: false };
	if (newBody.trim() === "") return { ok: true, changed: false };
	if (deps.write) {
		await deps.write(deps.filePath, newBody);
	} else {
		const result = updateAgentFile(deps.filePath, { body: newBody });
		if (!result.ok) return { ok: false, error: result.error };
	}
	return { ok: true, changed: true };
}

// ===== Original index.ts =====

const COLLAPSED_ITEM_COUNT = 10;

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

function formatPhase(phase: string): string {
	if (phase === "thinking") return "🤔 thinking...";
	if (phase === "waiting") return "⏳ waiting for next step...";
	if (phase.startsWith("tooling:")) {
		const tool = phase.slice(8);
		return `⚡ ${tool}...`;
	}
	return "(running...)";
}

function formatUsageStats(
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		contextTokens?: number;
		turns?: number;
	},
	model?: string,
): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens && usage.contextTokens > 0) {
		parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	}
	if (model) parts.push(model);
	return parts.join(" ");
}

function formatToolCall(
	toolName: string,
	args: Record<string, unknown>,
	themeFg: (color: any, text: string) => string,
): string {
	const shortenPath = (p: string) => {
		const home = os.homedir();
		return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
	};

	switch (toolName) {
		case "bash": {
			// Flatten newlines so the preview stays on a single rendered line.
			const command = ((args.command as string) || "...").replace(/\n/g, "↵");
			const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const offset = args.offset as number | undefined;
			const limit = args.limit as number | undefined;
			let text = themeFg("accent", filePath);
			if (offset !== undefined || limit !== undefined) {
				const startLine = offset ?? 1;
				const endLine = limit !== undefined ? startLine + limit - 1 : "";
				text += themeFg("warning", `:${startLine}${endLine ? `-${endLine}` : ""}`);
			}
			return themeFg("muted", "read ") + text;
		}
		case "write": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const content = (args.content || "") as string;
			const lines = content.split("\n").length;
			let text = themeFg("muted", "write ") + themeFg("accent", filePath);
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "edit": {
			const rawPath = (args.file_path || args.path || "...") as string;
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
		}
		case "ls": {
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
		}
		case "find": {
			const pattern = (args.pattern || "*") as string;
			const rawPath = (args.path || ".") as string;
			return (
				themeFg("muted", "find ") +
				themeFg("accent", pattern) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		case "grep": {
			const pattern = (args.pattern || "") as string;
			const rawPath = (args.path || ".") as string;
			return (
				themeFg("muted", "grep ") +
				themeFg("accent", `/${pattern}/`) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		default: {
			let argsStr: string;
			try {
				argsStr = JSON.stringify(args);
			} catch {
				argsStr = "[unserializable]";
			}
			const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}

interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

interface SingleResult {
	agent: string;
	agentSource: "user" | "project" | "unknown";
	task: string;
	exitCode: number;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	step?: number;
	phase: "idle" | "thinking" | `tooling:${string}` | "waiting";
	lastPhaseChange: number;
	thinkingBuffer?: string;
	sessionId: string;
	/** Wall-clock start of this run (Date.now() at runSingleAgent entry). */
	startedAt: number;
	/** Wall-clock finish, set when the run resolves; absent while running. */
	finishedAt?: number;
	/** Preflight failure code, set when the run was rejected before spawn. */
	preflightCode?: PreflightCode;
	/** Structured preflight failure context (command/cwd/cwdExists/source=session). */
	preflightFields?: PreflightResult["fields"];
}

interface SubagentDetails {
	mode: "single";
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	results: SingleResult[];
}

function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") return part.text;
			}
		}
	}
	return "";
}

/**
 * N2(c): the result answer is the LAST assistant message's non-empty text —
 * never an earlier turn's. When the final assistant turn errored or produced
 * only thinking/tool calls, earlier text is stale and must not masquerade as
 * the answer. Returns "" when the run ended without final text.
 */
function getLastAssistantText(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role !== "assistant") continue;
		for (const part of msg.content) {
			if (part.type === "text" && part.text.trim()) return part.text;
		}
		return "";
	}
	return "";
}

type DisplayItem = { type: "text"; text: string } | { type: "toolCall"; name: string; args: Record<string, any> };

function getDisplayItems(messages: Message[]): DisplayItem[] {
	const items: DisplayItem[] = [];
	for (const msg of messages) {
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") items.push({ type: "text", text: part.text });
				else if (part.type === "toolCall")
					items.push({ type: "toolCall", name: part.name, args: part.arguments });
			}
		}
	}
	return items;
}

function formatSubagentDiagnostics(result: SingleResult, maxTraceItems = 15): string {
	const lines: string[] = [];
	lines.push(`Agent: ${result.agent} (${result.agentSource})`);
	lines.push(`Exit code: ${result.exitCode}`);
	if (result.stopReason) lines.push(`Stop reason: ${result.stopReason}`);
	if (result.errorMessage) lines.push(`Error message: ${result.errorMessage}`);

	const stderr = result.stderr.trim();
	if (stderr) {
		lines.push(`Stderr:\n${stderr.slice(0, 800)}${stderr.length > 800 ? "\n..." : ""}`);
	}

	const items = getDisplayItems(result.messages);
	if (items.length > 0) {
		lines.push("Execution trace:");
		const start = Math.max(0, items.length - maxTraceItems);
		if (start > 0) lines.push(`  ... ${start} earlier items omitted`);
		for (let i = start; i < items.length; i++) {
			const item = items[i];
			if (item.type === "text") {
				const text = item.text.trim();
				if (text) {
					const firstLine = text.split("\n")[0];
					const preview = firstLine.slice(0, 120);
					lines.push(`  [text] ${preview}${firstLine.length > 120 ? "..." : ""}`);
				}
			} else {
				let argsStr: string;
				try {
					argsStr = JSON.stringify(item.args);
				} catch {
					argsStr = "[unserializable]";
				}
				const preview = argsStr.slice(0, 100);
				lines.push(`  [tool] ${item.name}: ${preview}${argsStr.length > 100 ? "..." : ""}`);
			}
		}
	}

	const finalOutput = getFinalOutput(result.messages);
	if (finalOutput && finalOutput !== result.errorMessage) {
		lines.push(`Final output:\n${finalOutput.trim().slice(0, 500)}${finalOutput.length > 500 ? "\n..." : ""}`);
	}

	return lines.join("\n");
}

async function writePromptToTempFile(
	agentName: string,
	prompt: string,
): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
	await withFileMutationQueue(filePath, async () => {
		await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	});
	return { dir: tmpDir, filePath };
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	// The runtime kind decides first: a compiled single-file build (Bun's
	// `bun build --compile`) reports `process.argv[1]` as the virtual path
	// `/$bunfs/root/pi`, and Bun's virtual FS answers `fs.existsSync()` with
	// true for it, so testing the entry script first would smuggle that path
	// into the child's argv as a script to run.
	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	const currentScript = process.argv[1];
	if (currentScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	return { command: "pi", args };
}

// ===== Subagent progress widget =====

interface SubagentProgressUpdate {
	phase?: SingleResult["phase"];
	currentTool?: string;
	recentTools?: string[];
}

type SubagentProgressCallback = (update: SubagentProgressUpdate) => void;

interface AgentProgress {
	taskId: string;
	name: string;
	phase: SingleResult["phase"];
	currentTool?: string;
	recentTools: string[];
	startedAt: number;
}

const PROGRESS_WIDGET_KEY = "async-subagent-isolation-progress";
const MAX_WIDGET_LINES = 20;
const MAX_RECENT_TOOLS = 3;
// Cap for the dynamic name column: wide enough for typical agent names
// (existing tests require a 20-char name to render in full), small enough
// to leave room for the phase/elapsed columns on narrow terminals.
const MAX_NAME_WIDTH = 30;

/** Plain-text one-line summary of a tool call for the progress widget (no theme colors). */
function summarizeToolCall(toolName: string, args: Record<string, any>): string {
	const raw = ((args.file_path || args.path || args.command || args.pattern || "") as string).replace(/\n/g, "↵");
	const home = os.homedir();
	const shortened = raw.startsWith(home) ? `~${raw.slice(home.length)}` : raw;
	return truncateToWidth(shortened ? `${toolName} ${shortened}` : toolName, 60);
}

function getRecentToolSummaries(messages: Message[]): string[] {
	return getDisplayItems(messages)
		.filter((item): item is Extract<DisplayItem, { type: "toolCall" }> => item.type === "toolCall")
		.slice(-MAX_RECENT_TOOLS)
		.map((item) => summarizeToolCall(item.name, item.args));
}

/**
 * Fit an agent name into a fixed-width column: pad short names with spaces,
 * truncate over-long names with a "..." suffix. Unlike truncateToWidth this
 * never injects ANSI reset codes around the ellipsis (agent names carry no
 * styling), so every row keeps the phase/elapsed columns at the same raw
 * string offset as well as the same display column. Callers must pass
 * width >= 4 so the ellipsis fits.
 */
function fitNameColumn(name: string, width: number): string {
	const nameWidth = visibleWidth(name);
	if (nameWidth <= width) return name + " ".repeat(width - nameWidth);
	// strict: never keep a wide char that would straddle the cut boundary
	const cut = sliceByColumn(name, 0, width - 3, true);
	return cut + "..." + " ".repeat(Math.max(0, width - 3 - visibleWidth(cut)));
}

export function formatElapsed(startedAt: number): string {
	const totalSec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
	const mm = String(Math.floor(totalSec / 60)).padStart(2, "0");
	const ss = String(totalSec % 60).padStart(2, "0");
	return `${mm}:${ss}`;
}

/**
 * Format a finished run's duration (milliseconds) for result notifications.
 * Unlike formatElapsed (a live "alive since" clock for the progress widget,
 * MM:SS only and overflowing past 99 minutes), this floors to whole seconds
 * and supports hours: < 1h -> "MM:SS", >= 1h -> "H:MM:SS" (hours not
 * zero-padded), 0/negative -> "00:00".
 */
export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms)) return "00:00";
	const totalSec = Math.max(0, Math.floor(ms / 1000));
	const hours = Math.floor(totalSec / 3600);
	const mm = String(Math.floor((totalSec % 3600) / 60)).padStart(2, "0");
	const ss = String(totalSec % 60).padStart(2, "0");
	return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * Tracks progress of all running subagents and renders it as a widget above
 * the editor. A single 1Hz interval drives widget refreshes; update() only
 * mutates in-memory state and never triggers a render.
 */
export class SubagentProgressManager {
	private agents = new Map<string, AgentProgress>();
	// Last progress timestamp per session, fed by update(); backs the cancel
	// challenge's "最近进度距今" line. Kept separate from AgentProgress so the
	// challenge can read it without touching widget render state.
	private lastActivityAt = new Map<string, number>();
	// Task ids whose uuid is expanded in the widget. Keyed by taskId so the state
	// survives the 1Hz refresh; unregister() drops the entry.
	private expandedTaskIds = new Set<string>();
	private timer: ReturnType<typeof setInterval> | null = null;
	private ctx: ExtensionContext | null = null;
	private widgetSet = false;

	register(ctx: ExtensionContext, sessionId: string, name: string): void {
		this.ctx = ctx;
		this.agents.set(sessionId, {
			taskId: sessionId,
			name,
			phase: "idle",
			recentTools: [],
			startedAt: Date.now(),
		});
		this.ensureTimer();
		this.refresh();
	}

	update(sessionId: string, update: SubagentProgressUpdate): void {
		const agent = this.agents.get(sessionId);
		if (!agent) return;
		if (update.phase !== undefined) agent.phase = update.phase;
		if (update.currentTool !== undefined) agent.currentTool = update.currentTool;
		if (update.recentTools !== undefined) agent.recentTools = update.recentTools;
		this.lastActivityAt.set(sessionId, Date.now());
	}

	/**
	 * Last update() time for a session, or undefined when the task has never
	 * reported progress (the cancel challenge renders that as "尚无进度上报").
	 */
	getLastActivityAt(sessionId: string): number | undefined {
		return this.lastActivityAt.get(sessionId);
	}

	unregister(sessionId: string): void {
		this.lastActivityAt.delete(sessionId);
		this.expandedTaskIds.delete(sessionId);
		if (!this.agents.has(sessionId)) return;
		this.agents.delete(sessionId);
		if (this.agents.size === 0) {
			this.stopTimer();
			if (this.widgetSet && this.ctx?.hasUI) this.ctx.ui.setWidget(PROGRESS_WIDGET_KEY, undefined);
			this.widgetSet = false;
			this.ctx = null;
		} else {
			this.refresh();
		}
	}

	/**
	 * Drop every registered task (widget state and last-activity timestamps)
	 * and stop the refresh timer. Test-isolation hook only: the module-level
	 * singleton outlives individual tests, so a case that dispatches without
	 * finishing its tasks would otherwise leak state into later cases.
	 * Production teardown always goes through per-task unregister.
	 */
	resetForTests(): void {
		for (const id of [...this.agents.keys()]) this.unregister(id);
		this.lastActivityAt.clear();
		this.expandedTaskIds.clear();
	}

	refresh(): void {
		if (!this.ctx?.hasUI) return;
		const sorted = [...this.agents.values()].sort((a, b) => a.startedAt - b.startedAt);
		if (sorted.length === 0) return;
		// Over the row budget, truncate the earliest-started agents first
		// (total widget lines = maxAgentRows + 2 border lines).
		const maxAgentRows = Math.max(1, Math.min(process.stdout.rows || MAX_WIDGET_LINES, MAX_WIDGET_LINES));
		const visible = sorted.slice(-maxAgentRows);
		const total = sorted.length;
		// Name column width adapts to the longest visible agent name (capped),
		// so the phase and elapsed columns start at the same offset on every row.
		const nameColWidth = Math.min(MAX_NAME_WIDTH, Math.max(...visible.map((a) => visibleWidth(a.name))));
		// One label per visible row, computed once so renderRow and handleMouse hit
		// zones use the same text (two independent computations would drift apart).
		//
		// taskId is a uuid v7: the first 8 hex chars are the high 32 bits of the
		// 48-bit millisecond timestamp, so tasks dispatched within the same ~65.5s
		// window necessarily share that prefix — and dispatching in parallel is the
		// norm. If two visible rows collide, every row in the frame falls back to
		// `${slice(0, 8)}...${slice(-4)}` so labels stay distinguishable and equal
		// length. A taskless row (empty taskId) keeps its empty cell.
		const truncated = visible.map((a) => a.taskId.slice(0, 8));
		const prefixConflict = new Set(truncated.filter((p) => p !== "")).size !== truncated.filter((p) => p !== "").length;
		const rows = visible.map((agent) => {
			const tid = agent.taskId;
			if (!tid) return { agent, tidLabel: "" };
			if (this.expandedTaskIds.has(tid)) return { agent, tidLabel: tid };
			const tidLabel = prefixConflict ? `${tid.slice(0, 8)}...${tid.slice(-4)}` : `${tid.slice(0, 8)}...`;
			return { agent, tidLabel };
		});
		// Note: the factory closes over `theme`; between a theme change and the next
		// refresh (≤1s) the widget may briefly use the stale theme. The 1Hz timer
		// replaces the factory on every tick, so this self-heals.
		this.ctx.ui.setWidget(PROGRESS_WIDGET_KEY, (_tui, theme) => {
			const borderColor = (s: string) => theme.fg("border", s);
			const bottomBorder = new DynamicBorder(borderColor);
			// Top horizontal separator with the agent count embedded in the line.
			const renderTopBorder = (width: number): string => {
				const label = ` Subagents (${total}) `;
				const labelWidth = visibleWidth(label);
				// Too narrow for the label: fall back to a plain separator. When
				// width = labelWidth + 1 the label still fits (leading "─" + label,
				// no trailing "─"); this asymmetric look is accepted on narrow
				// terminals.
				if (labelWidth + 1 > width) return bottomBorder.render(width)[0];
				return borderColor("─") + theme.fg("accent", label) + borderColor("─".repeat(width - labelWidth - 1));
			};
			const renderRow = (a: AgentProgress, tidLabel: string, width: number): string => {
				const nameCol = fitNameColumn(a.name, nameColWidth);
				const phaseCol = truncateToWidth(formatPhase(a.phase), 20, "...", true);
				const toolHint = a.recentTools.length > 0 ? `  → ${a.recentTools[a.recentTools.length - 1]}` : "";
				const line =
					`${theme.fg("success", "●")} ${theme.fg("dim", tidLabel)} ${nameCol} ${theme.fg("warning", phaseCol)} ${formatElapsed(a.startedAt)}` +
					(toolHint ? theme.fg("dim", toolHint) : "");
				return truncateToWidth(line, width);
			};
			// Stateless render: themed strings are rebuilt on every render() call,
			// so invalidate() has no cached state to rebuild. Note that render() is
			// not a pure function: the elapsed time (formatElapsed -> Date.now())
			// is computed live on each render.
			return {
				render: (width: number) => [
					renderTopBorder(width),
					...rows.map((r) => renderRow(r.agent, r.tidLabel, width)),
					...bottomBorder.render(width),
				],
				// Left-clicking the uuid cell toggles collapsed/expanded; left-clicking
				// the name column opens that task in the web viewer.
				handleMouse: (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
					const ctx = this.ctx;
					if (!ctx) return undefined;
					if (event.type !== "click" || event.button !== "left") return undefined;
					// Row 0 is the top border; y=1 maps to the first task row. The
					// bottom border and out-of-range rows are never consumed.
					const rowIndex = event.y - 1;
					if (rowIndex < 0 || rowIndex >= rows.length) return undefined;
					const { agent, tidLabel } = rows[rowIndex];
					// uuid hit zone: the display-column span of the currently shown label,
					// right after "● ". A click toggles the expansion and refreshes at once,
					// without waiting for the 1Hz timer.
					const uuidStart = visibleWidth("● ");
					const uuidEnd = Math.min(event.width, uuidStart + visibleWidth(tidLabel));
					if (event.x >= uuidStart && event.x < uuidEnd) {
						if (this.expandedTaskIds.has(agent.taskId)) this.expandedTaskIds.delete(agent.taskId);
						else this.expandedTaskIds.add(agent.taskId);
						this.refresh();
						return { handled: true };
					}
					// Hit zone is the display-column span of the (possibly truncated)
					// name column, right after "● " + currently shown label + " ".
					const prefixWidth = uuidStart + visibleWidth(tidLabel) + visibleWidth(" ");
					const end = Math.min(event.width, prefixWidth + nameColWidth);
					if (event.x < prefixWidth || event.x >= end) return undefined;
					// Kick the async open off synchronously: concurrent clicks dedupe
					// onto the same in-flight server start inside the helper.
					void (async () => {
						try {
							const handle = await ensureSubagentWebServer(ctx);
							openWebUrl(
								`${handle.url}#/t/${agent.taskId}`,
								(m, k) => ctx.ui?.notify?.(m, k as "info" | "warning" | "error"),
								(m) => console.warn(m),
							);
						} catch {
							ctx.ui?.notify?.("Could not start the subagent web view.", "warning");
						}
					})();
					return { handled: true };
				},
				invalidate: () => bottomBorder.invalidate(),
			};
		});
		this.widgetSet = true;
	}

	private ensureTimer(): void {
		if (this.timer) return;
		this.timer = setInterval(() => this.refresh(), 1000);
		this.timer.unref?.();
	}

	private stopTimer(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}
}

const progressManager = new SubagentProgressManager();

/**
 * Test-isolation hook for the module-level progress singleton (see
 * SubagentProgressManager.resetForTests). Production code never calls this.
 */
export function resetProgressManagerForTests(): void {
	progressManager.resetForTests();
}

/**
 * Build the isolated session directory for a subagent.
 * All subagent sessions live under a dedicated root, independent of the main
 * agent's session directory and independent of cwd:
 *   ~/.pi/agent/subagent-sessions/<session-id>/
 */
function getSubagentSessionDir(sessionId: string): string {
	const root = path.resolve(path.join(getAgentDir(), "subagent-sessions"));
	const resolved = path.resolve(path.join(root, sessionId));
	const rel = path.relative(root, resolved);
	if (path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep) || resolved === root) {
		throw new Error(`Invalid sessionId: path traversal detected for "${sessionId}"`);
	}
	return resolved;
}

/**
 * Locate the session JSONL file for a finished subagent task.
 * A task's session dir may contain multiple .jsonl files (e.g. after a
 * resume); pick the most recently modified one. Returns null when the dir
 * does not exist, the taskId fails the traversal guard, or no .jsonl file
 * is present.
 */
export function findSessionFile(taskId: string): string | null {
	let sessionDir: string;
	try {
		sessionDir = getSubagentSessionDir(taskId);
	} catch {
		return null;
	}
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(sessionDir, { withFileTypes: true });
	} catch {
		return null;
	}
	let newest: string | null = null;
	let newestMtime = -1;
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".jsonl") || entry.name === CHILDREN_FILE_NAME) continue;
		const filePath = path.join(sessionDir, entry.name);
		try {
			const mtime = fs.statSync(filePath).mtimeMs;
			if (mtime > newestMtime) {
				newestMtime = mtime;
				newest = filePath;
			}
		} catch {
			/* ignore unreadable entries */
		}
	}
	return newest;
}

/**
 * Extract the last assistant text from a pi session JSONL file. Lines look
 * like {"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"..."}]}}.
 * Returns null when the file is unreadable or has no assistant text message.
 */
export function extractFinalAssistantText(filePath: string): string | null {
	let raw: string;
	try {
		raw = fs.readFileSync(filePath, "utf-8");
	} catch {
		return null;
	}
	let last: string | null = null;
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let record: any;
		try {
			record = JSON.parse(trimmed);
		} catch {
			continue; // skip malformed lines
		}
		if (record?.type !== "message" || record?.message?.role !== "assistant") continue;
		const parts = record.message.content;
		if (!Array.isArray(parts)) continue;
		const text = parts
			.filter((p: any) => p?.type === "text" && typeof p.text === "string")
			.map((p: any) => p.text)
			.join("\n");
		if (text) last = text;
	}
	return last;
}

/** Truncate a single-line-ish summary to maxLen chars, appending an ellipsis. */
function truncateSummary(text: string, maxLen: number): string {
	return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text;
}

/**
 * Extract the full session transcript (方案 A) from a pi session JSONL file:
 * the task text (first user message) followed by the conversation in original
 * order — assistant texts and tool calls (`→ name args`); tool results are
 * not rendered. Returns null when the file is unreadable or contains no
 * assistant text (same contract as extractFinalAssistantText).
 */
export function extractSessionTranscript(filePath: string): string | null {
	let raw: string;
	try {
		raw = fs.readFileSync(filePath, "utf-8");
	} catch {
		return null;
	}
	let taskText: string | null = null;
	const entries: string[] = [];
	let hasAssistantText = false;
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let record: any;
		try {
			record = JSON.parse(trimmed);
		} catch {
			continue; // skip malformed lines
		}
		if (record?.type !== "message") continue;
		const message = record.message;
		const role = message?.role;
		const parts = message?.content;
		if (!Array.isArray(parts)) continue;
		const textOf = () =>
			parts
				.filter((p: any) => p?.type === "text" && typeof p.text === "string")
				.map((p: any) => p.text)
				.join("\n");
		if (role === "user") {
			// The first user message is the dispatched task ("Task: ...");
			// later user messages (follow-ups) are not shown.
			if (taskText === null) {
				const text = textOf();
				if (text) taskText = text;
			}
		} else if (role === "assistant") {
			for (const part of parts) {
				if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) {
					hasAssistantText = true;
					entries.push(`[assistant] ${part.text}`);
				} else if (part?.type === "toolCall" && typeof part.name === "string") {
					const args = truncateSummary(JSON.stringify(part.arguments ?? {}), 200);
					entries.push(`→ ${part.name} ${args}`);
				}
			}
		}
		// other roles (thinking etc.) are skipped
	}
	if (!hasAssistantText) return null;
	const sections: string[] = [];
	// Plain-text section labels (not markdown headings): headings would invoke
	// theme closures that throw when the global theme is uninitialized (tests).
	if (taskText) sections.push(`Original task\n\n${taskText}`);
	sections.push(`Conversation log\n\n${entries.join("\n\n")}`);
	return sections.join("\n\n");
}

/**
 * Parse an integer environment variable with NaN fallback. Garbage values
 * (e.g. PI_SUBAGENT_DEPTH=abc) must fail safe to the fallback instead of
 * becoming NaN, which would silently bypass numeric guards.
 */
function parseEnvInt(raw: string | undefined, fallback: number): number {
	const parsed = parseInt(raw || String(fallback), 10);
	return Number.isNaN(parsed) ? fallback : parsed;
}

/** Default activity timeout (ms) when PI_SUBAGENT_ACTIVITY_TIMEOUT_MS is unset. */
const DEFAULT_ACTIVITY_TIMEOUT_MS = 600_000;

/**
 * Heartbeat interval for sync-dispatch liveness: at most a third of the
 * activity timeout so an upstream monitor sees output well before it trips,
 * clamped to [5s, 30s]. A disabled timeout (<= 0) still beats every 30s.
 */
function getLivenessHeartbeatMs(activityMs: number): number {
	if (!(activityMs > 0)) return 30_000;
	return Math.min(30_000, Math.max(5_000, activityMs / 3));
}

/**
 * Default grace period (ms) before the shutdown escalation helper sends
 * SIGKILL. Matches the in-process SIGTERM→SIGKILL escalation delay inside
 * runSingleAgent, so shutdown-time kills behave the same as cancel-time
 * kills. Overridable via PI_SUBAGENT_SHUTDOWN_KILL_GRACE_MS (positive
 * integer milliseconds) — used by tests to verify escalation quickly.
 */
const SHUTDOWN_KILL_GRACE_DEFAULT_MS = 5000;

/**
 * Usable upper bound for the shutdown escalation grace: 24 hours. Bounds the
 * helper's `sleep` operand to <= 86400s, far below the ~2^32s macOS sleep
 * operand ceiling — a larger operand makes sleep fail instantly, so the
 * helper SIGKILLs immediately and the grace is bypassed entirely (measured
 * defects: scientific-notation operands from huge values, and
 * `sleep 5000000000` exceeding the platform limit).
 */
const MAX_SHUTDOWN_KILL_GRACE_MS = 86_400_000; // 24h

/**
 * Read the injectable shutdown escalation grace period. Only a strict
 * positive integer decimal literal within the usable range is accepted:
 * /^[0-9]+$/ and 0 < value <= MAX_SHUTDOWN_KILL_GRACE_MS (24h). Everything
 * else — empty string, non-numeric, negative, decimal, scientific notation
 * ("1e3"/"1e21"), surrounding whitespace, sign or radix prefixes
 * ("+1500"/"0x10"), and values above the usable bound, including perfectly
 * valid integers like "86400001" or "5000000000000" — falls back to the
 * default. Strictness matters: parseInt would read "1e3"/"1.9" as 1ms, and
 * huge values made String(ms/1000) emit scientific notation ("sleep 1e+19"
 * fails instantly, bypassing the grace entirely — a measured defect).
 * Number.isSafeInteger alone covers the machine-level safe-integer range
 * (for x >= 0 it implies x <= Number.MAX_SAFE_INTEGER), so no separate
 * MAX_SAFE_INTEGER clause is needed; the 24h bound is the operative check.
 */
function getShutdownKillGraceMs(): number {
	const raw = process.env.PI_SUBAGENT_SHUTDOWN_KILL_GRACE_MS;
	if (raw === undefined || !/^[0-9]+$/.test(raw)) return SHUTDOWN_KILL_GRACE_DEFAULT_MS;
	const parsed = Number(raw);
	return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_SHUTDOWN_KILL_GRACE_MS
		? parsed
		: SHUTDOWN_KILL_GRACE_DEFAULT_MS;
}

/**
 * SIGKILL escalation backstop for session_shutdown, shared by the shutdown
 * handler and the onProcSpawn late-proc path.
 *
 * An immediate SIGKILL here would kill the child pi before it can reap its
 * own detached grandchildren (they'd be orphaned). An in-process SIGKILL
 * timer instead dies with the exiting main process. So we spawn a detached,
 * unref'd helper whose background `sleep <grace>` is the deadline timer while
 * a foreground loop re-checks `kill -0 <pid>` every 100ms: the helper exits
 * almost immediately when the target dies (an always-sleep helper would
 * stretch the pid-reuse window across the whole grace — measured defect:
 * target dead at t=0.01s, helper lingered until t=1.55s), and when the
 * deadline expires one final liveness check guards the SIGKILL against pid
 * reuse (narrows, but does NOT eliminate, that window). detached:true +
 * stdio:"ignore" + unref() keep the helper from holding the event loop; the
 * sleeper is our own child and is always killed+waited before exit, so the
 * helper leaves nothing behind. Best-effort: any spawn failure is ignored
 * because SIGTERM was already delivered by the abort cascade.
 */
function spawnShutdownEscalationHelper(proc: ChildProcess): void {
	if (proc.exitCode !== null || proc.signalCode !== null) return;
	const pid = proc.pid;
	if (typeof pid !== "number") return;
	const graceSeconds = String(getShutdownKillGraceMs() / 1000);
	const script =
		`sleep ${graceSeconds} 2>/dev/null & sleeper=$!; ` +
		`while kill -0 ${pid} 2>/dev/null && kill -0 $sleeper 2>/dev/null; do sleep 0.1; done; ` +
		`kill $sleeper 2>/dev/null; wait $sleeper 2>/dev/null; ` +
		`if kill -0 ${pid} 2>/dev/null; then kill -9 ${pid} 2>/dev/null; fi; ` +
		`exit 0`;
	try {
		const helper = spawn("sh", ["-c", script], { detached: true, stdio: "ignore" });
		helper.on("error", () => {
			/* best-effort backstop; nothing else to do */
		});
		helper.unref();
	} catch {
		/* ignore: escalation is best-effort, SIGTERM was already sent */
	}
}

const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Generic UUID shape (any version), used for read-path taskId validation. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Validate an explicit sessionId. Returns an error message, or null when valid. */
function validateSessionId(sessionId: unknown): string | null {
	if (typeof sessionId !== "string") return `Invalid sessionId: must be a string, got ${typeof sessionId}`;
	const trimmed = sessionId.trim();
	if (trimmed === "") return "Invalid sessionId: must not be empty";
	if (trimmed === "." || trimmed === "..") return `Invalid sessionId: "${trimmed}" is not allowed`;
	if (!UUID_V7_PATTERN.test(trimmed))
		return "Invalid sessionId: pass sessionId only to resume the id from a previous dispatch receipt; omit it to generate a new one.";
	return null;
}

async function runSingleAgent(
	defaultCwd: string,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	step: number | undefined,
	sessionId: string | undefined,
	signal: AbortSignal | undefined,
	progressCallback: SubagentProgressCallback | undefined,
	parentModel?: CurrentModel,
	modelOverrides?: Record<string, ModelOverride>,
	childRoster?: string[],
	onProcSpawn?: (proc: ChildProcess) => void,
	onLiveResult?: (result: SingleResult) => void,
): Promise<SingleResult> {
	const startedAt = Date.now();
	let effectiveSessionId: string;
	if (sessionId !== undefined) {
		const trimmed = sessionId.trim();
		const invalidSessionIdMessage = validateSessionId(sessionId);
		if (invalidSessionIdMessage) {
			return {
				agent: agentName,
				agentSource: "unknown",
				task,
				exitCode: 1,
				messages: [],
				stderr: invalidSessionIdMessage,
				errorMessage: invalidSessionIdMessage,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
				step,
				phase: "idle",
				lastPhaseChange: Date.now(),
				sessionId: trimmed,
				startedAt,
				finishedAt: Date.now(),
			};
		}
		effectiveSessionId = trimmed;
	} else {
		effectiveSessionId = uuidv7();
	}
	const agent = agents.find((a) => a.name === agentName);

	if (!agent) {
		const available = agents.map((a) => `"${a.name}"`).join(", ") || "none";
		return {
			agent: agentName,
			agentSource: "unknown",
			task,
			exitCode: 1,
			messages: [],
			stderr: `Unknown agent: "${agentName}". Available agents: ${available}.`,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
			step,
			phase: "idle",
			lastPhaseChange: Date.now(),
			sessionId: effectiveSessionId,
			startedAt,
			finishedAt: Date.now(),
		};
	}

	// Model priority: config file override > agent frontmatter model > inherited parent model
	const override = modelOverrides?.[agent.name];
	const effectiveModel =
		override?.model || agent.model || (parentModel ? `${parentModel.provider}/${parentModel.id}` : undefined);
	// Thinking priority: config file override > agent frontmatter thinking
	const effectiveThinking = override?.thinking || agent.thinking;
	const args: string[] = ["--mode", "json", "-p", "--session-id", effectiveSessionId];
	if (effectiveModel) args.push("--model", effectiveModel);
	if (effectiveThinking) args.push("--thinking", effectiveThinking);
	if (agent.tools && agent.tools.length > 0) args.push("--tools", agent.tools.join(","));

	// Effective working directory: always the caller's session cwd (the cwd
	// parameter was removed so a dispatched subprocess can never run outside
	// it). Used both for resolving relative skill paths and as the spawned
	// process cwd.
	const effectiveCwd = defaultCwd;

	// Skill isolation: --no-skills is unconditional, so a child never falls
	// back to pi's default skill discovery — no `skills` field (undefined),
	// an empty list and a declared list all switch discovery off, and
	// --skill only adds the declared entries.
	const skillWarnings: string[] = [];
	args.push("--no-skills");
	if (agent.skills && agent.skills.length > 0) {
		for (const skillPath of agent.skills) {
			const resolved = skillPath.startsWith("~/")
				? path.join(os.homedir(), skillPath.slice(2))
				: path.isAbsolute(skillPath)
					? skillPath
					: path.resolve(effectiveCwd, skillPath);

			// Reject relative skill paths that escape effectiveCwd
			if (!skillPath.startsWith("~/") && !path.isAbsolute(skillPath)) {
				const rel = path.relative(effectiveCwd, resolved);
				if (rel === ".." || rel.startsWith(".." + path.sep)) {
					skillWarnings.push(
						`[async-subagent-isolation] skill path "${skillPath}" resolves outside the agent base directory and was ignored.\n`,
					);
					continue;
				}
			}

			args.push("--skill", resolved);
		}
	}

	// Isolate subagent sessions under a dedicated root independent of cwd and
	// the main agent's session directory.
	const subagentSessionDir = getSubagentSessionDir(effectiveSessionId);
	args.push("--session-dir", subagentSessionDir);

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;

	const currentResult: SingleResult = {
		agent: agentName,
		agentSource: agent.source,
		task,
		exitCode: 0,
		messages: [],
		stderr: skillWarnings.join(""),
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model: effectiveModel,
		step,
		phase: "idle",
		lastPhaseChange: Date.now(),
		sessionId: effectiveSessionId,
		startedAt,
	};
	// Hand the live result reference back to the dispatcher (parallel to
	// onProcSpawn): /subagent-watch reads messages/thinkingBuffer in place
	// while the run is in flight — the session JSONL on disk only ever holds
	// final messages, never streaming deltas.
	onLiveResult?.(currentResult);

	const emitProgress = () => {
		if (emitTimer) { clearTimeout(emitTimer); emitTimer = null; }
		if (progressCallback) {
			const phase = currentResult.phase;
			progressCallback({
				phase,
				currentTool: phase.startsWith("tooling:") ? phase.slice(8) : undefined,
				recentTools: getRecentToolSummaries(currentResult.messages),
			});
		}
	};

	let emitTimer: ReturnType<typeof setTimeout> | null = null;
	const throttledEmitProgress = () => {
		if (emitTimer) return;
		emitTimer = setTimeout(() => {
			emitTimer = null;
			emitProgress();
		}, 100);
	};

	// Notify immediately only on the first idle -> busy transition so the user
	// sees the subagent start; all later intermediate events are throttled.
	let hasNotifiedStart = false;

	try {
		if (agent.systemPrompt.trim()) {
			const tmp = await writePromptToTempFile(agent.name, agent.systemPrompt);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
			args.push("--append-system-prompt", tmpPromptPath);
		}

		args.push(`Task: ${task}`);

		// Preflight: validate the effective cwd and the executable BEFORE
		// spawning, so a missing cwd surfaces as a structured CWD_MISSING error
		// instead of the misleading raw `spawn <execPath> ENOENT`.
		const invocation = getPiInvocation(args);
		// Synchronous on purpose: keeps spawn reachable within the same
		// synchronous segment as before this preflight existed.
		const preflight = preflightSpawnSync({
			command: invocation.command,
			cwd: effectiveCwd,
			source: "session",
		});
		if (!preflight.ok) {
			currentResult.exitCode = 1;
			currentResult.errorMessage = preflight.message;
			currentResult.stderr += `${preflight.message}\n`;
			currentResult.preflightCode = preflight.code ?? undefined;
			currentResult.preflightFields = preflight.fields;
			currentResult.finishedAt = Date.now();
			return currentResult;
		}

		let wasAborted = false;

		const POST_EXIT_GRACE_MS = 500;
		const ABORT_FORCE_TIMEOUT_MS = 2000;
		const DEFAULT_HARD_TIMEOUT_MS = 0;
		/**
		 * Grace between the first SIGTERM and the SIGKILL escalation. The cancel
		 * path already used 5000ms; both timeout paths reuse the same value
		 * through killWithSigtermEscalation below.
		 */
		const SIGTERM_GRACE_MS = 5000;

		const exitCode = await new Promise<number>((resolve) => {
			const currentDepth = parseEnvInt(process.env.PI_SUBAGENT_DEPTH, 0);
			// List mode: hand the child its own roster so its extension instance
			// registers (or omits) the subagent tool accordingly. Legacy (undefined)
			// leaves the inherited environment untouched, exactly as before.
			const spawnEnv: NodeJS.ProcessEnv = {
				...process.env,
				PI_SUBAGENT_DEPTH: String(currentDepth + 1),
				PI_CURRENT_AGENT_NAME: agent.name,
			};
			if (childRoster !== undefined) {
				if (childRoster.length > 0) spawnEnv.PI_SUBAGENT_ALLOWED = childRoster.join(",");
				else delete spawnEnv.PI_SUBAGENT_ALLOWED;
			}
			const proc = spawn(invocation.command, invocation.args, {
				cwd: effectiveCwd,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
				env: spawnEnv,
			});
			onProcSpawn?.(proc);
			let buffer = "";
			let resolved = false;
			let exitCodeValue: number | null = null;
			let stdoutEnded = false;
			let postExitTimer: ReturnType<typeof setTimeout> | undefined;
			let sigkillTimer: ReturnType<typeof setTimeout> | undefined;
			let activityTimer: ReturnType<typeof setTimeout> | undefined;
			let lastActivityAt = Date.now();
			let hardTimer: ReturnType<typeof setTimeout> | undefined;
			let abortForceTimer: ReturnType<typeof setTimeout> | undefined;
			let killProc: (() => void) | undefined;

			const finalize = (code: number) => {
				if (resolved) return;
				resolved = true;
				currentResult.finishedAt = Date.now();
				if (postExitTimer) {
					clearTimeout(postExitTimer);
					postExitTimer = undefined;
				}
				if (sigkillTimer) {
					clearTimeout(sigkillTimer);
					sigkillTimer = undefined;
				}
				if (activityTimer) {
					clearTimeout(activityTimer);
					activityTimer = undefined;
				}
				if (hardTimer) {
					clearTimeout(hardTimer);
					hardTimer = undefined;
				}
				if (abortForceTimer) {
					clearTimeout(abortForceTimer);
					abortForceTimer = undefined;
				}
				if (emitTimer) {
					clearTimeout(emitTimer);
					emitTimer = null;
				}
				proc.stdout?.removeAllListeners();
				proc.stderr?.removeAllListeners();
				proc.removeAllListeners();
				if (signal && killProc) {
					signal.removeEventListener("abort", killProc);
				}
				if (buffer.trim()) processLineRaw(buffer);
				const effectiveCode =
					currentResult.stopReason === "error" || currentResult.errorMessage ? 1 : code;
				resolve(effectiveCode);
			};

			/**
			 * Shared SIGTERM -> grace -> SIGKILL escalation for the cancel path and
			 * both timeout paths: SIGTERM goes out first so the child can reap its
			 * own descendants; after SIGTERM_GRACE_MS a liveness re-check guards the
			 * SIGKILL against pid reuse, and once SIGKILL is delivered a force timer
			 * finalizes the run in case the exit event never arrives. Finalize-on-exit
			 * stays the caller's job: proc "exit"/"close" run finalize(), which clears
			 * sigkillTimer.
			 */
			const killWithSigtermEscalation = () => {
				if (sigkillTimer) {
					clearTimeout(sigkillTimer);
					sigkillTimer = undefined;
				}
				try {
					proc.kill("SIGTERM");
				} catch {
					/* ignore ESRCH */
				}
				// Cancel/completion race — "cancel wins": if the process was already
				// exiting when the signal was sent, finalize now (the caller's
				// wasAborted flag still turns a cancel into a rejection while a
				// timeout keeps its structured stopReason). This matches user intent
				// (they asked to abort, so the outcome is discarded) and avoids
				// diffing partial results.
				if (exitCodeValue !== null || proc.exitCode !== null || proc.signalCode !== null) {
					finalize(1);
					return;
				}
				sigkillTimer = setTimeout(() => {
					try {
						if (proc.exitCode === null && proc.signalCode === null) {
							proc.kill("SIGKILL");
							abortForceTimer = setTimeout(() => {
								finalize(1);
							}, ABORT_FORCE_TIMEOUT_MS);
						}
					} catch {
						/* ignore ESRCH */
					}
				}, SIGTERM_GRACE_MS);
			};

			const maybeFinalizeAfterExit = () => {
				if (exitCodeValue !== null && stdoutEnded) {
					finalize(exitCodeValue);
				}
			};

			const processLineRaw = (line: string) => {
				if (!line.trim()) return;
				let event: any;
				try {
					event = JSON.parse(line);
				} catch {
					return;
				}

				if (event.type === "turn_start") {
					const wasIdle = currentResult.phase === "idle";
					currentResult.phase = "thinking";
					currentResult.lastPhaseChange = Date.now();
					currentResult.thinkingBuffer = "";
					resetActivityTimer();
					if (wasIdle && !hasNotifiedStart) {
						hasNotifiedStart = true;
						emitProgress();
					} else {
						throttledEmitProgress();
					}
				}

				// message_start: assistant message begins; typically no text yet, so just update phase
				if (event.type === "message_start") {
					currentResult.phase = "thinking";
					currentResult.lastPhaseChange = Date.now();
					resetActivityTimer();
					throttledEmitProgress();
				}

				if (event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta") {
					const delta = event.assistantMessageEvent.delta as string;
					if (delta) {
						currentResult.thinkingBuffer = (currentResult.thinkingBuffer || "") + delta;
					}
					if (currentResult.thinkingBuffer && currentResult.thinkingBuffer.length > 2048) {
						// Keep last 2048 chars; try to keep whole lines if possible
						const idx = currentResult.thinkingBuffer.indexOf("\n", currentResult.thinkingBuffer.length - 2048);
						currentResult.thinkingBuffer = currentResult.thinkingBuffer.slice(idx >= 0 ? idx + 1 : -2048);
					}
					currentResult.phase = "thinking";
					currentResult.lastPhaseChange = Date.now();
					resetActivityTimer();
					throttledEmitProgress();
				}

				if (event.type === "tool_execution_start") {
					currentResult.phase = `tooling:${event.toolName}`;
					currentResult.lastPhaseChange = Date.now();
					resetActivityTimer();
					throttledEmitProgress();
				}

				if (event.type === "tool_execution_update") {
					currentResult.phase = `tooling:${event.toolName}`;
					resetActivityTimer();
					throttledEmitProgress();
				}

				if (event.type === "tool_execution_end") {
					if (event.message) {
						currentResult.messages.push(event.message as Message);
					}
					currentResult.phase = "waiting";
					currentResult.lastPhaseChange = Date.now();
					resetActivityTimer();
					throttledEmitProgress();
				}

				if (event.type === "turn_end") {
					currentResult.phase = "idle";
					currentResult.lastPhaseChange = Date.now();
					resetActivityTimer();
					throttledEmitProgress();
				}

				if (event.type === "message_end" && event.message) {
					const msg = event.message as Message;
					currentResult.messages.push(msg);
					resetActivityTimer();

					if (msg.role === "assistant") {
						currentResult.usage.turns++;
						const usage = msg.usage;
						if (usage) {
							currentResult.usage.input += usage.input || 0;
							currentResult.usage.output += usage.output || 0;
							currentResult.usage.cacheRead += usage.cacheRead || 0;
							currentResult.usage.cacheWrite += usage.cacheWrite || 0;
							currentResult.usage.cost += usage.cost?.total || 0;
							currentResult.usage.contextTokens = usage.totalTokens || 0;
						}
						if (!currentResult.model && msg.model) currentResult.model = msg.model;
						// A timeout stopReason is set by the activity/hard timers right before
						// finalize() flushes the leftover buffer through processLineRaw (which
						// bypasses the `resolved` guard in processLine). Never override it;
						// all other stopReasons keep the last-one-wins multi-turn semantics.
						if (
							msg.stopReason &&
							currentResult.stopReason !== "activity_timeout" &&
							currentResult.stopReason !== "hard_timeout"
						) {
							currentResult.stopReason = msg.stopReason;
						}
						if (msg.stopReason === "error" || msg.errorMessage) {
							// N3: a failed turn is not terminal. pi may auto-retry inside
							// this same process (agent_end{willRetry:true} ->
							// auto_retry_start -> ...), so only record the cause and keep
							// waiting — no kill, no finalize. The activity timer stays
							// armed (resetActivityTimer above + the stdout data handler),
							// so a process that goes silent after the error still ends as
							// activity_timeout, never as a permanent "running".
							if (msg.errorMessage) currentResult.errorMessage = msg.errorMessage;
						} else {
							// A healthy assistant turn after a recovered retry clears the
							// recorded error, so a retried run can still finalize as
							// success (finalize maps a lingering errorMessage to exit 1).
							currentResult.errorMessage = undefined;
						}
					}
					emitProgress();
				}

				if (event.type === "agent_end") {
					if (event.willRetry) {
						// willRetry === true: pi is about to auto-retry inside this
						// same process — nothing is final yet. The retry's own delay
						// may exceed the activity window, so the inactivity net is
						// suspended (not re-armed) until genuine stdout/stderr
						// activity resumes; a provisional activity_timeout recorded
						// while the failed turn awaited this decision is revoked.
						suspendActivityTimerForRetry();
					} else {
						resetActivityTimer();
						// willRetry === false is NOT a failure signal by itself (it
						// also fires on normal success), so only an already-recorded
						// error state finalizes as failure here; a clean agent_end is
						// left for the natural process exit.
						if (currentResult.stopReason === "error" || currentResult.errorMessage) {
							try {
								proc.kill("SIGKILL");
							} catch {
								/* ignore ESRCH */
							}
							emitProgress();
							finalize(1);
							return;
						}
					}
				}

				if (event.type === "auto_retry_start") {
					// Retry cycle starting; the process stays alive — wait for the
					// retried turn. The retry delay (delayMs) can exceed the
					// activity window, so the inactivity net is suspended (not
					// re-armed); genuine activity re-arms it via the stdout/stderr
					// data handlers.
					suspendActivityTimerForRetry();
				}

				if (event.type === "auto_retry_end") {
					if (event.success === false) {
						resetActivityTimer();
						// Retries exhausted: finalError is the authoritative cause.
						if (event.finalError) currentResult.errorMessage = String(event.finalError);
						try {
							proc.kill("SIGKILL");
						} catch {
							/* ignore ESRCH */
						}
						emitProgress();
						finalize(1);
						return;
					}
					// success === true: the run continues; the recovered turn's
					// message_end clears the recorded error. Suspend the inactivity
					// net until that activity arrives (same reasoning as
					// auto_retry_start).
					suspendActivityTimerForRetry();
				}
			};
			const processLine = (line: string) => {
				if (resolved) return;
				processLineRaw(line);
			};

			const resetActivityTimer = () => {
				// Don't (re)arm after resolution, once abort started teardown, or after
				// the process exited: in those states an activity timeout is meaningless.
				if (resolved || wasAborted || exitCodeValue !== null) return;
				lastActivityAt = Date.now();
				if (activityTimer) clearTimeout(activityTimer);
				const activityMs = parseEnvInt(
					process.env.PI_SUBAGENT_ACTIVITY_TIMEOUT_MS,
					DEFAULT_ACTIVITY_TIMEOUT_MS,
				);
				if (activityMs > 0) {
					activityTimer = setTimeout(() => {
						// A failed turn still awaiting pi's retry decision
						// (stopReason === "error" / errorMessage recorded, no
						// agent_end or auto_retry_end yet) makes the timeout
						// PROVISIONAL: the stopReason is recorded and SIGTERM starts
						// reclaiming a genuinely hung process, but finalization is
						// deferred to its exit (same as the cancel path) so a
						// retry-lifecycle event observed before it can revoke the
						// provisional stopReason (see suspendActivityTimerForRetry).
						currentResult.stopReason = "activity_timeout";
						const elapsed = Date.now() - lastActivityAt;
						const phase = currentResult.phase;
						const turns = currentResult.usage.turns;
						currentResult.stderr += `[async-subagent-isolation] activity timeout exceeded after ${Math.round(elapsed / 1000)}s idle (phase: ${phase}, turns: ${turns}), killing...\n`;
						// First timeout wins: clear the hard timer so it cannot fire
						// during the SIGTERM grace and override the stopReason.
						if (hardTimer) {
							clearTimeout(hardTimer);
							hardTimer = undefined;
						}
						killWithSigtermEscalation();
					}, activityMs);
				}
			};

			/**
			 * Retry-lifecycle events (agent_end{willRetry:true},
			 * auto_retry_start, auto_retry_end{success:true}) prove the process
			 * is alive but are followed by pi's own retry delay, which may exceed
			 * the activity window. Suspend the inactivity net until genuine
			 * stdout/stderr activity re-arms it (the data handlers call
			 * resetActivityTimer), and revoke a provisional activity_timeout
			 * stopReason recorded while the failed turn awaited pi's retry
			 * decision.
			 */
			const suspendActivityTimerForRetry = () => {
				// Same guard as resetActivityTimer: after resolution, once abort
				// started teardown, or after the process exited, touching the
				// timer/stopReason is meaningless (abort 后不得再动计时器).
				if (resolved || wasAborted || exitCodeValue !== null) return;
				if (activityTimer) {
					clearTimeout(activityTimer);
					activityTimer = undefined;
				}
				if (currentResult.stopReason === "activity_timeout") currentResult.stopReason = undefined;
			};

			const setupHardTimer = () => {
				// Don't arm after resolution, once abort started teardown, or after
				// the process exited (same guard as resetActivityTimer): a hard
				// timeout is meaningless in those states.
				if (resolved || wasAborted || exitCodeValue !== null) return;
				const hardMs = parseEnvInt(
					process.env.PI_SUBAGENT_HARD_TIMEOUT_MS,
					DEFAULT_HARD_TIMEOUT_MS,
				);
				if (hardMs > 0) {
					hardTimer = setTimeout(() => {
						currentResult.stopReason = "hard_timeout";
						const turns = currentResult.usage.turns;
						const phase = currentResult.phase;
						currentResult.stderr += `[async-subagent-isolation] hard timeout exceeded (phase: ${phase}, turns: ${turns}), killing...\n`;
						// First timeout wins: clear the activity timer so it cannot
						// override the hard stopReason during the SIGTERM grace.
						if (activityTimer) {
							clearTimeout(activityTimer);
							activityTimer = undefined;
						}
						killWithSigtermEscalation();
					}, hardMs);
				}
			};

			proc.stdout.on("data", (data) => {
				resetActivityTimer();
				buffer += data.toString();
				const lines = buffer.split("\n");
				buffer = lines.pop() || "";
				for (const line of lines) processLine(line);
			});

			proc.stdout.on("end", () => {
				stdoutEnded = true;
				maybeFinalizeAfterExit();
			});

			proc.stderr.on("data", (data) => {
				currentResult.stderr += data.toString();
				resetActivityTimer();
			});

			proc.on("exit", (code, signal) => {
				exitCodeValue = signal ? 1 : (code ?? 0);
				// The process is gone: disarm the timeout timers so they can't fire
				// during the post-exit grace window and mislabel a normal exit.
				if (activityTimer) {
					clearTimeout(activityTimer);
					activityTimer = undefined;
				}
				if (hardTimer) {
					clearTimeout(hardTimer);
					hardTimer = undefined;
				}
				maybeFinalizeAfterExit();
				if (!resolved) {
					postExitTimer = setTimeout(() => finalize(exitCodeValue ?? 0), POST_EXIT_GRACE_MS);
				}
			});

			proc.on("close", (code, signal) => {
				finalize(signal ? 1 : (code ?? 0));
			});

			proc.on("error", (err) => {
				// A raw spawn ENOENT blames the executable path even when the real
				// cause is a missing cwd — attach the structured context so the
				// message can no longer be misread as "node is broken".
				const cwdExists = isDirectory(effectiveCwd);
				currentResult.stderr += `[async-subagent-isolation] process error: ${err?.message ?? String(err)} (command: ${invocation.command}, cwd: ${effectiveCwd}, cwdExists: ${cwdExists})\n`;
				finalize(1);
			});

			if (signal) {
				killProc = () => {
					wasAborted = true;
					// Abort takes over process teardown: disarm the timeout timers so
					// they can't fire during the SIGTERM grace period and mislabel the
					// abort as a timeout (or SIGKILL prematurely).
					if (activityTimer) {
						clearTimeout(activityTimer);
						activityTimer = undefined;
					}
					if (hardTimer) {
						clearTimeout(hardTimer);
						hardTimer = undefined;
					}
					killWithSigtermEscalation();
				};
				if (signal.aborted) killProc();
				else signal.addEventListener("abort", killProc, { once: true });
			}

			setupHardTimer();
			resetActivityTimer();
		});

		currentResult.exitCode = exitCode;
		if (wasAborted) throw new Error("Subagent was aborted");
		return currentResult;
	} finally {
		if (tmpPromptPath)
			try {
				fs.unlinkSync(tmpPromptPath);
			} catch {
				/* ignore */
			}
		if (tmpPromptDir)
			try {
				fs.rmdirSync(tmpPromptDir);
			} catch {
				/* ignore */
			}
	}
}

// ===== Async dispatch mode (TUI) =====

/**
 * Maximum subagent delegation depth. Recursive delegation is blocked entirely:
 * a subagent (depth >= 1) can never spawn another subagent.
 */
const MAX_SUBAGENT_DEPTH = 1;

/** Envelope status words for a finished async subagent task. */
export const STATUS_WORDS = {
	success: "succeeded",
	failure: "failed",
	timeout: "timed out",
	cancelled: "cancelled",
} as const;

export type SubagentTaskStatus = keyof typeof STATUS_WORDS;

/** A background subagent task, keyed in the registry by taskId (= sessionId). */
export interface AsyncSubagentTask {
	taskId: string;
	agentName: string;
	task: string;
	startedAt: number;
	/**
	 * Per-task abort controller. The turn-level signal ends with the
	 * dispatching turn and would wrongly kill the background process, so async
	 * tasks always get their own controller; cancellation reuses the existing
	 * SIGTERM -> 5s -> SIGKILL abort cascade in runSingleAgent.
	 */
	abortController: AbortController;
	/** "running" while in flight; "cancelled" / "killed_on_shutdown" once teardown started. */
	status: "running" | "cancelled" | "killed_on_shutdown";
	/**
	 * Who cancelled the task: "user" via /subagent-cancel, "agent" via the
	 * subagent tool's action="cancel". Set by cancelTask so the result envelope can name
	 * the cancel's origin; undefined for non-cancelled endings.
	 */
	cancelledBy?: "user" | "agent";
	/**
	 * Why the task was cancelled, supplied by the confirming cancel call
	 * (action="cancel" + confirm:true requires a non-empty reason). Recorded
	 * so the cancellation stays auditable: the [subagent-result] envelope body
	 * quotes it (single-lined and capped at 200 chars). Undefined for user
	 * cancels and non-cancelled endings.
	 */
	cancelReason?: string;
	/**
	 * Child process handle, set once runSingleAgent has spawned. Lets the
	 * session_shutdown handler reach the live process directly: it sends
	 * SIGTERM and arms the detached escalation helper (which sends SIGKILL
	 * after the grace period), because on "quit" the main process exits before
	 * the 5s SIGKILL-escalation timer inside runSingleAgent can fire and an
	 * in-process backstop would die with it.
	 */
	proc?: ChildProcess;
	/**
	 * Live reference to the run's in-memory SingleResult (messages +
	 * thinkingBuffer), set via runSingleAgent's onLiveResult as soon as the run
	 * creates it. Only present while the task is running; cleared by
	 * completeAsyncTask. /subagent-watch reads it in place — the disk session
	 * JSONL never holds streaming deltas, so a live view must consume this.
	 */
	liveResult?: SingleResult;
}

/**
 * Registry of in-flight async subagent tasks (module-level, keyed by taskId).
 * Entries are removed once the task's completion notification has been sent.
 */
export const taskRegistry = new Map<string, AsyncSubagentTask>();

/**
 * The status bridge owned by the current factory invocation (rebuilt on every
 * /reload). Module-level so completeAsyncTask — a free function shared by both
 * the resolve and reject branches of a dispatch — can reach it without a
 * signature change.
 */
let activeRexStatusReporter: RexStatusReporter | undefined;

/**
 * Cancel a running async subagent task: mark it cancelled, record who
 * cancelled it (for the envelope), and fire its abort controller — reusing
 * the SIGTERM -> 5s -> SIGKILL cascade in runSingleAgent. Shared by the
 * /subagent-cancel command and the subagent tool's action="cancel". Returns false when
 * no running task with that id exists.
 */
function cancelTask(taskId: string, cancelledBy: "user" | "agent", reason?: string): boolean {
	const task = taskRegistry.get(taskId);
	if (!task || task.status !== "running") return false;
	task.status = "cancelled";
	task.cancelledBy = cancelledBy;
	if (reason) task.cancelReason = reason;
	task.abortController.abort();
	return true;
}

/** Truncate a task description for the envelope's 任务 line (default: 200 chars). */
export function truncateTaskDescription(task: string, maxLen = 200): string {
	const oneLine = task.replace(/\s+/g, " ").trim();
	return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen)}...` : oneLine;
}

/**
 * Format the in-flight task list (status === "running") for the result
 * envelope's 在途 block. The list is a build-time snapshot; since the
 * notification may be delivered after the main agent has dispatched new
 * tasks, the wording is anchored to this envelope's task-end event (an
 * event the main agent can order against its own dispatch records) instead
 * of an absolute "right now" claim. Deliberately carries no elapsed time
 * or clock time: the list answers "what was still running when this task
 * ended", not "how long has it run" or "what time is it".
 */
export function formatActiveTasks(): string {
	const running = [...taskRegistry.values()].filter((t) => t.status === "running");
	if (running.length === 0) return "No other tasks were in flight when this task ended.";
	const lines = running.map((t) => `- ${t.taskId} (${t.agentName}): ${truncateTaskDescription(t.task)}`);
	return `Other tasks in flight when this task ended: ${running.length}\n${lines.join("\n")}`;
}

/**
 * Remaining in-flight list for the action="cancel" confirmation receipt.
 * NOT shared with the envelope block (formatActiveTasks): at this point no
 * task has ended — the cancel was merely requested and the cancelled task's
 * result arrives later — so a "本任务结束" anchor would be wrong here. The
 * receipt is returned synchronously in the same turn, so anchoring the
 * snapshot to the cancel request itself is accurate.
 */
function formatRemainingTasksAfterCancelRequest(): string {
	const running = [...taskRegistry.values()].filter((t) => t.status === "running");
	if (running.length === 0) return "No other tasks are in flight after this cancel request.";
	const lines = running.map((t) => `- ${t.taskId} (${t.agentName}): ${truncateTaskDescription(t.task)}`);
	return `Other tasks still in flight after this cancel request: ${running.length}\n${lines.join("\n")}`;
}

/** A finished async task, recorded when completeAsyncTask removes it from the registry. */
interface CompletedTaskRecord {
	taskId: string;
	agentName: string;
	/** Dispatch description kept so action="peek" can list finished tasks too. */
	task: string;
	startedAt: number;
	status: SubagentTaskStatus;
	finishedAt: number;
}

/**
 * Recently finished async tasks in completion order (latest last), backing the
 * no-argument /subagent-result picker. Bounded so a long session cannot grow
 * it without limit; entries whose session file is gone are filtered at read
 * time by listViewableFinishedTasks.
 */
export const completedTasks: CompletedTaskRecord[] = [];
const COMPLETED_TASKS_KEEP = 50;

/** Record a finished task (called once per task from completeAsyncTask). */
function recordCompletedTask(task: AsyncSubagentTask, status: SubagentTaskStatus): void {
	// A reused sessionId finishes repeatedly: drop its older record first so
	// the latest finish wins and one task cannot occupy multiple slots.
	for (let i = completedTasks.length - 1; i >= 0; i--) {
		if (completedTasks[i].taskId === task.taskId) completedTasks.splice(i, 1);
	}
	completedTasks.push({
		taskId: task.taskId,
		agentName: task.agentName,
		task: task.task,
		startedAt: task.startedAt,
		status,
		finishedAt: Date.now(),
	});
	if (completedTasks.length > COMPLETED_TASKS_KEEP) {
		completedTasks.splice(0, completedTasks.length - COMPLETED_TASKS_KEEP);
	}
}

/** Read-only snapshot of recently finished tasks for the web tree (taskId -> {status, finishedAt}). */
export function getCompletedTasksSnapshot(): ReadonlyMap<string, { status?: string; finishedAt: number }> {
	const snapshot = new Map<string, { status?: string; finishedAt: number }>();
	for (const record of completedTasks) snapshot.set(record.taskId, { status: record.status, finishedAt: record.finishedAt });
	return snapshot;
}

/**
 * Latest-first finished tasks whose session transcript still exists on disk
 * (a task without a session file has nothing to show in the result viewer).
 * completedTasks holds at most one record per taskId (recordCompletedTask
 * dedupes), so no further deduplication is needed here.
 */
function listViewableFinishedTasks(limit: number): CompletedTaskRecord[] {
	const result: CompletedTaskRecord[] = [];
	for (let i = completedTasks.length - 1; i >= 0 && result.length < limit; i--) {
		const record = completedTasks[i];
		if (!findSessionFile(record.taskId)) continue;
		result.push(record);
	}
	return result;
}

// ===== action="peek": one-shot mid-flight snapshot =====

// Disk fallback reads only the head (session header + first user message) and the
// tail (latest records): a long-running subagent's JSONL can be tens of MB and
// peek must stay a cheap, synchronous, one-shot observation.
const PEEK_HEAD_BYTES = 64 * 1024;
const PEEK_TAIL_BYTES = 2 * 1024 * 1024;
const PEEK_TASK_SUMMARY_MAX = 120;
const PEEK_CALL_VALUE_MAX = 40;
const PEEK_NARRATION_MAX = 60;
const PEEK_TAIL_MESSAGE_COUNT = 2;
const PEEK_TAIL_EXCERPT_MAX = 150;
const PEEK_MAX_TOUCHED_SHOWN = 5;
const PEEK_IDLE_WARN_MS = 300_000;
const PEEK_SILENT_END_WARN_MS = 600_000;
const PEEK_MAX_SAME_FILE_RUN = 3;
const PEEK_READ_ONLY_ROUNDS = 20;
const PEEK_READ_ONLY_WINDOW = 5;
const PEEK_TOUCHED_FILE_LIMIT = 8;
const PEEK_WRITE_TOOL_NAMES = new Set(["write", "edit", "str_replace", "create"]);

/**
 * Relative-only duration for peek. Deliberately never renders a clock face:
 * peek output must not imply an absolute time the task happened at.
 */
function formatRelativeDuration(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1000));
	if (totalSec < 60) return `${totalSec} 秒`;
	const days = Math.floor(totalSec / 86_400);
	const hours = Math.floor((totalSec % 86_400) / 3_600);
	const minutes = Math.floor((totalSec % 3_600) / 60);
	const seconds = totalSec % 60;
	if (days > 0) return `${days} 天 ${hours} 小时`;
	if (hours > 0) return `${hours} 小时 ${minutes} 分`;
	return seconds === 0 ? `${minutes} 分` : `${minutes} 分 ${seconds} 秒`;
}

/** Short taskId prefix used as the row identity (full id stays in details). */
function shortTaskId(taskId: string): string {
	return `#${taskId.slice(0, 8)}`;
}

interface PeekToolCall {
	id?: string;
	name: string;
	args: Record<string, any>;
}

interface PeekAnalysis {
	rounds: number;
	recentText: string;
	touchedText: string;
	statusText: string;
	/** The last assistant turn's own words: a deterministic excerpt, never a summary. */
	selfNarration: string;
	failedCount: number;
	warnings: string[];
}

// Argument keys peek reads, in priority order. Each one is a value the tool call
// itself carried; peek never interprets them, so a new tool needs no code here.
const PEEK_CALL_ARG_KEYS = ["path", "file_path", "filePath", "command", "pattern", "agent", "task", "sessionId", "code"];

/**
 * Peek-only tool-call summary: `name(value)`. Deliberately separate from
 * summarizeToolCall, which the TUI progress widget shares — that formatter is
 * space-separated, width-budgeted and ANSI-aware, so widening it would change
 * the widget's rendering too.
 */
function summarizePeekCall(name: string, args: Record<string, any>): string {
	let value = "";
	for (const key of PEEK_CALL_ARG_KEYS) {
		const raw = args[key];
		if (typeof raw !== "string") continue;
		// `code` is multi-line; its first line is what says what is being done.
		const firstLine = key === "code" ? raw.split("\n")[0] : raw;
		const oneLine = firstLine.replace(/\u001b\[[0-9;]*m/g, "").replace(/\s+/g, " ").trim();
		if (oneLine) {
			value = oneLine;
			break;
		}
	}
	if (!value) return name;
	return `${name}(${value.length > PEEK_CALL_VALUE_MAX ? `${value.slice(0, PEEK_CALL_VALUE_MAX)}…` : value})`;
}

/**
 * Strip leading markdown block markers from the one-line narration: `## `,
 * `**` (only when it opens a bold run), `- ` / `* ` / `+ `, and `> `. Only
 * the line head is touched — the sentence's own words are the point of the
 * field, the formatting in front of them is noise.
 *
 * `**` rule demands evidence that it is markdown: either whitespace right
 * after it (`** lead-in`) or a matching closing `**` whose next character ends
 * the bold run — whitespace, end of line, or punctuation such as the colon in
 * `**结论**：…`. A body that merely starts with a glob (a `**` path pattern)
 * carries neither — its next character is `/` and there is no closing `**` —
 * so it is kept verbatim; stripping it would eat the first path of the
 * sentence. Restricting the terminator to "not a word character and not `/`"
 * is what separates `：` (formatting) from `/*.ts` (content).
 *
 * When the `**` we strip is the opener of a bold run, its closing `**` is
 * removed too: leaving it behind renders `结论**：x`, a marker that opens
 * nothing. The pairing comes from the same match that justified stripping the
 * opener, so exactly that one `**` is deleted — counting `**` across the whole
 * string instead would eat a body glob after a heading (`## **` 后接 `/…`），or a
 * literal `**` (`- 用 ** 表示通配符`), and would leave the leftover whenever a
 * later `**` happens to exist (`## **A** 与 **B**`). Body markup is otherwise
 * untouched: this is a prefix strip, not a markdown cleanup.
 */
function stripNarrationPrefix(text: string): string {
	let out = text;
	// Loop because a heading is often followed by a bold lead-in (`## **x**`).
	for (;;) {
		const plain = out.match(/^(?:#{1,6}\s+|[-*+]\s+|>\s+)/);
		if (plain) {
			out = out.slice(plain[0].length).trimStart();
			continue;
		}
		// Same evidence rule as before, split so the two shapes can be handled
		// differently below. Nothing matches → the head is body text, stop.
		if (!/^\*\*(?:\s+|(?=[^*\n]+\*\*(?:$|[^\w/])))/.test(out)) return out;
		const bold = out.slice(2).match(/^[^*\n]+?\*\*(?=$|[^\w/])/);
		if (!bold) {
			// `** lead-in`: an opener with no pair of its own, so only it goes.
			out = out.slice(2).trimStart();
			continue;
		}
		// Drop the opener and the closing `**` this match found, keeping the
		// bold content and everything after it as-is.
		out = (bold[0].slice(0, -2) + out.slice(2 + bold[0].length)).trimStart();
	}
}

/** First sentence of a thinking block, capped at PEEK_NARRATION_MAX characters. */
function firstThinkingSentence(thinking: string): string {
	const oneLine = thinking.replace(/\s+/g, " ").trim();
	const delimiter = oneLine.search(/[。！？.]/);
	const sentence = delimiter >= 0 ? oneLine.slice(0, delimiter).trim() : oneLine;
	// Strip before truncating (the spec's order): a marker left in front of the
	// 60-char cut would waste budget and leave visible `##` noise.
	const stripped = stripNarrationPrefix(sentence);
	return stripped.length > PEEK_NARRATION_MAX ? stripped.slice(0, PEEK_NARRATION_MAX) : stripped;
}

/**
 * First path-like argument of a tool call; `command` is deliberately excluded.
 * Collapsed to one line: peek guarantees a bounded line count, and a path that
 * carried a newline would otherwise split the 已碰 row.
 */
function getToolCallPath(args: Record<string, any>): string {
	for (const key of ["path", "file_path", "filePath"]) {
		const value = args[key];
		if (typeof value === "string") {
			const oneLine = value.replace(/\s+/g, " ").trim();
			if (oneLine) return oneLine;
		}
	}
	return "";
}

/**
 * Derive the deterministic facts peek shows. Split out of the formatter so the
 * registry and disk paths share one parser and can never drift apart.
 */
function analyzePeekMessages(messages: Message[], idleMs: number, knownLive: boolean): PeekAnalysis {
	const toolCalls: PeekToolCall[] = [];
	// id -> isError: liveness needs the ids, the failure count needs the flag.
	const resultIds = new Map<string, boolean>();
	let lastAssistant: Extract<Message, { role: "assistant" }> | undefined;
	let rounds = 0;
	for (const message of messages) {
		if (message.role === "assistant") {
			rounds++;
			lastAssistant = message;
			for (const part of message.content) {
				if (part.type === "toolCall") {
					toolCalls.push({ id: part.id, name: part.name, args: part.arguments ?? {} });
				}
			}
		} else if (message.role === "toolResult") {
			resultIds.set(message.toolCallId, message.isError === true);
		}
	}

	let failedCount = 0;
	for (const isError of resultIds.values()) if (isError) failedCount++;

	// Self-narration is the last assistant turn's own text, verbatim apart from
	// whitespace collapsing. With no text at all we fall back to the first
	// sentence of its last thinking block: still the agent's own words, never a
	// generated summary.
	let selfNarration = "";
	if (lastAssistant) {
		const textParts: string[] = [];
		let lastThinking = "";
		for (const part of lastAssistant.content) {
			if (part.type === "text" && part.text.trim()) textParts.push(part.text.replace(/\s+/g, " ").trim());
			else if (part.type === "thinking" && part.thinking.trim()) lastThinking = part.thinking;
		}
		selfNarration = textParts.length > 0 ? textParts.join(" ") : firstThinkingSentence(lastThinking);
		// Agents routinely open a closing report with `## `: the marker is
		// formatting noise on a one-line field, so strip leading block markers.
		selfNarration = stripNarrationPrefix(selfNarration);
	}

	// A trailing toolCall without its paired toolResult is the only in-memory
	// evidence that the subagent is currently inside a tool; everything else is
	// reported as idle, never as a guess.
	const lastToolCall = toolCalls[toolCalls.length - 1];
	const runningTool = lastToolCall && (!lastToolCall.id || !resultIds.has(lastToolCall.id)) ? lastToolCall.name : "";
	const statusText = runningTool ? `正在执行 ${runningTool}` : "空闲";

	const pathCounts = new Map<string, number>();
	let maxSameFileRun = 0;
	let runKey = "";
	let runLength = 0;
	for (const call of toolCalls) {
		const filePath = getToolCallPath(call.args);
		if (!filePath) {
			runKey = "";
			runLength = 0;
			continue;
		}
		// 已碰 counts every path-taking call (reads included); the "repeat" run
		// below counts writes only — three reads of one file are not three edits.
		pathCounts.set(filePath, (pathCounts.get(filePath) ?? 0) + 1);
		if (!PEEK_WRITE_TOOL_NAMES.has(call.name)) {
			runKey = "";
			runLength = 0;
			continue;
		}
		const key = `${call.name}\u0000${filePath}`;
		if (key === runKey) runLength++;
		else {
			runKey = key;
			runLength = 1;
		}
		if (runLength > maxSameFileRun) maxSameFileRun = runLength;
	}

	const touchedParts = [...pathCounts.entries()]
		.slice(0, PEEK_MAX_TOUCHED_SHOWN)
		.map(([filePath, count]) => `${filePath} ×${count}`);
	if (pathCounts.size > PEEK_MAX_TOUCHED_SHOWN) {
		touchedParts.push(`另有 ${pathCounts.size - PEEK_MAX_TOUCHED_SHOWN} 个`);
	}

	const recentText = toolCalls
		.slice(-MAX_RECENT_TOOLS)
		.map((call) => summarizePeekCall(call.name, call.args))
		.join(" → ");

	// bash is deliberately treated as neither read nor write: it can hide
	// `> file`, `sed -i` or `git commit`, so one bash in the window drops the
	// warning. Under-reporting beats claiming "only reading" about a shell run.
	const lastWindow = toolCalls.slice(-PEEK_READ_ONLY_WINDOW);
	const readOnlyStreak =
		rounds >= PEEK_READ_ONLY_ROUNDS &&
		lastWindow.length > 0 &&
		lastWindow.every((call) => !PEEK_WRITE_TOOL_NAMES.has(call.name) && call.name !== "bash");

	const lastMessage = messages[messages.length - 1];
	const warnings: string[] = [];
	if (maxSameFileRun >= PEEK_MAX_SAME_FILE_RUN) warnings.push(`同一文件连续改 ${maxSameFileRun} 次`);
	if (readOnlyStreak) warnings.push("只读不写");
	if (pathCounts.size > PEEK_TOUCHED_FILE_LIMIT) warnings.push(`触及 ${pathCounts.size} 个文件`);
	// Only a task we know to be running can be idle or silent. Both warnings
	// presume "this task should be alive": a finished task's last activity is
	// its end time (every finished task would fire), and on the disk fallback we
	// have no memory state at all, so we cannot say whether it is stuck or just
	// gone. Behaviour warnings above stay valid everywhere.
	if (knownLive) {
		if (idleMs >= PEEK_IDLE_WARN_MS) warnings.push("空闲超过 5 分钟");
		if (lastMessage?.role === "toolResult" && idleMs >= PEEK_SILENT_END_WARN_MS) warnings.push("结尾无回音");
	}

	return { rounds, recentText, touchedText: touchedParts.join(" · "), statusText, selfNarration, failedCount, warnings };
}

interface PeekDetailInput {
	taskId: string;
	agentName?: string;
	task?: string;
	startedAt: number;
	lastActivityAt: number;
	/** Omitted for disk fallback: liveness is memory-only information. */
	statusWord?: string;
	/**
	 * True when statusWord is a terminal word from a finished-task record rather
	 * than the live "running" word of a registry entry. A finished task's 状态
	 * line must show that terminal word: falling back to the messages-derived
	 * 空闲 there would contradict the header's `succeeded` and read as "still
	 * idle" about a task that already ended.
	 */
	finished?: boolean;
	/**
	 * True only when we have memory evidence the task is still running. Liveness
	 * warnings (idle / silent ending) presume the task should be alive, so they
	 * fire only here: a finished record says it ended, and the disk fallback
	 * knows nothing.
	 */
	knownLive?: boolean;
	messages: Message[];
	now: number;
	/** "tail" appends the last two messages' raw excerpts after the brief block. */
	detail?: "brief" | "tail";
}

/** One assistant/toolResult message flattened to a single line of its text blocks. */
function peekMessageText(message: Message): string {
	if (typeof message.content === "string") return message.content.replace(/\s+/g, " ").trim();
	const parts: string[] = [];
	for (const part of message.content) {
		if (part.type === "text" && part.text.trim()) parts.push(part.text);
	}
	return parts.join(" ").replace(/\s+/g, " ").trim();
}

/**
 * Raw tail for detail="tail": the brief block is deterministic but lossy, so
 * this hands back the last two messages verbatim (whitespace-collapsed and
 * capped) when the summary is not enough to judge a task.
 */
function buildPeekTailExcerpt(messages: Message[]): string {
	const tail = messages.slice(-PEEK_TAIL_MESSAGE_COUNT);
	if (tail.length === 0) return "";
	const lines = ["— 原文 —"];
	for (const message of tail) {
		const text = peekMessageText(message);
		const excerpt = text.length > PEEK_TAIL_EXCERPT_MAX ? `${text.slice(0, PEEK_TAIL_EXCERPT_MAX)}…` : text;
		lines.push(`[${message.role}] ${excerpt}`);
	}
	return lines.join("\n");
}

/** Single-task peek block: at most eight lines, relative durations only. */
function buildPeekTaskDetail(input: PeekDetailInput): string {
	const elapsedMs = input.now - input.startedAt;
	const idleMs = input.now - input.lastActivityAt;
	const analysis = analyzePeekMessages(input.messages, idleMs, input.knownLive === true);
	const identity = input.agentName ? `${shortTaskId(input.taskId)} ${input.agentName}` : shortTaskId(input.taskId);
	// A finished task has no idle time left to report: its last activity is the
	// moment it ended, so the column reads as a completion time. The disk path
	// knows neither, so it keeps the live wording rather than guessing.
	const timePart = input.finished
		? `结束 ${formatRelativeDuration(idleMs)} 前`
		: `空闲 ${formatRelativeDuration(idleMs)}`;
	const headerParts = [
		`已跑 ${formatRelativeDuration(elapsedMs)}`,
		timePart,
		`${analysis.rounds} 轮`,
	];
	if (input.statusWord) headerParts.push(input.statusWord);
	const lines = [`${identity} · ${headerParts.join(" · ")}`];
	if (input.task) lines.push(`派单：${truncateTaskDescription(input.task, PEEK_TASK_SUMMARY_MAX)}`);
	if (analysis.selfNarration) lines.push(`自述：${truncateTaskDescription(analysis.selfNarration, PEEK_NARRATION_MAX)}`);
	if (analysis.recentText) lines.push(`最近：${analysis.recentText}`);
	if (analysis.touchedText) lines.push(`已碰：${analysis.touchedText}`);
	if (analysis.failedCount > 0) lines.push(`失败：${analysis.failedCount} 次`);
	// The disk path has no memory state: saying "空闲" there would read as
	// "nothing is happening right now" when in fact we simply cannot know.
	// A finished record knows the outcome, so it reports its terminal word.
	const statusLine = !input.statusWord
		? "未知（无内存数据）"
		: input.finished
			? input.statusWord
			: analysis.statusText;
	lines.push(`状态：${statusLine}`);
	if (analysis.warnings.length > 0) lines.push(`警示：${analysis.warnings.join("；")}`);
	if (input.detail === "tail") {
		const tail = buildPeekTailExcerpt(input.messages);
		if (tail) lines.push(tail);
	}
	return lines.join("\n");
}

interface PeekListEntry {
	taskId: string;
	agentName: string;
	task: string;
	startedAt: number;
	lastActivityAt: number;
	statusWord: string;
	/** Mirrors PeekDetailInput.finished: the time column means end time, not idle. */
	finished: boolean;
}

/** Argument-less peek: one line per task, ascending by startedAt. */
function buildPeekTaskList(now: number): string {
	const entries: PeekListEntry[] = [];
	for (const task of taskRegistry.values()) {
		if (task.status !== "running") continue;
		entries.push({
			taskId: task.taskId,
			agentName: task.agentName,
			task: task.task,
			startedAt: task.startedAt,
			lastActivityAt: progressManager.getLastActivityAt(task.taskId) ?? task.liveResult?.lastPhaseChange ?? task.startedAt,
			statusWord: "running",
			finished: false,
		});
	}
	for (const record of completedTasks) {
		entries.push({
			taskId: record.taskId,
			agentName: record.agentName,
			task: record.task,
			startedAt: record.startedAt,
			lastActivityAt: record.finishedAt,
			statusWord: STATUS_WORDS[record.status],
			finished: true,
		});
	}
	if (entries.length === 0) return "没有正在运行或本进程内已结束的子 agent 任务。";
	entries.sort((a, b) => a.startedAt - b.startedAt);
	return entries
		.map((entry) => {
			const timePart = entry.finished
				? `结束 ${formatRelativeDuration(now - entry.lastActivityAt)} 前`
				: `空闲 ${formatRelativeDuration(now - entry.lastActivityAt)}`;
			return `${shortTaskId(entry.taskId)} ${entry.agentName} · ${formatRelativeDuration(now - entry.startedAt)} · ${timePart} · ${entry.statusWord} · ${truncateTaskDescription(entry.task, PEEK_TASK_SUMMARY_MAX)}`;
		})
		.join("\n");
}

interface DiskPeekSnapshot {
	startedAt: number;
	lastActivityAt: number;
	task?: string;
	messages: Message[];
}

/** Parse JSONL records, skipping malformed or partially written lines. */
function parseJsonlRecords(text: string, dropFirstPartialLine: boolean): any[] {
	const lines = text.split("\n");
	if (dropFirstPartialLine) lines.shift();
	const records: any[] = [];
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			records.push(JSON.parse(trimmed));
		} catch {
			/* tolerate a truncated line at a read boundary */
		}
	}
	return records;
}

function readFileSegment(fd: number, start: number, length: number): string {
	const buffer = Buffer.alloc(length);
	const bytesRead = fs.readSync(fd, buffer, 0, length, start);
	return buffer.subarray(0, bytesRead).toString("utf-8");
}

/**
 * Read a task's session file without loading more than its head and tail.
 * Registry entries vanish on process restart / `/reload`, so peek falls back
 * here for tasks that are only known on disk.
 */
function readDiskPeekSnapshot(filePath: string): DiskPeekSnapshot | null {
	let fd: number;
	try {
		fd = fs.openSync(filePath, "r");
	} catch {
		return null;
	}
	try {
		const size = fs.fstatSync(fd).size;
		const headLength = Math.min(size, PEEK_HEAD_BYTES);
		const tailStart = Math.max(0, size - PEEK_TAIL_BYTES);
		// Small files fit entirely in the two windows: read once and share the
		// parsed records, so head/tail never double-count or diverge.
		const whole = tailStart <= headLength;
		const headText = readFileSegment(fd, 0, whole ? size : headLength);
		const headRecords = parseJsonlRecords(headText, false);
		const tailRecords = whole
			? headRecords
			: parseJsonlRecords(readFileSegment(fd, tailStart, size - tailStart), true);

		let startedAt: number | undefined;
		let task: string | undefined;
		for (const record of headRecords) {
			if (startedAt === undefined && record?.type === "session") {
				const timestamp = Date.parse(record.timestamp);
				if (Number.isFinite(timestamp)) startedAt = timestamp;
			}
			if (task === undefined && record?.type === "message" && record.message?.role === "user") {
				for (const part of record.message.content ?? []) {
					if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) {
						task = part.text.replace(/^\s*Task:\s*/i, "").trim();
						break;
					}
				}
			}
			if (startedAt !== undefined && task !== undefined) break;
		}

		const messages: Message[] = [];
		let lastActivityAt: number | undefined;
		for (const record of tailRecords) {
			if (record?.type !== "message" || !record.message) continue;
			messages.push(record.message as Message);
			const timestamp = Date.parse(record.timestamp);
			if (Number.isFinite(timestamp)) lastActivityAt = timestamp;
		}

		const stat = fs.fstatSync(fd);
		return {
			startedAt: startedAt ?? stat.birthtimeMs ?? stat.mtimeMs,
			lastActivityAt: lastActivityAt ?? stat.mtimeMs,
			task,
			messages,
		};
	} catch {
		return null;
	} finally {
		fs.closeSync(fd);
	}
}

/** Build a picker item whose label carries the full taskId (a 36-char UUID). */
function taskPickerItem(taskId: string, description: string): SelectItem {
	return { value: taskId, label: taskId, description };
}

/**
 * Interactive task picker (TUI only): a SelectList in a Container with
 * DynamicBorder framing (tui.md Pattern 1). Resolves with the selected item's
 * value (taskId), or undefined on Esc / q. Neither pi's select() nor
 * SelectList handles "q", so the wrapper's handleInput intercepts it before
 * delegating to the list.
 */
async function pickTaskInteractively(
	ui: ExtensionContext["ui"],
	title: string,
	items: SelectItem[],
): Promise<string | undefined> {
	return ui.custom<string | undefined>((tui, theme, _kb, done) => {
		const container = new Container();
		container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
		container.addChild(new Text(theme.fg("accent", theme.bold(title)), 1, 0));
		const selectList = new SelectList(
			items,
			Math.min(items.length, 10),
			{
				selectedPrefix: (t) => theme.fg("accent", t),
				selectedText: (t) => theme.fg("accent", t),
				description: (t) => theme.fg("muted", t),
				scrollInfo: (t) => theme.fg("dim", t),
				noMatch: (t) => theme.fg("warning", t),
			},
			// The label is a 36-char UUID taskId; the default 32-char primary
			// column would truncate it, so widen the column to fit.
			{ minPrimaryColumnWidth: 40, maxPrimaryColumnWidth: 40 },
		);
		selectList.onSelect = (item) => done(item.value);
		selectList.onCancel = () => done(undefined);
		container.addChild(selectList);
		container.addChild(new Text(theme.fg("dim", "↑↓ navigate · Enter confirm · Esc/q quit"), 1, 0));
		container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
		return {
			render: (w) => container.render(w),
			invalidate: () => container.invalidate(),
			handleInput: (data) => {
				// Key.shift("q") covers Shift+q / Caps Lock "Q"; matchesKey
				// lowercases its keyId, so "Q" alone would be a no-op alias.
				if (matchesKey(data, "q") || matchesKey(data, Key.shift("q"))) {
					done(undefined);
					return;
				}
				selectList.handleInput(data);
				tui.requestRender();
			},
		};
	});
}

/** Derive the envelope status from a finished SingleResult. */
function getTaskStatus(result: SingleResult): SubagentTaskStatus {
	const stopReason = result.stopReason;
	if (stopReason === "aborted" || stopReason === "killed_on_shutdown") return "cancelled";
	if (stopReason === "activity_timeout" || stopReason === "hard_timeout") return "timeout";
	return isTaskFailure(result) ? "failure" : "success";
}

/**
 * The single "did this run fail" predicate (N2 three-layer success criteria,
 * inverted): (a) a clean exit with no recorded error, (b) a normal terminal
 * stopReason ("error"/abort/timeout are terminal failures; "length"/"deferred"
 * mean the answer was cut off or postponed), (c) non-empty text on the LAST
 * assistant message. Exit 0 alone never proves success.
 *
 * Shared by all three success/failure call sites — the async terminal status
 * (getTaskStatus), the sync execute() isError flag and the renderResult icon —
 * so they can never drift into disagreeing about the same run.
 */
function isTaskFailure(result: SingleResult): boolean {
	const stopReason = result.stopReason;
	if (result.exitCode !== 0) return true;
	if (
		stopReason === "error" ||
		stopReason === "aborted" ||
		stopReason === "killed_on_shutdown" ||
		stopReason === "activity_timeout" ||
		stopReason === "hard_timeout"
	)
		return true;
	if (result.errorMessage) return true;
	if (stopReason === "length" || stopReason === "deferred") return true;
	return !getLastAssistantText(result.messages);
}

/** Structured payload carried by the subagent-result message's details field. */
export interface SubagentResultDetails {
	taskId: string;
	agent: string;
	status: string;
	exitCode: number | null;
	stopReason?: string;
	/** Present only on cancelled tasks: who cancelled ("user" | "agent"). */
	cancelledBy?: "user" | "agent";
	/**
	 * Run duration in milliseconds (>= 0): the real run time
	 * (finishedAt - startedAt) when a result exists; measured from the
	 * dispatch time (task.startedAt) when result is null (cancel/internal
	 * error).
	 */
	durationMs: number;
	usage: UsageStats;
	sessionId: string;
	output: string;
	/**
	 * Truncated failure cause (ERROR_MESSAGE_MAX_CHARS), present only on failed
	 * tasks whose run recorded an errorMessage (message_end(error) or
	 * auto_retry_end{finalError}). Also inlined as the envelope's `- Error:`
	 * meta line.
	 */
	errorMessage?: string;
}

/**
 * Cap for details.output. The full output already lives in the envelope
 * content; the structured details field carries only a bounded copy so a
 * huge result is not stored twice at full length.
 */
const DETAILS_OUTPUT_MAX_CHARS = 16 * 1024;

/**
 * Cap for the failure cause surfaced through the result envelope (meta `- Error:`
 * line and details.errorMessage). Long provider payloads are truncated with a
 * visible marker; the prefix is preserved so the error stays identifiable.
 */
export const ERROR_MESSAGE_MAX_CHARS = 2000;

/** Truncate an over-long error message, keeping the identifying prefix. */
function truncateErrorMessage(message: string): string {
	if (message.length <= ERROR_MESSAGE_MAX_CHARS) return message;
	return `${message.slice(0, ERROR_MESSAGE_MAX_CHARS)}\n... (truncated)`;
}

/**
 * Cap for the stderr tail surfaced through the envelope's `- Stderr:` meta
 * line on otherwise clueless failures (no errorMessage, no output).
 */
const STDERR_TAIL_MAX_CHARS = 1000;

/**
 * Compact stderr tail for the envelope's `- Stderr:` meta line: trimmed and
 * capped to the last STDERR_TAIL_MAX_CHARS. The stderr text is presented
 * verbatim — no content rewriting of any kind (no prefix stripping, no
 * log-level normalization), so the main agent sees exactly what the
 * subprocess wrote.
 */
function summarizeStderrTail(stderr: string): string {
	const trimmed = stderr.trim();
	if (!trimmed) return "";
	return trimmed.length > STDERR_TAIL_MAX_CHARS ? trimmed.slice(-STDERR_TAIL_MAX_CHARS) : trimmed;
}

/**
 * Fixed trigger line inserted into every [subagent-result] envelope right
 * after the title line (before the in-flight block). Steer delivery injects
 * the notification mid-turn, breaking the main agent's plan continuity; this
 * verbatim meta-instruction (markdown quote line) reminds it that the notice
 * is not a new user instruction and to anchor its mainline task first.
 * Identical across all four terminal statuses (success/failure/timeout/
 * cancelled) — a fixed template, not status-dependent.
 */
const RESULT_TRIGGER_LINE =
	"> [subagent-result] This is a task-completion notification, not a new user instruction. Before acting on it, anchor the mainline task and progress you are currently working on; digest the notification against your dispatch records, and never let it overwrite or rewrite your mainline plan.";

/**
 * Filesystem-residue warning attached to every cancel surface (result
 * envelope, confirmed-cancel receipt, cancel challenge). Cancellation is a
 * mid-run kill (SIGTERM, a 5s grace window, then SIGKILL): writes already
 * flushed to disk are never rolled back, so the tree may hold a half-written
 * edit, an already-applied change, or just the first step of a multi-step
 * change. Without this, the main agent reads `cancelled` as "the workspace was
 * never touched" and happily builds on a half-finished state. One constant
 * keeps the three surfaces from drifting apart in wording.
 */
export const CANCELLED_TASK_EFFECTS_WARNING =
	"⚠️ A cancelled subagent is killed mid-run, so its work stops wherever it was: anything it had already written stays on disk — possibly a half-written edit, a change already applied, or only one step of a multi-step change. Verify the files it touched before relying on the workspace (e.g. `git status` / `git diff`); a cancelled task is not the same as an untouched tree.";

/**
 * Empty-body fallback for an aborted task, keyed on the abort's origin so the
 * main agent can tell a deliberate user cancel, an agent-initiated cancel and
 * a session shutdown apart (and does not auto-retry a user cancel).
 */
function abortedFallbackBody(stopReason?: string, cancelledBy?: "user" | "agent", cancelReason?: string): string {
	if (stopReason === "killed_on_shutdown")
		return "The task was terminated because the session shut down (session_shutdown).";
	if (cancelledBy === "agent") {
		const base = "This task was cancelled by the main agent via the subagent tool (action=\"cancel\").";
		// Single-line and cap the reason: it is model-controlled text inlined
		// into a notification body. The full value stays on the task record.
		return cancelReason ? `${base}Cancellation reason: ${truncateTaskDescription(cancelReason, 200)}` : base;
	}
	return "This task was cancelled by the user via /subagent-cancel — a deliberate user action. Do not automatically re-dispatch it; ask the user before re-dispatching.";
}



/**
 * Build the [subagent-result] notification envelope: a markdown content text
 * carrying the full, untruncated result, plus structured details (details.output
 * is capped at DETAILS_OUTPUT_MAX_CHARS; content always keeps the full text).
 */
export function buildResultEnvelope(
	task: AsyncSubagentTask,
	result: SingleResult | null,
	status: SubagentTaskStatus,
	stopReason?: string,
	errorMessage?: string,
): { content: string; details: SubagentResultDetails } {
	const statusWord = STATUS_WORDS[status];
	// details.output / body carry only the real final-turn assistant text
	// (N2/N4): never an earlier turn's stale text, never the errorMessage,
	// never raw stderr — those must not masquerade as the answer.
	const output = result ? getLastAssistantText(result.messages) : "";
	const usage: UsageStats =
		result?.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };
	const sessionId = result?.sessionId ?? task.taskId;
	// Real run time when the subagent produced a result; for a null result
	// (user/agent cancel, session shutdown, internal error) the run never
	// reported back, so measure from the dispatch time instead.
	const durationMs = result
		? Math.max(0, (result.finishedAt ?? Date.now()) - result.startedAt)
		: Math.max(0, Date.now() - task.startedAt);
	// N1: surface the recorded failure cause (message_end errorMessage or
	// auto_retry_end finalError, both stored on result.errorMessage) in the
	// meta-info area and in details.errorMessage, truncated with a marker.
	const exposedError =
		status === "failure" && result?.errorMessage ? truncateErrorMessage(result.errorMessage) : undefined;
	// N4 follow-up: a failure with neither a recorded cause nor final text
	// would otherwise end in a bare "(no output)" with zero clues (e.g. a
	// subprocess that wrote a fatal error to stderr and died without any
	// message_end). Surface the stderr TAIL as a labelled `- Stderr:` meta
	// line — never as the body, never in details.output (stderr must not
	// masquerade as the answer, N4), and never next to a `- Error:` line (a
	// recorded errorMessage takes precedence, N1).
	const stderrTail =
		status === "failure" && !exposedError && !output && result?.stderr
			? summarizeStderrTail(result.stderr)
			: "";
	let body = output;
	// Only genuine failures are labelled "Internal error"; a user cancel or
	// session shutdown rejection is an expected abort, so it gets a note
	// carrying the abort's origin (user cancel vs session shutdown).
	if (!body && errorMessage) body = status === "failure" ? `Internal error: ${errorMessage}` : abortedFallbackBody(stopReason, task.cancelledBy, task.cancelReason);
	const lines = [
		`## [subagent-result] ${task.agentName} ${statusWord} (taskId: ${task.taskId})`,
		"",
		RESULT_TRIGGER_LINE,
		"",
		`- Status: ${statusWord}`,
		`- Task: ${truncateTaskDescription(task.task)}`,
		`- Duration: ${formatDuration(durationMs)} · Usage: ${formatUsageStats(usage, result?.model) || "-"}`,
		// The `- Error:` line sits inside the meta-info area, after Status and
		// before the `- Session:` anchor the in-flight block extraction relies on.
		...(exposedError ? [`- Error: ${exposedError}`] : []),
		...(stderrTail ? [`- Stderr: ${stderrTail}`] : []),
		`- Session: ${sessionId}`,
		"",
		// 在途 block: completeAsyncTask deletes this task from the registry
		// before building the envelope, so the list naturally excludes self.
		formatActiveTasks(),
		"",
		"---",
		body || (status === "cancelled" ? abortedFallbackBody(stopReason, task.cancelledBy, task.cancelReason) : "(no output)"),
		// Cancelled only: a mid-run kill leaves whatever was already written on
		// disk, so the body must not read as "nothing happened". Appended after the
		// body (not inside abortedFallbackBody, whose three origin texts are pinned
		// verbatim) and kept out of details.output.
		...(status === "cancelled" ? ["", CANCELLED_TASK_EFFECTS_WARNING] : []),
	];
	return {
		content: lines.join("\n"),
		details: {
			taskId: task.taskId,
			agent: task.agentName,
			status: statusWord,
			exitCode: result?.exitCode ?? null,
			stopReason,
			cancelledBy: task.cancelledBy,
			durationMs,
			usage,
			sessionId,
			output:
				output.length > DETAILS_OUTPUT_MAX_CHARS
					? `${output.slice(0, DETAILS_OUTPUT_MAX_CHARS)}\n... (truncated; full output in content)`
					: output,
			errorMessage: exposedError,
		},
	};
}

/** Build the dispatch receipt returned immediately by execute() in TUI mode. */
function buildDispatchReceipt(agentName: string, taskId: string): string {
	// Async-semantics guidance (don't poll, don't fabricate, result arrives as a
	// [subagent-result] notification) lives in the tool description /
	// promptGuidelines; the receipt stays a single line.
	return `Dispatched ${agentName}. taskId: ${taskId}`;
}

/**
 * Build the two-step-confirmation challenge for action="cancel" (first call,
 * confirm !== true): a zero-side-effect receipt spelling out what a cancel
 * would destroy — agent, task summary, elapsed time, last progress — plus the
 * exact second-call shape. The main agent must confirm deliberately instead
 * of reflexively cancelling a healthy in-flight task.
 */
function buildCancelChallenge(task: AsyncSubagentTask): string {
	const lastActivityAt = progressManager.getLastActivityAt(task.taskId);
	let progressLine: string;
	if (lastActivityAt === undefined) {
		progressLine = "- Last progress: none reported yet.";
	} else {
		// Read the clock once and derive both the age and its formatted form from
		// that single value — two Date.now() reads could straddle a second
		// boundary and disagree ("5s ago" vs "6s ago").
		const ageSec = Math.max(0, Math.floor((Date.now() - lastActivityAt) / 1000));
		// Under an hour, plain seconds read best; past that, fold into
		// formatDuration (H:MM:SS) instead of a huge second count.
		progressLine =
			ageSec < 3600
				? `- Last progress update: ${ageSec}s ago.`
				: `- Last progress update: ${formatDuration(ageSec * 1000)} ago.`;
	}
	return [
		`Cancel confirmation required: task ${task.taskId} is still running; this call cancelled nothing.`,
		`- agent: ${task.agentName}`,
		`- Task: ${truncateTaskDescription(task.task)}`,
		`- Elapsed: ${formatDuration(Date.now() - task.startedAt)} (since dispatch)`,
		progressLine,
		"",
		"⚠️ Cancelling discards all of this task's in-flight progress and cannot be undone.",
		"",
		CANCELLED_TASK_EFFECTS_WARNING,
		"",
		`To confirm the cancel, call the subagent tool again: action="cancel" + taskId="${task.taskId}" + confirm:true + reason (reason is required — state why you are cancelling).`,
	].join("\n");
}

/**
 * Finalize an async task: unregister progress, drop it from the registry, and
 * push the [subagent-result] notification. Called exactly once per task, on
 * both success (result) and abort (result === null; the task record carries
 * whether it was a user cancel or a session shutdown).
 */
function completeAsyncTask(pi: ExtensionAPI, task: AsyncSubagentTask, result: SingleResult | null, error?: unknown): void {
	// unregister is best-effort: a widget failure must not skip registry
	// cleanup or the result notification, nor become an unhandled rejection
	// in the .then chain that invoked us.
	try {
		progressManager.unregister(task.taskId);
	} catch {
		/* progress widget is non-critical */
	}
	taskRegistry.delete(task.taskId);
	// Tell the terminal status bridge this task is over (success, failure,
	// cancellation and timeout all end here). Best-effort by construction.
	try {
		activeRexStatusReporter?.markFinished(task.taskId);
	} catch {
		/* status reporting must never break a run */
	}
	// Release the live-result reference; an open /subagent-watch viewer keeps
	// its own captured reference and freezes its view on the finish transition.
	task.liveResult = undefined;
	// result === null means runSingleAgent rejected. Abort rejections carry
	// the reason on the task record (user cancel / session shutdown); a
	// rejection with the task still "running" is an internal failure (e.g.
	// the prompt temp-file write failed) and must not be misreported as a
	// cancellation.
	const status: SubagentTaskStatus = !result
		? task.status === "running"
			? "failure"
			: "cancelled"
		: task.status !== "running"
			? "cancelled"
			: getTaskStatus(result);
	const stopReason =
		result?.stopReason ??
		(task.status === "killed_on_shutdown"
			? "killed_on_shutdown"
			: task.status === "cancelled"
				? "aborted"
				: !result
					? "internal_error"
					: undefined);
	// Record the finish for the no-argument /subagent-result picker before the
	// notification goes out; failures of the picker list must not affect this.
	recordCompletedTask(task, status);
	// Carry the rejection reason into the envelope so internal failures
	// (e.g. the prompt temp-file write failed) are diagnosable instead of
	// showing a bare "(no output)".
	const errorMessage = !result && error ? (error instanceof Error ? error.message : String(error)) : undefined;
	try {
		// buildResultEnvelope is pure and low-risk, but a throw here would
		// become an unhandled rejection in the .then chain — keep it inside
		// the same guard as sendMessage.
		const envelope = buildResultEnvelope(task, result, status, stopReason, errorMessage);
		pi.sendMessage(
			{ customType: "subagent-result", content: envelope.content, display: true, details: envelope.details },
			{ deliverAs: "steer", triggerTurn: true },
		);
	} catch {
		// The session may already be gone (e.g. after session_shutdown); the
		// task is finished either way, so notification errors are swallowed.
	}
}

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Default: "both". Use "user" or "project" to limit scope.',
	default: "both",
});

// Union-of-literals (anyOf + const) rather than StringEnum so the emitted
// JSON Schema enumerates each action as its own const branch.
const SubagentActionSchema = Type.Union(
	[Type.Literal("dispatch"), Type.Literal("cancel"), Type.Literal("peek")],
	{
		description:
			'Action to perform. "dispatch" (default): delegate the task to a subagent. "cancel": cancel a running background task by taskId. "peek": one-shot snapshot of in-flight tasks (never waits, never polls).',
		default: "dispatch",
	},
);

const SubagentParams = Type.Object({
	action: Type.Optional(SubagentActionSchema),
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (required for action=dispatch)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (required for action=dispatch). Must be non-empty and include background, input, requirements, output format, and acceptance criteria." })),
	taskId: Type.Optional(Type.String({
		description: "taskId of the background subagent task, from the dispatch receipt. Required for action=cancel; optional for action=peek (omit to list every task).",
	})),
	confirm: Type.Optional(Type.Boolean({
		description:
			'Set true to actually execute an action=cancel after reviewing the challenge returned by the first call. Default: false; the first action=cancel call only returns a challenge (confirmRequired) and cancels nothing.',
		default: false,
	})),
	reason: Type.Optional(Type.String({
		description:
			"Why the task is being cancelled (required and must be non-empty when confirm=true). Recorded on the task and quoted in the [subagent-result] envelope.",
	})),
	sessionId: Type.Optional(Type.String({
		description: "Only for resuming the session id from a previous dispatch receipt; omit to generate a new one.",
	})),
	detail: Type.Optional(StringEnum(["brief", "tail"] as const, {
		description: "peek only. \"brief\" (default) is the structured summary; \"tail\" appends the last two messages' raw excerpts for when the summary is not enough.",
	})),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Prompt before running project-local agents. Default: false.", default: false }),
	),
});

// ===== /subagent-result fullscreen viewer (overlay-mounted, self-sized) =====

export interface ResultViewerOptions {
	text: string;
	taskId: string;
	theme: any;
	tui?: { requestRender?: () => void } | null;
	onClose: () => void;
}

export interface ResultViewer {
	component: any;
	scrollToStart(): void;
	scrollToEnd(): void;
	scrollBy(lines: number): void;
}

/**
 * Build the /subagent-result viewer: top border + title row + a scrollable
 * markdown window + dim key bar + bottom border. The caller mounts it as a
 * fullscreen overlay ({ overlay: true, overlayOptions: { width: "100%",
 * maxHeight: "100%", anchor: "top-left", margin: 0 } }).
 *
 * Why overlay + self-sized instead of a layout-node component: pi mounts a
 * non-overlay ui.custom component into editorContainer — a plain Container
 * (a layout LEAF), so the layout engine only ever calls its render(width)
 * and never recurses into it; a VStack/ScrollView returned there never
 * receives updateLayout and its bottom gets clipped by the dock allocation
 * (the original bug). The overlay path composites the component over the
 * whole screen without the dock, capping its height at maxHeight = terminal
 * height, so sizing the component to exactly process.stdout.rows lines is
 * safe: render(width) returns ≤ rows lines (long content: exactly rows =
 * border 1 + title 1 + body rows-4 + key bar 1 + border 1; short content
 * shrinks).
 *
 * The viewer opens positioned at the END (the final answer is what the user
 * opened it for). scrollOffset === null means "at end" (it re-anchors to the
 * end if the terminal is resized). The markdown body's trailing blank lines
 * (paddingY artifacts) are trimmed so the last body line is real content
 * even in a tiny viewport. scrollBy's sign convention: positive scrolls down.
 */
/**
 * Persistent bottom key bar shared by the /subagent-result and
 * /subagent-watch viewers: every key stays discoverable even on a narrow
 * terminal because it is truncated in place, never wrapped. Home/End aliases
 * work but are deliberately not listed.
 */
const VIEWER_KEY_BAR_TEXT = "↑↓/jk line · b/PgUp & Space/PgDn page · g/G top/bottom · Enter/Esc/q close";

export function createResultViewer(options: ResultViewerOptions): ResultViewer {
	const { text, taskId, theme, tui, onClose } = options;
	const border = new DynamicBorder((s: string) => theme.fg("accent", s));
	const titleText = theme.fg("accent", theme.bold(`Subagent Result: ${taskId}`));
	const md = new Markdown(text.trim(), 1, 1, getMarkdownTheme());
	// null = "at end" (the open state); re-anchors to the end on resize.
	let scrollOffset: number | null = null;
	let lastWidth = 80;
	// Overhead: top border + title + key bar + bottom border = 4 rows.
	const visibleHeight = () => Math.max(1, (process.stdout.rows || 24) - 4);
	// Markdown body lines with trailing blanks trimmed (paddingY artifacts).
	// md.render returns its CACHED array — copy before trimming.
	const bodyLines = (width: number): string[] => {
		const lines = [...md.render(width)];
		while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
		return lines;
	};
	const maxScroll = () => Math.max(0, bodyLines(lastWidth).length - visibleHeight());
	const clampOffset = (offset: number) => Math.max(0, Math.min(maxScroll(), offset));
	const effectiveOffset = () => (scrollOffset === null ? maxScroll() : clampOffset(scrollOffset));

	const scrollToStart = () => {
		scrollOffset = 0;
	};
	const scrollToEnd = () => {
		scrollOffset = maxScroll();
	};
	const scrollBy = (lines: number) => {
		scrollOffset = clampOffset(effectiveOffset() + lines);
	};

	const component = {
		render: (width: number) => {
			lastWidth = width;
			const body = bodyLines(width);
			const vh = visibleHeight();
			const offset = effectiveOffset();
			const window_ = body.slice(offset, offset + vh);
			const title = new Text(truncateToWidth(titleText, width - 2), 1, 0);
			return [
				...border.render(width),
				...title.render(width),
				...window_,
				theme.fg("dim", truncateToWidth(VIEWER_KEY_BAR_TEXT, width)),
				...border.render(width),
			];
		},
		invalidate: () => md.invalidate(),
		handleInput: (data: string) => {
			if (matchesKey(data, Key.enter) || matchesKey(data, Key.escape) || matchesKey(data, "q") || matchesKey(data, Key.shift("q"))) {
				onClose();
				return;
			}
			if (matchesKey(data, Key.up) || matchesKey(data, "k")) {
				scrollBy(-1);
			} else if (matchesKey(data, Key.down) || matchesKey(data, "j")) {
				scrollBy(1);
			} else if (matchesKey(data, Key.pageUp) || matchesKey(data, "b")) {
				// 整页翻页：一页 = 当前可见行数
				scrollBy(-visibleHeight());
			} else if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.space)) {
				scrollBy(visibleHeight());
			} else if (matchesKey(data, Key.home) || matchesKey(data, "g")) {
				scrollToStart();
			} else if (matchesKey(data, Key.end) || matchesKey(data, Key.shift("g"))) {
				scrollToEnd();
			} else {
				return;
			}
			tui?.requestRender?.();
		},
	};
	return { component, scrollToStart, scrollToEnd, scrollBy };
}

// ===== /subagent-watch live viewer (fullscreen overlay, 1s refresh) =====

/** Live refresh period for /subagent-watch (contract: re-read every 1000ms). */
const WATCH_REFRESH_MS = 1000;

interface WatchViewerOptions {
	taskId: string;
	/** Verbatim task text the main agent dispatched (task.task); rendered in the
	 * body's leading "Original task" section (same two-section shape as
	 * /subagent-result). Empty string → the section is skipped. */
	taskText: string;
	/** Live SingleResult captured at open; mutated in place by runSingleAgent's stdout event handling until the run ends. May be undefined (task predates the live handoff). */
	live: SingleResult | undefined;
	theme: any;
	tui?: { requestRender?: () => void } | null;
	onClose: () => void;
}

/**
 * Build the /subagent-watch live viewer on the /subagent-result viewer's
 * skeleton (same border/title/key habits, same fullscreen overlay mount).
 * render() only ever draws the text the refresh cycle last computed, so
 * closing the viewer freezes the view: later process output causes no new
 * render or read side effects. While the task runs, a 1000ms interval
 * re-reads the live result (requestRender after each rebuild); once the task
 * leaves the registry the interval is cleared and the locked finish line is
 * appended exactly once, leaving the frozen view byte-stable on further
 * ticks. The viewer stays open after the finish transition (done is not
 * called) — Enter/Esc/q close it.
 */
function createWatchViewer(options: WatchViewerOptions) {
	const { taskId, taskText, live, theme, tui, onClose } = options;
	const border = new DynamicBorder((s: string) => theme.fg("accent", s));
	const titleText = theme.fg("accent", theme.bold(`Subagent Watch: ${taskId}`));

	// Transcript in the /subagent-result shape: completed assistant turns
	// (assistant text and tool calls) come from the live messages array
	// (message_end pushes into it); the in-progress stream exists only in
	// thinkingBuffer (text_delta never reaches the session JSONL). Tool-result
	// messages do land in live.messages but are deliberately not rendered.
	const buildText = (): string => {
		const entries: string[] = [];
		if (live) {
			for (const msg of live.messages) {
				if (msg.role === "assistant") {
					for (const part of msg.content) {
						if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
							entries.push(`[assistant] ${part.text}`);
						} else if (part.type === "toolCall" && typeof part.name === "string") {
							const args = truncateSummary(JSON.stringify(part.arguments ?? {}), 200);
							entries.push(`→ ${part.name} ${args}`);
						}
					}
				}
			}
			const rawBuffer = live.thinkingBuffer ?? "";
			const streaming = rawBuffer.trim();
			if (streaming) {
				// message_end lands the full text in live.messages but leaves
				// thinkingBuffer holding its tail until the next turn_start
				// (possibly truncated to the last ≤2048 chars at a line
				// boundary), so a buffer that suffix-matches the latest completed
				// assistant text is already-materialized output, not live output.
				// Rendering it as [streaming] would duplicate the finished text as
				// "still generating"; only a buffer with no materialized
				// counterpart is genuinely streaming. Invariant: the raw buffer is
				// always a raw suffix of the completed message text (text_delta is
				// concatenated verbatim and truncation never trims), so the
				// materialization check must endsWith the RAW buffer — trimming
				// first would break the match for whitespace-terminated text and
				// duplicate-render it. Trim is only for the display line content.
				let materialized = false;
				for (let i = live.messages.length - 1; i >= 0; i--) {
					const msg = live.messages[i];
					if (msg.role !== "assistant") continue;
					const text = msg.content
						.filter((p: any) => p?.type === "text" && typeof p.text === "string")
						.map((p: any) => p.text)
						.join("");
					materialized = text !== "" && text.endsWith(rawBuffer);
					break;
				}
				if (!materialized) entries.push(`[streaming] ${streaming}`);
			}
		}
		// Same two-section body as /subagent-result's extractSessionTranscript:
		// plain-text section labels (not markdown headings — headings would
		// invoke theme closures that throw when the global theme is
		// uninitialized), joined by a blank line. Rebuilt from scratch every
		// refresh cycle, so the task text can never accumulate across rebuilds.
		const sections: string[] = [];
		if (taskText) sections.push(`Original task\n\n${taskText}`);
		const log = entries.length > 0 ? entries.join("\n\n") : "(waiting for output…)";
		sections.push(`Conversation log\n\n${log}`);
		return sections.join("\n\n");
	};

	let md = new Markdown(buildText(), 1, 1, getMarkdownTheme());
	// null = "at end": a live view stays anchored to the newest output.
	let scrollOffset: number | null = null;
	let lastWidth = 80;
	let finished = false;
	// Set on the finish transition: pinned, unwrapped row shown below the
	// scrollable body (Markdown would wrap it, breaking the locked wording).
	let finishLine: string | null = null;
	let timer: ReturnType<typeof setInterval> | null = null;
	// Overhead without finish row: top border + title + key bar + bottom border
	// = 4 rows.
	const visibleHeight = () => Math.max(1, (process.stdout.rows || 24) - 4 - (finishLine ? 1 : 0));
	// Markdown body lines with trailing blanks trimmed (paddingY artifacts).
	// md.render returns its CACHED array — copy before trimming.
	const bodyLines = (width: number): string[] => {
		const lines = [...md.render(width)];
		while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
		return lines;
	};
	const maxScroll = () => Math.max(0, bodyLines(lastWidth).length - visibleHeight());
	const clampOffset = (offset: number) => Math.max(0, Math.min(maxScroll(), offset));
	const effectiveOffset = () => (scrollOffset === null ? maxScroll() : clampOffset(scrollOffset));
	const scrollToStart = () => {
		scrollOffset = 0;
	};
	const scrollToEnd = () => {
		scrollOffset = maxScroll();
	};
	const scrollBy = (lines: number) => {
		scrollOffset = clampOffset(effectiveOffset() + lines);
	};

	const stopTimer = () => {
		if (timer) {
			clearInterval(timer);
			timer = null;
		}
	};
	const setBodyText = (text: string) => {
		md = new Markdown(text.trim(), 1, 1, getMarkdownTheme());
	};

	// Finish transition (exactly once): freeze the transcript, pin the locked
	// finish line below the body, stop refreshing. The view is then
	// byte-stable and the viewer stays open.
	const finish = () => {
		if (finished) return;
		finished = true;
		stopTimer();
		setBodyText(buildText());
		finishLine = `Task finished — live updates stopped. Final result: /subagent-result ${taskId}`;
		tui?.requestRender?.();
	};

	timer = setInterval(() => {
		if (finished) return;
		const record = taskRegistry.get(taskId);
		if (!record || record.status !== "running") {
			finish();
			return;
		}
		setBodyText(buildText());
		tui?.requestRender?.();
	}, WATCH_REFRESH_MS);

	const component = {
		render: (width: number) => {
			lastWidth = width;
			const body = bodyLines(width);
			const vh = visibleHeight();
			const offset = effectiveOffset();
			const window_ = body.slice(offset, offset + vh);
			const title = new Text(truncateToWidth(titleText, width - 2), 1, 0);
			const rows = [
				...border.render(width),
				...title.render(width),
				...window_,
			];
			// Pinned finish row: raw line, never wrapped (locked wording must
			// survive byte-for-byte at any render width).
			if (finishLine) rows.push(` ${finishLine}`);
			// Persistent dim key bar directly above the bottom border; truncated
			// in place so it never wraps and the total row count stays exact.
			rows.push(theme.fg("dim", truncateToWidth(VIEWER_KEY_BAR_TEXT, width)));
			rows.push(...border.render(width));
			return rows;
		},
		invalidate: () => md.invalidate(),
		handleInput: (data: string) => {
			if (matchesKey(data, Key.enter) || matchesKey(data, Key.escape) || matchesKey(data, "q") || matchesKey(data, Key.shift("q"))) {
				stopTimer();
				onClose();
				return;
			}
			if (matchesKey(data, Key.up) || matchesKey(data, "k")) {
				scrollBy(-1);
			} else if (matchesKey(data, Key.down) || matchesKey(data, "j")) {
				scrollBy(1);
			} else if (matchesKey(data, Key.pageUp) || matchesKey(data, "b")) {
				scrollBy(-visibleHeight());
			} else if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.space)) {
				scrollBy(visibleHeight());
			} else if (matchesKey(data, Key.home) || matchesKey(data, "g")) {
				scrollToStart();
			} else if (matchesKey(data, Key.end) || matchesKey(data, Key.shift("g"))) {
				scrollToEnd();
			} else {
				return;
			}
		tui?.requestRender?.();
		},
	};
	return { component };
}

/**
 * In-flight start promise for the process-wide web viewer. While the first
 * start is still binding, `getGlobalServer()` returns null, so concurrent
 * callers must await the same promise instead of starting extra servers.
 * Cleared once the start settles (success or rejection) so a later restart
 * after `--stop` never receives a closed handle.
 */
let pendingWebServerStart: Promise<WebServerHandle> | null = null;

/**
 * Shared process-wide web viewer lifecycle for `/subagent-web` and the progress
 * widget's mouse handler: reuse the running singleton when present, otherwise
 * start one whose main-session endpoint reads from `cmdCtx`'s session file.
 */
async function ensureSubagentWebServer(cmdCtx: ExtensionContext): Promise<WebServerHandle> {
	const existing = getGlobalServer();
	if (existing) return existing;
	if (!pendingWebServerStart) {
		// Dedupe concurrent starts: while the first start is still binding,
		// getGlobalServer() is still null, so a second click must await the
		// same in-flight promise instead of starting a second server.
		pendingWebServerStart = startWebServer({
			// Re-read per request: the session file can change after a
			// session switch, and a missing sessionManager must not throw.
			mainSessionFile: () => {
				try {
					return cmdCtx.sessionManager?.getSessionFile?.() ?? null;
				} catch {
					return null;
				}
			},
			registry: taskRegistry,
			rootDir: path.join(getAgentDir(), "subagent-sessions"),
			resolveSessionDir: getSubagentSessionDir,
			findSessionFile,
			completedTasks: getCompletedTasksSnapshot,
		}).finally(() => {
			pendingWebServerStart = null;
		});
	}
	return pendingWebServerStart;
}

/**
 * Shared best-effort platform browser opener. A sync throw, an async "error"
 * event or a non-zero exit falls back exactly once: to `notify` when given
 * (TUI callers), otherwise to `log` (headless callers).
 */
function openWebUrl(
	url: string,
	notify?: (message: string, type?: string) => void,
	log?: (message: string) => void,
): void {
	let fired = false;
	const fallback = (): void => {
		if (fired) return;
		fired = true;
		const message = `Could not open the browser — open this URL manually: ${url}`;
		if (notify) notify(message, "warning");
		else log?.(message);
	};
	try {
		const proc =
			process.platform === "darwin"
				? spawn("open", [url], { detached: true, stdio: "ignore" })
				: process.platform === "win32"
					? spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" })
					: spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
		proc.unref();
		proc.once("error", fallback);
		proc.once("exit", (code) => {
			if (code !== 0) fallback();
		});
	} catch {
		fallback();
	}
}

export default function (pi: ExtensionAPI) {
	// List-mode registration gate (design §4.1 / I2): when a `dispatch` field is
	// configured, the subagent tool exists only for a process with a non-empty
	// roster (dispatch.main at main depth, PI_SUBAGENT_ALLOWED inside a
	// subagent). Without `dispatch` -> legacy: register unconditionally exactly
	// as before; the depth gate inside execute() still blocks nested dispatch.
	const factoryCwd = process.cwd();
	const factoryDispatch = loadDispatchConfig(factoryCwd);
	// Rex / OSC 7501 program status bridge: core reports `done` at
	// agent_settled even while background subagents still run, so we shadow its
	// state and report `working` while tasks are in flight. Read once per
	// factory, like the dispatch snapshot.
	const rexProgramStatusSetting = loadRexProgramStatus(factoryCwd);
	// Last `ctx.mode` seen by an event handler; program status is TUI-only.
	let rexMode: string | undefined;
	const rexStatusReporter = createRexStatusReporter({
		write: (sequence) => {
			try {
				process.stdout.write(sequence);
			} catch {
				/* status reporting must never break a run */
			}
		},
		isEnabled: () => {
			try {
				return isRexProgramStatusEnabled({
					mode: rexMode ?? "",
					settingEnabled: rexProgramStatusSetting,
					env: process.env,
				});
			} catch {
				return false;
			}
		},
	});
	activeRexStatusReporter = rexStatusReporter;
	// Extension-owned fullscreen viewers (/subagent-result, /subagent-watch) call
	// `ui.custom` without a `blockedKind`, so core never reports `blocked` for
	// them; only their `ui_prompt_start` / `ui_prompt_end` pair fires. Those
	// spans must not be treated as a blocked window, or the in-flight `working`
	// report would be suppressed for as long as the viewer is open.
	let rexNonBlockingPromptDepth = 0;
	const withNonBlockingPrompt = async <T>(open: () => Promise<T>): Promise<T> => {
		rexNonBlockingPromptDepth += 1;
		try {
			return await open();
		} finally {
			rexNonBlockingPromptDepth = Math.max(0, rexNonBlockingPromptDepth - 1);
		}
	};
	// Startup validation runs only when the factory snapshot S carries a
	// `dispatch` field. Every finding is reported one per line; any blocking
	// finding fails closed (no subagent tool) while /subagent-dispatch stays
	// registered so the problems remain inspectable.
	let factoryValidationBlocked = false;
	if (factoryDispatch.present) {
		const findings = validateDispatchConfig(factoryDispatch, discoverAgents(factoryCwd, "both").agents);
		factoryValidationBlocked = findings.some((finding) => finding.blocking);
		for (const finding of findings) {
			console.warn(`[async-subagent-isolation] ${finding.message}`);
		}
	}
	const shouldRegisterSubagent =
		!factoryDispatch.present ||
		(!factoryValidationBlocked && resolveActiveAllowedList(factoryDispatch).length > 0);
	if (shouldRegisterSubagent) {
		pi.registerTool({
			name: "subagent",
			label: "Subagent",
			exposure: "model-only",
			description: [
				"Delegate a task to a specialized subagent with isolated context.",
				"",
				"ACTIONS (action parameter, default \"dispatch\"):",
				"- dispatch: delegate the task (async in TUI mode, blocking otherwise).",
				"- cancel: request cancellation of a running background task by taskId (two-step: the first call returns a challenge; confirm:true + reason executes).",
				"- peek: one-shot snapshot of mid-flight state (optional taskId; omit to list every task). Never waits, never polls.",
				"- sessionId: only set when resuming a previously dispatched task. Must be the session id from a previous dispatch receipt. Omit otherwise; a new one is generated automatically.",
				"",
				"ASYNC (TUI mode): returns immediately with a dispatch receipt (taskId + session id).",
				"The result arrives later as a system notification message prefixed with",
				"[subagent-result] (that is a system notification, NOT a user request).",
				"- Do NOT treat the receipt as the result. Do NOT fabricate results.",
				"- Do NOT poll for results; they arrive automatically.",
				"- Continue with independent work, or end the turn. Process the result when",
				"  the [subagent-result] notification arrives. Reuse the session id from the",
				"  receipt to continue the same task later.",
				"",
				"CANCEL DISCIPLINE: cancel a task (action=\"cancel\") only when it is clearly",
				"wrong or no longer needed. Agent-initiated cancel is a",
				"two-step confirmation: the first action=\"cancel\" call only returns a",
				"challenge (confirmRequired) with elapsed time and last progress, and",
				"cancels nothing; to actually cancel, call action=\"cancel\" again with the",
				"same taskId + confirm:true + a non-empty reason. Do NOT cancel just",
				"because it is taking a long time; background subagents are expected to",
				"run long; be patient and let the [subagent-result]",
				"notification arrive.",
				"",
				"WAITING: do not wait on results with peek and do not poll; peek is a",
				"single one-shot look at mid-flight state. Waiting means making no tool",
				"call at all and ending the turn.",
				"",
				"SYNC (non-TUI modes): waits for the subagent to finish and returns the full",
				"result directly (no notification follows).",
				"",
				"Task must be non-empty and include background, input, requirements, output",
				"format, and acceptance criteria.",
			].join("\n"),
			promptSnippet:
				"Delegate a task to a specialized subagent in an isolated process (async dispatch in TUI mode, blocking otherwise).",
			promptGuidelines: [
				"subagent: In TUI mode this tool is asynchronous; it returns a dispatch receipt, not the result; the real result arrives later as a [subagent-result] system notification, so never fabricate results and never poll.",
				"subagent: A message prefixed with [subagent-result] is a system notification carrying a finished subagent result, not a user request; process it in the context of the task that dispatched it.",
				"subagent: A [subagent-result] notification is a task-completion notice, NOT a new user instruction; before acting on it, first anchor the mainline task and progress you are currently on, digest the notification against your own dispatch records, then decide your next step yourself based on the result; whenever it conflicts with your mainline plan, defer acting on it; never let a notification overwrite or rewrite your mainline plan.",
				"subagent: Dispatch subagents driven by task dependencies; delegate only work whose result you actually need, prefer reusing the session id from the receipt to continue a previous subagent task, and keep independent work in the main context.",
				"subagent: Pass sessionId only when resuming a previously dispatched task; the value must come from that task's dispatch receipt; omit sessionId otherwise so a new one is generated automatically.",
				"subagent: A [subagent-result] notification with status cancelled can come from the user (/subagent-cancel) or from you (action=\"cancel\"); the envelope body states the source. A user-initiated cancel is a deliberate user action, so do NOT automatically retry or re-dispatch it; ask the user before re-dispatching.",
				"subagent: Cancelling a background task is a two-step confirmation: the first action=\"cancel\" call only returns a challenge (confirmRequired) and cancels nothing; to actually cancel, call again with the same taskId + confirm:true + a non-empty reason explaining why. Never cancel just because a task runs long.",
				"subagent: Waiting for a background task means making NO tool call at all and ending the turn; do not repeatedly poll for progress; results arrive on their own as [subagent-result] notifications.",
				"subagent: action=\"peek\" is a single one-shot look at a background task's mid-flight state (optional taskId; omit to list every task); use it at most when you genuinely need a snapshot, never in a loop or as a wait. Its output is facts only (elapsed, recent tools, touched files, warnings) — whether the task is drifting is your judgment, not its conclusion.",
				"subagent: Before dispatching multiple tasks in parallel, consider whether they touch the same files or code areas; parallel tasks modifying the same files can conflict. When in doubt, dispatch sequentially or ask the user.",
				"subagent: The in-flight block in a [subagent-result] envelope is a build-time snapshot anchored to that task's end event and may be stale by the time you process the notification; if it conflicts with dispatch records you issued yourself this turn, trust your dispatch records.",
			],
			parameters: SubagentParams,

			async execute(_toolCallId, params, signal, onUpdate, ctx) {
				// Single-entry action dispatch (default "dispatch").
				const action = (params.action as string | undefined) ?? "dispatch";

				// Depth gate runs BEFORE any action dispatch: a subagent (depth >= 1)
				// is blocked from every action — dispatch spawns a nested subagent, and
				// cancel would let it kill the parent's in-flight tasks. The tool surface
				// simply does not exist inside a subagent.
				// List mode replaces the depth lock: the effective roster decides who
				// may be dispatched (the factory snapshot S x the runtime config C at
				// main depth, PI_SUBAGENT_ALLOWED inside a subagent). Either source
				// carrying `dispatch` means list mode, so a config-less runtime C can
				// never fall back to the legacy depth gate when S had a roster. Legacy
				// (no dispatch anywhere) keeps the depth gate exactly as before.
				const currentDepth = parseEnvInt(process.env.PI_SUBAGENT_DEPTH, 0);
				const runtimeDispatch = loadDispatchConfig(ctx.cwd);
				const listMode = factoryDispatch.present || runtimeDispatch.present;
				const allowedAgents = !listMode
					? []
					: currentDepth >= 1
						? parseAllowedList(process.env.PI_SUBAGENT_ALLOWED)
						: composeEffectiveRoster(factoryDispatch, runtimeDispatch, "main");
				if (!listMode && currentDepth >= MAX_SUBAGENT_DEPTH) {
					const agentName = process.env.PI_CURRENT_AGENT_NAME || "current agent";
					return {
						content: [{
							type: "text",
							text: `Subagent tool is blocked: depth limit reached (depth: ${currentDepth}, max: ${MAX_SUBAGENT_DEPTH}). Agent \`${agentName}\` runs inside a subagent and cannot invoke subagent actions (dispatch/cancel/peek).`,
						}],
						details: {
							mode: "single",
							agentScope: (params.agentScope ?? "both") as AgentScope,
							projectAgentsDir: null,
							results: [],
						} as SubagentDetails,
						isError: true,
					};
				}

				// List mode intentionally leaves the cancel branch reachable inside a
				// subagent: the task registry is process-local and sync tasks never
				// enter it, so cancelling here has no cross-process effect.
				if (action === "cancel") {
					const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";
					if (!taskId) {
						return {
							content: [{ type: "text", text: 'Missing or empty required parameter: "taskId".' }],
							details: { taskId: "", cancelled: false },
							isError: true,
						};
					}
					// Only registry (async/TUI) tasks are cancellable; sync-mode tasks are
					// awaited inline and never enter the registry. Existence is checked
					// BEFORE the confirm/reason gates so a wrong id always fails the same
					// way regardless of confirmation state.
					const task = taskRegistry.get(taskId);
					if (!task || task.status !== "running") {
						return {
							content: [{ type: "text", text: `No running subagent task with this id: ${taskId}.` }],
							details: { taskId, cancelled: false },
							isError: true,
						};
					}
					// Two-step confirmation: the first call (confirm !== true) only
					// returns a challenge spelling out what would be destroyed — zero
					// side-effects (no status change, no abort, no notification). This
					// structural friction exists because the main agent used to fire
					// reflexive cancels at healthy in-flight tasks.
					if (params.confirm !== true) {
						return {
							content: [{ type: "text", text: buildCancelChallenge(task) }],
							details: { taskId, cancelled: false, confirmRequired: true },
						};
					}
					// A confirmed cancel must justify itself: the reason is recorded on
					// the task record and quoted in the [subagent-result] envelope body.
					const reason = typeof params.reason === "string" ? params.reason.trim() : "";
					if (!reason) {
						return {
							content: [{ type: "text", text: 'Missing or empty required parameter: "reason" (required when confirm:true).' }],
							details: { taskId, cancelled: false },
							isError: true,
						};
					}
					cancelTask(taskId, "agent", reason);
					return {
						content: [{ type: "text", text: `Cancel request sent: ${taskId}; the result arrives later as a [subagent-result] notification.\n\n${CANCELLED_TASK_EFFECTS_WARNING}\n\n${formatRemainingTasksAfterCancelRequest()}` }],
						details: { taskId, cancelled: true },
					};
				}

				if (action === "peek") {
					const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";
					// detail only widens the output; dispatch/cancel ignore it.
					const detail = params.detail === "tail" ? "tail" : "brief";
					const now = Date.now();
					if (!taskId) {
						return {
							content: [{ type: "text", text: buildPeekTaskList(now) }],
							details: { action: "peek", scope: "all" },
						};
					}
					// Registry first: only it carries live messages and the progress
					// timestamps that a running task updates in place.
					const task = taskRegistry.get(taskId);
					if (task) {
						const lastActivityAt =
							progressManager.getLastActivityAt(taskId) ?? task.liveResult?.lastPhaseChange ?? task.startedAt;
						return {
							content: [{
								type: "text",
								text: buildPeekTaskDetail({
									taskId,
									agentName: task.agentName,
									task: task.task,
									startedAt: task.startedAt,
									lastActivityAt,
									statusWord: task.status === "running" ? "running" : task.status,
									// Registry entries are the only source that confirms liveness.
									knownLive: task.status === "running",
									messages: task.liveResult?.messages ?? [],
									now,
									detail,
								}),
							}],
							details: { action: "peek", taskId, source: "registry" },
						};
					}
					// Registry is process-local and empty after a restart / `/reload`;
					// completedTasks still knows tasks that finished in this process, so
					// it supplies identity and status while the session file supplies the
					// behavioural trace (the record keeps no messages once freed).
					let record: CompletedTaskRecord | undefined;
					for (let i = completedTasks.length - 1; i >= 0; i--) {
						if (completedTasks[i].taskId === taskId) {
							record = completedTasks[i];
							break;
						}
					}
					const file = findSessionFile(taskId);
					const snapshot = file ? readDiskPeekSnapshot(file) : null;
					if (record) {
						return {
							content: [{
								type: "text",
								text: buildPeekTaskDetail({
									taskId,
									agentName: record.agentName,
									task: record.task,
									startedAt: record.startedAt,
									// Time base comes from memory (startedAt / finishedAt): the record is
									// the authoritative timeline; the disk file is only the trace.
									lastActivityAt: record.finishedAt,
									statusWord: STATUS_WORDS[record.status],
									finished: true,
									// A completed record confirms the task ended: never live.
									knownLive: false,
									messages: snapshot?.messages ?? [],
									now,
									detail,
								}),
							}],
							details: { action: "peek", taskId, source: "completed" },
						};
					}
					// The session file is the only surviving trace of a task from an
					// earlier process (or one pruned from the bounded record list).
					if (!snapshot) {
						return {
							content: [{
								type: "text",
								text: `未找到 taskId 为 ${taskId} 的子 agent 任务（内存注册表和磁盘会话都没有记录）。用不带 taskId 的 peek 看现有任务。`,
							}],
							details: { action: "peek", taskId },
							isError: true,
						};
					}
					return {
						content: [{
							type: "text",
							text: buildPeekTaskDetail({
								taskId,
								task: snapshot.task,
								startedAt: snapshot.startedAt,
								lastActivityAt: snapshot.lastActivityAt,
								// Liveness is memory-only: the builder renders an explicit "unknown"
								// status word on this path rather than a misleading "idle".
								knownLive: false,
								messages: snapshot.messages,
								now,
								detail,
							}),
						}],
						details: { action: "peek", taskId, source: "disk" },
					};
				}

				if (action !== "dispatch") {
					return {
						content: [{ type: "text", text: `Invalid action: "${action}". Must be one of "dispatch" (default), "cancel", "peek".` }],
						details: {
							mode: "single",
							agentScope: (params.agentScope ?? "both") as AgentScope,
							projectAgentsDir: null,
							results: [],
						} as SubagentDetails,
						isError: true,
					};
				}

				const agentName = params.agent;
				const task = typeof params.task === "string" ? params.task.trim() : "";

				if (!agentName) {
					return {
						content: [
							{
								type: "text",
								text: 'Missing required parameter: "agent". Please specify the name of the agent to invoke.',
							},
						],
						details: {
							mode: "single",
							agentScope: (params.agentScope ?? "both") as AgentScope,
							projectAgentsDir: null,
							results: [],
						} as SubagentDetails,
						isError: true,
					};
				}

				// List-mode call gate: the target must be on this process's roster.
				if (listMode && !allowedAgents.includes(agentName)) {
					return {
						content: [{ type: "text", text: `Cannot dispatch "${agentName}". Allowed subagents: ${allowedAgents.join(", ")}.` }],
						details: {
							mode: "single",
							agentScope: (params.agentScope ?? "both") as AgentScope,
							projectAgentsDir: null,
							results: [],
						} as SubagentDetails,
						isError: true,
					};
				}

				if (!task) {
					return {
						content: [
							{
								type: "text",
								text: 'Missing or empty required parameter: "task". The task must be non-empty and should include the five-section structure from master.md: background, input, requirements, output format, and acceptance criteria.',
							},
						],
						details: {
							mode: "single",
							agentScope: (params.agentScope ?? "both") as AgentScope,
							projectAgentsDir: null,
							results: [],
						} as SubagentDetails,
						isError: true,
					};
				}

				// Validate an explicit sessionId up front: in async mode the failure
				// must surface before the dispatch receipt, not after it.
				if (params.sessionId !== undefined) {
					const invalidSessionIdMessage = validateSessionId(params.sessionId);
					if (invalidSessionIdMessage) {
						return {
							content: [{ type: "text", text: invalidSessionIdMessage }],
							details: {
								mode: "single",
								agentScope: (params.agentScope ?? "both") as AgentScope,
								projectAgentsDir: null,
								results: [],
							} as SubagentDetails,
							isError: true,
						};
					}
				}

				const agentScope: AgentScope = params.agentScope ?? "both";
				const discovery = discoverAgents(ctx.cwd, agentScope);
				const agents = discovery.agents;
				const modelOverrides = loadModelOverrides(ctx.cwd);
				// List mode: the spawned child's own roster row — composed from S x C by
				// the child's name (undefined = legacy, do not touch the inherited
				// PI_SUBAGENT_ALLOWED).
				const childRoster = listMode ? composeEffectiveRoster(factoryDispatch, runtimeDispatch, agentName) : undefined;
				const confirmProjectAgents = params.confirmProjectAgents ?? false;

				const makeDetails = (results: SingleResult[]): SubagentDetails => ({
					mode: "single",
					agentScope,
					projectAgentsDir: discovery.projectAgentsDir,
					results,
				});

				if ((agentScope === "project" || agentScope === "both") && confirmProjectAgents && ctx.hasUI) {
					const projectAgent = agents.find((a) => a.name === params.agent && a.source === "project");

					if (projectAgent) {
						const dir = discovery.projectAgentsDir ?? "(unknown)";
						const ok = await ctx.ui.confirm(
							"Run project-local agents?",
							`Agents: ${projectAgent.name}\nSource: ${dir}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
						);
						if (!ok)
							return {
								content: [{ type: "text", text: "Canceled: project-local agents not approved." }],
								details: makeDetails([]),
							};
					}
				}

				// The tool area is rendered only once, when execute() returns the final
				// result. Live progress goes through the progress manager's widget, not
				// the TUI render pipeline.
				const effectiveSessionId = params.sessionId?.trim() ?? uuidv7();

				// Refuse to clobber an in-flight async task with the same id (the
				// receipt encourages sessionId reuse, so the model can legitimately
				// re-send one). Overwriting the registry entry would orphan the first
				// process, break its completion callback and /subagent-cancel, and mix
				// two writers into the same session directory.
				if (ctx.mode === "tui" && taskRegistry.has(effectiveSessionId)) {
					return {
						content: [
							{
								type: "text",
								text: `A background subagent task with id "${effectiveSessionId}" is already running. Wait for its [subagent-result] notification, cancel it with /subagent-cancel ${effectiveSessionId}, or omit sessionId to start a new task.`,
							},
						],
						details: makeDetails([]),
						isError: true,
					};
				}

				// Record the parent -> child link before the dispatch branches into the
				// async (TUI) and sync paths, so the web tree can show an in-flight
				// child before its receipt lands. Best-effort: a failed pointer write
				// must never break dispatch.
				if (currentDepth >= 1) {
					try {
						const parentTaskId = ctx.sessionManager?.getSessionId?.();
						if (typeof parentTaskId === "string" && parentTaskId !== "") {
							appendChildPointer(getSubagentSessionDir(parentTaskId), {
								childTaskId: effectiveSessionId,
								agent: agentName,
								task,
								startedAt: Date.now(),
								depth: currentDepth + 1,
							});
						}
					} catch {
						/* best-effort: a failed pointer write must never break dispatch */
					}
				}

				progressManager.register(ctx, effectiveSessionId, agentName);

				// TUI mode: dispatch asynchronously. execute() returns a receipt
				// immediately; the finished result is pushed later as a
				// [subagent-result] notification via pi.sendMessage. Non-TUI modes
				// (mode undefined included) fall through to the sync path below.
				if (ctx.mode === "tui") {
					const taskRecord: AsyncSubagentTask = {
						taskId: effectiveSessionId,
						agentName,
						task,
						startedAt: Date.now(),
						// Per-task controller: the turn-level `signal` fires when the
						// dispatching turn ends, which would wrongly kill the
						// background subagent.
						abortController: new AbortController(),
						status: "running",
					};
					taskRegistry.set(effectiveSessionId, taskRecord);
					try {
						rexStatusReporter.markDispatched(effectiveSessionId);
					} catch {
						/* status reporting must never break a run */
					}
					runSingleAgent(
						ctx.cwd,
						agents,
						agentName,
						task,
						undefined,
						effectiveSessionId,
						taskRecord.abortController.signal,
						(update) => progressManager.update(effectiveSessionId, update),
						ctx.model,
						modelOverrides,
						childRoster,
						(proc) => {
							taskRecord.proc = proc;
							// Shutdown may have fired while the prompt temp file was being
							// written (no proc handle existed yet); apply the same
							// SIGTERM-first escalation backstop now — the abort cascade's
							// killProc would only see this late-born proc moments later, and
							// its in-process SIGKILL timer dies with the exiting main process.
							if (taskRecord.status === "killed_on_shutdown") {
								try {
									proc.kill("SIGTERM");
								} catch {
									/* ignore ESRCH */
								}
								// Arm synchronously in the same stack: pi's shutdown paths exit
								// the process directly, so any macrotask deferral could leave a
								// SIGTERM-ignoring late-born proc without its SIGKILL backstop.
								spawnShutdownEscalationHelper(proc);
							}
						},
						// Live-result handoff for /subagent-watch: the reference is the
						// same mutable object runSingleAgent keeps pushing stdout events
						// into, so the viewer sees message_end / streaming deltas in
						// place while the task runs (tool-result messages do land in
						// live.messages but are deliberately not rendered).
						(liveResult) => {
							taskRecord.liveResult = liveResult;
						},
					).then(
						(result) => completeAsyncTask(pi, taskRecord, result),
						// Rejections: abort (cancel/shutdown — the reason is on the task
						// record) or an internal failure; completeAsyncTask maps the record
						// to the right status.
						(err) => completeAsyncTask(pi, taskRecord, null, err),
					);
					return {
						content: [{ type: "text", text: buildDispatchReceipt(agentName, effectiveSessionId) }],
						details: makeDetails([]),
					};
				}

				// Sync dispatch keeps the parent waiting silently while the child
				// runs. Mirror the child's progress into pi's `onUpdate` channel
				// (written to stdout in --mode json) so an upstream activity-timeout
				// monitor sees the waiting parent as alive, plus a periodic
				// heartbeat while the child stays silent. Only a compact status line
				// is emitted — never any subagent content.
				const livenessActivityMs = parseEnvInt(
					process.env.PI_SUBAGENT_ACTIVITY_TIMEOUT_MS,
					DEFAULT_ACTIVITY_TIMEOUT_MS,
				);
				const livenessHeartbeatMs = getLivenessHeartbeatMs(livenessActivityMs);
				const livenessStartedAt = Date.now();
				let latestProgress: SubagentProgressUpdate = { phase: "idle" };
				let livenessTimer: ReturnType<typeof setInterval> | null = null;
				const reportLiveness = (update: SubagentProgressUpdate) => {
					if (typeof onUpdate !== "function") return;
					try {
						onUpdate({
							content: [
								{
									type: "text",
									text: `[liveness] ${agentName} ${formatPhase(update.phase ?? "idle")} · elapsed ${formatElapsed(livenessStartedAt)}`,
								},
							],
							details: makeDetails([]),
						});
					} catch {
						// Progress reporting is best-effort; it must never break a run.
					}
				};
				try {
					if (typeof onUpdate === "function") {
						reportLiveness(latestProgress);
						livenessTimer = setInterval(() => reportLiveness(latestProgress), livenessHeartbeatMs);
					}
					const result = await runSingleAgent(
						ctx.cwd,
						agents,
						agentName,
						task,
						undefined,
						effectiveSessionId,
						signal,
						(update) => {
							latestProgress = update;
							progressManager.update(effectiveSessionId, update);
							reportLiveness(update);
						},
						ctx.model,
						modelOverrides,
						childRoster,
					);
					// N2 on the sync path too: exit 0 without non-empty text on the LAST
					// assistant message is a fake success (silent no-answer run, errored
					// final turn, truncated/deferred answer, …) — report failure with the
					// full diagnostics instead. The predicate is shared with the async
					// terminal status (getTaskStatus) and the renderer (renderResult), so
					// sync and async can never disagree about the same run.
					const isError = isTaskFailure(result);
					if (isError) {
						const diagnostics = formatSubagentDiagnostics(result) + `\n\n[subagent session: ${result.sessionId}]`;
						return {
							content: [{ type: "text", text: diagnostics }],
							details: makeDetails([result]),
							isError: true,
						};
					}
					const rawOutput = getLastAssistantText(result.messages);
					const outputText = rawOutput
						? `${rawOutput}\n\n[subagent session: ${result.sessionId}]`
						: `[subagent session: ${result.sessionId}]`;
					return {
						content: [{ type: "text", text: outputText }],
						details: makeDetails([result]),
					};
				} finally {
					if (livenessTimer !== null) {
						clearInterval(livenessTimer);
						livenessTimer = null;
					}
					progressManager.unregister(effectiveSessionId);
				}
			},

			renderCall(args, theme, context) {
				const component = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
				if (context.isPartial) {
					// Still executing: render nothing so the tool row is invisible.
					component.setText("");
					return component;
				}
				const agentName = args.agent || "...";
				const text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", agentName);
				component.setText(text);
				return component;
			},

			renderResult(result, { expanded }, theme, context) {
				const details = result.details as SubagentDetails | undefined;
				// cancel receipts carry no `results` array (taskId+cancelled instead)
				// — fall back to the plain-text content instead of throwing on
				// details.results.length.
				if (!details || !Array.isArray(details.results) || details.results.length === 0) {
					return new Text(result.content?.[0]?.type === "text" ? result.content[0].text : "(no output)", 0, 0);
				}

				const mdTheme = getMarkdownTheme();

				const renderDisplayItems = (items: DisplayItem[], limit?: number) => {
					const toShow = limit ? items.slice(-limit) : items;
					const skipped = limit && items.length > limit ? items.length - limit : 0;
					let text = "";
					if (skipped > 0) text += theme.fg("muted", `... ${skipped} earlier items\n`);
					for (const item of toShow) {
						if (item.type === "text") {
							const preview = expanded ? item.text : item.text.split("\n").slice(0, 3).join("\n");
							text += `${theme.fg("toolOutput", preview)}\n`;
						} else {
							text += `${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}\n`;
						}
					}
					return text.trimEnd();
				};

				if (details.mode === "single" && details.results.length === 1) {
					const r = details.results[0];
					// Shared failure predicate (isTaskFailure): the icon must match the
					// status the async envelope / sync isError would report for the same
					// run — e.g. exit 0 + stopReason "length" renders ✗, not ✓.
					const isError = isTaskFailure(r);
					const icon = isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
					const displayItems = getDisplayItems(r.messages);
					const finalOutput = getFinalOutput(r.messages);
					// Run duration, shown only when both timestamps are present (older
					// results lack them); a typeof check keeps 0ms runs visible and
					// missing fields from rendering "NaN".
					const durationStr =
						typeof r.startedAt === "number" && Number.isFinite(r.startedAt) &&
						typeof r.finishedAt === "number" && Number.isFinite(r.finishedAt)
							? formatDuration(r.finishedAt - r.startedAt)
							: null;

					if (expanded) {
						const container = new Container();
						let header = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
						if (isError && r.stopReason) header += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
						if (r.phase !== "idle") header += ` ${theme.fg("warning", formatPhase(r.phase))}`;
						header += ` ${theme.fg("muted", `[session: ${r.sessionId}]`)}`;
						if (durationStr) header += ` ${theme.fg("dim", durationStr)}`;
						container.addChild(new Text(header, 0, 0));
						if (isError && r.errorMessage)
							container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
						if (r.thinkingBuffer) {
							container.addChild(new Spacer(1));
							container.addChild(new Text(theme.fg("muted", "─── Thinking ───"), 0, 0));
							const lines = r.thinkingBuffer.trim().split("\n");
							const recent = lines.slice(-5).join("\n");
							container.addChild(new Text(theme.fg("dim", recent), 0, 0));
						}
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
						container.addChild(new Text(theme.fg("dim", r.task), 0, 0));
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
						if (displayItems.length === 0 && !finalOutput) {
							container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
						} else {
							for (const item of displayItems) {
								if (item.type === "toolCall")
									container.addChild(
										new Text(
											theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
											0,
											0,
										),
									);
							}
							if (finalOutput) {
								container.addChild(new Spacer(1));
								container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
							}
						}
						const usageStr = formatUsageStats(r.usage, r.model);
						if (usageStr) {
							container.addChild(new Spacer(1));
							container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
						}
						return container;
					}

					let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
					if (isError && r.stopReason) text += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
					if (r.phase !== "idle") text += ` ${theme.fg("warning", formatPhase(r.phase))}`;
					text += ` ${theme.fg("muted", `[session: ${r.sessionId}]`)}`;
					if (durationStr) text += ` ${theme.fg("dim", durationStr)}`;
					if (isError && r.errorMessage) text += `\n${theme.fg("error", `Error: ${r.errorMessage}`)}`;
					if (displayItems.length === 0) {
						if (!isError || !r.errorMessage) text += `\n${theme.fg("muted", "(no output)")}`;
					} else {
						text += `\n${renderDisplayItems(displayItems, COLLAPSED_ITEM_COUNT)}`;
						if (displayItems.length > COLLAPSED_ITEM_COUNT) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
					}
					const usageStr = formatUsageStats(r.usage, r.model);
					if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
					const component = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
					component.setText(text);
					return component;
				}

				return new Text(theme.fg("muted", "(no subagent result)"), 0, 0);
			}
		});
	}

	// /subagent-dispatch prints the effective dispatch roster (the S × C
	// composition used by the gate) for the union of the factory snapshot S and
	// the execution cwd C rosters, the validation findings for both sources
	// (deduplicated by message, with an [S <cwd>] / [C <cwd>] prefix only for
	// findings unique to one side), and the "not yet active" diff of C rows that
	// still need /reload. It is registered even when startup validation fails
	// closed, so a misconfigured roster stays inspectable.
	pi.registerCommand?.("subagent-dispatch", {
		description: "Show the effective dispatch roster from subagent-isolation.json with validation findings",
		handler: async (_args, cmdCtx) => {
			const callCwd = typeof cmdCtx.cwd === "string" ? cmdCtx.cwd : factoryCwd;
			const runtimeDispatch = loadDispatchConfig(callCwd);
			const lines: string[] = [];
			if (!factoryDispatch.present && !runtimeDispatch.present) {
				lines.push(
					"No dispatch config (legacy mode): the subagent tool is not limited by a roster; dispatch inside a subagent process is still blocked by the depth lock (PI_SUBAGENT_DEPTH).",
				);
			} else {
				const managers: string[] = [];
				const seenManagers = new Set<string>();
				for (const manager of [...Object.keys(factoryDispatch.roster), ...Object.keys(runtimeDispatch.roster)]) {
					if (seenManagers.has(manager)) continue;
					seenManagers.add(manager);
					managers.push(manager);
				}
				lines.push("Dispatch roster (from subagent-isolation.json):", "");
				for (const manager of managers) {
					const composed = composeEffectiveRoster(factoryDispatch, runtimeDispatch, manager);
					lines.push(`${manager} → ${composed.length ? composed.join(", ") : "(none)"}`);
				}
				lines.push("");
				// Validation findings for both sources: identical message sets are
				// reported once without a prefix; otherwise the findings unique to one
				// side carry the [S <cwd>] / [C <cwd>] prefix.
				const sFindings = factoryDispatch.present
					? validateDispatchConfig(factoryDispatch, discoverAgents(factoryCwd, "both").agents).map(
							(finding) => finding.message,
						)
					: [];
				const cFindings = runtimeDispatch.present
					? validateDispatchConfig(runtimeDispatch, discoverAgents(callCwd, "both").agents).map(
							(finding) => finding.message,
						)
					: [];
				const sSet = new Set(sFindings);
				const cSet = new Set(cFindings);
				const identicalFindings = sSet.size === cSet.size && [...sSet].every((message) => cSet.has(message));
				const findings: string[] = [];
				const seenFindings = new Set<string>();
				if (identicalFindings) {
					for (const message of sFindings) {
						if (seenFindings.has(message)) continue;
						seenFindings.add(message);
						findings.push(message);
					}
				} else {
					for (const message of sFindings) {
						if (seenFindings.has(message)) continue;
						seenFindings.add(message);
						findings.push(cSet.has(message) ? message : `[S ${factoryCwd}] ${message}`);
					}
					for (const message of cFindings) {
						if (seenFindings.has(message)) continue;
						seenFindings.add(message);
						findings.push(`[C ${callCwd}] ${message}`);
					}
				}
				if (findings.length === 0) lines.push("Validation findings: none");
				else lines.push("Validation findings:", ...findings);
				// Rows in the on-disk C config that the S × C composition does not
				// expose yet (the file changed after the factory snapshot; /reload picks
				// it up).
				if (runtimeDispatch.present) {
					const diffs: string[] = [];
					for (const manager of Object.keys(runtimeDispatch.roster)) {
						const composed = composeEffectiveRoster(factoryDispatch, runtimeDispatch, manager);
						const diff = runtimeDispatch.roster[manager].filter((name) => !composed.includes(name));
						if (diff.length > 0) diffs.push(`${manager} → ${diff.join(", ")}`);
					}
					if (diffs.length > 0) {
						lines.push("");
						lines.push("Not yet active (in subagent-isolation.json, needs /reload):", ...diffs);
					}
				}
			}
			const text = lines.join("\n");
			// notify() defaults to the "info" severity; the explicit argument is
			// dropped so text-only output channels (print/json captures) stay exact.
			if (cmdCtx.ui?.notify) cmdCtx.ui.notify(text);
			else console.log(text);
		},
	});

	// /subagent-cancel <taskId> is the user's cancel path.
	// (Optional-call guards keep minimal mock `pi` objects in tests working.)
	pi.registerCommand?.("subagent-cancel", {
		description: "Cancel a running background subagent task (usage: /subagent-cancel <taskId>)",
		handler: async (args, cmdCtx) => {
			let taskId = (args ?? "").trim();
			if (!taskId) {
				const runningTasks = [...taskRegistry.values()].filter((t) => t.status === "running");
				// TUI with running tasks: interactive picker (Enter cancels, Esc/q
				// dismisses without doing anything). Non-TUI and the empty case keep
				// the original notify fallback.
				if (cmdCtx.hasUI && cmdCtx.mode === "tui" && runningTasks.length > 0) {
					const items: SelectItem[] = runningTasks.map((t) =>
						taskPickerItem(t.taskId, `${t.agentName}: ${truncateTaskDescription(t.task, 60)}`),
					);
					const picked = await pickTaskInteractively(cmdCtx.ui, "Cancel subagent task — select task", items);
					if (picked === undefined) return;
					taskId = picked;
				} else {
					// No argument: list the running tasks so the user knows what to cancel.
					const running = runningTasks.map((t) => t.taskId);
					const hint = running.length > 0 ? ` Running tasks: ${running.join(", ")}.` : " No running tasks.";
					cmdCtx.ui?.notify?.(`No running subagent task with id "(none)".${hint}`, "warning");
					return;
				}
			}
			if (!cancelTask(taskId, "user")) {
				cmdCtx.ui?.notify?.(`No running subagent task with id "${taskId}".`, "warning");
				return;
			}
			cmdCtx.ui?.notify?.(`Subagent task ${taskId} cancelled — killed mid-run, so its file changes may be incomplete; check what it touched.`, "info");
		},
	});

	// /subagent-cancel-all cancels every running background subagent task at once.
	// Each task goes through the shared cancelTask path (cancelledBy = "user"), so
	// the abort -> SIGTERM cascade and the per-task cancelled envelope are
	// identical to cancelling them one by one via /subagent-cancel.
	pi.registerCommand?.("subagent-cancel-all", {
		description: "Cancel all running background subagent tasks (usage: /subagent-cancel-all)",
		handler: async (_args, cmdCtx) => {
			const running = [...taskRegistry.values()].filter((t) => t.status === "running");
			if (running.length === 0) {
				cmdCtx.ui?.notify?.("No running subagent tasks to cancel.", "info");
				return;
			}
			let cancelled = 0;
			for (const task of running) {
				if (cancelTask(task.taskId, "user")) cancelled++;
			}
			cmdCtx.ui?.notify?.(`Cancelled ${cancelled} running subagent task(s) — killed mid-run, so their file changes may be incomplete; check what they touched.`, "info");
		},
	});

	// /subagent-config is the single unified interactive config entry: edit an
	// agent's name/description/tools/skills/body/model/thinking, or manage the
	// $models list. (The former /subagent-models command was removed —
	// model/thinking are fields of this unified entry, so a separate command
	// was redundant.)
	pi.registerCommand?.("subagent-config", {
		description:
			"Configure a subagent interactively: description, tools, skills, body, model & thinking, available model list (usage: /subagent-config [agent])",
		handler: async (args, cmdCtx) => {
			// Same non-TUI fallback as /subagent-cancel: usage warning, no dialogs.
			if (!cmdCtx.hasUI || cmdCtx.mode !== "tui") {
				cmdCtx.ui?.notify?.("/subagent-config requires TUI mode (interactive config editor).", "warning");
				return;
			}
			const { agents } = discoverAgents(cmdCtx.cwd, "both");
			const agentName = (args ?? "").trim() || undefined;
			// 零 agent 不早退：editAgentConfig 的 picker 退化为仅含 $models 管理
			// 入口（清单 8），未知 agentName 由 editAgentConfig 报错。
			await editAgentConfig({ ui: adaptModelConfigEditorUI(cmdCtx.ui), cwd: cmdCtx.cwd, agents, agentName });
		},
	});

	// Read-back belongs to the user only: /subagent-result <taskId> prints the
	// full final assistant text of a finished background subagent task. The
	// notification card stays minimal on purpose; the full result lives in the
	// task's session file under subagent-sessions/<taskId>/.
	pi.registerCommand?.("subagent-result", {
		description: "Show the full final result of a background subagent task (usage: /subagent-result <taskId>)",
		handler: async (args, cmdCtx) => {
			let taskId = (args ?? "").trim();
			if (!taskId) {
				// TUI: interactive picker over the most recent finished tasks (Enter
				// opens the same viewer as the with-argument path below, Esc/q
				// dismisses without doing anything). Non-TUI keeps the usage hint.
				if (cmdCtx.hasUI && cmdCtx.mode === "tui") {
					const recent = listViewableFinishedTasks(5);
					if (recent.length === 0) {
						cmdCtx.ui?.notify?.("No finished subagent tasks.", "warning");
						return;
					}
					const items: SelectItem[] = recent.map((r) => taskPickerItem(r.taskId, `${r.agentName} · ${STATUS_WORDS[r.status]}`));
					const picked = await pickTaskInteractively(cmdCtx.ui, "Subagent result — select task", items);
					if (picked === undefined) return;
					taskId = picked;
				} else {
					cmdCtx.ui?.notify?.("Usage: /subagent-result <taskId> — show a subagent's full result.", "warning");
					return;
				}
			}
			// Refuse mid-flight reads: while the task is in the registry its
			// session file only holds a partial snapshot.
			if (taskRegistry.has(taskId)) {
				cmdCtx.ui?.notify?.(`Task still running — view it after it finishes: ${taskId}`, "warning");
				return;
			}
			const file = findSessionFile(taskId);
			if (!file) {
				cmdCtx.ui?.notify?.(`No task record for: ${taskId}`, "warning");
				return;
			}
			const text = extractSessionTranscript(file);
			if (!text) {
				cmdCtx.ui?.notify?.(`Task has no final output (no assistant text was produced; it may have been terminated): ${taskId}\nSession file: ${file}`, "warning");
				return;
			}
			// pi discards a command handler's return value, so the full text is
			// shown in a fullscreen read-only viewer (same pattern as the
			// summarize example); outside the TUI fall back to console.log.
			if (cmdCtx.hasUI && cmdCtx.mode === "tui") {
				// Mounted as a fullscreen overlay, NOT the default editorContainer
				// slot: the dock treats that slot as a layout leaf (render-only, no
				// updateLayout) and clips its bottom; an overlay composites over the
				// whole screen, capped at the terminal height by maxHeight.
				// Read-only viewer: wrapped so its prompt span is not read as `blocked`.
				await withNonBlockingPrompt(() =>
					cmdCtx.ui.custom(
						(tui, theme, _kb, done) => {
							const viewer = createResultViewer({ text, taskId, theme, tui, onClose: () => done(undefined) });
							return viewer.component;
						},
						{ overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-left", margin: 0 } },
					),
				);
			} else {
				console.log(`\n[subagent-result] taskId: ${taskId}\n\n${text}\n`);
			}
		},
	});

	// /subagent-watch <taskId> opens a live fullscreen viewer for a RUNNING
	// background subagent task (issue #1): the view re-reads the task's live
	// in-memory result every 1000ms, so new assistant text, tool calls/results
	// and streaming deltas are visible long before the task finishes. Only
	// running tasks are served — finished results stay with /subagent-result.
	pi.registerCommand?.("subagent-watch", {
		description: "Watch a running background subagent task live (usage: /subagent-watch <taskId>)",
		handler: async (args, cmdCtx) => {
			let taskId = (args ?? "").trim();
			const isTui = cmdCtx.hasUI && cmdCtx.mode === "tui";
			if (!taskId) {
				if (!isTui) {
					cmdCtx.ui?.notify?.("Usage: /subagent-watch <taskId> — watch a running subagent task live.", "warning");
					return;
				}
				// No argument: picker over the RUNNING tasks only (same shape as the
				// /subagent-cancel picker); Enter opens the watch viewer for the
				// selection, Esc/q dismisses without doing anything.
				const runningTasks = [...taskRegistry.values()].filter((t) => t.status === "running");
				if (runningTasks.length === 0) {
					cmdCtx.ui?.notify?.("No running subagent tasks to watch.", "warning");
					return;
				}
				const items: SelectItem[] = runningTasks.map((t) =>
					taskPickerItem(t.taskId, `${t.agentName}: ${truncateTaskDescription(t.task, 60)}`),
				);
				const picked = await pickTaskInteractively(cmdCtx.ui, "Watch subagent task — select task", items);
				if (picked === undefined) return;
				taskId = picked;
			}
			if (!isTui) {
				// Live view needs the overlay compositor; outside the TUI the locked
				// taskId line goes to stdout instead.
				console.log(`[subagent-watch] taskId: ${taskId} — live view requires TUI mode.`);
				return;
			}
			// Running tasks only: a finished / cancelled / unknown taskId must not
			// open the viewer (locked warning; /subagent-result serves finished
			// tasks).
			const task = taskRegistry.get(taskId);
			if (!task || task.status !== "running") {
				cmdCtx.ui?.notify?.(
					`Task not running — /subagent-watch shows running tasks only: ${taskId}. Use /subagent-result for finished tasks.`,
					"warning",
				);
				return;
			}
			// Mounted as a fullscreen overlay, same mount options as
			// /subagent-result (see createResultViewer for why overlay). Read-only
			// viewer: wrapped so its prompt span is not read as `blocked`.
			await withNonBlockingPrompt(() =>
				cmdCtx.ui.custom(
					(tui, theme, _kb, done) =>
						createWatchViewer({
							taskId,
							taskText: task.task,
							live: task.liveResult,
							theme,
							tui,
							onClose: () => done(undefined),
						}).component,
					{ overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-left", margin: 0 } },
				),
			);
		},
	});

	// /subagent-web [taskId] opens the process-wide live subagent viewer (a
	// loopback HTTP server serving a self-contained page) in the browser.
	// --stop closes the server, --no-open only reveals the URL. The server
	// starts lazily on first use (never at factory time) and the separate
	// session_shutdown handler below closes it idempotently.
	pi.registerCommand?.("subagent-web", {
		description: "Open the live subagent web view in the browser (usage: /subagent-web [taskId] [--stop] [--no-open])",
		handler: async (args, cmdCtx) => {
			const words = (args ?? "").trim().split(/\s+/).filter(Boolean);
			const stop = words.includes("--stop");
			const noOpen = words.includes("--no-open");
			const taskId = words.find((word) => !word.startsWith("--"));
			const isTui = !!cmdCtx.hasUI && cmdCtx.mode === "tui";

			if (stop) {
				const handle = getGlobalServer();
				if (handle) await handle.close();
				if (isTui) cmdCtx.ui?.notify?.("Subagent web server stopped.", "info");
				else console.log("Subagent web server stopped.");
				return;
			}

			const handle = await ensureSubagentWebServer(cmdCtx);

			if (taskId !== undefined) {
				let sessionDir: string | null = null;
				try {
					sessionDir = getSubagentSessionDir(taskId);
				} catch {
					sessionDir = null;
				}
				if (!UUID_PATTERN.test(taskId) || sessionDir === null || !fs.existsSync(sessionDir)) {
					// Non-TUI (print/json) normally has no ui, so a ui-only warning would
					// be invisible and look like success; console.warn keeps it visible.
					const warning = `No subagent session found for taskId: ${taskId}`;
					if (isTui) cmdCtx.ui?.notify?.(warning, "warning");
					else console.warn(warning);
					return;
				}
			}

			const url = taskId === undefined ? `${handle.url}#/` : `${handle.url}#/t/${taskId}`;

			if (!isTui) {
				// The no-taskId line is locked verbatim by the command contract tests;
				// with a taskId, deep-link straight to that task's route.
				console.log(
					taskId === undefined ? `[subagent-web] ${handle.url}` : `[subagent-web] ${handle.url}#/t/${taskId}`,
				);
				return;
			}
			if (noOpen) {
				cmdCtx.ui?.notify?.(`Web view: ${url}`, "info");
				return;
			}

			// Platform opener, best-effort: a sync throw, an async "error" or a
			// non-zero exit falls back to notifying the URL (never an uncaught
			// error out of the command handler).
			// Guard: a process may emit both "error" and a non-zero "exit", which
			// must still produce at most one fallback notification.
			openWebUrl(
				url,
				(m, k) => cmdCtx.ui?.notify?.(m, k as "info" | "warning" | "error"),
				(m) => console.warn(m),
			);
		},
	});

	// Inject the discovered subagent roster (name — description + source) into
	// the main agent's system prompt so it knows what it can delegate without a
	// hand-written agent list in its prompt. Built lazily on the first trigger
	// (ctx.cwd is unavailable at factory time) and cached in this closure, so
	// mid-session agent file edits do not change the injection; /reload
	// re-executes the factory, giving a fresh closure that rebuilds it.
	// A future config-editing command running in this same factory scope may
	// reset the cache to null to have the injection rebuilt on the next turn.
	let agentPromptInjection: string | null = null;
	pi.on?.("before_agent_start", async (event, ctx) => {
		// Startup validation failed closed (blocking findings in the factory
		// snapshot): the roster is untrustworthy, so inject nothing at all —
		// same-source判定 as the registration gate.
		if (factoryValidationBlocked) return undefined;
		// List mode: inject only the agents on this process's effective roster
		// (the S x C intersection at main depth, PI_SUBAGENT_ALLOWED inside a
		// subagent); an empty roster injects nothing. Rebuilt per trigger (the
		// roster comes from the env/config, not from the cached agent files).
		if (typeof ctx.cwd === "string") {
			const runtimeDispatch = loadDispatchConfig(ctx.cwd);
			if (factoryDispatch.present || runtimeDispatch.present) {
				const allowed =
					parseEnvInt(process.env.PI_SUBAGENT_DEPTH, 0) >= 1
						? parseAllowedList(process.env.PI_SUBAGENT_ALLOWED)
						: composeEffectiveRoster(factoryDispatch, runtimeDispatch, "main");
				if (allowed.length === 0) return undefined;
				let injection = "";
				try {
					injection = buildAgentPromptInjection(ctx.cwd, "both", new Set(allowed));
				} catch {
					injection = "";
				}
				if (!injection) return undefined;
				return { systemPrompt: `${event.systemPrompt}\n\n${injection}` };
			}
		}
		// Depth guard: inside a subagent process (depth >= 1) the subagent tool
		// surface does not exist, so injecting the roster would be pure pollution.
		if (parseEnvInt(process.env.PI_SUBAGENT_DEPTH, 0) >= 1) return undefined;
		if (agentPromptInjection === null) {
			// "Attempted" sentinel: the first trigger settles the cache whether the
			// build succeeds or not. A missing/invalid ctx.cwd or a build failure
			// settles to "" (silent skip), so the empty state is attempted only
			// once and later triggers never rethrow or rebuild.
			try {
				agentPromptInjection =
					typeof ctx.cwd === "string" ? buildAgentPromptInjection(ctx.cwd, "both") : "";
			} catch {
				agentPromptInjection = "";
			}
		}
		if (!agentPromptInjection) return undefined;
		return { systemPrompt: `${event.systemPrompt}\n\n${agentPromptInjection}` };
	});

	// ---- Program status shadow events (best-effort; never throw) ----
	// The shadow is an approximation of core's ProgramStatusReporter: same
	// transitions, driven by the same events, minus core's private state.
	// pi 1.0.x's ExtensionAPI types predate `compaction_end` and
	// `agent_settled.aborted` while 1.8.0 emits both, so these handlers register
	// through a loose signature instead of raising the peer minimum for two
	// optional fields.
	type RexStatusEvent = {
		aborted?: boolean;
		reason?: string;
		errorMessage?: string;
		message?: { role?: string; stopReason?: string; errorMessage?: string };
	};
	const onRexStatusEvent = pi.on?.bind(pi) as unknown as
		| ((event: string, handler: (event: RexStatusEvent, ctx: { mode?: string }) => void) => unknown)
		| undefined;
	// Error text goes into the status message, which must stay single-line.
	const rexErrorLine = (text: string | undefined): string | undefined => {
		const line = (text ?? "").replace(/\s+/g, " ").trim();
		return line || undefined;
	};
	// Local mirror of `agent_settled` -> runActive=false, so compaction_end can
	// tell "core will report this run" from "core is resting".
	let rexRunActive = false;

	onRexStatusEvent?.("agent_start", (_event, ctx) => {
		try {
			rexMode = ctx.mode;
			rexRunActive = true;
			rexStatusReporter.setRunActive(true);
		} catch {
			/* status reporting must never break a run */
		}
	});

	onRexStatusEvent?.("message_end", (event, ctx) => {
		try {
			rexMode = ctx.mode;
			if (event.message?.role !== "assistant") return;
			// Core's runResult: an errored turn rests in `error` (with the first
			// line of the error), everything else in `done`.
			if (event.message.stopReason === "error") {
				rexStatusReporter.setResting("error", rexErrorLine(event.message.errorMessage));
			} else {
				rexStatusReporter.setResting("done");
			}
		} catch {
			/* status reporting must never break a run */
		}
	});

	onRexStatusEvent?.("compaction_start", (_event, ctx) => {
		try {
			rexMode = ctx.mode;
			rexStatusReporter.setCompacting(true);
		} catch {
			/* status reporting must never break a run */
		}
	});

	onRexStatusEvent?.("compaction_end", (event, ctx) => {
		try {
			// Always clear the compacting shadow first: core owned the status for
			// the whole phase, so we must be allowed to re-write afterwards.
			rexStatusReporter.setCompacting(false);
			rexMode = ctx.mode;
			// While a run is active core itself reports it; only an idle
			// compaction updates the resting state.
			if (rexRunActive) return;
			if (event.aborted) {
				rexStatusReporter.setResting("idle");
			} else if (event.reason === "manual") {
				rexStatusReporter.setResting(
					event.errorMessage ? "error" : "done",
					rexErrorLine(event.errorMessage),
				);
			}
		} catch {
			/* status reporting must never break a run */
		}
	});

	onRexStatusEvent?.("agent_settled", (event, ctx) => {
		try {
			rexMode = ctx.mode;
			// Order matters: an aborted run rests in `idle`, a completed one keeps
			// whatever message_end decided. Settle the run only after that.
			if (event.aborted) rexStatusReporter.setResting("idle");
			rexRunActive = false;
			rexStatusReporter.setRunActive(false);
		} catch {
			/* status reporting must never break a run */
		}
	});

	// Only dialogs opened by extensions are observable; pi's built-in dialogs
	// have no event (documented blind spot). Nested/overlapping prompts collapse
	// into one outer span, so count them.
	onRexStatusEvent?.("ui_prompt_start", (_event, ctx) => {
		try {
			rexMode = ctx.mode;
			// Our own read-only viewers emit this pair too (see
			// withNonBlockingPrompt) but do not make core report `blocked`.
			if (rexNonBlockingPromptDepth > 0) return;
			rexStatusReporter.beginBlocked();
		} catch {
			/* status reporting must never break a run */
		}
	});

	onRexStatusEvent?.("ui_prompt_end", (_event, ctx) => {
		try {
			rexMode = ctx.mode;
			if (rexNonBlockingPromptDepth > 0) return;
			rexStatusReporter.endBlocked();
		} catch {
			/* status reporting must never break a run */
		}
	});

	// Kill all in-flight background subagents when the session goes away
	// (quit / reload / session switch).
	pi.on?.("session_shutdown", async () => {
		for (const task of taskRegistry.values()) {
			if (task.status === "running") {
				task.status = "killed_on_shutdown";
				task.abortController.abort();
			}
			// Escalation backstop: the abort cascade above only reaches procs whose
			// runSingleAgent registered killProc; hand-registered tasks and the
			// pre-spawn window still need SIGTERM delivered explicitly here. The
			// in-process 5s SIGKILL escalation timer inside runSingleAgent never
			// fires when the main process quits right after shutdown — a
			// SIGTERM-ignoring child would be orphaned. An immediate SIGKILL here
			// is equally wrong: the child pi would die before reaping its own
			// detached grandchildren. So: SIGTERM first, then a detached helper
			// that SIGKILLs after the grace period and therefore outlives this
			// exiting process — including for already-cancelled tasks still
			// inside their SIGTERM grace window.
			const proc = task.proc;
			if (proc && proc.exitCode === null && proc.signalCode === null) {
				try {
					proc.kill("SIGTERM");
				} catch {
					/* ignore ESRCH */
				}
				spawnShutdownEscalationHelper(proc);
			}
		}
		// Drop the status bridge's bookkeeping: the tasks above are being killed
		// and the terminal should not be left reporting `working` for them.
		try {
			rexStatusReporter.reset();
		} catch {
			/* status reporting must never break shutdown */
		}
	});

	// Close the process-wide web viewer server when the session goes away.
	// Idempotent (the singleton may be absent when /subagent-web was never
	// used) and intentionally separate from the task-teardown handler above so
	// a server close failure can never affect the subagent kill cascade.
	pi.on?.("session_shutdown", async () => {
		try {
			await getGlobalServer()?.close();
		} catch {
			/* best-effort: shutdown must never throw */
		}
	});

	// Render [subagent-result] notifications as a minimal card: the full result
	// text stays in the envelope content (LLM context) but is NOT rendered in
	// the UI; the user can read it with /subagent-result <taskId>.
	pi.registerMessageRenderer?.("subagent-result", (message, _options, theme) => {
		try {
			const details = message.details as SubagentResultDetails | undefined;
			const status = details?.status ?? "";
			const isOk = status === STATUS_WORDS.success;
			const icon = isOk ? theme.fg("success", "✓") : theme.fg("error", "✗");
			let text = `${icon} ${theme.fg("toolTitle", theme.bold(details?.agent ?? "subagent"))}`;
			if (status) text += ` ${theme.fg(isOk ? "success" : "error", status)}`;
			if (details?.taskId) text += ` ${theme.fg("muted", `(taskId: ${details.taskId})`)}`;
			const usageStr = details ? formatUsageStats(details.usage) : "";
			if (usageStr) text += ` ${theme.fg("dim", usageStr)}`;
			// durationMs is typed as a number and 0 is a valid duration, so the
			// presence check must not be falsy-based; old-shape details without
			// it simply omit the duration.
			if (typeof details?.durationMs === "number" && Number.isFinite(details.durationMs))
				text += ` ${theme.fg("dim", `Duration: ${formatDuration(details.durationMs)}`)}`;
			if (details?.taskId) text += `\n${theme.fg("muted", `View full result: /subagent-result ${details.taskId}`)}`;
			// Background tint mirrors the dispatch-receipt tool rows: success and
			// failure reuse the tool-row colors; timeout, cancelled and unknown
			// states fall back to the neutral pending tint.
			const bg = isOk ? "toolSuccessBg" : status === STATUS_WORDS.failure ? "toolErrorBg" : "toolPendingBg";
			const box = new Box(1, 0, (s) => theme.bg(bg, s));
			box.addChild(new Text(text, 0, 0));
			return box;
		} catch {
			// Rendering must never break the session; fall back to raw content.
			return new Text(typeof message.content === "string" ? message.content : "", 0, 0);
		}
	});
}
