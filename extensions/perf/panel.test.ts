import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { Sample, ToolSpan } from "./metrics.js";
import {
	computePanelMetrics,
	formatDuration,
	formatPercent,
	formatRate,
	getPanelScrollLimit,
	PANEL_TABS,
	PLAIN_PANEL_STYLE,
	panelStyleFromTheme,
	renderPanelLines,
	showPanel,
	sparkline,
	toolUnionDurationMs,
	type PanelTab,
	type RenderPanelOptions,
} from "./panel.js";

const base = 1_700_000_000_000;
const modelA = "openai/gpt-test";
const modelB = "anthropic/claude-test";

function fixtureSamples(): Sample[] {
	return [
		{
			at: base,
			model: modelA,
			requestMs: 5000,
			ttftMs: 1000,
			decodeMs: 3000,
			input: 100,
			cacheRead: 850,
			cacheWrite: 50,
			output: 300,
		},
		{
			at: base + 10_000,
			model: modelA,
			requestMs: 4000,
			ttftMs: 800,
			decodeMs: 2500,
			input: 200,
			cacheRead: 700,
			cacheWrite: 100,
			output: 200,
		},
		{
			at: base + 20_000,
			model: modelB,
			requestMs: 3000,
			ttftMs: 500,
			decodeMs: 1500,
			input: 50,
			cacheRead: 950,
			cacheWrite: 0,
			output: 150,
		},
	];
}

function fixtureTools(): ToolSpan[] {
	return [
		{ at: base + 4000, name: "bash", durationMs: 5000 },
		{ at: base + 5000, name: "read", durationMs: 3000 },
		{ at: base + 12_000, name: "bash", durationMs: 1000 },
	];
}

function render(
	samples: readonly Sample[],
	tools: readonly ToolSpan[],
	overrides: Partial<RenderPanelOptions> = {},
): string[] {
	const options: RenderPanelOptions = {
		width: 100,
		height: 80,
		tab: "overview",
		scroll: 0,
		style: PLAIN_PANEL_STYLE,
		...overrides,
	};
	return renderPanelLines(samples, tools, options);
}

test("computePanelMetrics uses client-observed TG, PP≈, cache, and effective TPS", () => {
	const metrics = computePanelMetrics(fixtureSamples(), fixtureTools());
	assert.equal(metrics.count, 3);
	assert.equal(metrics.modelCount, 2);
	assert.equal(metrics.toolCount, 3);
	assert.equal(metrics.toolUnionMs, 6000);
	assert.equal(metrics.totalInput, 350);
	assert.equal(metrics.totalCacheRead, 2500);
	assert.equal(metrics.totalCacheWrite, 150);
	assert.equal(metrics.totalOutput, 650);

	// TG = total output / total valid decode seconds: 650 / (3 + 2.5 + 1.5).
	assert.ok(Math.abs((metrics.tgTps ?? 0) - 650 / 7) < 1e-9);
	assert.ok(Math.abs((metrics.tgP50 ?? 0) - 100) < 1e-9);
	assert.ok(Math.abs((metrics.tgP95 ?? 0) - 100) < 1e-9);
	assert.ok(Math.abs((metrics.ttftMeanMs ?? 0) - 2300 / 3) < 1e-9);
	assert.ok(Math.abs((metrics.ttftP50Ms ?? 0) - 800) < 1e-9);
	assert.ok(Math.abs((metrics.ttftP95Ms ?? 0) - 980) < 1e-9);
	// PP≈ = (input + cacheWrite) / TTFT seconds: 500 / 2.3.
	assert.ok(Math.abs((metrics.ppApprox ?? 0) - 500 / 2.3) < 1e-9);
	assert.ok(Math.abs((metrics.cacheHit ?? 0) - 2500 / 3000) < 1e-9);
	// Effective TPS = output / all request time: 650 / 12.
	assert.ok(Math.abs((metrics.effectiveTps ?? 0) - 650 / 12) < 1e-9);
});

