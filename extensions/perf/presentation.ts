import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Live, Sample } from "./metrics.js";

function ratio(numerator: number, denominator: number): number | null {
	const value = denominator > 0 ? numerator / denominator : NaN;
	return Number.isFinite(value) ? value : null;
}

function rate(output: number, decodeMs: number | null): number | null {
	return decodeMs === null ? null : ratio(output, decodeMs / 1000);
}

function quantity(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
	return n.toFixed(n >= 10 || Number.isInteger(n) ? 0 : 1);
}

type Dim = (text: string) => string;

function timer(ms: number): string {
	const seconds = ms / 1000;
	return `◷ ${seconds.toFixed(seconds < 10 ? 2 : seconds < 100 ? 1 : 0)}s`;
}

function speed(n: number): string {
	return `${n >= 1000 ? quantity(n) : Number(n.toFixed(1))} t/s`;
}

function fields(last: Sample | undefined, live: Live | null, dim: Dim, full: boolean): string[] {
	const parts: string[] = [];
	const ms = live ? live.ttftMs ?? live.elapsedMs : last?.ttftMs;
	if (ms != null) parts.push(timer(ms));
	const tg = live ? live.tps : last && rate(last.output, last.decodeMs);
	if (tg != null) {
		const text = (full ? "TG " : "") + speed(tg);
		parts.push(live ? dim(text) : text);
	}
	return parts;
}

export function compactLine(last: Sample | undefined, live: Live | null, dim: Dim = String): string | undefined {
	return fields(last, live, dim, false).join(" · ") || undefined;
}

export function fullLine(last: Sample | undefined, live: Live | null, width: number, dim: Dim = String): string {
	const parts = fields(last, live, dim, true);
	if (last && !live) {
		const total = last.input + last.cacheRead + last.cacheWrite;
		const pp = ratio(last.input + last.cacheWrite, (last.ttftMs ?? 0) / 1000);
		if (pp != null) {
			const field = `PP ≈${quantity(pp)} t/s`;
			if (visibleWidth([...parts, field].join(" · ")) <= width) parts.splice(1, 0, field);
		}
		parts.push(`In ${quantity(total)}`, `Out ${quantity(last.output)}`);
		if (total) parts.push(`Cache ${Math.round(100 * last.cacheRead / total)}%`);
	}
	while (parts.length > 1 && visibleWidth(parts.join(" · ")) > width) parts.pop();
	return truncateToWidth(parts.join(" · "), width);
}
