import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionEvent } from "@earendil-works/pi-coding-agent";
import { track, type Live, type Sample, type ToolSpan } from "./metrics.js";

const epoch = 1_700_000_000_000;
const assistant = { role: "assistant", provider: "p", model: "m" };
const usage = { input: 240, cacheRead: 800, cacheWrite: 20, output: 96 };

function fixture(t: TestContext) {
	let mono = 0;
	let wall = epoch;
	t.mock.method(performance, "now", () => mono);
	t.mock.method(Date, "now", () => wall);
	t.mock.timers.enable({ apis: ["setInterval"] });
	const handlers = new Map<string, (event: unknown) => void>();
	const live: (Live | null)[] = [];
	const samples: Sample[] = [];
	const tools: ToolSpan[] = [];
	const lifecycle: string[] = [];
	const pi = { on: (name: string, handler: (event: unknown) => void) => handlers.set(name, handler) };
	const reset = track(pi as unknown as ExtensionAPI, {
		live: (value) => {
			live.push(value);
			if (!value) lifecycle.push("clear");
		},
		failed: () => lifecycle.push("failed"),
		sample: (value) => samples.push(value),
		tool: (value) => tools.push(value),
	});
	t.after(reset);
	function emit(type: ExtensionEvent["type"], data: Record<string, unknown> = {}) {
		handlers.get(type)?.({ ...data, type });
	}
	return {
		live, samples, tools, lifecycle, emit, reset,
		advance(ms: number) { mono += ms; wall += ms; },
		shiftWall(ms: number) { wall += ms; },
		open() { emit("message_start", { message: assistant }); },
		update(type: string, delta?: string) {
			emit("message_update", { message: assistant, assistantMessageEvent: { type, delta } });
		},
		finish(finalUsage: unknown = usage, stopReason = "stop") {
			emit("message_end", { message: { ...assistant, usage: finalUsage, stopReason } });
		},
	};
}

test("first meaningful delta starts TTFT, stalls count, and an 8s tool gap never dilutes either request", (t) => {
	const f = fixture(t);
	f.emit("turn_start");
	f.advance(50);
	f.emit("before_provider_request");
	f.advance(150);
	t.mock.timers.tick(200);
	assert.deepEqual(f.live.at(-1), { elapsedMs: 150, ttftMs: null, tps: null });
	f.open();
	f.update("thinking_start");
	f.update("thinking_delta", "");
	f.update("text_delta", " \n");
	f.advance(100);
	f.update("thinking_delta", "thinking");
	assert.deepEqual(f.live.at(-1), { elapsedMs: 250, ttftMs: 250, tps: null });
	f.advance(1750); // Include the entire provider stall.
	f.shiftWall(-60_000); // Duration calculation is independent of wall clock adjustments.
	f.update("toolcall_delta", "{}{}");
	assert.equal(f.live.at(-1)?.tps, 3000 / 1750);
	f.advance(2000);
	f.update("toolcall_end");
	f.finish(usage, "toolUse");
	assert.deepEqual(f.samples[0], {
		at: epoch + 50, model: "p/m", requestMs: 2000, ttftMs: 250, decodeMs: 1750, ...usage,
	});
	assert.equal(f.live.at(-1), null);

	f.emit("tool_execution_start", { toolCallId: "a", toolName: "bash", args: { command: "not recorded" } });
	f.advance(8000);
	f.emit("tool_result", { toolCallId: "a" });
	f.emit("tool_execution_end", { toolCallId: "a", toolName: "bash", durationMs: 8000 });
	assert.deepEqual(f.tools, [{ at: epoch + 4000 - 60_000 + 50, name: "bash", durationMs: 8000 }]);
	f.emit("turn_end");
	f.emit("turn_start");
	f.emit("before_provider_request");
	f.advance(500);
	f.open();
	f.update("text_delta", "visible");
	f.advance(1000);
	f.update("text_delta", " tail");
	f.finish();
	assert.deepEqual(f.samples[1], {
		at: epoch + 12000 - 60_000 + 50, model: "p/m", requestMs: 1500, ttftMs: 500, decodeMs: 1000, ...usage,
	});
});