test("metrics and renderers never divide by zero or emit NaN/Infinity", () => {
	const zero: Sample = {
		at: base,
		model: "empty/model",
		requestMs: 0,
		ttftMs: null,
		decodeMs: null,
		input: 0,
		cacheRead: 0,
		cacheWrite: 0,
		output: 0,
	};
	const invalidTtft: Sample = { ...zero, at: base + 1, ttftMs: 0, decodeMs: 0, output: 10, requestMs: 0 };
	const metrics = computePanelMetrics([zero, invalidTtft], []);
	assert.equal(metrics.tgTps, null);
	assert.equal(metrics.ttftMeanMs, 0);
	assert.equal(metrics.ppApprox, null);
	assert.equal(metrics.cacheHit, null);
	assert.equal(metrics.effectiveTps, null);
	for (const tab of PANEL_TABS) {
		const lines = render([zero, invalidTtft], [], { tab: tab.id, width: 80, height: 24 });
		const text = lines.join("\n");
		assert.doesNotMatch(text, /NaN|Infinity/);
	}
});

test("overlapping local tool spans count once in total union time", () => {
	const tools: ToolSpan[] = [
		{ at: 0, name: "a", durationMs: 5000 },
		{ at: 1000, name: "b", durationMs: 2000 },
		{ at: 4000, name: "c", durationMs: 3000 },
		{ at: 9000, name: "d", durationMs: 5000 },
		{ at: 10_000, name: "ignored", durationMs: 0 },
		{ at: 11_000, name: "ignored-negative", durationMs: -3 },
	];
	assert.equal(toolUnionDurationMs(tools), 12_000);
	const metrics = computePanelMetrics(fixtureSamples(), tools);
	assert.equal(metrics.toolCount, 6);
	assert.equal(metrics.toolUnionMs, 12_000);
	assert.equal(toolUnionDurationMs([]), 0);
});

test("sparkline is width and null safe", () => {
	assert.equal(sparkline([]), "");
	assert.equal(sparkline([null, undefined]), "");
	assert.equal(sparkline([1, 2, 3, 4, 5], 3).length, 3);
	assert.ok(/^[▁▂▃▄▅▆▇█]{5}$/.test(sparkline([1, 2, 3, 4, 5])));
	assert.equal(sparkline([5, 5, 5]), "▅▅▅");
	assert.equal(sparkline([0, 0]), "▁▁");
	assert.equal(sparkline([1, 2], 0), "");
});

test("overview labels TG/PP≈ as client observed and includes weighted, percentile, cache, effective, tools, and sparklines", () => {
	const lines = render(fixtureSamples(), fixtureTools(), { width: 120, height: 40 });
	const text = lines.join("\n");
	assert.match(text, /Since reset or session start/);
	assert.match(text, /3 requests/);
	assert.match(text, /2 models/);
	assert.match(text, /TG\s+92\.9 tok\/s/);
	assert.match(text, /weighted · p50 100 · p95 100 tok\/s/);
	assert.match(text, /TTFT\s+767ms/);
	assert.match(text, /mean · p50 800ms · p95 980ms/);
	assert.match(text, /PP≈\s+217 tok\/s/);
	assert.match(text, /prefill estimate · client observed only/);
	assert.match(text, /Cache hit\s+83\.3%/);
	assert.match(text, /Effective TPS\s+54\.2 tok\/s/);
	assert.match(text, /Local tools\s+6s/);
	assert.match(text, /3 calls · union, overlaps counted once/);
	assert.match(lines.filter((line) => line.includes("TG  ")).join(""), /[▁▂▃▄▅▆▇█]{3}/);
	assert.match(lines.filter((line) => line.includes("TTFT ")).join(""), /[▁▂▃▄▅▆▇█]{3}/);
});

