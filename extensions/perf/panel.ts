/**
 * Read-only `/perf` statistics panel.
 *
 * Adapted from pi-tps-stats 0.3.2 (MIT, restevean/pi-tps-stats) into a
 * responsive four-tab TUI. The renderer is pure; `showPanel` only adds
 * keyboard navigation and viewport state. Metrics are client-observed:
 * TG is output tokens over measured generation time (excluding TTFT and
 * local tools), PP≈ is (input + cacheWrite) / TTFT and is an approximation,
 * not a server-reported prefill figure. No prompt or output content is kept.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Sample, ToolSpan } from "./metrics.js";

export type PanelTab = "overview" | "requests" | "models" | "trace";

export const PANEL_TABS: ReadonlyArray<{ id: PanelTab; key: string; label: string; short: string }> = [
	{ id: "overview", key: "1", label: "Overview", short: "Ovr" },
	{ id: "requests", key: "2", label: "Requests", short: "Req" },
	{ id: "models", key: "3", label: "Models", short: "Mod" },
	{ id: "trace", key: "4", label: "Trace", short: "Trc" },
];

export interface PanelStyle {
	frame(text: string): string;
	title(text: string): string;
	text(text: string): string;
	muted(text: string): string;
	accent(text: string): string;
	key(text: string): string;
	keyText(text: string): string;
}

const identity = (text: string): string => text;
export const PLAIN_PANEL_STYLE: PanelStyle = {
	frame: identity,
	title: identity,
	text: identity,
	muted: identity,
	accent: identity,
	key: identity,
	keyText: identity,
};

type ThemeLike = { fg?: (color: string, text: string) => string; bold?: (text: string) => string };

export function panelStyleFromTheme(theme: unknown): PanelStyle {
	const t = (theme ?? {}) as ThemeLike;
	const fg = (color: string, text: string): string => (typeof t.fg === "function" ? t.fg(color, text) : text);
	const bold = (text: string): string => (typeof t.bold === "function" ? t.bold(text) : text);
	return {
		frame: (text) => fg("dim", text),
		title: (text) => fg("accent", bold(text)),
		text: (text) => fg("text", text),
		muted: (text) => fg("muted", text),
		accent: (text) => fg("accent", text),
		key: (text) => fg("accent", bold(text)),
		keyText: (text) => fg("dim", text),
	};
}

export interface PanelMetrics {
	count: number;
	modelCount: number;
	toolCount: number;
	toolUnionMs: number;
	totalInput: number;
	totalCacheRead: number;
	totalCacheWrite: number;
	totalOutput: number;
	tgTps: number | null;
	tgP50: number | null;
	tgP95: number | null;
	ttftMeanMs: number | null;
	ttftP50Ms: number | null;
	ttftP95Ms: number | null;
	ppApprox: number | null;
	cacheHit: number | null;
	effectiveTps: number | null;
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const tokens = (value: unknown): number => (finite(value) && value > 0 ? value : 0);
const optionalNonNegative = (value: unknown): number | null => (finite(value) && value >= 0 ? value : null);
const decodeSeconds = (sample: Sample): number | null => (finite(sample.decodeMs) && sample.decodeMs > 0 ? sample.decodeMs / 1000 : null);
const ttftMs = (sample: Sample): number | null => optionalNonNegative(sample.ttftMs);
const requestSeconds = (sample: Sample): number | null => (finite(sample.requestMs) && sample.requestMs > 0 ? sample.requestMs / 1000 : null);

const sampleTg = (sample: Sample): number | null => {
	const seconds = decodeSeconds(sample);
	if (seconds === null) return null;
	const output = tokens(sample.output);
	return output / seconds;
};

const promptTokens = (sample: Sample): number =>
	tokens(sample.input) + tokens(sample.cacheRead) + tokens(sample.cacheWrite);

const sampleCacheHit = (sample: Sample): number | null => {
	const prompt = promptTokens(sample);
	return prompt > 0 ? tokens(sample.cacheRead) / prompt : null;
};

export function percentile(values: readonly number[], q: number): number | null {
	const sorted = values.filter(finite).sort((a, b) => a - b);
	if (sorted.length === 0) return null;
	const clampedQ = Math.min(1, Math.max(0, q));
	const pos = (sorted.length - 1) * clampedQ;
	const lo = Math.floor(pos);
	const hi = Math.ceil(pos);
	const weight = pos - lo;
	const lowValue = sorted[lo] ?? 0;
	const highValue = sorted[hi] ?? lowValue;
	return lowValue + (highValue - lowValue) * weight;
}

/**
 * Union duration of tool intervals. Overlapping or touching spans count once
 * in totals; individual calls still count in `toolCount`.
 */
