/**
 * Viewport window maths for a dialog that scrolls its own content.
 *
 * The main screen and the extension-dialog slot have no layout engine, so a
 * component cannot delegate clipping to the screen. The dialog slices its own
 * content to a line budget and draws a one-line scroll indicator.
 */

export const MIN_VIEWPORT_LINES = 3;
export const MAX_VIEWPORT_LINES = 20;

/** Lines the dialog keeps for its fixed header, footer, and padding. */
export const VIEWPORT_RESERVE_LINES = 12;

/** The line budget of a window that never covers more than the terminal. */
export function viewportBudget(rows: number, reserve = VIEWPORT_RESERVE_LINES): number {
	const available = Math.trunc(rows) - Math.trunc(reserve);
	if (!Number.isFinite(available)) return MAX_VIEWPORT_LINES;
	return Math.max(MIN_VIEWPORT_LINES, Math.min(MAX_VIEWPORT_LINES, available));
}

/** Clamp a scroll offset into the range the content allows. */
export function clampOffset(offset: number, total: number, viewport: number): number {
	const max = Math.max(0, total - Math.max(1, viewport));
	if (!Number.isFinite(offset)) return 0;
	return Math.max(0, Math.min(max, Math.trunc(offset)));
}

/** The visible line window for an offset. */
export function visibleWindow(
	total: number,
	viewport: number,
	offset: number,
): { start: number; end: number; maxOffset: number } {
	const size = Math.max(1, Math.trunc(viewport));
	const start = clampOffset(offset, total, size);
	return { start, end: Math.min(total, start + size), maxOffset: Math.max(0, total - size) };
}

/** The next offset for a relative scroll. */
export function nextOffset(current: number, delta: number, total: number, viewport: number): number {
	if (!Number.isFinite(delta)) return clampOffset(current, total, viewport);
	return clampOffset(current + Math.trunc(delta), total, viewport);
}

/** One line that names the visible window and the total. */
export function scrollIndicator(start: number, end: number, total: number): string {
	if (total <= 0 || end <= start) return "";
	return `lines ${start + 1}-${end} of ${total}`;
}

/** Mouse wheel delta, or zero when the event is not a wheel event. */
export function wheelDelta(event: { type?: string; wheelDelta?: number }): number {
	if (event.type !== "wheel") return 0;
	const delta = event.wheelDelta;
	return typeof delta === "number" && Number.isFinite(delta) ? Math.trunc(delta) : 0;
}