test("no-data overview and all tabs are usable without throwing", () => {
	const overview = render([], [], { tab: "overview", width: 80, height: 24 });
	assert.match(overview.join("\n"), /No performance data yet/);
	for (const tab of PANEL_TABS) {
		const lines = render([], [], { tab: tab.id, width: 80, height: 24 });
		assert.ok(lines.length >= 3, `${tab.id} renders a panel`);
		assert.ok(lines.some((line) => line.includes(tab.label) || line.includes(tab.short)));
	}
});

test("requests tab is recent-first and wide table includes TG", () => {
	const lines = render(fixtureSamples(), fixtureTools(), { tab: "requests", width: 100, height: 40 });
	const text = lines.join("\n");
	assert.ok(text.includes("Model"));
	assert.ok(text.includes("TTFT"));
	assert.match(text, /TG/);
	const newest = lines.findIndex((line) => /\s3\s+.*claude-test/.test(line));
	const middle = lines.findIndex((line) => /\s2\s+.*gpt-test/.test(line));
	const oldest = lines.findIndex((line) => /\s1\s+.*gpt-test/.test(line));
	assert.ok(newest >= 0 && middle > newest && oldest > middle);
});

test("models tab groups by model with metrics and request counts", () => {
	const lines = render(fixtureSamples(), [], { tab: "models", width: 100, height: 60 });
	const text = lines.join("\n");
	assert.equal(lines.filter((line) => line.includes(modelA)).length, 1);
	assert.equal(lines.filter((line) => line.includes(modelB)).length, 1);
	assert.match(text, /· 2 requests/);
	assert.match(text, /· 1 request\b/);
	assert.match(text, /TG\s+90\.9 tok\/s/);
	assert.match(text, /PP≈\s+250 tok\/s/);
	assert.match(text, /Cache hit/);
	assert.match(text, /Effective TPS/);
});

test("trace tab renders timestamped wait/decode/tool waterfall with legend", () => {
	const lines = render(fixtureSamples(), fixtureTools(), { tab: "trace", width: 120, height: 60 });
	const text = lines.join("\n");
	assert.match(text, /Timeline spans 2[0-9]s · newest first · client observed/);
	assert.match(text, /\d{2}:\d{2}:\d{2}\.\d{3} → \d{2}:\d{2}:\d{2}\.\d{3}/);
	assert.match(text, /░ TTFT wait · █ generation · ▒ local tool/);
	assert.ok(lines.some((line) => /\d{2}:\d{2}:\d{2}\.\d{3}/.test(line) && line.includes("#3")));
	assert.ok(lines.some((line) => line.includes("tool bash")));
	assert.ok(lines.some((line) => line.includes("tool read")));
	assert.ok(text.includes("░"));
	assert.ok(text.includes("█"));
	assert.ok(text.includes("▒"));
});

test("scrolling clamps and shows older requests", () => {
	const many: Sample[] = Array.from({ length: 20 }, (_, index) => ({
		at: base + index * 1000,
		model: `model-${String(index).padStart(2, "0")}`,
		requestMs: 1000,
		ttftMs: 200,
		decodeMs: 700,
		input: 100,
		cacheRead: 500,
		cacheWrite: 0,
		output: 70,
	}));
	const options = { width: 50, height: 12, tab: "requests" as PanelTab, style: PLAIN_PANEL_STYLE };
	const limit = getPanelScrollLimit(many, [], options);
	assert.ok(limit > 0);
	const top = renderPanelLines(many, [], { ...options, scroll: 0 }).join("\n");
	assert.ok(top.includes("model-19"));
	assert.ok(!top.includes("model-00"));
	const bottom = renderPanelLines(many, [], { ...options, scroll: limit }).join("\n");
	assert.ok(bottom.includes("model-00"));
	const over = renderPanelLines(many, [], { ...options, scroll: limit + 999 }).join("\n");
	assert.equal(over, bottom);
});

