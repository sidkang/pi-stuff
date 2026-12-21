import assert from "node:assert/strict";
import { test } from "node:test";
import { createMockContext, createMockFunction, createMockPi } from "../../tests/extension-harness.mjs";
import perf from "./index.js";

const assistant = {
	role: "assistant", provider: "fixture", model: "mock", stopReason: "stop",
	usage: { input: 60, cacheRead: 900, cacheWrite: 40, output: 86 },
};

function fixture(options = {}) {
	const host = createMockPi();
	const custom = createMockFunction(async () => undefined);
	const ctx = createMockContext({ ...options, ui: { custom } });
	perf(host.pi);
	const emit = async (name: string, body: object = {}, c = ctx) => {
		for (const handler of host.handlers.get(name) ?? []) await handler({ type: name, ...body }, c);
	};
	return {
		...host, ctx, custom, emit,
		command: (args: string, c = ctx) => host.commands.get("perf").handler(args, c),
		branch: () => host.entries.map(([customType, data]) => ({ type: "custom", customType, data })),
	};
}

async function request(f: ReturnType<typeof fixture>, tick: (ms: number) => void, ctx = f.ctx, message = assistant) {
	await f.emit("turn_start", {}, ctx);
	await f.emit("before_provider_request", {}, ctx);
	tick(842);
	await f.emit("message_start", { message }, ctx);
	const delta = { message, assistantMessageEvent: { type: "text_delta", delta: "fixture response" } };
	await f.emit("message_update", delta, ctx);
	tick(1000);
	await f.emit("message_update", delta, ctx);
	tick(500);
	await f.emit("message_end", { message }, ctx);
}

test("compact/full/off are exclusive; tools do not decay the settled status; panel still opens off", async (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const f = fixture();
	await f.emit("session_start");
	assert.equal(f.ctx.ui.setWidget.calls.length, 0);
	await request(f, (ms) => { now += ms; });
	assert.deepEqual(f.ctx.ui.setStatus.calls[0], ["perf", "◷ 0.00s"]);
	assert.ok(f.ctx.ui.setStatus.calls.some(([, text]) => text?.includes(" t/s")));
	assert.deepEqual(f.ctx.ui.setStatus.calls.at(-1), ["perf", "◷ 0.84s · 86 t/s"]);
	assert.deepEqual(f.entries, [], "message_end publishes, but does not persist before turn_end");
	const tool = { toolCallId: "fixture", toolName: "bash", args: { content: "fixture arguments" } };
	const statusChanges = f.ctx.ui.setStatus.calls.length;
	await f.emit("tool_execution_start", tool);
	now += 8000;
	await f.emit("tool_execution_end", { ...tool, durationMs: 8000 });
	assert.equal(f.ctx.ui.setStatus.calls.length, statusChanges);
	assert.deepEqual(f.entries, []);
	await f.emit("turn_end");
	await f.emit("agent_end");
	assert.deepEqual(f.entries, [["perf:v1", {
		kind: "turn",
		sample: { at: f.entries[0][1].sample.at, model: "fixture/mock", requestMs: 1842,
			ttftMs: 842, decodeMs: 1000, input: 60, cacheRead: 900, cacheWrite: 40, output: 86 },
		tools: [{ at: f.entries[0][1].tools[0].at, name: "bash", durationMs: 8000 }],
	}]]);
	await f.command("full");
	await f.command("full");
	assert.equal(f.entries.length, 2, "an unchanged mode is not persisted again");
	assert.deepEqual(f.ctx.ui.setStatus.calls.at(-1), ["perf", undefined]);
	const [key, factory, options] = f.ctx.ui.setWidget.calls.at(-1);
	assert.equal(key, "perf");
	assert.deepEqual(options, { placement: "belowEditor" });
	const requestRender = createMockFunction();
	const widget = factory({ requestRender }, f.ctx.ui.theme);
	assert.equal(widget.render(120).length, 1);
	assert.match(widget.render(120)[0], /In 1.0k · Out 86 · Cache 90%$/);
	assert.doesNotMatch(widget.render(25)[0], /cache/);
	await request(f, (ms) => { now += ms; });
	await f.emit("turn_end");
	assert.equal(f.ctx.ui.setWidget.calls.length, 1, "stream updates do not replace the widget");
	assert.ok(requestRender.calls.length > 0);
	await f.command("off");
	assert.deepEqual(f.ctx.ui.setWidget.calls.at(-1), ["perf", undefined]);
	await f.command("");
	assert.equal(f.custom.calls.length, 1);
	await f.command("compact");
	assert.deepEqual(f.ctx.ui.setStatus.calls.at(-1), ["perf", "◷ 0.84s · 86 t/s"]);
	await f.emit("session_shutdown");
	assert.deepEqual(f.ctx.ui.setStatus.calls.at(-1), ["perf", undefined]);
});

