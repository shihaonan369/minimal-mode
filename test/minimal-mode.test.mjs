import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// Use the installed Pi loader so tests exercise the real extension and renderers.
const piRoot = process.env.PI_PACKAGE_DIR || resolve(dirname(realpathSync(
	execFileSync("which", ["pi"], { encoding: "utf8" }).trim(),
)), "../..");
const { loadExtensions } = await import(pathToFileURL(resolve(piRoot, "dist/core/extensions/loader.js")));
const requirePi = createRequire(resolve(piRoot, "package.json"));
const { visibleWidth } = await import(pathToFileURL(requirePi.resolve("@earendil-works/pi-tui")));
const liveWindowLines = 8;
const extensionPath = fileURLToPath(new URL("../extensions/minimal-mode.ts", import.meta.url));
const { ToolExecutionComponent } = await import(pathToFileURL(resolve(piRoot, "dist/modes/interactive/components/tool-execution.js")));
const { AssistantMessageComponent } = await import(pathToFileURL(resolve(piRoot, "dist/modes/interactive/components/assistant-message.js")));
const { initTheme, getMarkdownTheme } = await import(pathToFileURL(resolve(piRoot, "dist/modes/interactive/theme/theme.js")));
initTheme("dark", false);

async function setup(t, mode = "tui", entries = []) {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1000 });
	const loaded = await loadExtensions([extensionPath], dirname(extensionPath));
	assert.deepEqual(loaded.errors, []);
	const extension = loaded.extensions[0];
	let workingVisible = true;
	let expanded = false;
	let bottomCalls = 0;
	let hiddenThinkingLabel;
	const theme = { fg: (_color, text) => text, bold: (text) => text, italic: (text) => text };
	const ui = {
		theme,
		setWidget(_key, content) {
			bottomCalls++;
			assert.equal(content, undefined, "never create a bottom widget, even before the first tool");
		},
		setStatus(_key, value) {
			bottomCalls++;
			assert.equal(value, undefined, "never move execution status to the footer");
		},
		setHiddenThinkingLabel(label) {
			assert.notEqual(label, "", "folding thinking must leave a visible heading");
			hiddenThinkingLabel = label;
		},
		setEditorComponent() { assert.fail("minimal-mode must not own the input editor"); },
		setFooter() { assert.fail("minimal-mode must not own the footer"); },
		setWorkingVisible: (value) => { workingVisible = value; },
		getToolsExpanded: () => expanded,
		requestRender() {},
	};
	const ctx = { mode, ui, sessionManager: { buildContextEntries: () => entries } };
	const emit = async (type, event = {}) => {
		for (const handler of extension.handlers.get(type) || []) await handler(event, ctx);
	};
	const renderers = (name) => extension.toolRenderers[0](name, () => extension.tools.get(name)?.definition);
	const tool = async (id = "read-1", description = "读取说明", name = "read") => {
		const args = { path: "README.md", description };
		await emit("tool_execution_start", { toolCallId: id, toolName: name, args });
		const renderer = renderers(name);
		let refreshes = 0;
		const context = { args, toolCallId: id, invalidate() { refreshes++; }, expanded: false, outputPad: 0 };
		const row = renderer.renderCall(args, theme, context);
		return {
			render: (width = 80) => row.render(width).join("\n"),
			get refreshes() { return refreshes; },
			async finish(result, isError = false) {
				await emit("tool_execution_end", { toolCallId: id, toolName: name, result, isError });
				return renderer.renderResult(result, { expanded: false, isPartial: false }, theme, { ...context, isError });
			},
		};
	};
	t.after(() => emit("session_shutdown"));
	await emit("session_start");
	const transformers = extension.markdownTransformer ? [
		(markdown, context) => extension.markdownTransformer.messageTypes.has(context.messageType)
			? extension.markdownTransformer.transformer(markdown, context) : markdown,
	] : [];
	return { emit, tool, renderers, ui, extension, transformers,
		get hiddenThinkingLabel() { return hiddenThinkingLabel; }, get workingVisible() { return workingVisible; },
		get bottomCalls() { return bottomCalls; }, setExpanded(value) { expanded = value; } };
}

async function start(run) {
	await run.emit("before_agent_start", {
		messageType: "user", prompt: "你好", systemPromptOptions: { selectedTools: [], promptGuidelines: [] },
	});
	await run.emit("agent_start");
}

async function text(run, value) {
	await run.emit("message_start", { message: { role: "assistant", content: [] } });
	await run.emit("message_update", {
		message: { role: "assistant", content: [{ type: "text", text: value }] },
		assistantMessageEvent: { type: "text_delta" },
	});
}