test("responsive renderer keeps every line within narrow and Unicode widths", () => {
	const unicodeSamples: Sample[] = fixtureSamples().map((sample, index) => ({
		...sample,
		model: index === 2 ? "提供商/模型-🚀" : `openai/模型-${index}`,
	}));
	const unicodeTools: ToolSpan[] = [
		{ at: base + 4000, name: "工具-é", durationMs: 5000 },
		{ at: base + 6000, name: "bash", durationMs: 500 },
	];
	const widths = [5, 9, 12, 20, 30, 33, 34, 41, 48, 63, 80];
	const heights = [8, 24];
	for (const width of widths) {
		for (const height of heights) {
			for (const tab of PANEL_TABS) {
				for (const dataset of [
					{ samples: [], tools: [] },
					{ samples: unicodeSamples, tools: unicodeTools },
				]) {
					const lines = renderPanelLines(dataset.samples, dataset.tools, {
						width,
						height,
						tab: tab.id,
						scroll: 0,
					});
					assert.ok(lines.length <= height, `${tab.id} @ ${width}x${height} height`);
					for (const line of lines) {
						assert.ok(
							visibleWidth(line) <= width,
							`${tab.id} @ ${width}x${height} overflow ${visibleWidth(line)}: ${JSON.stringify(line)}`,
						);
					}
				}
			}
		}
	}
});

test("tiny heights still render without crashing", () => {
	for (const width of [1, 4, 12, 34]) {
		for (const height of [1, 2, 3, 4, 6, 7]) {
			const lines = render(fixtureSamples(), fixtureTools(), { width, height, tab: "trace" });
			assert.ok(lines.length <= height);
			for (const line of lines) assert.ok(visibleWidth(line) <= width);
		}
	}
});

test("zero visible body rows suppress scroll hints and limits", () => {
	const options = { width: 80, height: 3, tab: "trace" } as const;
	const samples = fixtureSamples();
	const tools = fixtureTools();
	const text = renderPanelLines(samples, tools, options).join("\n");
	assert.match(text, /Esc/);
	assert.doesNotMatch(text, /scroll|1–0/);
	assert.equal(getPanelScrollLimit(samples, tools, options), 0);
});

test("format helpers produce compact readable values", () => {
	assert.equal(formatRate(null), "--");
	assert.equal(formatRate(92.857), "92.9");
	assert.equal(formatRate(217.39), "217");
	assert.equal(formatRate(12345), "12.3k");
	assert.equal(formatDuration(null), "--");
	assert.equal(formatDuration(766.67), "767ms");
	assert.equal(formatDuration(6000), "6s");
	assert.equal(formatDuration(59_930), "59.9s");
	assert.equal(formatDuration(59_999), "1m0s");
	assert.equal(formatDuration(65_000), "1m5s");
	assert.equal(formatDuration(119_499), "1m59s");
	assert.equal(formatDuration(119_500), "2m0s");
	assert.equal(formatDuration(3_599_600), "60m0s");
	assert.equal(formatPercent(null), "--");
	assert.equal(formatPercent(2500 / 3000), "83.3%");
});

test("narrow requests rows keep TG visible instead of only wide columns", () => {
	const lines = render(fixtureSamples(), [], { tab: "requests", width: 30, height: 60 });
	const text = lines.join("\n");
	assert.match(text, /TTFT/);
	assert.match(text, /TG/);
	assert.match(text, /in 100 · out 300/);
	assert.match(text, /cache 85\.0%/);
});