test("replay follows the active branch, reset survives reload, and session replacement has no stale state", async (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const f = fixture();
	await f.emit("session_start");
	await f.command("full");
	await request(f, (ms) => { now += ms; });
	await f.emit("turn_end");
	const oldBranch = f.branch();
	await f.command("reset");
	const resetBranch = f.branch();
	const render = (ctx = f.ctx) => ctx.ui.setWidget.calls.findLast(([, factory]) => typeof factory === "function")[1](
		{ requestRender() {} }, ctx.ui.theme,
	).render(120)[0];
	assert.equal(render(), "");
	const reload = fixture({ entries: resetBranch });
	await reload.emit("session_start", { reason: "reload" });
	assert.equal(render(reload.ctx), "");
	assert.deepEqual(reload.entries, [], "replay does not append entries");
	const handlerCounts = [...reload.handlers].map(([name, handlers]) => [name, handlers.length]);
	let selectedBranch = oldBranch;
	const branchCtx = createMockContext({
		entries: resetBranch,
		sessionManager: { getBranch: () => selectedBranch },
		ui: reload.ctx.ui,
	});
	await reload.emit("session_tree", {}, branchCtx);
	assert.match(render(reload.ctx), /TG 86 t\/s/);
	selectedBranch = [];
	await reload.emit("session_tree", {}, branchCtx);
	assert.equal(render(reload.ctx), "", "mode is session-scoped, data is branch-scoped");
	assert.deepEqual([...reload.handlers].map(([name, handlers]) => [name, handlers.length]), handlerCounts);
	await reload.emit("session_shutdown", { reason: "new" }, branchCtx);
	const freshCtx = createMockContext();
	await reload.emit("session_start", { reason: "new" }, freshCtx);
	assert.deepEqual(freshCtx.ui.setStatus.calls, []);
	assert.deepEqual(freshCtx.ui.setWidget.calls, []);
	await request(reload, (ms) => { now += ms; }, freshCtx);
	await reload.emit("turn_end", {}, freshCtx);
	assert.deepEqual(reload.entries.map(([, data]) => data.kind), ["turn"]);
});

test("RPC and headless sessions persist without touching terminal UI", async (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	for (const mode of ["rpc", "print", "json"]) {
		const f = fixture({ mode, hasUI: mode === "rpc" });
		await f.emit("session_start");
		await f.command("full");
		await f.command("");
		await request(f, (ms) => { now += ms; });
		await f.emit("session_shutdown");
		assert.deepEqual(f.entries.map(([, data]) => data.kind), ["mode", "turn"]);
		assert.deepEqual(f.ctx.ui.setStatus.calls, []);
		assert.deepEqual(f.ctx.ui.setWidget.calls, []);
		assert.deepEqual(f.custom.calls, []);
	}
});

