import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { track, type Live, type Sample, type ToolSpan } from "./metrics.js";
import { showPanel } from "./panel.js";
import { compactLine, fullLine } from "./presentation.js";

const KEY = "perf";
const ENTRY = "perf:v1";
type Mode = "compact" | "full" | "off";
type TurnData = { kind: "turn"; sample?: Sample; tools?: ToolSpan[] };
type RecordData =
	| { kind: "mode"; mode: Mode }
	| { kind: "reset" }
	| TurnData;

function isMode(value: unknown): value is Mode {
	return value === "compact" || value === "full" || value === "off";
}

function readMode(value: unknown): Mode | undefined {
	if (value && typeof value === "object" && "kind" in value && value.kind === "mode" &&
		"mode" in value && isMode(value.mode)) return value.mode;
}

function finite(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

// Whitelist the persisted fields so stream content cannot enter custom entries.
function normalizeSample(value: unknown): Sample | undefined {
	if (!value || typeof value !== "object") return;
	const { at, model, requestMs, ttftMs, decodeMs, input, cacheRead, cacheWrite, output } = value as Partial<Sample>;
	if (typeof model !== "string" || !finite(at) || !finite(requestMs) ||
		!(ttftMs === null || finite(ttftMs)) || !(decodeMs === null || finite(decodeMs)) ||
		!finite(input) || !finite(cacheRead) || !finite(cacheWrite) || !finite(output)) return;
	return { at, model, requestMs, ttftMs, decodeMs, input, cacheRead, cacheWrite, output };
}

function normalizeTool(value: unknown): ToolSpan | undefined {
	if (!value || typeof value !== "object") return;
	const { at, name, durationMs } = value as Partial<ToolSpan>;
	if (!finite(at) || typeof name !== "string" || !finite(durationMs)) return;
	return { at, name, durationMs };
}

function hasTui(ctx: ExtensionContext): boolean {
	return ctx.mode === "tui" && ctx.hasUI;
}

export default function perf(pi: ExtensionAPI): void {
	let ctx: ExtensionContext | undefined;
	let mode: Mode = "compact";
	let live: Live | null = null;
	let samples: Sample[] = [];
	let tools: ToolSpan[] = [];
	let pending: TurnData = { kind: "turn" };
	let selectedModel: string | undefined;
	let liveModel: string | undefined;
	let status: string | undefined;
	let widgetInstalled = false;
	let redrawWidget: (() => void) | undefined;

	function visibleRequest(): [Sample | undefined, Live | null] {
		const last = pending.sample ?? samples.at(-1);
		return [!selectedModel || last?.model === selectedModel ? last : undefined,
			liveModel === selectedModel ? live : null];
	}

	function publish(): void {
		if (!ctx || !hasTui(ctx)) return;
		const line = mode === "compact" ? compactLine(...visibleRequest(), (text) => ctx!.ui.theme.fg("dim", text)) : undefined;
		if (line !== status) {
			status = line;
			ctx.ui.setStatus(KEY, line);
		}
		if (mode === "full") {
			if (widgetInstalled) {
				redrawWidget?.();
				return;
			}
			widgetInstalled = true;
			ctx.ui.setWidget(KEY, (tui, theme) => {
				redrawWidget = () => tui.requestRender();
				return {
					render: (width) => [fullLine(...visibleRequest(), width, (text) => theme.fg("dim", text))],
					invalidate() {},
				};
			}, { placement: "belowEditor" });
		} else if (widgetInstalled) {
			ctx.ui.setWidget(KEY, undefined);
			widgetInstalled = false;
			redrawWidget = undefined;
		}
	}

	function clearData(): void {
		samples = [];
		tools = [];
	}

	function apply(value: unknown): void {
		if (!value || typeof value !== "object" || !("kind" in value)) return;
		if (value.kind === "reset") clearData();
		else if (value.kind === "turn") {
			const sample = "sample" in value ? normalizeSample(value.sample) : undefined;
			if (sample) samples.push(sample);
			if ("tools" in value && Array.isArray(value.tools)) {
				for (const valueTool of value.tools) {
					const tool = normalizeTool(valueTool);
					if (tool) tools.push(tool);
				}
			}
		}
	}

	function append(data: RecordData): void {
		pi.appendEntry(ENTRY, data);
		if (data.kind === "mode") mode = data.mode;
		else apply(data);
		publish();
	}

	function flushTurn(): void {
		if (!ctx || (!pending.sample && !pending.tools?.length)) return;
		const completed = pending;
		pi.appendEntry(ENTRY, completed);
		pending = { kind: "turn" };
		apply(completed);
		publish();
	}

	const resetTracking = track(pi, {
		live: (next) => {
			if (!ctx) return;
			if (next && !live) liveModel = selectedModel;
			live = next;
			publish();
		},
		sample: (value) => {
			const sample = normalizeSample(value);
			if (ctx && sample) {
				live = null;
				pending.sample = sample;
				publish();
			}
		},
		tool: (value) => {
			const tool = normalizeTool(value);
			if (ctx && tool) (pending.tools ??= []).push(tool);
		},
	});

	function restore(nextCtx: ExtensionContext): void {
		ctx = undefined;
		resetTracking();
		clearData();
		mode = "compact";
		// Presentation is session-scoped; telemetry and reset markers follow the branch.
		const lastMode = nextCtx.sessionManager.getEntries().findLast((entry) =>
			entry.type === "custom" && entry.customType === ENTRY && readMode(entry.data) !== undefined,
		);
		if (lastMode?.type === "custom") mode = readMode(lastMode.data) ?? mode;
		pending = { kind: "turn" };
		live = null;
		liveModel = undefined;
		selectedModel = nextCtx.model ? `${nextCtx.model.provider}/${nextCtx.model.id}` : undefined;
		for (const entry of nextCtx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === ENTRY) apply(entry.data);
		}
		ctx = nextCtx;
		publish();
	}

	pi.on("session_start", (_event, nextCtx) => restore(nextCtx));
	pi.on("session_tree", (_event, nextCtx) => restore(nextCtx));
	pi.on("model_select", ({ model }) => {
		selectedModel = `${model.provider}/${model.id}`;
		publish();
	});
	// Pi persists the assistant and tool results before turn_end. The two
	// fallbacks preserve finished samples on runtimes that skip the boundary.
	pi.on("turn_end", flushTurn);
	pi.on("agent_end", flushTurn);
	pi.on("session_shutdown", () => {
		flushTurn();
		mode = "off";
		publish();
		ctx = undefined;
		resetTracking();
		clearData();
		pending = { kind: "turn" };
		live = null;
	});

	pi.registerCommand("perf", {
		description: "Performance statistics (/perf compact|full|off|reset)",
		handler: async (args, commandCtx) => {
			const command = args.trim();
			if (isMode(command)) {
				if (command !== mode) append({ kind: "mode", mode: command });
			} else if (command === "reset") {
				flushTurn();
				append({ kind: "reset" });
			} else if (!command) {
				if (hasTui(commandCtx)) await showPanel(commandCtx,
					pending.sample ? [...samples, pending.sample] : samples.slice(),
					[...tools, ...(pending.tools ?? [])]);
			} else if (hasTui(commandCtx)) {
				commandCtx.ui.notify("Usage: /perf [compact|full|off|reset]", "warning");
			}
		},
	});
}