export function toolUnionDurationMs(tools: readonly ToolSpan[]): number {
	const intervals: Array<{ start: number; end: number }> = [];
	for (const tool of tools) {
		if (!finite(tool.at) || !finite(tool.durationMs) || tool.durationMs <= 0) continue;
		const start = tool.at;
		const end = tool.at + tool.durationMs;
		if (!finite(start) || !finite(end) || end <= start) continue;
		intervals.push({ start, end });
	}
	intervals.sort((a, b) => a.start - b.start || a.end - b.end);
	let total = 0;
	let currentStart = 0;
	let currentEnd = -Infinity;
	let open = false;
	for (const interval of intervals) {
		if (!open) {
			currentStart = interval.start;
			currentEnd = interval.end;
			open = true;
		} else if (interval.start <= currentEnd) {
			if (interval.end > currentEnd) currentEnd = interval.end;
		} else {
			total += currentEnd - currentStart;
			currentStart = interval.start;
			currentEnd = interval.end;
		}
	}
	if (open) total += currentEnd - currentStart;
	return total;
}

export function computePanelMetrics(samples: readonly Sample[], tools: readonly ToolSpan[]): PanelMetrics {
	let totalInput = 0;
	let totalCacheRead = 0;
	let totalCacheWrite = 0;
	let totalOutput = 0;
	let tgOutput = 0;
	let tgSeconds = 0;
	let requestOutput = 0;
	let requestSec = 0;
	let prefillTokens = 0;
	let prefillSec = 0;
	let ttftSum = 0;
	let ttftCount = 0;
	const tgValues: number[] = [];
	const ttftValues: number[] = [];
	const models = new Set<string>();
	for (const sample of samples) {
		models.add(sample.model);
		const input = tokens(sample.input);
		const cacheRead = tokens(sample.cacheRead);
		const cacheWrite = tokens(sample.cacheWrite);
		const output = tokens(sample.output);
		totalInput += input;
		totalCacheRead += cacheRead;
		totalCacheWrite += cacheWrite;
		totalOutput += output;

		const sec = decodeSeconds(sample);
		if (sec !== null) {
			tgOutput += output;
			tgSeconds += sec;
			const tg = sampleTg(sample);
			if (tg !== null) tgValues.push(tg);
		}
		const reqSec = requestSeconds(sample);
		if (reqSec !== null) {
			requestOutput += output;
			requestSec += reqSec;
		}
		const ttft = ttftMs(sample);
		if (ttft !== null) {
			ttftValues.push(ttft);
			ttftSum += ttft;
			ttftCount += 1;
			if (ttft > 0) {
				// Pair this request's prompt tokens with its TTFT. Unknown TTFT
				// requests contribute to neither side of PP≈.
				prefillTokens += input + cacheWrite;
				prefillSec += ttft / 1000;
			}
		}
	}
	const allPromptTokens = totalInput + totalCacheRead + totalCacheWrite;
	return {
		count: samples.length,
		modelCount: models.size,
		toolCount: tools.length,
		toolUnionMs: toolUnionDurationMs(tools),
		totalInput,
		totalCacheRead,
		totalCacheWrite,
		totalOutput,
		// TG is the weighted session speed: total output over total valid
		// generation time (client estimate, excluding TTFT and local tools).
		tgTps: tgSeconds > 0 ? tgOutput / tgSeconds : null,
		tgP50: percentile(tgValues, 0.5),
		tgP95: percentile(tgValues, 0.95),
		ttftMeanMs: ttftCount > 0 ? ttftSum / ttftCount : null,
		ttftP50Ms: percentile(ttftValues, 0.5),
		ttftP95Ms: percentile(ttftValues, 0.95),
		ppApprox: prefillSec > 0 ? prefillTokens / prefillSec : null,
		cacheHit: allPromptTokens > 0 ? totalCacheRead / allPromptTokens : null,
		effectiveTps: requestSec > 0 ? requestOutput / requestSec : null,
	};
}

const trimNumber = (value: number, digits: number): string => {
	const fixed = value.toFixed(digits);
	return fixed.includes(".") ? fixed.replace(/0+$/, "").replace(/\.$/, "") : fixed;
};

export function formatRate(value: number | null | undefined): string {
	if (!finite(value)) return "--";
	const abs = Math.abs(value);
	if (abs >= 1_000_000) return `${trimNumber(value / 1_000_000, 1)}M`;
	if (abs >= 1000) return `${trimNumber(value / 1000, 1)}k`;
	if (abs >= 100) return value.toFixed(0);
	if (abs >= 1) return trimNumber(value, 1);
	return trimNumber(value, 2);
}

export function formatDuration(ms: number | null | undefined): string {
	if (!finite(ms)) return "--";
	const sign = ms < 0 ? "-" : "";
	const abs = Math.abs(ms);
	if (abs >= 60_000) {
		const minutes = Math.floor(abs / 60_000);
		const seconds = Math.round((abs % 60_000) / 1000);
		return `${sign}${minutes}m${seconds}s`;
	}
	if (abs < 1000) return `${sign}${Math.round(abs)}ms`;
	if (abs < 10_000) return `${sign}${trimNumber(abs / 1000, 2)}s`;
	return `${sign}${trimNumber(abs / 1000, 1)}s`;
}