test("no-tool requests never create bottom status, including first-token waiting", async (t) => {
	const run = await setup(t);
	await start(run);
	assert.equal(run.workingVisible, false);
	t.mock.timers.tick(1200);
	await run.emit("message_start", { message: { role: "assistant", content: [] } });
	await run.emit("message_update", {
		message: { role: "assistant", content: [{ type: "thinking", thinking: "…" }] },
		assistantMessageEvent: { type: "thinking_delta" },
	});
	await text(run, "你好！");
	await run.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
	t.mock.timers.tick(1200);
});

test("animation, phase and elapsed time stay in the tool's own summary row", async (t) => {
	const run = await setup(t);
	await start(run);
	const row = await run.tool();
	assert.match(row.render(), /读取说明.*0s.*1 op\b/);
	const firstFrame = row.render();
	t.mock.timers.tick(120);
	assert.notEqual(row.render(), firstFrame);
	t.mock.timers.tick(1080);
	assert.match(row.render(), /1s/);
	assert.ok(row.refreshes > 0);
	assert.ok(row.render(8).split("\n").every((line) => visibleWidth(line) <= 8));
});

test("text boundaries finish the previous row and new tools use a new row", async (t) => {
	const run = await setup(t);
	await start(run);
	const previous = await run.tool();
	await run.emit("tool_execution_end", { toolCallId: "read-1", toolName: "read", isError: false });
	await text(run, "读完了，继续检查。");
	assert.match(previous.render(), /Done/);
	const frozen = previous.render();
	t.mock.timers.tick(1200);
	const next = await run.tool("read-2", "检查其他文件");
	assert.match(next.render(), /检查其他文件.*1 op\b/);
	assert.equal(previous.render(), frozen);
});

test("confirmation status stays on the active tool row", async (t) => {
	const run = await setup(t);
	await start(run);
	const row = await run.tool();
	await run.emit("ui_prompt_start", { title: "是否继续？" });
	assert.match(row.render(), /Waiting.*是否继续/);
	t.mock.timers.tick(1200);
	await run.emit("ui_prompt_end");
	assert.doesNotMatch(row.render(), /Waiting/);
});

for (const [stopReason, label] of [["error", "Failed"], ["aborted", "Aborted"]]) {
	test(`${stopReason} finalizes the tool row and stops animation`, async (t) => {
		const run = await setup(t);
		await start(run);
		const row = await run.tool();
		await run.emit("agent_end", { messages: [{ role: "assistant", stopReason }] });
		assert.match(row.render(), new RegExp(label));
		const refreshes = row.refreshes;
		t.mock.timers.tick(2400);
		assert.equal(row.refreshes, refreshes);
	});
}

test("full-output mode avoids decorative refreshes and never substitutes bottom status", async (t) => {
	const run = await setup(t);
	run.setExpanded(true);
	await start(run);
	const row = await run.tool();
	const refreshes = row.refreshes;
	t.mock.timers.tick(1200);
	assert.equal(row.refreshes, refreshes);
});

test("reload/shutdown stops timers and restores the built-in working indicator", async (t) => {
	const run = await setup(t);
	await start(run);
	const row = await run.tool();
	await run.emit("session_shutdown", { reason: "reload" });
	const refreshes = row.refreshes;
	t.mock.timers.tick(1200);
	assert.equal(row.refreshes, refreshes);
	assert.equal(run.workingVisible, true);
	await run.emit("session_start", { reason: "reload" });
});

test("tool headers use the same tree rail as Thinking", async (t) => {
	const run = await setup(t);
	await start(run);
	const row = await run.tool();
	assert.match(row.render(), /^┆ Tools /);
	await row.finish({ content: [{ type: "text", text: "OK" }] });
	await run.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
	const header = row.render();
	assert.match(header, /读取说明/);
	assert.doesNotMatch(header, /你好/, "a tool title must not repeat the user's entire prompt");
});

test("completed headers use the final streamed title instead of an initial placeholder", async (t) => {
	const run = await setup(t);
	await start(run);
	const row = await run.tool("streamed", "");
	await run.emit("message_update", {
		message: { role: "assistant", content: [{ type: "toolCall", id: "streamed", name: "read", arguments: { path: "README.md", description: "读取项目说明" } }] },
		assistantMessageEvent: { type: "toolcall_delta" },
	});
	await row.finish({ content: [{ type: "text", text: "OK" }] });
	await run.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
	assert.match(row.render(), /读取项目说明/);
});