test("model changes hide mismatched history and an active request never borrows last usage", async (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const f = fixture({ model: { provider: "fixture", id: "mock" } });
	await f.emit("session_start");
	await request(f, (ms) => { now += ms; });
	await f.emit("turn_end");
	await f.emit("model_select", { model: { provider: "other", id: "mock" } });
	assert.deepEqual(f.ctx.ui.setStatus.calls.at(-1), ["perf", undefined]);
	await f.command("full");
	const widget = f.ctx.ui.setWidget.calls.at(-1)[1]({ requestRender() {} }, f.ctx.ui.theme);
	assert.equal(widget.render(120)[0], "");
	await f.emit("turn_start");
	await f.emit("before_provider_request");
	assert.equal(widget.render(120)[0], "◷ 0.00s");
	await f.emit("model_select", { model: { provider: "fixture", id: "mock" } });
	assert.equal(widget.render(120)[0], "◷ 0.00s", "an active request survives a switch back to the previous model");
	await f.emit("agent_end");
	assert.equal(widget.render(120)[0], "", "an unfinished request never restores the earlier result");
	const restored = fixture({ entries: f.branch(), model: { provider: "fixture", id: "mock" } });
	await restored.emit("session_start", { reason: "reload" });
	const restoredWidget = restored.ctx.ui.setWidget.calls.at(-1)[1]({ requestRender() {} }, restored.ctx.ui.theme);
	assert.equal(restoredWidget.render(120)[0], "");
});

test("virtual model completion stays visible after reload; the sample records the physical model", async (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const model = { provider: "router", id: "auto" };
	const physical = { ...assistant, provider: "fixture", model: "physical" };
	const f = fixture({ model });
	await f.emit("session_start");
	await request(f, (ms) => { now += ms; }, f.ctx, physical);
	assert.deepEqual(f.ctx.ui.setStatus.calls.at(-1), ["perf", "◷ 0.84s · 86 t/s"]);
	await f.emit("turn_end");
	assert.equal(f.entries[0][1].sample.model, "fixture/physical");
	const restored = fixture({ model, entries: f.branch() });
	await restored.emit("session_start", { reason: "reload" });
	assert.deepEqual(restored.ctx.ui.setStatus.calls.at(-1), ["perf", "◷ 0.84s · 86 t/s"]);
	await restored.emit("model_select", { model: { provider: "fixture", id: "physical" } });
	assert.deepEqual(restored.ctx.ui.setStatus.calls.at(-1), ["perf", undefined]);
});

test("abort/error hide the older success both now and after branch replay, without losing its sample", async (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const tick = (ms: number) => { now += ms; };
	for (const stopReason of ["aborted", "error"]) {
		const f = fixture();
		await f.emit("session_start");
		await request(f, tick);
		await f.emit("turn_end");
		const failure = { ...assistant, stopReason };
		await request(f, tick, f.ctx, failure);
		assert.deepEqual(f.ctx.ui.setStatus.calls.at(-1), ["perf", undefined]);
		await f.emit("turn_end");
		assert.deepEqual(f.entries[1][1], { kind: "turn", failed: true });
		await f.command("");
		assert.equal(f.custom.calls.length, 1);
		const goodBranch = f.branch().slice(0, 1);
		// Pi can leave the perf entry behind when /tree lands on the assistant.
		const failedAssistantBranch = [...goodBranch, { type: "message", message: failure }];
		const restored = fixture({ entries: goodBranch });
		await restored.emit("session_start", { reason: "reload" });
		assert.deepEqual(restored.ctx.ui.setStatus.calls.at(-1), ["perf", "◷ 0.84s · 86 t/s"]);
		for (const branch of [failedAssistantBranch, f.branch()]) {
			const branchCtx = createMockContext({ entries: branch, ui: restored.ctx.ui });
			await restored.emit("session_tree", {}, branchCtx);
			assert.deepEqual(restored.ctx.ui.setStatus.calls.at(-1), ["perf", undefined]);
		}
	}
});

test("reset flushes staged finals before its marker; tree does not flush old data into the destination", async (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const f = fixture();
	await f.emit("session_start");
	await request(f, (ms) => { now += ms; });
	await f.command("reset");
	await f.emit("turn_end");
	assert.deepEqual(f.entries.map(([, data]) => data.kind), ["turn", "reset"]);
	assert.deepEqual(f.ctx.ui.setStatus.calls.at(-1), ["perf", undefined]);
	await request(f, (ms) => { now += ms; });
	await f.emit("session_tree");
	await f.emit("agent_end");
	assert.deepEqual(f.entries.map(([, data]) => data.kind), ["turn", "reset"]);
	assert.deepEqual(f.ctx.ui.setStatus.calls.at(-1), ["perf", undefined]);
});