test("live TPS rolls over three seconds, decays without deltas, and recovers without changing the final sample", (t) => {
	const f = fixture(t);
	f.emit("turn_start");
	f.emit("before_provider_request");
	f.advance(500);
	f.open();
	f.update("text_delta", "abcdefgh"); // +2 estimated tokens
	f.advance(1000);
	f.update("text_delta", "ijkl"); // +1 estimated token
	assert.equal(f.live.at(-1)?.tps, 3); // First second of output, not TTFT plus output.

	f.advance(1000);
	t.mock.timers.tick(200);
	assert.equal(f.live.at(-1)?.tps, 1.5); // Stall increases elapsed window, no new tokens.
	f.advance(1000);
	t.mock.timers.tick(200);
	assert.equal(f.live.at(-1)?.tps, 1 / 3); // First delta is now outside the window.
	f.advance(1000);
	t.mock.timers.tick(200);
	assert.equal(f.live.at(-1)?.tps, 0); // No deltas remain, but the response is still active.

	f.advance(1000);
	f.update("text_delta", "mnopqrstuvwx"); // +3 estimated tokens
	t.mock.timers.tick(200);
	assert.equal(f.live.at(-1)?.tps, 1); // Prior rate is gone; the 3s horizon includes the stall.
	f.advance(1000);
	f.finish();
	assert.deepEqual(f.samples[0], {
		at: epoch, model: "p/m", requestMs: 5500, ttftMs: 500, decodeMs: 5000, ...usage,
	});
	const renders = f.live.length;
	t.mock.timers.tick(600);
	assert.equal(f.live.length, renders); // Request completion stops timer-driven refresh.
});

test("one burst or sub-ms co-delivery decays live but has no final TPS", (t) => {
	const f = fixture(t);
	for (const coDelivery of [false, true]) {
		f.emit("turn_start");
		// Bridged provider: no payload hook. The timer runs before message_start.
		assert.deepEqual(f.live.at(-1), { elapsedMs: 0, ttftMs: null, tps: null });
		f.advance(400);
		t.mock.timers.tick(200);
		assert.deepEqual(f.live.at(-1), { elapsedMs: 400, ttftMs: null, tps: null });
		f.open();
		f.update("toolcall_delta", "{}{}");
		if (coDelivery) {
			f.advance(0.25);
			f.update("text_delta", "more");
		}
		assert.equal(f.live.at(-1)?.tps, null);
		f.advance(coDelivery ? 499.75 : 500);
		t.mock.timers.tick(200);
		assert.equal(f.live.at(-1)?.tps, coDelivery ? 4 : 2);
		f.advance(500);
		t.mock.timers.tick(200);
		assert.equal(f.live.at(-1)?.tps, coDelivery ? 2 : 1);
		f.advance(2001);
		t.mock.timers.tick(200);
		assert.equal(f.live.at(-1)?.tps, 0);
		f.finish();
		assert.equal(f.samples.at(-1)?.ttftMs, 400);
		assert.equal(f.samples.at(-1)?.decodeMs, null);
		assert.equal(f.samples.at(-1)?.output, 96);
	}
});

test("missing or zero provider usage can have live TPS but never becomes final decode TPS", (t) => {
	const f = fixture(t);
	for (const finalUsage of [null, { input: 2, output: 0, cacheRead: NaN, cacheWrite: -1 }]) {
		f.emit("turn_start");
		f.emit("before_provider_request");
		f.open();
		f.update("text_delta", "some");
		f.advance(100);
		f.update("text_delta", "text");
		assert.equal(f.live.at(-1)?.tps, 20);
		f.finish(finalUsage);
		assert.deepEqual(f.samples.at(-1), {
			at: Date.now() - 100, model: "p/m", requestMs: 100, ttftMs: 0, decodeMs: null,
			input: finalUsage?.input ?? 0, cacheRead: 0, cacheWrite: 0, output: 0,
		});
	}
});