test("failure details live under their tool node, not in a second standalone block", async (t) => {
	const run = await setup(t);
	await start(run);
	const row = await run.tool();
	const resultSlot = await row.finish({ content: [{ type: "text", text: "ENOENT: missing README.md" }] }, true);
	assert.deepEqual(resultSlot.render(80), [], "grouped tools must not create a second result block");
	const rendered = row.render();
	assert.match(rendered, /└─ ✗ 读取说明/);
	assert.match(rendered, /ENOENT: missing README.md/);
	assert.equal(rendered.split("读取说明").length - 1, 1, "the failed call title appears only once");
	assert.equal(rendered.split("ENOENT").length - 1, 1);
});

test("successful truncation warnings remain visible inside the same tree", async (t) => {
	const run = await setup(t);
	await start(run);
	const row = await run.tool();
	const resultSlot = await row.finish({
		content: [{ type: "text", text: "partial output" }],
		details: { truncation: { truncated: true }, fullOutputPath: "/tmp/full-output.log" },
	});
	assert.deepEqual(resultSlot.render(80), []);
	assert.match(row.render(), /└─ ✓ 读取说明/);
	assert.match(row.render(), /full-output.log/);
});

test("codemode error causes stay visible inside the grouped tree", async (t) => {
	const run = await setup(t);
	await start(run);
	const row = await run.tool("code-1", "测试脚本", "codemode");
	const resultSlot = await row.finish({ content: [{ type: "text", text: "Script failed\nWall time 0.1 seconds\nOutput:\npartial output\nScript error:\nTypeError: invalid value" }] }, true);
	assert.deepEqual(resultSlot.render(80), []);
	assert.match(row.render(), /TypeError: invalid value/);
	assert.doesNotMatch(row.render(), /↳ Script failed/);
});

test("the real tool shell renders one error tree; full expansion retains complete output", async (t) => {
	const run = await setup(t);
	await start(run);
	const args = { path: "missing.txt", description: "读取缺失文件" };
	await run.emit("tool_execution_start", { toolCallId: "real-1", toolName: "read", args });
	const definition = { ...run.extension.tools.get("read").definition, ...run.renderers("read") };
	const shell = new ToolExecutionComponent("read", "real-1", args, { outputPad: 1, showImages: false }, definition, run.ui, dirname(extensionPath));
	const result = { content: [{ type: "text", text: "ENOENT: missing.txt\nsecond diagnostic line" }], isError: true };
	await run.emit("tool_execution_end", { toolCallId: "real-1", toolName: "read", result, isError: true });
	shell.updateResult(result);
	await run.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
	const collapsed = shell.render(80).join("\n");
	assert.match(collapsed, /┆/);
	assert.equal(collapsed.split("读取缺失文件").length - 1, 1);
	assert.equal(collapsed.split("ENOENT").length - 1, 1);
	assert.doesNotMatch(collapsed, /second diagnostic line/);
	run.setExpanded(true);
	shell.setExpanded(true);
	const full = shell.render(80).join("\n");
	assert.match(full, /second diagnostic line/);
	assert.match(full, /▾/, "an expanded tree must not retain a collapsed arrow");
	assert.equal(full.split("ENOENT").length - 1, 1, "expanded output must not duplicate the collapsed error preview");
	if (process.env.PI_LAYOUT_PREVIEW === "1") {
		console.log(`\nCollapsed tool tree:\n${collapsed}\n\nExpanded native details:\n${full}`);
	}
});

test("sibling failures attach to the anchor tree instead of creating separate blocks", async (t) => {
	const run = await setup(t);
	await start(run);
	const first = await run.tool("first", "读取说明");
	await first.finish({ content: [{ type: "text", text: "OK" }] });
	const second = await run.tool("second", "检查权限");
	const result = await second.finish({ content: [{ type: "text", text: "EACCES: permission denied" }] }, true);
	assert.equal(second.render(), "");
	assert.deepEqual(result.render(80), []);
	assert.match(first.render(), /└─ ✗ 检查权限/);
	assert.match(first.render(), /EACCES/);
	assert.equal(first.render().split("检查权限").length - 1, 1);
});

