import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { Sample } from "./metrics.js";
import { compactLine, fullLine } from "./presentation.js";

const sample: Sample = {
	at: 1000, model: "provider/model", requestMs: 1842, ttftMs: 842, decodeMs: 1000,
	input: 60, cacheRead: 900, cacheWrite: 40, output: 86,
};

test("compact line distinguishes estimates, waiting, and settled throughput", () => {
	assert.equal(compactLine(undefined, null), undefined);
	assert.equal(fullLine(sample, { elapsedMs: 12340, ttftMs: null, tps: null }, 80), "◷ 12.3s");
	assert.equal(compactLine(sample, { elapsedMs: 123400, ttftMs: null, tps: null }), "◷ 123s");
	assert.equal(compactLine(sample, { elapsedMs: 1500, ttftMs: 842, tps: 86.32 }, s => "[" + s + "]"), "◷ 0.84s · [86.3 t/s]");
	assert.equal(compactLine(sample, null), "◷ 0.84s · 86 t/s");
	assert.equal(compactLine(sample, { elapsedMs: 10, ttftMs: null, tps: null }), "◷ 0.01s");
	assert.equal(compactLine(sample, { elapsedMs: 1042, ttftMs: 842, tps: 52 }), "◷ 0.84s · 52 t/s");
});

test("full line shows only this request and uses total prompt for cache share", () => {
	assert.equal(fullLine(sample, null, 120),
		"◷ 0.84s · PP ≈119 t/s · TG 86 t/s · In 1.0k · Out 86 · Cache 90%");
});

test("missing or zero denominators are unavailable; narrow render stays on one line", () => {
	const zero = { ...sample, decodeMs: 0, ttftMs: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
	assert.equal(fullLine(zero, null, 120),
		"◷ 0.00s · In 0 · Out 0");
	assert.match(fullLine(sample, { elapsedMs: 102, ttftMs: 90, tps: 4 }, 120),
		/^◷ 0\.09s · TG 4 t\/s$/);
	for (const width of [0, 1, 7, 24, 40]) {
		const line = fullLine(sample, null, width);
		assert.ok(visibleWidth(line) <= width);
		assert.doesNotMatch(line, /\n/);
	}
	assert.equal(fullLine(sample, null, 23), "◷ 0.84s · TG 86 t/s");
});