export function formatTokens(value: number | null | undefined): string {
	if (!finite(value)) return "--";
	const negative = value < 0 ? "-" : "";
	const abs = Math.abs(value);
	if (abs >= 1_000_000_000) return `${negative}${trimNumber(abs / 1_000_000_000, 1)}B`;
	if (abs >= 1_000_000) return `${negative}${trimNumber(abs / 1_000_000, 1)}M`;
	if (abs >= 1000) return `${negative}${trimNumber(abs / 1000, 1)}k`;
	return `${negative}${Math.round(abs)}`;
}

export function formatPercent(ratio: number | null | undefined): string {
	if (!finite(ratio)) return "--";
	return `${(ratio * 100).toFixed(1)}%`;
}

const SPARKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;
const WAIT_CHAR = "░";
const DECODE_CHAR = "█";
const TOOL_CHAR = "▒";

/** Unicode sparkline, oldest on the left. Null/non-finite values are skipped. */
export function sparkline(values: readonly (number | null | undefined)[], maxWidth?: number): string {
	const limit = maxWidth === undefined || !finite(maxWidth) ? values.length : Math.max(0, Math.floor(maxWidth));
	if (limit === 0) return "";
	const clean = values.filter(finite);
	if (clean.length === 0) return "";
	const shown = clean.slice(-limit);
	const min = Math.min(...shown);
	const max = Math.max(...shown);
	return shown
		.map((value) => {
			if (max === min) return max > 0 ? SPARKS[4] : SPARKS[0];
			const index = Math.round(((value - min) / (max - min)) * (SPARKS.length - 1));
			return SPARKS[Math.min(SPARKS.length - 1, Math.max(0, index))];
		})
		.join("");
}

function clipText(text: string, width: number): string {
	if (width <= 0) return "";
	return truncateToWidth(text, width, "…");
}