test("restored history renders errors in the same tree without duplicate result blocks", async (t) => {
	const args = { path: "old.txt", description: "读取历史文件" };
	const result = { content: [{ type: "text", text: "ENOENT: old.txt" }], isError: true };
	const run = await setup(t, "tui", [
		{ type: "message", message: { role: "user", content: "很长的用户请求" } },
		{ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "old", name: "read", arguments: args }] } },
		{ type: "message", message: { role: "toolResult", toolCallId: "old", ...result } },
	]);
	const context = { args, toolCallId: "old", invalidate() {}, expanded: false, outputPad: 0, isError: true };
	const renderer = run.renderers("read");
	const theme = { fg: (_color, text) => text, bold: (text) => text, italic: (text) => text };
	const row = renderer.renderCall(args, theme, context);
	const resultSlot = renderer.renderResult(result, { expanded: false, isPartial: false }, theme, context);
	assert.deepEqual(resultSlot.render(80), []);
	const rendered = row.render(80).join("\n");
	assert.match(rendered, /┆ Tools/);
	assert.match(rendered, /└─ ✗ 读取历史文件/);
	assert.equal(rendered.split("ENOENT").length - 1, 1);
	assert.doesNotMatch(rendered, /很长的用户请求/);
});

test("the default tree lists each call and its notice once using tree branches", async (t) => {
	const run = await setup(t);
	await start(run);
	await run.tool();
	const args = { path: "README.md", description: "读取说明" };
	const renderer = run.renderers("read");
	const context = { args, toolCallId: "read-1", invalidate() {}, expanded: false, outputPad: 0, isError: true };
	const result = { content: [{ type: "text", text: "ENOENT: missing file" }] };
	await run.emit("tool_execution_end", { toolCallId: "read-1", toolName: "read", isError: true, result });
	const row = renderer.renderCall(args, { fg: (_color, text) => text, bold: (text) => text, italic: (text) => text }, context);
	renderer.renderResult(result, { expanded: true, isPartial: false }, { fg: (_color, text) => text, bold: (text) => text }, context);
	const rendered = row.render(80).join("\n");
	assert.match(rendered, /┆ Tools ▾/);
	assert.match(rendered, /└─ ✗ 读取说明/);
	assert.equal(rendered.split("读取说明").length - 1, 1);
	assert.equal(rendered.split("ENOENT").length - 1, 1);
});

async function thinking(run, value) {
	await run.emit("message_start", { message: { role: "assistant", content: [] } });
	await run.emit("message_update", {
		message: { role: "assistant", content: [{ type: "thinking", thinking: value }] },
		assistantMessageEvent: { type: "thinking_delta" },
	});
}

test("Tools settle immediately; the next Thinking begins a separate chronological stage", async (t) => {
	const run = await setup(t);
	await start(run);
	const first = await run.tool();
	await first.finish({ content: [{ type: "text", text: "OK" }] });
	assert.match(first.render(), /Done/);
	assert.doesNotMatch(first.render(), /Running|Waiting|reasoning/);
	const finished = first.render();
	const refreshes = first.refreshes;
	t.mock.timers.tick(2400);
	assert.equal(first.refreshes, refreshes, "settled tools must not continue decorative refreshes");
	await thinking(run, "Choose the next check.");
	assert.equal(first.render(), finished);
	const next = await run.tool("after-thinking", "思考后的下一步");
	assert.match(next.render(), /思考后的下一步.*1 op\b/);
	assert.equal(first.render(), finished);
	await next.finish({ content: [{ type: "text", text: "OK" }] });
	const middle = new AssistantMessageComponent({ role: "assistant", content: [{ type: "thinking", thinking: "Choose the next check." }] }, false, getMarkdownTheme(), run.hiddenThinkingLabel, 0, run.transformers).render(80).join("\n");
	if (process.env.PI_LAYOUT_PREVIEW === "1") console.log(`\nLinear stages:\n${first.render()}\n${middle}\n${next.render()}`);
});

test("history and live compaction keep visible reasoning boundaries and never reopen finished tools", async (t) => {
	const entries = [];
	const run = await setup(t, "tui", entries);
	await start(run);
	for (const [index, name] of ["alpha", "beta"].entries()) {
		const id = `historical-${index}`;
		const args = { description: name, path: name };
		entries.push({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [
			...(index ? [{ type: "thinking", thinking: "Review the first result." }] : []),
			{ type: "toolCall", id, name: "read", arguments: args },
		] } }, { type: "message", message: { role: "toolResult", toolCallId: id, isError: false } });
	}
	await run.emit("session_compact");
	for (const [i, name] of ["alpha", "beta"].entries()) {
		const row = run.renderers("read").renderCall({}, run.ui.theme, { toolCallId: `historical-${i}`, invalidate() {}, expanded: false, outputPad: 0 });
		const rendered = row.render(80).join("\n");
		assert.match(rendered, /Done · 1 op\b/);
		assert.match(rendered, new RegExp(`✓ ${name}`));
	}
});