test("showPanel opens, switches tabs, scrolls, and Escape closes", async () => {
	const samples = Array.from({ length: 75 }, (_, i) => ({
		...fixtureSamples()[2]!,
		at: 1700000000000 + i * 3000,
		model: i === 0 ? "fixture/oldest" : "fixture/other",
	}));
	const tools = fixtureTools();
	let component:
		| {
				render(width: number): string[];
				capturesViewportInput: boolean;
				handleInput(data: string): void;
				invalidate(): void;
		  }
		| undefined;
	let closed = 0;
	let renderRequests = 0;
	const fakeTui = {
		terminal: { rows: 24, columns: 80 },
		requestRender(): void {
			renderRequests += 1;
		},
	};
	let formattedOldest = 0;
	const fakeTheme = {
		fg: (_color: string, text: string) => {
			if (text.includes("fixture/oldest")) formattedOldest++;
			return text;
		},
		bold: (text: string) => text,
	};
	const fakeKeybindings = { matches: (_data: string, _binding: string) => false };
	const fakeContext = {
		mode: "tui",
		hasUI: true,
		ui: {
			custom: async (
				factory: (
					tui: typeof fakeTui,
					theme: typeof fakeTheme,
					keys: typeof fakeKeybindings,
					done: (value: undefined) => void,
				) => typeof component,
				options: unknown,
			): Promise<void> => {
				assert.deepEqual(options, {
					overlay: true,
					overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%" },
				});
				component = factory(fakeTui, fakeTheme, fakeKeybindings, () => {
					closed += 1;
				});
			},
			notify: (): void => {},
		},
	} as unknown as ExtensionContext;

	await showPanel(fakeContext, samples, tools);
	assert.ok(component, "custom() received a component");
	assert.equal(component.capturesViewportInput, true);
	assert.match(component.render(80).join("\n"), /\[1 Overview\]/);
	component.handleInput("2");
	const initial = component.render(80);
	assert.equal(initial.length, 24);
	assert.match(initial.join("\n"), /\[2 Requests\]/);
	assert.doesNotMatch(initial.join("\n"), /fixture\/oldest/);
	const buildsBeforeScroll = formattedOldest;
	assert.ok(buildsBeforeScroll > 0);
	component.handleInput("\x1b[6~"); // PageDown
	assert.notDeepEqual(component.render(80), initial);
	component.handleInput("\x1b[5~"); // PageUp
	assert.deepEqual(component.render(80), initial);
	component.handleInput("\x1b[F"); // End
	assert.match(component.render(80).join("\n"), /fixture\/oldest/);
	assert.equal(formattedOldest, buildsBeforeScroll, "scrolling reuses formatted body");
	fakeTui.terminal.rows = 16;
	component.handleInput("\x1b[F");
	const resized = component.render(80);
	assert.equal(resized.length, 16);
	assert.match(resized.join("\n"), /fixture\/oldest/);
	assert.equal(formattedOldest, buildsBeforeScroll, "same content width reuses formatted body");
	component.render(72);
	assert.ok(formattedOldest > buildsBeforeScroll, "width change rebuilds formatted body");
	assert.ok(renderRequests > 0);
	component.handleInput("4");
	assert.match(component.render(80).join("\n"), /\[4 Trace\]/);
	component.handleInput("\x1b[D");
	assert.match(component.render(80).join("\n"), /\[3 Models\]/);
	component.handleInput("\x1b");
	assert.equal(closed, 1);

	// Non-TUI contexts do not open the panel.
	let notified = "";
	const nonTui = {
		mode: "json",
		hasUI: false,
		ui: {
			custom: async (): Promise<void> => {
				throw new Error("must not be called");
			},
			notify: (message: string): void => {
				notified = message;
			},
		},
	} as unknown as ExtensionContext;
	await showPanel(nonTui, samples, tools);
	assert.equal(notified, "");
});

test("themed ANSI-styled lines still fit narrow widths", () => {
	const theme = {
		fg: (_color: string, text: string) => `\x1b[33m${text}\x1b[0m`,
		bold: (text: string) => `\x1b[1m${text}\x1b[0m`,
	};
	const style = panelStyleFromTheme(theme);
	for (const width of [12, 20, 34, 48, 80]) {
		for (const tab of PANEL_TABS) {
			const lines = renderPanelLines(fixtureSamples(), fixtureTools(), {
				width,
				height: 24,
				tab: tab.id,
				style,
			});
			for (const line of lines) {
				assert.ok(
					visibleWidth(line) <= width,
					`${tab.id} @ ${width} overflow ${visibleWidth(line)}`,
				);
			}
		}
	}
});