function padToWidth(text: string, width: number): string {
	if (width <= 0) return "";
	const clipped = truncateToWidth(text, width, "");
	return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

function fitField(text: string, width: number, align: "left" | "right" = "left"): string {
	if (width <= 0) return "";
	const clipped = truncateToWidth(text, width, "…");
	const padding = " ".repeat(Math.max(0, width - visibleWidth(clipped)));
	return align === "right" ? padding + clipped : clipped + padding;
}

function formatTimestamp(at: number): string {
	if (!finite(at)) return "--:--:--.---";
	const date = new Date(at);
	const pad = (value: number, size = 2): string => String(value).padStart(size, "0");
	return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

export interface RenderPanelOptions {
	width: number;
	height?: number;
	tab?: PanelTab;
	scroll?: number;
	style?: PanelStyle;
}

const FRAME_MIN_WIDTH = 34;
const FRAME_MIN_HEIGHT = 7;
const EMPTY_WAIT = "Wait for a model request, then open /perf again.";

function normalizeTab(tab: PanelTab | undefined): PanelTab {
	return PANEL_TABS.some((entry) => entry.id === tab) ? (tab as PanelTab) : "overview";
}

function normalizeWidth(width: number | undefined): number {
	return finite(width) ? Math.max(1, Math.floor(width)) : 80;
}

function normalizeHeight(height: number | undefined): number {
	return finite(height) ? Math.max(1, Math.floor(height)) : 24;
}

function usesFrame(width: number, height: number): boolean {
	return width >= FRAME_MIN_WIDTH && height >= FRAME_MIN_HEIGHT;
}

function bodyRowsFor(width: number, height: number): number {
	const w = normalizeWidth(width);
	const h = normalizeHeight(height);
	return Math.max(0, h - (usesFrame(w, h) ? 4 : 3));
}

function contentInnerWidth(width: number, framed: boolean): number {
	return framed ? Math.max(0, width - 4) : width;
}

function metricRows(
	style: PanelStyle,
	labelWidth: number,
	width: number,
	label: string,
	value: string,
	extra?: string,
): string[] {
	const lead = padToWidth(style.muted(label), labelWidth) + " " + style.text(value);
	const full = extra ? lead + "  " + style.muted(extra) : lead;
	if (visibleWidth(full) <= width) return [full];
	const rows = [clipText(lead, width)];
	if (extra) {
		const indent = Math.min(labelWidth + 1, Math.max(0, width - 4));
		rows.push(clipText(" ".repeat(indent) + style.muted(extra), width));
	}
	return rows;
}

function renderTabs(tab: PanelTab, width: number, style: PanelStyle): string {
	const entries = PANEL_TABS.map((entry) => {
		const active = entry.id === tab;
		const text = `${entry.key} ${entry.label}`;
		return active ? style.accent(`[${text}]`) : style.muted(text);
	});
	const full = entries.join("  ");
	if (visibleWidth(full) <= width) return full;
	const compact = PANEL_TABS.map((entry) => {
		const active = entry.id === tab;
		const text = `${entry.key} ${entry.short}`;
		return active ? style.accent(`[${text}]`) : style.muted(text);
	}).join(" ");
	if (visibleWidth(compact) <= width) return compact;
	const activeIndex = PANEL_TABS.findIndex((entry) => entry.id === tab);
	const current = PANEL_TABS[activeIndex] ?? PANEL_TABS[0]!;
	return clipText(style.accent(`${activeIndex + 1}/${PANEL_TABS.length} ${current.label}`), width);
}

function renderHints(
	style: PanelStyle,
	width: number,
	scrollable: boolean,
	from: number,
	to: number,
	total: number,
): string {
	const tabKeys = `${style.key("←→")} ${style.keyText("tabs")}`;
	const jumpKeys = `${style.key("1–4")} ${style.keyText("jump")}`;
	const esc = `${style.key("Esc")} ${style.keyText("close")}`;
	const scroll = scrollable
		? `${style.key("↑↓")} ${style.keyText("scroll")} ${style.muted(`${from + 1}–${to}/${total}`)}`
		: "";
	const separator = style.muted(" · ");
	const candidates = [
		[tabKeys, jumpKeys, scroll, esc].filter(Boolean).join(separator),
		[tabKeys, scroll, esc].filter(Boolean).join(separator),
		[scroll, esc].filter(Boolean).join(separator),
		[tabKeys, esc].join(separator),
		esc,
		style.key("Esc"),
	].filter(Boolean);
	const fit = candidates.find((candidate) => visibleWidth(candidate) <= width);
	if (fit) return fit;
	return clipText(style.key("Esc"), width);
}

function overviewBody(samples: readonly Sample[], tools: readonly ToolSpan[], width: number, style: PanelStyle): string[] {
	const metrics = computePanelMetrics(samples, tools);
	if (metrics.count === 0 && metrics.toolCount === 0) {
		return [
			style.accent("No performance data yet."),
			style.muted(EMPTY_WAIT),
		].map((line) => clipText(line, width));
	}
	const lines: string[] = [];
	const callsLabel = `${metrics.toolCount} call${metrics.toolCount === 1 ? "" : "s"}`;
	lines.push(
		clipText(
			style.muted(
				`Since reset or session start · ${metrics.count} request${metrics.count === 1 ? "" : "s"} · ${metrics.modelCount} model${metrics.modelCount === 1 ? "" : "s"} · ${callsLabel}`,
			),
			width,
		),
	);
	lines.push("");
	const labelWidth = width >= 40 ? 14 : Math.max(4, Math.min(10, width - 6));
	const add = (label: string, value: string, extra?: string): void => {
		lines.push(...metricRows(style, labelWidth, width, label, value, extra));
	};

	const tg = metrics.tgTps === null ? "--" : `${formatRate(metrics.tgTps)} tok/s`;
	add(
		"TG",
		tg,
		`weighted · p50 ${formatRate(metrics.tgP50)} · p95 ${formatRate(metrics.tgP95)} tok/s`,
	);
	const ttft = formatDuration(metrics.ttftMeanMs);
	add(
		"TTFT",
		ttft,
		`mean · p50 ${formatDuration(metrics.ttftP50Ms)} · p95 ${formatDuration(metrics.ttftP95Ms)}`,
	);
	const pp = metrics.ppApprox === null ? "--" : `${formatRate(metrics.ppApprox)} tok/s`;
	add("PP≈", pp, "prefill estimate · client observed only");
	add("Cache hit", formatPercent(metrics.cacheHit), "cacheRead / all prompt tokens");
	const effective = metrics.effectiveTps === null ? "--" : `${formatRate(metrics.effectiveTps)} tok/s`;
	add("Effective TPS", effective, "all API request time · excludes local tools");
	const toolsValue = metrics.toolCount === 0 ? "--" : formatDuration(metrics.toolUnionMs);
	if (metrics.toolCount > 0 || tools.length > 0) add("Local tools", toolsValue, `${callsLabel} · union, overlaps counted once`);

	lines.push("");
	const chronological = samples
		.slice()
		.sort((a, b) => (finite(a.at) && finite(b.at) ? a.at - b.at : 0));
	const sparkWidth = Math.max(0, width - 5);
	const tgValues = chronological.map(sampleTg);
	const ttftValues = chronological.map((sample) => ttftMs(sample));
	const addSpark = (label: string, values: Array<number | null>): void => {
		const spark = sparkline(values, sparkWidth);
		lines.push(style.muted(`${label} `) + style.accent(spark || "--"));
	};
	addSpark("TG  ", tgValues);
	addSpark("TTFT", ttftValues);
	return lines.map((line) => clipText(line, width));
}

interface IndexedSample {
	sample: Sample;
	number: number;
	order: number;
}

function chronologicalSamples(samples: readonly Sample[]): IndexedSample[] {
	const items = samples.map((sample, order) => ({
		sample,
		order,
		at: finite(sample.at) ? sample.at : 0,
	}));
	items.sort((a, b) => a.at - b.at || a.order - b.order);
	return items.map((item, index) => ({ sample: item.sample, order: item.order, number: index + 1 }));
}

function wideRequestHeader(style: PanelStyle, modelWidth: number): string {
	const cells = [
		fitField(style.muted("#"), 4, "right"),
		fitField(style.muted("Model"), modelWidth, "left"),
		fitField(style.muted("Input"), 7, "right"),
		fitField(style.muted("Cache"), 6, "right"),
		fitField(style.muted("Output"), 7, "right"),
		fitField(style.muted("TTFT"), 8, "right"),
		fitField(style.muted("TG"), 9, "right"),
	];
	return cells.join(" ");
}

function wideRequestRow(entry: IndexedSample, modelWidth: number, style: PanelStyle): string {
	const sample = entry.sample;
	const tg = sampleTg(sample);
	const cells = [
		fitField(style.muted(String(entry.number)), 4, "right"),
		fitField(style.accent(sample.model || "unknown"), modelWidth, "left"),
		fitField(style.text(formatTokens(sample.input)), 7, "right"),
		fitField(style.text(formatPercent(sampleCacheHit(sample))), 6, "right"),
		fitField(style.text(formatTokens(sample.output)), 7, "right"),
		fitField(style.text(formatDuration(ttftMs(sample))), 8, "right"),
		fitField(style.text(tg === null ? "--" : `${formatRate(tg)}`), 9, "right"),
	];
	return cells.join(" ");
}

function requestsBody(samples: readonly Sample[], width: number, style: PanelStyle): string[] {
	if (samples.length === 0) return [clipText(style.muted("No requests recorded."), width)];
	const chronological = chronologicalSamples(samples);
	const recentFirst = chronological.slice().reverse();
	const lines: string[] = [];
	const wide = width >= 64;
	const modelWidth = Math.max(8, width - 47);
	if (wide) lines.push(wideRequestHeader(style, modelWidth));
	for (const entry of recentFirst) {
		const sample = entry.sample;
		const tg = sampleTg(sample);
		const cache = formatPercent(sampleCacheHit(sample));
		const input = formatTokens(sample.input);
		const output = formatTokens(sample.output);
		const ttft = formatDuration(ttftMs(sample));
		const tgValue = tg === null ? "--" : `${formatRate(tg)} tok/s`;
		if (wide) {
			lines.push(wideRequestRow(entry, modelWidth, style));
			continue;
		}
		const prefix = style.muted(`#${entry.number} `);
		const modelRoom = Math.max(0, width - visibleWidth(prefix));
		lines.push(clipText(prefix + fitField(style.accent(sample.model || "unknown"), modelRoom, "left"), width));
		if (width >= 42) {
			lines.push(clipText(style.text(`in ${input} · cache ${cache} · out ${output}`), width));
			lines.push(clipText(style.text(`TTFT ${ttft} · TG ${tgValue}`), width));
		} else {
			lines.push(clipText(style.text(`in ${input} · out ${output}`), width));
			lines.push(clipText(style.text(`cache ${cache}`), width));
			lines.push(clipText(style.text(`TTFT ${ttft}`), width));
			lines.push(clipText(style.text(`TG ${tgValue}`), width));
		}
	}
	return lines.map((line) => clipText(line, width));
}

function modelsBody(samples: readonly Sample[], width: number, style: PanelStyle): string[] {
	if (samples.length === 0) return [clipText(style.muted("No model samples recorded."), width)];
	const groups = new Map<string, { samples: Sample[]; firstOrder: number }>();
	samples.forEach((sample, order) => {
		const key = sample.model || "unknown";
		const existing = groups.get(key);
		if (existing) existing.samples.push(sample);
		else groups.set(key, { samples: [sample], firstOrder: order });
	});
	const entries = Array.from(groups.entries())
		.map(([model, group]) => ({ model, ...group, metrics: computePanelMetrics(group.samples, []) }))
		.sort((a, b) => b.samples.length - a.samples.length || a.firstOrder - b.firstOrder);
	const lines: string[] = [];
	const labelWidth = width >= 40 ? 14 : Math.max(4, Math.min(10, width - 6));
	entries.forEach((entry, index) => {
		if (index > 0) lines.push("");
		lines.push(
			clipText(
				style.accent(entry.model || "unknown") +
					" " +
					style.muted(`· ${entry.samples.length} request${entry.samples.length === 1 ? "" : "s"}`),
				width,
			),
		);
		const metrics = entry.metrics;
		const add = (label: string, value: string, extra?: string): void => {
			lines.push(...metricRows(style, labelWidth, width, label, value, extra));
		};
		add(
			"TG",
			metrics.tgTps === null ? "--" : `${formatRate(metrics.tgTps)} tok/s`,
			`weighted · p50 ${formatRate(metrics.tgP50)} · p95 ${formatRate(metrics.tgP95)} tok/s`,
		);
		add(
			"TTFT",
			formatDuration(metrics.ttftMeanMs),
			`mean · p50 ${formatDuration(metrics.ttftP50Ms)} · p95 ${formatDuration(metrics.ttftP95Ms)}`,
		);
		add(
			"PP≈",
			metrics.ppApprox === null ? "--" : `${formatRate(metrics.ppApprox)} tok/s`,
			"prefill estimate",
		);
		add("Cache hit", formatPercent(metrics.cacheHit), "cacheRead / prompt tokens");
		add(
			"Effective TPS",
			metrics.effectiveTps === null ? "--" : `${formatRate(metrics.effectiveTps)} tok/s`,
			"all API time",
		);
	});
	return lines.map((line) => clipText(line, width));
}

interface TraceSegment {
	start: number;
	end: number;
	char: string;
}

interface TraceEvent {
	at: number;
	order: number;
	kind: "api" | "tool";
	label: string;
	segments: TraceSegment[];
}

interface TraceData {
	events: TraceEvent[];
	origin: number;
	end: number;
}

function buildTrace(samples: readonly Sample[], tools: readonly ToolSpan[]): TraceData {
	const indexed = chronologicalSamples(samples);
	const events: TraceEvent[] = [];
	let order = 0;
	for (const entry of indexed) {
		const sample = entry.sample;
		if (!finite(sample.at)) continue;
		const reqMs = finite(sample.requestMs) && sample.requestMs > 0 ? sample.requestMs : 0;
		const ttft = ttftMs(sample);
		const decode = finite(sample.decodeMs) && sample.decodeMs > 0 ? sample.decodeMs : 0;
		let waitMs = ttft ?? (decode > 0 ? 0 : reqMs);
		if (reqMs > 0) waitMs = Math.min(Math.max(0, waitMs), reqMs);
		waitMs = Math.max(0, waitMs);
		const decodeMs = reqMs > 0 ? Math.min(decode, Math.max(0, reqMs - waitMs)) : decode;
		const segments: TraceSegment[] = [];
		if (waitMs > 0) segments.push({ start: sample.at, end: sample.at + waitMs, char: WAIT_CHAR });
		if (decodeMs > 0) {
			segments.push({ start: sample.at + waitMs, end: sample.at + waitMs + decodeMs, char: DECODE_CHAR });
		}
		if (segments.length > 0) {
			events.push({
				at: sample.at,
				order: order++,
				kind: "api",
				label: `#${entry.number} ${sample.model || "unknown"}`,
				segments,
			});
		}
	}
	for (const tool of tools) {
		if (!finite(tool.at) || !finite(tool.durationMs) || tool.durationMs <= 0) continue;
		events.push({
			at: tool.at,
			order: order++,
			kind: "tool",
			label: `tool ${tool.name || "unknown"}`,
			segments: [{ start: tool.at, end: tool.at + tool.durationMs, char: TOOL_CHAR }],
		});
	}
	events.sort((a, b) => b.at - a.at || a.order - b.order);
	let origin = Infinity;
	let end = -Infinity;
	for (const event of events) {
		for (const segment of event.segments) {
			if (segment.start < origin) origin = segment.start;
			if (segment.end > end) end = segment.end;
		}
	}
	if (!finite(origin) || !finite(end)) {
		origin = 0;
		end = 1;
	}
	if (end <= origin) end = origin + 1;
	return { events, origin, end };
}

function waterfallBar(segments: readonly TraceSegment[], origin: number, end: number, cols: number): string {
	const width = Math.max(0, Math.floor(cols));
	if (width === 0) return "";
	const cells = new Array<string>(width).fill(" ");
	const span = end - origin > 0 ? end - origin : 1;
	for (const segment of segments) {
		if (!(segment.end > segment.start)) continue;
		let first = Math.floor(((segment.start - origin) / span) * width);
		let last = Math.ceil(((segment.end - origin) / span) * width) - 1;
		first = Math.min(width - 1, Math.max(0, first));
		last = Math.min(width - 1, Math.max(first, last));
		for (let col = first; col <= last; col++) cells[col] = segment.char;
	}
	return cells.join("").trimEnd();
}

function traceBody(samples: readonly Sample[], tools: readonly ToolSpan[], width: number, style: PanelStyle): string[] {
	const trace = buildTrace(samples, tools);
	if (trace.events.length === 0) return [clipText(style.muted("No trace spans recorded."), width)];
	const lines: string[] = [];
	lines.push(clipText(style.muted(`Timeline spans ${formatDuration(trace.end - trace.origin)} · newest first · client observed`), width));
	lines.push(clipText(style.muted(`${formatTimestamp(trace.origin)} → ${formatTimestamp(trace.end)}`), width));
	lines.push(
		clipText(
			style.muted(`${WAIT_CHAR} TTFT wait · ${DECODE_CHAR} generation · ${TOOL_CHAR} local tool`),
			width,
		),
	);
	lines.push("");
	const wide = width >= 50;
	for (const event of trace.events) {
		const time = formatTimestamp(event.at);
		if (wide) {
			const labelWidth = Math.max(8, Math.min(22, Math.floor((width - 14) * 0.38)));
			const prefix = style.muted(time) + " " + fitField(style.accent(event.label), labelWidth, "left") + " ";
			const barWidth = Math.max(1, width - visibleWidth(prefix));
			const bar = waterfallBar(event.segments, trace.origin, trace.end, barWidth);
			lines.push(clipText(prefix + style.text(bar), width));
			continue;
		}
		const timeText = style.muted(time);
		const labelRoom = Math.max(0, width - visibleWidth(timeText) - 1);
		lines.push(clipText(timeText + " " + fitField(style.accent(event.label), labelRoom, "left"), width));
		const bar = waterfallBar(event.segments, trace.origin, trace.end, width);
		lines.push(clipText(style.text(bar), width));
	}
	return lines.map((line) => clipText(line, width));
}

function buildPanelBody(
	samples: readonly Sample[],
	tools: readonly ToolSpan[],
	tab: PanelTab,
	width: number,
	style: PanelStyle,
): string[] {
	const safeWidth = Math.max(0, width);
	switch (tab) {
		case "requests":
			return requestsBody(samples, safeWidth, style);
		case "models":
			return modelsBody(samples, safeWidth, style);
		case "trace":
			return traceBody(samples, tools, safeWidth, style);
		case "overview":
		default:
			return overviewBody(samples, tools, safeWidth, style);
	}
}

interface SlicedBody {
	lines: string[];
	start: number;
	end: number;
}

function sliceBody(body: readonly string[], rows: number, scroll: number): SlicedBody {
	if (rows <= 0) return { lines: [], start: 0, end: 0 };
	const max = Math.max(0, body.length - rows);
	const start = Math.min(max, Math.max(0, finite(scroll) ? Math.floor(scroll) : 0));
	const end = Math.min(body.length, start + rows);
	return { lines: body.slice(start, end), start, end };
}

export function panelBodyRows(width: number, height: number): number {
	return bodyRowsFor(width, height);
}

/** Maximum scroll offset (in content lines) for the given viewport and tab. */
export function getPanelScrollLimit(
	samples: readonly Sample[],
	tools: readonly ToolSpan[],
	options: Omit<RenderPanelOptions, "scroll">,
): number {
	const width = normalizeWidth(options.width);
	const height = normalizeHeight(options.height);
	const tab = normalizeTab(options.tab);
	const style = options.style ?? PLAIN_PANEL_STYLE;
	const framed = usesFrame(width, height);
	const inner = contentInnerWidth(width, framed);
	const body = buildPanelBody(samples, tools, tab, inner, style);
	return Math.max(0, body.length - bodyRowsFor(width, height));
}

function renderPanel(pair: {
	samples: readonly Sample[];
	tools: readonly ToolSpan[];
	options: RenderPanelOptions;
}): string[] {
	const { samples, tools, options } = pair;
	const width = normalizeWidth(options.width);
	const height = normalizeHeight(options.height);
	const tab = normalizeTab(options.tab);
	const style = options.style ?? PLAIN_PANEL_STYLE;
	const framed = usesFrame(width, height);
	const inner = contentInnerWidth(width, framed);
	const body = buildPanelBody(samples, tools, tab, inner, style);
	const rows = Math.max(0, height - (framed ? 4 : 3));
	const maxScroll = Math.max(0, body.length - rows);
	const scroll = Math.min(maxScroll, Math.max(0, finite(options.scroll) ? Math.floor(options.scroll) : 0));
	const view = sliceBody(body, rows, scroll);
	const scrollable = maxScroll > 0;
	const tabsLine = renderTabs(tab, inner, style);
	const hints = renderHints(style, inner, scrollable, view.start, view.end, body.length);
	const activeTab = PANEL_TABS.find((entry) => entry.id === tab) ?? PANEL_TABS[0]!;

	if (!framed) {
		const title = clipText(style.title(`Perf · ${activeTab.label}`), width);
		const lines = [title, tabsLine, ...view.lines, hints];
		return lines.slice(0, height).map((line) => clipText(line, width));
	}

	const titleText = `perf · ${activeTab.label}`;
	const shownTitle = truncateToWidth(titleText, Math.max(0, width - 5), "…");
	const titleWidth = visibleWidth(shownTitle);
	const ruleLength = Math.max(0, width - 5 - titleWidth);
	const top = `${style.frame("╭─ ")}${style.title(shownTitle)}${style.frame(` ${"─".repeat(ruleLength)}╮`)}`;
	const edge = (text: string): string =>
		`${style.frame("│")} ${padToWidth(text, inner)} ${style.frame("│")}`;
	const bottom = style.frame(`╰${"─".repeat(Math.max(0, width - 2))}╯`);
	const paddedView = view.lines.slice();
	while (paddedView.length < rows) paddedView.push("");
	const lines = [
		top,
		edge(tabsLine),
		...paddedView.map(edge),
		edge(hints),
		bottom,
	];
	return lines.map((line) => truncateToWidth(line, width, ""));
}

export function renderPanelLines(
	samples: readonly Sample[],
	tools: readonly ToolSpan[],
	options: RenderPanelOptions,
): string[] {
	return renderPanel({ samples, tools, options });
}

/**
 * Show the interactive `/perf` panel. `samples` and `tools` are already
 * filtered to the current session/reset interval by the caller; the panel
 * never filters by range and never persists data.
 */
export async function showPanel(
	ctx: ExtensionContext,
	samples: readonly Sample[],
	tools: readonly ToolSpan[],
): Promise<void> {
	if (ctx.mode && ctx.mode !== "tui") {
		if (ctx.hasUI !== false && typeof ctx.ui?.notify === "function") {
			ctx.ui.notify("/perf panel requires interactive TUI mode", "warning");
		}
		return;
	}
	if (typeof ctx.ui?.custom !== "function") return;
	const sampleSnapshot = samples.map((sample) => ({ ...sample }));
	const toolSnapshot = tools.map((tool) => ({ ...tool }));
	const state: { tab: PanelTab; scroll: number } = { tab: "overview", scroll: 0 };

	await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
		let cache:
			| { width: number; height: number; tab: PanelTab; scroll: number; lines: string[] }
			| undefined;
		let lastWidth = 80;
		let lastHeight = 24;

		const currentHeight = (): number => {
			const rows = tui?.terminal?.rows;
			return finite(rows) ? Math.max(1, Math.floor(rows)) : 24;
		};
		const invalidate = (): void => {
			cache = undefined;
		};
		const requestRender = (): void => {
			invalidate();
			tui.requestRender();
		};
		const scrollLimit = (): number => {
			const style = panelStyleFromTheme(theme);
			return getPanelScrollLimit(sampleSnapshot, toolSnapshot, {
				width: lastWidth,
				height: lastHeight,
				tab: state.tab,
				style,
			});
		};
		const setScroll = (next: number): void => {
			const clamped = Math.min(scrollLimit(), Math.max(0, next));
			if (clamped === state.scroll) return;
			state.scroll = clamped;
			requestRender();
		};
		const selectTab = (nextTab: PanelTab): void => {
			if (nextTab === state.tab) return;
			state.tab = nextTab;
			state.scroll = 0;
			requestRender();
		};
		const cycleTab = (delta: number): void => {
			const index = PANEL_TABS.findIndex((entry) => entry.id === state.tab);
			const length = PANEL_TABS.length;
			const next = PANEL_TABS[(((index + delta) % length) + length) % length];
			if (next) selectTab(next.id);
		};

		return {
			invalidate,
			render(width: number): string[] {
				lastWidth = width;
				lastHeight = currentHeight();
				const height = lastHeight;
				if (
					cache &&
					cache.width === width &&
					cache.height === height &&
					cache.tab === state.tab &&
					cache.scroll === state.scroll
				) {
					return cache.lines;
				}
				const style = panelStyleFromTheme(theme);
				const limit = getPanelScrollLimit(sampleSnapshot, toolSnapshot, {
					width,
					height,
					tab: state.tab,
					style,
				});
				state.scroll = Math.min(limit, Math.max(0, state.scroll));
				const lines = renderPanel({
					samples: sampleSnapshot,
					tools: toolSnapshot,
					options: { width, height, tab: state.tab, scroll: state.scroll, style },
				});
				cache = { width, height, tab: state.tab, scroll: state.scroll, lines };
				return lines;
			},
			handleInput(data: string): void {
				if (
					matchesKey(data, "escape") ||
					keybindings?.matches?.(data, "tui.select.cancel") ||
					data === "q" ||
					data === "Q"
				) {
					done(undefined);
					return;
				}
				const numeric = PANEL_TABS.find((entry) => entry.key === data);
				if (numeric) {
					selectTab(numeric.id);
					return;
				}
				if (matchesKey(data, "left")) {
					cycleTab(-1);
					return;
				}
				if (matchesKey(data, "right")) {
					cycleTab(1);
					return;
				}
				const page = Math.max(1, panelBodyRows(lastWidth, lastHeight) - 1);
				if (matchesKey(data, "up")) setScroll(state.scroll - 1);
				else if (matchesKey(data, "down")) setScroll(state.scroll + 1);
				else if (matchesKey(data, "pageUp")) setScroll(state.scroll - page);
				else if (matchesKey(data, "pageDown")) setScroll(state.scroll + page);
				else if (matchesKey(data, "home")) setScroll(0);
				else if (matchesKey(data, "end")) setScroll(scrollLimit());
			},
		};
	});
}