for (const sameMessage of [false, true]) {
	test(`custom tool boundaries survive replay (same message: ${sameMessage})`, async (t) => {
		const entries = [];
		const run = await setup(t, "tui", entries);
		await start(run);
		const calls = ["read", "mesh_task", "read", "read"].map((name, i) => ({
			type: "toolCall", id: `id${i}`, name, arguments: { description: `step${i}` },
		}));
		for (const batch of sameMessage ? [calls.slice(0, 3), calls.slice(3)] : calls.map(c => [c])) {
			const message = { role: "assistant", content: batch, stopReason: "toolUse" };
			await run.emit("message_start", { message: { role: "assistant", content: [] } });
			for (let i = 1; i <= batch.length; i++) await run.emit("message_update", { message: { ...message, content: batch.slice(0, i) }, assistantMessageEvent: { type: "toolcall_delta" } });
			await run.emit("message_end", { message });
			entries.push({ type: "message", message });
			for (const c of batch) {
				await run.emit("tool_execution_start", { toolName: c.name, toolCallId: c.id, args: c.arguments });
				if (sameMessage && c.id === "id0") {
					let refreshes = 0;
					const head = run.renderers("read").renderCall(c.arguments, run.ui.theme, {
						toolCallId: c.id, expanded: false, outputPad: 0, invalidate() { refreshes++; },
					});
					t.mock.timers.tick(1200);
					assert.match(head.render(80).join("\n"), /step0 · 1s/);
					assert.ok(refreshes > 0);
				}
				await run.emit("tool_execution_end", { toolName: c.name, toolCallId: c.id, isError: false });
				entries.push({ type: "message", message: { role: "toolResult", toolCallId: c.id, isError: false } });
			}
		}
		const rows = () => calls.filter(c => c.name === "read").map(c => run.renderers("read").renderCall(c.arguments, run.ui.theme, {
			toolCallId: c.id, expanded: false, outputPad: 0, invalidate() {},
		}).render(80).join("\n"));
		const live = rows();
		await run.emit("session_start", { reason: "reload" });
		assert.deepEqual(rows(), live);
		assert.match(live[0], /Done · 1 op\b/);
		assert.match(live[0], /✓ step0/);
		assert.match(live[1], /Done · 2 ops/);
		assert.match(live[1], /✓ step2/);
		assert.equal(live[2], "");
		if (process.env.PI_LAYOUT_PREVIEW === "1") console.log("Replay anchors:\n" + rows().filter(Boolean).join("\n"));
	});
}

test("real Bash failure keeps the trailing diagnostic and exit status, not the progress log", async (t) => {
	const run = await setup(t);
	await start(run);
	const row = await run.tool("b", "失败命令", "bash");
	const result = await run.extension.tools.get("bash").definition.execute("b", { command: "printf 'starting\\nmissing input\\n' >&2; exit 3" });
	await row.finish(result, true);
	assert.match(row.render(), /missing input/);
	assert.match(row.render(), /code 3/);
	assert.doesNotMatch(row.render(), /starting/);
	if (process.env.PI_LAYOUT_PREVIEW === "1") console.log(row.render());
});

