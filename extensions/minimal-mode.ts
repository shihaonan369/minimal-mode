/**
 * Task-oriented minimal tool rendering and chronological execution segments.
 * Calls share one collapsible tree; its current step animates in place.
 * Errors and warnings stay under their owning node instead of separate blocks.
 * Thinking uses the same activity heading through Pi's display-only Markdown API.
 * While a step is live, its heading stays open on a window of actual content
 * (the newest reasoning, a running call's input and streamed output); once the
 * step finishes the window folds back to the heading. Ctrl+O shows everything.
 * Editor and footer styling remain outside this extension.
 *
 * The calling model supplies an optional per-call description, displayed as
 * the title. No extra model request or language-specific prompt is needed.
 * The tree opens by default; a click (or Ctrl+O) swaps it for the complete
 * native arguments, diffs and built-in result view.
 * Execution, result schemas, prompt metadata and argument preparation remain
 * those of Pi's built-in tools. Old calls without descriptions still render.
 */
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	highlightCode,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionEntry,
	type Theme,
	type ToolDefinition,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Container, Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { homedir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { Type, type Static } from "typebox";

const titleGuideline =
	"Include description on each call: a short, specific task title explaining the purpose of this operation, not merely the command or tool name. Put description before the other arguments when possible.";

const codemodeTitleGuideline =
	"For each codemode call, begin the script with // description: <short, specific task title describing the purpose of this operation>. This comment is shown as the task title. If using // @options:, keep @options on the first line and put the description comment on the next line. Keep the input raw JavaScript, not JSON.";

/** Read display metadata only from leading comments, never from script strings. */
function codemodeTitle(code: unknown): string {
	if (typeof code !== "string") return "";
	for (const line of code.split(/\r?\n/)) {
		const comment = line.trim();
		if (!comment) continue;
		if (!comment.startsWith("//")) break;
		const title = /^\/\/\s*description:\s*(.*)$/.exec(comment);
		if (title) return oneLine(title[1]);
	}
	return "";
}

function oneLine(value: unknown): string {
	return typeof value === "string"
		? stripVTControlCharacters(value).replace(/[\x00-\x1f\x7f\s]+/g, " ").trim()
		: "";
}

function shortenPath(path: string): string {
	const home = homedir();
	return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

function fallbackTitle(args: Record<string, unknown>): string {
	const path = oneLine(args.path);
	const pattern = oneLine(args.pattern);
	if (pattern && path) return `${pattern} · ${shortenPath(path)}`;
	return pattern || (path ? shortenPath(path) : "…");
}

/** Render the actual values without truncating commands, file contents or edits. */
function formatArguments(args: Record<string, unknown>): string {
	return Object.entries(args)
		.filter(([key, value]) => key !== "description" && value !== undefined)
		.map(([key, value]) => {
			const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
			return text.includes("\n") ? `${key}:\n${text}` : `${key}: ${text}`;
		})
		.join("\n");
}

function collapsedError(name: string, output: string): string {
	const lines = output.split("\n").map(oneLine).filter(Boolean);
	const last = lines.at(-1);
	if (name !== "bash" || !last) return lines[0] || "✗";
	// Pi appends the shell outcome *after* combined stdout/stderr. Preserve
	// that fact; the preceding output is useful context, not a guaranteed cause.
	if (!/^Command exited with code -?\d+$/.test(last)) return last;
	const context = lines.slice(0, -1).findLast(line => line !== "(no output)" && !line.startsWith("[Showing "));
	return context ? `${last} · ${context}` : last;
}

function registerMinimalTool<P extends Type.TProperties, D, S>(
	pi: ExtensionAPI,
	tool: ToolDefinition<Type.TObject<P>, D, S>,
): void {
	// Extend the original schema, preserving all its options and required fields.
	const parameters = {
		...tool.parameters,
		properties: {
			description: Type.Optional(Type.String({
				description: "Short task title describing the purpose of this particular operation. Shown to the user while the tool runs.",
			})),
			...tool.parameters.properties,
		},
	} as Type.TObject;

	pi.registerTool<typeof parameters, D, S>({
		...tool,
		parameters,
		renderShell: "default",
		promptGuidelines: [...(tool.promptGuidelines ?? []), titleGuideline],
		// Keep the built-in compatibility preparation (notably legacy edit calls).
		prepareArguments: tool.prepareArguments
			? (args) => tool.prepareArguments!(args) as Static<typeof parameters>
			: undefined,
		async execute(toolCallId, args, signal, onUpdate, ctx) {
			// Description is display metadata, never part of the operation itself.
			const { description: _description, ...input } = args;
			return tool.execute(toolCallId, input as Static<Type.TObject<P>>, signal, onUpdate, ctx);
		},
		renderCall(args, theme, context) {
			const component = context.lastComponent instanceof Container ? context.lastComponent : new Container();
			component.clear();
			const title = oneLine(args.description) || fallbackTitle(args);
			component.addChild(new Text(
				`${theme.fg("toolTitle", theme.bold(tool.name))} ${theme.fg("accent", title)}`,
				0, 0,
			));
			if (context.expanded) {
				component.addChild(new Text(`\n${theme.fg("muted", formatArguments(args))}`, 0, 0));
			}
			return component;
		},
		renderResult(result, options, theme, context) {
			if (options.expanded) {
				// Do not pass our collapsed component as the native renderer's cache:
				// different built-in slots expect different component classes.
				if (tool.renderResult) {
					return tool.renderResult(result, options, theme, {
						...context,
						args: context.args as Static<Type.TObject<P>>,
						lastComponent: undefined,
					});
				}
				const output = result.content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
				return new Text(theme.fg(context.isError ? "error" : "toolOutput", output), 0, 0);
			}

			const component = new Container();
			if (context.isError) {
				const output = result.content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
				component.addChild(new Text(theme.fg("error", `↳ ${collapsedError(tool.name, output)}`), 0, 0));
			}

			// Keep important native warnings visible, even with output collapsed.
			const details = result.details as {
				truncation?: { truncated?: boolean };
				fullOutputPath?: string;
				resultLimitReached?: number | boolean;
				matchLimitReached?: number;
				entryLimitReached?: number;
				linesTruncated?: boolean;
				imageUnsupportedByModel?: string;
			} | undefined;
			const notices: string[] = [];
			if (details?.truncation?.truncated) notices.push("Output truncated");
			if (details?.linesTruncated) notices.push("Lines truncated");
			const limit = details?.resultLimitReached || details?.matchLimitReached || details?.entryLimitReached;
			if (limit) notices.push(typeof limit === "number" ? `Result limit (${limit})` : "Result limit reached");
			if (details?.fullOutputPath) notices.push(`Full output: ${details.fullOutputPath}`);
			if (details?.imageUnsupportedByModel) notices.push(`${details.imageUnsupportedByModel}: ⚠ image`);
			if (notices.length) component.addChild(new Text(theme.fg("warning", `↳ ${notices.join(" · ")}`), 0, 0));
			return component;
		},
	});
}

/** Codemode keeps its raw-JavaScript schema and execution; only its view changes. */
function minimalCodemodeRenderers(native: ToolRenderers | undefined): ToolRenderers {
	return {
		renderShell: "default",
		renderCall(args, theme, context) {
			const component = new Container();
			const code = (args as { code?: unknown })?.code;
			const title = codemodeTitle(code);
			component.addChild(new Text(
				`${theme.fg("toolTitle", theme.bold("codemode"))}${title ? ` ${theme.fg("accent", title)}` : ""}`,
				0, 0,
			));
			if (context.expanded && typeof code === "string") {
				component.addChild(new Text(highlightCode(code.replace(/\t/g, "    "), "javascript").join("\n"), 0, 0));
			}
			return component;
		},
		renderResult(result, options, theme, context) {
			if (options.expanded && native?.renderResult) {
				return native.renderResult(result, options, theme, { ...context, lastComponent: undefined });
			}
			const output = result.content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
			if (options.expanded) {
				return new Text(theme.fg(context.isError ? "error" : "toolOutput", output), 0, 0);
			}
			const component = new Container();
			if (context.isError) {
				// Codemode puts an execution header and partial output before the error.
				// Prefer the actual failure rather than summarizing "Script failed".
				const lines = output.split("\n").map(oneLine).filter(Boolean);
				const errorIndex = lines.findIndex((line) => line.startsWith("Script error:"));
				const scriptError = errorIndex < 0 ? "" : lines[errorIndex] === "Script error:"
					? lines[errorIndex + 1] || lines[errorIndex] : lines[errorIndex];
				const summary = scriptError
					|| lines.find((line) => !/^(Script (completed|failed)$|Wall time |Output:$)/.test(line))
					|| "✗";
				component.addChild(new Text(theme.fg("error", `↳ ${summary}`), 0, 0));
			}
			const details = result.details as { fullOutputPath?: string } | undefined;
			if (details?.fullOutputPath) {
				component.addChild(new Text(theme.fg("warning", `↳ 完整输出: ${details.fullOutputPath}`), 0, 0));
			}
			return component;
		},
	};
}

type Operation = {
	id: string;
	name: string;
	args: Record<string, unknown>;
	status: "pending" | "running" | "ok" | "error" | "cancelled";
	startedAt?: number;
	/** Newest streamed output of a running call, shown until the result settles. */
	partial?: string;
	/** Collapsed error/warning content belongs to this node, not a second block. */
	notices?: Component;
};
type ExecutionGroup = {
	title: string;
	calls: Operation[];
	status: "running" | "completed" | "aborted" | "error";
	refresh?: () => void;
};
const groupedTools = new Set(["read", "bash", "edit", "write", "find", "grep", "ls", "codemode"]);
const scanFrames = ["▰▱▱", "▱▰▱", "▱▱▰", "▱▰▱"];
const animationIntervalMs = 120;
/** Lines of live content kept under a running heading. */
const liveWindowLines = 8;
const liveInputLines = 4;

function operationTitle(call: Operation): string {
	return oneLine(call.args.description) || (call.name === "codemode" ? codemodeTitle(call.args.code) : "")
		|| fallbackTitle(call.args);
}

/**
 * Newest lines of a Markdown body, kept renderable when the cut lands inside a
 * fenced block: reopen the block the window starts in and close one still open.
 */
function markdownTail(markdown: string, limit: number): string[] {
	const lines = markdown.replace(/\r\n/g, "\n").split("\n");
	const fence = /^\s{0,3}(`{3,}|~{3,})/;
	let open: string | undefined;
	const outside: (string | undefined)[] = [];
	for (const line of lines) {
		outside.push(open);
		const match = fence.exec(line);
		if (match) open = open === undefined ? line : undefined;
	}
	let end = lines.length;
	while (end > 0 && !lines[end - 1].trim()) end--;
	const start = Math.max(0, end - limit);
	const window = [ ...(start > 0 || outside[start] ? ["⋯"] : []), ...(outside[start] ? [outside[start]] : []), ...lines.slice(start, end) ];
	if (open !== undefined) window.push(fence.exec(open)![1]);
	return window;
}

/** What a running call is doing: its input, then the newest streamed output. */
function livePreview(call: Operation, width: number, theme: Theme): string[] {
	const input = call.args;
	const source = typeof input.command === "string" ? input.command : typeof input.code === "string" ? input.code : formatArguments(input);
	const inputLines = source.split("\n");
	const rows = inputLines.length > liveInputLines
		? [...inputLines.slice(0, liveInputLines - 1), "…"] : inputLines;
	const output = (call.partial ?? "").split("\n");
	while (output.length && !output.at(-1)!.trim()) output.pop();
	const budget = liveWindowLines - rows.length;
	const tail = budget > 0 ? output.slice(-budget) : [];
	if (tail.length < output.length) rows.push("…");
	rows.push(...tail);
	return rows
		.filter((line) => line.trim())
		.map((line) => truncateToWidth(theme.fg("muted", stripVTControlCharacters(line)), Math.max(1, width)));
}

function compactComponent(render: (width: number) => string[]): Component {
	return { render, invalidate() {} };
}

const foldedThinkingLabel = "┆ Thinking ▸";
const runTitleFallback = "Run";

/** One heading language for thinking, tool activity and execution status. */
function activityHeading(title: string, suffix: string, theme: Theme, color: "muted" | "warning" = "muted"): string {
	return `${theme.fg("accent", "┆ ")}${theme.italic(theme.fg("thinkingText", theme.bold(title)))} ${theme.fg(color, suffix)}`;
}

/** All state is view-only. No session messages, arguments or results are rewritten. */
function createExecutionLayout(pi: ExtensionAPI) {
	let ui: ExtensionContext["ui"] | undefined;
	let current: ExecutionGroup | undefined;
	let startedAt = 0;
	let streamingThinking = false;
	let active = false;
	let promptTitle: string | undefined;
	let enabled = true;
	let assistantBoundarySeen = false;
	const rowRefresh = new Map<string, () => void>();
	// The declaration cursor can already be beyond a native row while an
	// earlier group is still executing (mixed batches, including parallel ones).
	const executing = new Set<ExecutionGroup>();
	let tick: ReturnType<typeof setInterval> | undefined;
	const operations = new Map<string, { group: ExecutionGroup; call: Operation }>();
	const empty = () => new Container();
	const elapsed = (since = startedAt) => `${Math.floor(Math.max(0, Date.now() - since) / 1000)}s`;
	const scan = () => scanFrames[Math.floor(Math.max(0, Date.now() - startedAt) / animationIntervalMs) % scanFrames.length];
	const stopTicker = () => { if (tick) clearInterval(tick); tick = undefined; };

	pi.registerMarkdownTransformer((markdown, context) => {
		if (!enabled || context.messageType !== "assistant-thinking" || !markdown.trim()) return markdown;
		const live = active && context.isStreaming && streamingThinking && !current?.calls.length;
		const detail = Boolean(ui?.getToolsExpanded());
		const suffix = live ? `▾ ${scan()} reasoning · ${elapsed()}` : detail ? "▾" : "▸";
		const heading = ui ? activityHeading("Thinking", suffix, ui.theme) : `┆ **Thinking** ${suffix}`;
		// Live reasoning shows its newest lines; finished reasoning folds to the
		// heading until Ctrl+O asks for the complete native body.
		const body = detail ? markdown.replace(/\r\n/g, "\n").split("\n") : live ? markdownTail(markdown, liveWindowLines) : [];
		if (!body.length) return heading;
		// A blockquote keeps native Markdown, fences, lists and wrapping intact.
		// This decorates only provider-supplied thinking: no injected messages,
		// persisted placeholders, private component patches or bottom widgets.
		return `${heading}\n\n${body.map((line) => `> ${line}`).join("\n")}`;
	}, { messageTypes: ["assistant-thinking"] });

	// Streaming updates repeat prior blocks, and execution_start repeats the
	// declaration. Apply each native row boundary once, in declaration order.
	const nativeBoundaries = new Set<string>();
	function observeCall(id: string, name: string, args: Record<string, unknown>) {
		if (!id || !name) return;
		if (!groupedTools.has(name)) {
			if (!nativeBoundaries.has(id)) { nativeBoundaries.add(id); finishSegment(); }
			return;
		}
		const existing = operations.get(id);
		if (existing) { existing.call.args = args; return existing; }
		const call: Operation = { id, name, args, status: "pending" };
		const group: ExecutionGroup = current ??= { title: operationTitle(call), calls: [], status: "running" };
		if (!group.calls.length) group.title = operationTitle(call);
		group.status = "running";
		group.calls.push(call);
		const operation = { group, call };
		operations.set(id, operation);
		return operation;
	}

	function finishSegment(): void {
		// A display boundary is not an execution result.
		current = undefined;
	}

	function observe(message: { role: string; content?: unknown }): void {
		if (message.role !== "assistant" || !Array.isArray(message.content)) return;
		if (!assistantBoundarySeen && message.content.some((block) =>
			(block.type === "text" && block.text.trim()) || (block.type === "thinking" && block.thinking.trim()))) {
			// Pi renders the assistant's own content before its tool calls. Never
			// move a later call above intervening reasoning, even on history replay.
			if (!current?.calls.length || current.status !== "running") current = undefined;
			assistantBoundarySeen = true;
		}
		for (const block of message.content) {
			if (block.type === "toolCall") observeCall(block.id, block.name, block.arguments ?? {});
		}
	}

	function rebuild(entries: SessionEntry[], liveCalls?: Map<string, Operation>): ExecutionGroup | undefined {
		operations.clear();
		executing.clear();
		nativeBoundaries.clear();
		current = undefined;
		for (const entry of entries) {
			if (entry.type !== "message") continue;
			const message = entry.message;
			if (message.role === "user" || message.role === "custom") {
				const content = message.content;
				const title = typeof content === "string" ? content : content.filter((item) => item.type === "text").map((item) => item.text).join(" ");
				current = { title: oneLine(title) || "Run", calls: [], status: "completed" };
			} else if (message.role === "assistant") {
				nativeBoundaries.clear();
				assistantBoundarySeen = false;
				observe(message);
				if (current?.status === "running" && (message.stopReason === "aborted" || message.stopReason === "error")) {
					current.status = message.stopReason;
				}
			} else if (message.role === "toolResult") {
				const operation = operations.get(message.toolCallId);
				if (operation) settle(operation, message.isError);
			}
		}
		// A pending historical call may have been interrupted before producing a result.
		for (const { call, group } of operations.values()) {
			if (call.status !== "pending") continue;
			const live = liveCalls?.get(call.id);
			if (live && (live.status === "running" || live.status === "pending")) {
				call.status = live.status;
				call.startedAt = live.startedAt;
				if (call.status === "running") executing.add(group);
				continue;
			}
			call.status = "cancelled";
			if (group.status !== "error") group.status = "aborted";
		}
		const tail = current;
		current = undefined;
		return tail;
	}

	function restore(ctx: ExtensionContext): void {
		enabled = ctx.mode === "tui";
		if (!enabled) return;
		stopTicker();
		ui = ctx.ui;
		active = false;
		promptTitle = undefined;
		rebuild(ctx.sessionManager.buildContextEntries());
		ui.setHiddenThinkingLabel(foldedThinkingLabel);
		ui.setWidget("minimal-mode", undefined);
		ui.setStatus("minimal-mode", undefined);
		// /reload rebuilds tool components BEFORE session_start. Their resolver
		// must already be self-rendered, then refresh once history is available.
		for (const refresh of rowRefresh.values()) refresh();
	}

	function summary(group: ExecutionGroup, expanded: boolean, theme: Theme, pad: number, width: number, showDetails = true): string[] {
		const failed = group.calls.filter((call) => call.status === "error").length;
		const status = group.status === "running" ? (promptTitle !== undefined ? "Waiting" : "Running") : group.status === "aborted" ? "Aborted"
			: group.status === "error" ? "Failed" : failed ? "Finished" : "Done";
		const color = failed || group.status === "error" ? "warning" : "muted";
		const arrow = expanded ? "▾" : "▸";
		const live = active && group.status === "running" && (current === group || executing.has(group));
		const nodes = showDetails ? group.calls.map((call) => ({
			call,
			notices: call.notices?.render(Math.max(1, width - pad - 3)).filter((line) => stripVTControlCharacters(line).trim()) ?? [],
		})).filter(({ call, notices }) => expanded || call.status === "error" || call.status === "cancelled" || notices.length) : [];
		const running = live ? group.calls.findLast((call) => call.status === "running") : undefined;
		const pending = live && !running ? group.calls.find((call) => call.status === "pending") : undefined;
		const waiting = running && promptTitle !== undefined;
		const label = waiting ? `Waiting${promptTitle ? ` · ${promptTitle}` : ""}` : running ? operationTitle(running)
			: pending ? `Queued · ${operationTitle(pending)}` : status;
		const ops = `${group.calls.length} op${group.calls.length === 1 ? "" : "s"}${failed ? ` · ${failed} failed` : ""}`;
		const text = live
			? `${theme.fg(waiting ? "warning" : "accent", waiting ? "?" : scan())} ${label}${running?.startedAt !== undefined ? ` · ${elapsed(running.startedAt)}` : ""} · ${ops}`
			: `${status} · ${ops}${showDetails && !nodes.length ? ` · ${group.calls[0] ? operationTitle(group.calls[0]) : group.title}` : ""}`;
		const heading = activityHeading("Tools", `${arrow} ${text}`, theme, color);
		const rows = [truncateToWidth(`${" ".repeat(pad)}${heading}`, width)];
		for (const [index, { call, notices }] of nodes.entries()) {
			const last = index === nodes.length - 1;
			const icon = { pending: "·", running: "…", ok: "✓", error: "✗", cancelled: "⊘" }[call.status];
			const branch = theme.fg("accent", last ? "└─ " : "├─ ");
			const label = theme.fg(call.status === "error" ? "error" : "muted", `${icon} ${operationTitle(call)}`);
			rows.push(truncateToWidth(`${" ".repeat(pad)}${branch}${label}`, width));
			const continuation = `${" ".repeat(pad)}${theme.fg("accent", last ? "   " : "│  ")}`;
		if (live && call.status === "running") {
			for (const line of livePreview(call, width - pad - 3, theme)) rows.push(truncateToWidth(`${continuation}${line}`, width));
		}
			for (const line of notices) rows.push(truncateToWidth(`${continuation}${line}`, width));
		}
		return rows;
	}

	pi.on("session_start", (_event, ctx) => restore(ctx));
	pi.on("session_tree", (_event, ctx) => restore(ctx));
	pi.on("session_compact", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		if (!active) { restore(ctx); return; }
		// Compaction can remove the first call. Re-anchor the retained history
		// before Pi rebuilds the transcript, without stopping the live status.
		const liveCalls = new Map<string, Operation>();
		for (const group of new Set(current ? [...executing, current] : executing)) {
			for (const call of group.calls) liveCalls.set(call.id, call);
		}
		current = rebuild(ctx.sessionManager.buildContextEntries(), liveCalls);
	});
	pi.on("before_agent_start", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		current = { title: event.messageType === "user" ? oneLine(event.prompt) || "Run" : "Run", calls: [], status: "running" };
	});
	pi.on("agent_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		ui = ctx.ui;
		active = true;
		if (current) current.status = "running";
		promptTitle = undefined;
		startedAt = Date.now();
		streamingThinking = false;
		ui.setHiddenThinkingLabel(foldedThinkingLabel);
		ui.setWorkingVisible(false);
		ui.setStatus("minimal-mode", undefined);
		stopTicker();
		let lastSecond = "";
		tick = setInterval(() => {
			// Status belongs to each tool row, never to a bottom widget/footer.
			// Full-output mode prioritizes cached code/diffs over decorative motion.
			const second = elapsed();
			if (!ui?.getToolsExpanded() && (promptTitle === undefined || second !== lastSecond)) {
				for (const group of executing) group.refresh?.();
				if (current?.status === "running" && !executing.has(current)) current.refresh?.();
			}
			lastSecond = second;
		}, animationIntervalMs);
		tick.unref?.();
	});
	pi.on("message_start", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		// Steering/follow-up user messages define a new request, even within one run.
		if (event.message.role === "user") {
			finishSegment();
			const content = event.message.content;
			const title = typeof content === "string" ? content : content.filter((item) => item.type === "text").map((item) => item.text).join(" ");
			current = { title: oneLine(title) || "Run", calls: [], status: "running" };
		}
		if (event.message.role === "assistant") {
			nativeBoundaries.clear();
			assistantBoundarySeen = false;
			streamingThinking = false;
		}
		observe(event.message);
	});
	pi.on("message_update", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		observe(event.message);
		const type = event.assistantMessageEvent.type;
		streamingThinking = type === "thinking_delta";
	});
	pi.on("message_end", (event, ctx) => {
		if (ctx.mode === "tui") observe(event.message);
	});
	pi.on("tool_execution_start", (event, ctx) => {
		if (ctx.mode !== "tui" || event.parentToolCallId) return;
		const operation = observeCall(event.toolCallId, event.toolName, event.args ?? {});
		if (!operation) return;
		const { group, call } = operation;
		call.status = "running";
		call.startedAt ??= Date.now();
		executing.add(group);
		group.refresh?.();
	});
	function settle({ call, group }: { call: Operation; group: ExecutionGroup }, isError: boolean): void {
		call.status = isError ? "error" : "ok";
		call.partial = undefined;
		if (executing.has(group) && !group.calls.some((item) => item.status === "running")) executing.delete(group);
		if (group.status === "running" && !group.calls.some((item) => item.status === "running" || item.status === "pending")) {
			group.status = "completed";
		}
	}
	pi.on("tool_execution_end", (event, ctx) => {
		if (ctx.mode !== "tui" || event.parentToolCallId) return;
		const operation = operations.get(event.toolCallId);
		if (!operation) return;
		settle(operation, event.isError);
		operation.group.refresh?.();
	});
	pi.on("ui_prompt_start", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		promptTitle = oneLine(event.title);
		current?.refresh?.();
	});
	pi.on("ui_prompt_end", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		promptTitle = undefined;
		current?.refresh?.();
	});
	pi.on("agent_end", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		const last = event.messages.filter((message) => message.role === "assistant").at(-1);
		for (const group of new Set([...operations.values()].map((item) => item.group))) {
			if (group.status !== "running") continue;
			group.status = last?.stopReason === "aborted" ? "aborted" : last?.stopReason === "error" ? "error" : "completed";
			for (const call of group.calls) if (call.status === "running" || call.status === "pending") call.status = "cancelled";
			group.refresh?.();
		}
		active = false;
		executing.clear();
		stopTicker();
		ui?.setWidget("minimal-mode", undefined);
		ui?.setStatus("minimal-mode", undefined);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		stopTicker();
		if (ctx.mode === "tui") {
			ctx.ui.setWidget("minimal-mode", undefined);
			ctx.ui.setStatus("minimal-mode", undefined);
			ctx.ui.setHiddenThinkingLabel();
			ctx.ui.setWorkingVisible(true);
		}
		ui = undefined;
		current = undefined;
		operations.clear();
		rowRefresh.clear();
		executing.clear();
		nativeBoundaries.clear();
	});
	// Hide legacy summary cards left in older sessions by the removed Zentui
	// plugin. This is read-only history compatibility; no new entries are written.
	pi.registerEntryRenderer("zentui-turn-summary", () => undefined);

	return (name: string, native: ToolRenderers | undefined): ToolRenderers | undefined => {
		if (!enabled || !groupedTools.has(name)) return native;
		return {
			renderShell: "self",
			renderCall(args, theme, context) {
				rowRefresh.set(context.toolCallId, context.invalidate);
				const operation = operations.get(context.toolCallId);
				if (!operation) return native?.renderCall?.(args, theme, { ...context, lastComponent: undefined }) ?? empty();
				const { group } = operation;
				const anchor = group.calls[0]?.id === context.toolCallId;
				if (anchor) group.refresh = context.invalidate;
				// Render late so a parent cache never freezes an outdated group count.
				// Reuse expanded content across animation frames; argument/result/theme
				// updates rebuild this slot through Pi's normal invalidation path.
				let fullBody: Component | undefined;
				return compactComponent((width) => {
					const full = ui?.getToolsExpanded() && context.expanded;
					// The tree opens by default. A click collapses it to the heading;
				// Ctrl+O (global expanded) trades it for full native details.
				if (!full) return anchor ? summary(group, !context.expanded, theme, context.outputPad, width) : [];
					const header = anchor ? summary(group, true, theme, context.outputPad, width, false) : [];
					const body = fullBody ??= native?.renderCall?.(args, theme, { ...context, lastComponent: undefined });
					return [...header, ...(body?.render(Math.max(1, width - context.outputPad)) ?? []).map((line) => `${" ".repeat(context.outputPad)}${line}`)];
				});
			},
			renderResult(result, options, theme, context) {
				const operation = operations.get(context.toolCallId);
				if (!operation) {
					return native?.renderResult?.(result, options, theme, { ...context, lastComponent: undefined }) ?? empty();
				}
				// Tools that stream partial output (bash) keep its newest lines under
				// the running row; the final result folds that window away.
				operation.call.partial = options.isPartial
					? result.content.filter((item) => item.type === "text").map((item) => item.text).join("\n") : undefined;
				// Reuse the minimal renderers' error parsing and important warnings,
				// but attach them to the shared tree instead of a separate result row.
				operation.call.notices = native?.renderResult?.(result, { ...options, expanded: false }, theme, {
					...context, expanded: false, lastComponent: undefined,
				});
				const full = Boolean(ui?.getToolsExpanded() && options.expanded);
				if (full) {
					return native?.renderResult?.(result, options, theme, { ...context, lastComponent: undefined }) ?? new Text(
						result.content.filter((item) => item.type === "text").map((item) => item.text).join("\n"), context.outputPad, 0,
					);
				}
				return empty();
			},
		};
	};
}

export default function (pi: ExtensionAPI): void {
	const layout = createExecutionLayout(pi);
	pi.on("before_agent_start", (event) => {
		const { selectedTools, promptGuidelines } = event.systemPromptOptions;
		if (selectedTools.includes("codemode") && !promptGuidelines.includes(codemodeTitleGuideline)) {
			promptGuidelines.push(codemodeTitleGuideline);
		}
	});
	// Resolve lazily: codemode may be registered after this extension, or absent
	// while rendering a resumed session. Never enable it or replace its schema.
	pi.registerToolRenderer((name, next) => layout(name, name === "codemode" ? minimalCodemodeRenderers(next()) : next()));
	const cwd = process.cwd();
	registerMinimalTool(pi, createReadToolDefinition(cwd));
	registerMinimalTool(pi, createBashToolDefinition(cwd));
	registerMinimalTool(pi, createEditToolDefinition(cwd));
	registerMinimalTool(pi, createWriteToolDefinition(cwd));
	registerMinimalTool(pi, createFindToolDefinition(cwd));
	registerMinimalTool(pi, createGrepToolDefinition(cwd));
	registerMinimalTool(pi, createLsToolDefinition(cwd));
}
