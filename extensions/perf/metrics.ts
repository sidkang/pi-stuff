import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Settled client-observed request/stream timing and Pi-normalized provider usage.
// These are not server-side prefill or decode timings.
export type Sample = {
	at: number;
	model: string;
	requestMs: number;
	ttftMs: number | null;
	decodeMs: number | null;
	input: number;
	cacheRead: number;
	cacheWrite: number;
	output: number;
};

export type ToolSpan = { at: number; name: string; durationMs: number };
// tps is the trailing client estimate (null = unavailable, 0 = no recent deltas).
export type Live = { elapsedMs: number; ttftMs: number | null; tps: number | null };

type Start = { at: number; mono: number };
type Request = Start & {
	hasPayload?: boolean;
	openedAt?: number;
	first?: number;
	last?: number;
	charsByMs: Map<number, number>;
	windowChars: number;
};

const UPDATE_MS = 200;
const TPS_WINDOW_MS = 3000;

const start = (): Start => ({ at: Date.now(), mono: performance.now() });
const count = (n: number | undefined): number =>
	typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0;

// A single buffered delivery can produce multiple normalized updates in the
// same event-loop tick. Don't extrapolate a speed from a sub-ms sample.
function decodeTime(request: Request): number | null {
	const ms = (request.last ?? 0) - (request.first ?? 0);
	return ms >= 1 ? ms : null;
}

function expireDeltas(request: Request, now: number) {
	const cutoff = Math.floor(now) - TPS_WINDOW_MS;
	for (const [ms, chars] of request.charsByMs) {
		if (ms > cutoff) break;
		request.charsByMs.delete(ms);
		request.windowChars -= chars;
	}
}

function liveRate(request: Request, now: number): number | null {
	expireDeltas(request, now);
	if (request.first === undefined) return null;
	if (request.windowChars === 0) return 0;
	const elapsedMs = Math.min(now - request.first, TPS_WINDOW_MS);
	if (elapsedMs < 1) return null;
	// Keep the character estimate live-only; settled samples use final usage.
	return (request.windowChars / 4) * 1000 / elapsedMs;
}

// Adapted from pi-tps-stats 0.3.2 (MIT). Use the provider payload boundary
// when available, but end timing at the last non-empty output delta, not
// message_end: usage/trailers and finalization hooks can arrive much later.
export function track(pi: ExtensionAPI, cb: {
	live: (v: Live | null) => void;
	sample: (s: Sample) => void;
	tool: (s: ToolSpan) => void;
	// Notified before live(null) if the current response fails or is interrupted.
	failed?: () => void;
}): () => void {
	let request: Request | undefined;
	let ticker: ReturnType<typeof setInterval> | undefined;
	const pendingTools = new Map<string, Start & { finished?: number }>();

	function publish(now = performance.now()) {
		if (!request) return;
		cb.live({
			elapsedMs: now - request.mono,
			ttftMs: request.first === undefined ? null : request.first - request.mono,
			tps: liveRate(request, now),
		});
	}

	function begin(origin: Start) {
		request = { ...origin, charsByMs: new Map(), windowChars: 0 };
		if (!ticker) {
			ticker = setInterval(() => publish(), UPDATE_MS);
			ticker.unref();
		}
		publish();
	}

	function end() {
		const wasLive = request !== undefined;
		request = undefined;
		clearInterval(ticker);
		ticker = undefined;
		if (wasLive) cb.live(null);
	}

	function reset() {
		pendingTools.clear();
		end();
	}

	function fail() {
		try {
			cb.failed?.();
		} finally {
			end();
		}
	}

	pi.on("turn_start", () => {
		reset();
		// Bridged providers may never supply a payload hook; show the wait now.
		begin(start());
	});
	pi.on("before_provider_request", () => {
		// Calibrate the provisional origin exactly once. Retries within the
		// response window are part of the logical request's observed latency.
		// Also ignore hooks outside the window (e.g. warming during tools).
		if (!request || request.hasPayload || request.openedAt !== undefined) return;
		Object.assign(request, start(), { hasPayload: true });
		publish();
	});
	pi.on("message_start", ({ message }) => {
		if (message.role === "assistant" && request) request.openedAt ??= performance.now();
	});
	pi.on("message_update", ({ message, assistantMessageEvent: update }) => {
		if (message.role !== "assistant" || request?.openedAt === undefined) return;
		if (update.type !== "text_delta" && update.type !== "thinking_delta" && update.type !== "toolcall_delta") return;
		if (!update.delta || (request.first === undefined && !update.delta.trim())) return;
		const now = performance.now();
		const first = request.first === undefined;
		const measurable = decodeTime(request) !== null;
		request.first ??= now;
		request.last = now;
		// Combine deltas observed in the same millisecond and expire on writes
		// as well as refreshes: at most 3000 buckets even under heavy streaming.
		expireDeltas(request, now);
		const ms = Math.floor(now);
		const chars = update.delta.length;
		request.charsByMs.set(ms, (request.charsByMs.get(ms) ?? 0) + chars);
		request.windowChars += chars;
		// Publish the two phase changes immediately, then let the interval
		// render further updates without running caller UI on every delta.
		if (first || (!measurable && decodeTime(request) !== null)) publish(now);
	});
	pi.on("message_end", ({ message }) => {
		const completed = request;
		if (message.role !== "assistant" || !completed) return;
		if (message.stopReason === "error" || message.stopReason === "aborted") {
			fail();
			return;
		}
		if (completed.openedAt === undefined) return;
		end();
		const output = count(message.usage?.output);
		cb.sample({
			at: completed.at,
			model: `${message.provider}/${message.model}`,
			requestMs: (completed.last ?? completed.openedAt) - completed.mono,
			ttftMs: completed.first === undefined ? null : completed.first - completed.mono,
			decodeMs: output > 0 ? decodeTime(completed) : null,
			input: count(message.usage?.input),
			cacheRead: count(message.usage?.cacheRead),
			cacheWrite: count(message.usage?.cacheWrite),
			output,
		});
	});

	pi.on("tool_execution_start", ({ toolCallId }) => {
		pendingTools.set(toolCallId, start());
	});
	pi.on("tool_result", ({ toolCallId }) => {
		const tool = pendingTools.get(toolCallId);
		// Closer to the end of execute() than tool_execution_end, which runs
		// after result hooks and finalization. Retain no arguments or results.
		if (tool) tool.finished = performance.now();
	});
	pi.on("tool_execution_end", (event) => {
		const { toolCallId, toolName } = event;
		const durationMs = "durationMs" in event ? event.durationMs : undefined;
		const tool = pendingTools.get(toolCallId);
		pendingTools.delete(toolCallId);
		// This is Pi's execute()-only duration, absent for skipped/blocked tools.
		if (!tool || typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) return;
		const finished = tool.finished ?? performance.now();
		// Pi 1.10 emits start during preflight, not execute(); estimate the
		// execution start from its duration and the earliest completion hook.
		const at = tool.at + Math.max(0, finished - durationMs - tool.mono);
		cb.tool({ at: Math.round(at), name: toolName, durationMs });
	});

	pi.on("turn_end", reset);
	pi.on("agent_end", () => {
		pendingTools.clear();
		if (request) fail();
	});
	pi.on("agent_settled", reset);
	pi.on("session_start", reset);
	pi.on("session_tree", reset);
	pi.on("session_shutdown", reset);
	return reset;
}