for (const [name, makeArgs, key] of [
	["ls", (dir) => ({ path: dir, limit: 1 }), "entryLimitReached"],
	["grep", () => ({ path: extensionPath, pattern: "const", limit: 1 }), "matchLimitReached"],
]) {
	test(`real ${name} limit is visible in its collapsed row`, async (t) => {
		// ls only reports its limit for a directory with more than `limit` entries,
		// so build a fixture instead of depending on this package's own layout.
		const dir = name === "ls" ? mkdtempSync(join(tmpdir(), "minimal-mode-ls-")) : undefined;
		if (dir) { writeFileSync(join(dir, "a"), ""); writeFileSync(join(dir, "b"), ""); }
		t.after(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
		const run = await setup(t);
		await start(run);
		const row = await run.tool(name, "检查上限", name);
		const result = await run.extension.tools.get(name).definition.execute(name, makeArgs(dir));
		assert.equal(result.details[key], 1);
		await row.finish(result);
		assert.match(row.render(), /Result limit \(1\)/);
		if (process.env.PI_LAYOUT_PREVIEW === "1") console.log(`${name}:\n${row.render()}`);
	});
}

test("empty reasoning never splits a consecutive tool group", async (t) => {
	const run = await setup(t);
	await start(run);
	const first = await run.tool();
	await first.finish({ content: [{ type: "text", text: "OK" }] });
	await thinking(run, "");
	const second = await run.tool("without-thinking", "连续第二步");
	assert.equal(second.render(), "");
	assert.match(first.render(), /2 ops/);
	assert.match(first.render(), /连续第二步/);
});

test("a partially finished parallel batch stays running until every call settles", async (t) => {
	const run = await setup(t);
	await start(run);
	const first = await run.tool("parallel-1", "并行第一步");
	const second = await run.tool("parallel-2", "并行第二步");
	await first.finish({ content: [{ type: "text", text: "OK" }] });
	assert.doesNotMatch(first.render(), /Done/);
	assert.match(first.render(), /并行第二步/);
	await second.finish({ content: [{ type: "text", text: "OK" }] });
	assert.match(first.render(), /Done.*2 ops/);
});

test("segment timers exclude earlier thinking and previous completed segments", async (t) => {
	const run = await setup(t);
	await start(run);
	t.mock.timers.tick(10000);
	const first = await run.tool();
	if (process.env.PI_LAYOUT_PREVIEW === "1") console.log(`\nNew tool after 10s thinking:\n${first.render()}`);
	assert.match(first.render(), /读取说明 · 0s/);
	t.mock.timers.tick(2200);
	assert.match(first.render(), /读取说明 · 2s/);
	await first.finish({ content: [{ type: "text", text: "OK" }] });
	await text(run, "继续下一步。");
	t.mock.timers.tick(5000);
	const second = await run.tool("segment-2", "检查第二段");
	assert.match(second.render(), /检查第二段 · 0s/);
});

test("truncation and result-limit notices explain the warning instead of a bare ellipsis", async (t) => {
	const run = await setup(t);
	await start(run);
	const row = await run.tool();
	await row.finish({ content: [{ type: "text", text: "partial" }], details: {
		truncation: { truncated: true }, fullOutputPath: "/tmp/complete.log", resultLimitReached: 1,
	} });
	if (process.env.PI_LAYOUT_PREVIEW === "1") console.log(`\nTruncation warning:\n${row.render()}`);
	assert.match(row.render(), /Output truncated/);
	assert.match(row.render(), /Result limit/);
	assert.match(row.render(), /Full output/);
	assert.match(row.render(), /complete.log/);
});

test("aborted operations retain a visible cancelled node rather than disappear", async (t) => {
	const run = await setup(t);
	await start(run);
	const row = await run.tool();
	await run.emit("agent_end", { messages: [{ role: "assistant", stopReason: "aborted" }] });
	if (process.env.PI_LAYOUT_PREVIEW === "1") console.log(`\nInterrupted tool:\n${row.render()}`);
	assert.match(row.render(), /Aborted/);
	assert.match(row.render(), /└─ ⊘ 读取说明/);
});

test("unfinished historical calls must not be labelled completed after reload", async (t) => {
	const args = { path: "interrupted.md", description: "历史中断操作" };
	const run = await setup(t, "tui", [
		{ type: "message", message: { role: "user", content: "原请求" } },
		{ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [
			{ type: "toolCall", id: "unfinished", name: "read", arguments: args },
		] } },
	]);
	const row = run.renderers("read").renderCall(args, run.ui.theme, {
		args, toolCallId: "unfinished", invalidate() {}, expanded: false, outputPad: 0,
	});
	const rendered = row.render(80).join("\n");
	if (process.env.PI_LAYOUT_PREVIEW === "1") console.log(`\nUnfinished restored history:\n${rendered}`);
	assert.match(rendered, /Aborted/);
	assert.doesNotMatch(rendered, /Done/);
	assert.match(rendered, /⊘ 历史中断操作/);
});

