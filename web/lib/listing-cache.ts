// Last directory listings, git statuses, viewed files and diffs, so the board shows a session's panes at
// once on return while fresh requests run. Bounded LRUs; cleared with the other private state on logout.
import type { DirListing, FileContent, GitDiff, GitStatus } from "../../src/shared/protocol.ts";

/** Viewer entries larger than this are not kept: rare to revisit, and they would dominate memory. */
export const VIEWER_CACHE_MAX_CHARS = 256 * 1024;
/** Listings with more rows than this (huge directories, untracked trees) are not kept either. */
export const LISTING_CACHE_MAX_ROWS = 2000;

/** Bumped by a clear: answers to requests started before it must not refill the cache. */
let generation = 0;

export function cacheGeneration(): number {
	return generation;
}

class Lru<T> {
	private readonly map = new Map<string, T>();
	constructor(private readonly maxEntries: number) {}
	get(key: string): T | undefined {
		const value = this.map.get(key);
		if (value !== undefined) {
			this.map.delete(key);
			this.map.set(key, value);
		}
		return value;
	}
	/** `since`: the cacheGeneration() at which the request that produced `value` started. */
	set(key: string, value: T, since: number): void {
		if (since !== generation) return;
		this.map.delete(key);
		this.map.set(key, value);
		if (this.map.size > this.maxEntries) this.map.delete(this.map.keys().next().value!);
	}
	delete(key: string): void {
		this.map.delete(key);
	}
	clear(): void {
		this.map.clear();
	}
}

export const dirListings = new Lru<DirListing>(64);
export const gitStatuses = new Lru<GitStatus>(64);
export const fileContents = new Lru<FileContent>(16);
export const gitDiffs = new Lru<GitDiff>(16);

export function clearListingCaches(): void {
	generation++;
	dirListings.clear();
	gitStatuses.clear();
	fileContents.clear();
	gitDiffs.clear();
}