test("retry, error, abort, and session resets never reuse a stale request", (t) => {
	const f = fixture(t);
	for (const stopReason of ["error", "aborted"]) {
		f.emit("turn_start");
		f.emit("before_provider_request");
		f.open();
		f.update("text_delta", "interrupted");
		f.finish(usage, stopReason);
		assert.equal(f.live.at(-1), null);
	}
	f.emit("turn_start");
	f.emit("before_provider_request");
	f.open();
	f.update("text_delta", "old session");
	f.emit("tool_execution_start", { toolCallId: "old" });
	f.emit("session_start");
	f.update("text_delta", "late delta");
	f.finish();
	f.emit("tool_execution_end", { toolCallId: "old", toolName: "bash", durationMs: 100 });
	assert.deepEqual(f.samples, []);
	assert.deepEqual(f.tools, []);
	assert.equal(f.live.at(-1), null);

	f.emit("turn_start");
	f.advance(200); // The provisional wait must not affect measured TTFT.
	t.mock.timers.tick(200);
	assert.equal(f.live.at(-1)?.elapsedMs, 200);
	f.emit("before_provider_request");
	assert.equal(f.live.at(-1)?.elapsedMs, 0);
	f.advance(5000); // Retry waiting before Pi exposes the next payload.
	t.mock.timers.tick(200);
	f.emit("before_provider_request");
	assert.equal(f.live.at(-1)?.elapsedMs, 5000);
	f.advance(40);
	f.open();
	f.update("text_delta", "fresh");
	f.finish();
	assert.deepEqual(f.samples, [{ at: epoch + 200, model: "p/m", requestMs: 5040, ttftMs: 5040, decodeMs: null, ...usage }]);

	f.emit("turn_start");
	f.emit("before_provider_request");
	f.open();
	f.reset();
	f.finish();
	assert.equal(f.samples.length, 1);
	assert.equal(f.live.at(-1), null);
});

test("an interrupted request reports failure once, before clearing live", (t) => {
	const f = fixture(t);
	for (const terminal of ["error", "aborted", "agent_end"] as const) {
		f.emit("turn_start");
		if (terminal === "error") f.open();
		if (terminal !== "agent_end") f.finish(usage, terminal);
		f.emit("agent_end");
		assert.deepEqual(f.lifecycle.splice(0), ["failed", "clear"]);
	}
	assert.deepEqual(f.samples, []);
	const renders = f.live.length;
	t.mock.timers.tick(600);
	assert.equal(f.live.length, renders);

	f.emit("turn_start");
	f.open();
	f.finish();
	f.emit("agent_end");
	f.emit("turn_start");
	f.reset();
	assert.deepEqual(f.lifecycle, ["clear", "clear"]);
});

test("tool spans use execute-only host durations and match parallel calls by ID", (t) => {
	const f = fixture(t);
	f.emit("tool_execution_start", { toolCallId: "first", toolName: "same" });
	f.advance(100);
	f.emit("tool_execution_start", { toolCallId: "second", toolName: "same" });
	f.emit("tool_execution_start", { toolCallId: "blocked", toolName: "same" });
	f.advance(200);
	f.emit("tool_execution_end", { toolCallId: "blocked", toolName: "same", isError: true });
	f.emit("tool_result", { toolCallId: "second" });
	f.advance(100);
	f.emit("tool_execution_end", { toolCallId: "second", toolName: "same", durationMs: 150 });
	f.advance(100);
	f.emit("tool_result", { toolCallId: "first" });
	f.advance(400);
	f.emit("tool_execution_end", { toolCallId: "first", toolName: "same", durationMs: 300, isError: true });
	assert.deepEqual(f.tools, [
		{ at: epoch + 150, name: "same", durationMs: 150 },
		{ at: epoch + 200, name: "same", durationMs: 300 },
	]);
});