test("all builtins and codemode group, collapse and expand through the real tool shell", async (t) => {
	const run = await setup(t);
	await start(run);
	const cases = [
		["read", { path: "sample.md" }, "read-result-line"],
		["write", { path: "sample.md", content: "# Fixture\\n" }, "write-result-line"],
		["edit", { path: "sample.md", edits: [{ oldText: "before", newText: "after" }] }, "edit-result-line"],
		["bash", { command: "printf demo" }, "bash-result-line"],
		["find", { path: ".", pattern: "*.md" }, "find-result-line"],
		["grep", { path: ".", pattern: "needle" }, "grep-result-line"],
		["ls", { path: "." }, "ls-result-line"],
		["codemode", { code: "// description: case-codemode\nreturn 1;" }, "codemode-result-line"],
	];
	const shells = [];
	for (const [name, input, output] of cases) {
		const args = name === "codemode" ? input : { ...input, description: `case-${name}` };
		const id = `all-${name}`;
		await run.emit("tool_execution_start", { toolCallId: id, toolName: name, args });
		const definition = { ...run.extension.tools.get(name)?.definition, ...run.renderers(name) };
		const shell = new ToolExecutionComponent(name, id, args, { outputPad: 1, showImages: false }, definition, run.ui, dirname(extensionPath));
		const result = { content: [{ type: "text", text: output }], isError: false,
			...(name === "edit" ? { details: { diff: "-1 before\n+1 after", firstChangedLine: 1 } } : {}),
		};
		await run.emit("tool_execution_end", { toolCallId: id, toolName: name, result, isError: false });
		shell.updateResult(result);
		shells.push(shell);
	}
	await run.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
	const collapsed = stripVTControlCharacters(shells.flatMap((shell) => shell.render(80)).join("\n"));
	assert.equal(collapsed.split("Tools").length - 1, 1);
	assert.match(collapsed, /8 ops/);
	assert.doesNotMatch(collapsed, /result-line/);
	run.setExpanded(true);
	for (const shell of shells) shell.setExpanded(true);
	const expanded = stripVTControlCharacters(shells.flatMap((shell) => shell.render(80)).join("\n"));
	assert.equal(expanded.split("Tools").length - 1, 1);
	for (const [name, _args, output] of cases) {
		// The full codemode source intentionally also includes its title comment.
		assert.equal(expanded.split(`case-${name}`).length - 1, name === "codemode" ? 2 : 1);
		// Native write/edit renderers replace success receipts with source/diff.
		if (name !== "write" && name !== "edit") assert.match(expanded, new RegExp(output));
	}
	assert.match(expanded, /# Fixture/);
	assert.match(expanded, /-.*before/);
	assert.match(expanded, /\+.*after/);
	assert.match(expanded, /return 1;/);
	assert.match(expanded, /oldText/);
	if (process.env.PI_LAYOUT_PREVIEW === "1") console.log(`\nAll 8 tools collapsed:\n${collapsed}\n\nAll 8 tools expanded:\n${expanded}`);
});

test("mini renders Thinking independently of Zentui, preserving native Markdown and source", async (t) => {
	const run = await setup(t);
	assert.equal(run.transformers.length, 1, "mini owns its thinking presentation");
	const message = { role: "assistant", stopReason: "stop", content: [
		{ type: "thinking", thinking: "Inspect **configuration**.\n\n- Keep the first finding.\n- Keep the second finding.\n\n```js\nconst answer = 42;\n```" },
		{ type: "text", text: "Visible reply." },
	] };
	const original = structuredClone(message);
	const component = new AssistantMessageComponent(message, false, getMarkdownTheme(), run.hiddenThinkingLabel, 1, run.transformers);
	for (const width of [24, 40, 80]) {
		const lines = component.render(width);
		assert.ok(lines.every((line) => visibleWidth(line) <= width));
	}
	// Finished reasoning is folded to its heading; Ctrl+O unfolds the native body.
	const folded = component.render(80).join("\n");
	assert.match(folded, /┆ Thinking ▸/);
	assert.doesNotMatch(folded, /configuration|first finding/);
	run.setExpanded(true);
	const full = new AssistantMessageComponent(message, false, getMarkdownTheme(), run.hiddenThinkingLabel, 1, run.transformers).render(80).join("\n");;
	for (const width of [24, 40, 80]) {
		const lines = new AssistantMessageComponent(message, false, getMarkdownTheme(), run.hiddenThinkingLabel, 1, run.transformers).render(width);
		assert.ok(lines.every((line) => visibleWidth(line) <= width));
	}
	assert.match(full, /┆/);
	assert.equal(full.split("Thinking").length - 1, 1);
	assert.match(full, /configuration/);
	assert.match(full, /first finding/);
	assert.match(full, /second finding/);
	assert.match(full, /answer/);
	assert.match(full, /Visible reply/);
	assert.deepEqual(message, original, "presentation must never rewrite model messages");
	run.setExpanded(false);
	component.setHideThinkingBlock(true);
	const collapsed = component.render(80).join("\n");
	assert.match(collapsed, /┆ Thinking ▸/);
	assert.doesNotMatch(collapsed, /first finding/);
	component.setHideThinkingBlock(false);
	assert.doesNotMatch(component.render(80).join("\n"), /first finding/);
	if (process.env.PI_LAYOUT_PREVIEW === "1") console.log(`\nFolded thinking:\n${folded}\n\nCtrl+O thinking:\n${full}\n\nHidden thinking:\n${collapsed}`);
});

test("live reasoning shows only its newest lines and folds when the step moves on", async (t) => {
	const run = await setup(t);
	await start(run);
	t.mock.timers.tick(3000);
	await thinking(run, Array.from({ length: 40 }, (_, i) => `step ${i + 1}`).join("\n\n"));
	const live = run.transformers[0]("```js\nconst a = 1;\n```\n\n" + Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n"), { messageType: "assistant-thinking", isStreaming: true, availableWidth: 80 });
	const rows = live.split("\n");
	assert.match(rows[0], /┆ Thinking ▾ .*reasoning · 3s/);
	assert.match(live, /⋯/, "cut content is marked");
	assert.match(live, /line 40/);
	assert.doesNotMatch(live, /line 3\b|line 12\b/);
	assert.ok(rows.length <= liveWindowLines + 4, `live window stays small (${rows.length} lines)`);
	// The cut must never leave a half-open fence behind.
	const fenced = run.transformers[0]("```py\nx = 1\ny = 2\nz = 3\n", { messageType: "assistant-thinking", isStreaming: true, availableWidth: 80 });
	assert.match(fenced, /> ```py/);
	assert.equal(fenced.split("```").length - 1, 2);
	await run.tool("after-reasoning", "下一步");
	const settled = run.transformers[0]("line 1\nline 2", { messageType: "assistant-thinking", isStreaming: true, availableWidth: 80 });
	assert.equal(settled.split("\n").length, 1, "folded to the heading alone");
	assert.match(settled, /┆ Thinking ▸/);
	assert.doesNotMatch(settled, /line 1/);
	if (process.env.PI_LAYOUT_PREVIEW === "1") console.log(`\nLive reasoning window:\n${live}\n\nFenced tail:\n${fenced}`);
});

test("a running call shows its input and streamed output, then folds them away", async (t) => {
	const run = await setup(t);
	await start(run);
	const row = await run.tool("cmd", "安装依赖", "bash");
	assert.match(row.render(), /└─ … 安装依赖/);
	assert.match(row.render(), /path: README\.md/, "a running call shows its input under its row");
	await run.emit("message_update", {
		message: { role: "assistant", content: [{ type: "toolCall", id: "cmd", name: "bash", arguments: { command: "npm install", description: "安装依赖" } }] },
		assistantMessageEvent: { type: "toolcall_delta" },
	});
	const definition = { ...run.extension.tools.get("bash").definition, ...run.renderers("bash") };
	const shell = new ToolExecutionComponent("bash", "cmd", { command: "npm install", description: "安装依赖" }, { outputPad: 1, showImages: false }, definition, run.ui, dirname(extensionPath));
	shell.updateResult({ content: [{ type: "text", text: ["a", "b", "c", "d", "e", "f", "g", "h", "newest"].join("\n") }], isError: false }, true);
	const running = stripVTControlCharacters(shell.render(80).join("\n"));
	assert.match(running, /npm install/);
	assert.match(running, /newest/);
	assert.doesNotMatch(running, /\ba\b/, "older output scrolls out of the window");
	assert.match(running, /…/);
	assert.ok(shell.render(80).length <= liveWindowLines + 4, `window stays small (${shell.render(80).length} lines)`);
	shell.updateResult({ content: [{ type: "text", text: "added 1 package" }], isError: false });
	await run.emit("tool_execution_end", { toolCallId: "cmd", toolName: "bash", isError: false });
	const done = stripVTControlCharacters(shell.render(80).join("\n"));
	assert.doesNotMatch(done, /npm install|newest|added 1 package/);
	assert.match(done, /✓ 安装依赖/);
	if (process.env.PI_LAYOUT_PREVIEW === "1") console.log(`\nRunning bash:\n${running}\n\nFinished bash:\n${done}`);
});

test("thinking formatting never changes normal text or manufactures content for empty blocks", async (t) => {
	const run = await setup(t);
	assert.equal(run.transformers.length, 1);
	const transform = run.transformers[0];
	assert.equal(transform("Normal **reply**", { messageType: "assistant", isStreaming: false, availableWidth: 80 }), "Normal **reply**");
	assert.equal(transform("", { messageType: "assistant-thinking", isStreaming: true, availableWidth: 80 }), "");
});

for (const mode of ["rpc", "json", "print"]) {
	test(`${mode} mode does not create TUI feedback`, async (t) => {
		const run = await setup(t, mode);
		await start(run);
		t.mock.timers.tick(1200);
		assert.equal(run.bottomCalls, 0);
		assert.equal(run.workingVisible, true);
	});
}
