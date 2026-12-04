/** Compact relative age: "now", "5m", "2h", "3d", "4w". */
export function relAge(msEpoch: number, now = Date.now()): string {
	const s = Math.max(0, Math.floor((now - msEpoch) / 1000));
	if (s < 60) return "now";
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m`;
	const h = Math.floor(m / 60);
	if (h < 24) return `${h}h`;
	const d = Math.floor(h / 24);
	if (d < 7) return `${d}d`;
	const w = Math.floor(d / 7);
	if (w < 9) return `${w}w`;
	return new Date(msEpoch).toISOString().slice(0, 10);
}

export function fmtBytes(n: number): string {
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
	if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
	return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
}
