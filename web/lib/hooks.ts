import { useEffect, useState } from "preact/hooks";
import { app, NARROW_QUERY } from "./store.ts";
import type { App } from "./store.ts";

/** Subscribes the component to store changes (rAF-coalesced). */
export function useApp(): App {
	const [, bump] = useState(0);
	useEffect(() => app.listen(() => bump(v => v + 1)), []);
	return app;
}

/** Re-renders every `ms` (relative timestamps). */
export function useClock(ms: number): number {
	const [now, setNow] = useState(Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), ms);
		return () => clearInterval(timer);
	}, [ms]);
	return now;
}

export function useNarrow(): boolean {
	const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW_QUERY).matches);
	useEffect(() => {
		const mq = window.matchMedia(NARROW_QUERY);
		const onChange = () => setNarrow(mq.matches);
		mq.addEventListener("change", onChange);
		return () => mq.removeEventListener("change", onChange);
	}, []);
	return narrow;
}
