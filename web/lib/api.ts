// Thin typed wrappers over the REST routes (docs/ARCHITECTURE.md).
import type {
	CreateSessionRequest,
	DirListing,
	DirSuggestResponse,
	FileContent,
	FileSearchResponse,
	GitDiff,
	GitStatus,
	OmpSessionInfo,
	PresetsResponse,
	SessionSummary,
	UploadedFileInfo,
} from "../../src/shared/protocol.ts";

export class ApiError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
	const res = await fetch(path, {
		method,
		...(method === "GET" ? {} : { headers: { "Content-Type": "application/json" } }),
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
		...(signal ? { signal } : {}),
	});
	if (!res.ok) {
		let message = `${res.status} ${res.statusText}`;
		try {
			const data: unknown = await res.json();
			if (data && typeof data === "object" && "error" in data && typeof data.error === "string") message = data.error;
		} catch {
			/* keep the status line */
		}
		throw new ApiError(res.status, message);
	}
	return (await res.json()) as T;
}

export const api = {
	me: () => request<{ authenticated: boolean; passwordRequired: boolean }>("GET", "/api/me"),
	login: (password: string) => request<{ ok: boolean }>("POST", "/api/login", { password }),
	logout: () => request<{ ok: boolean }>("POST", "/api/logout", {}),
	sessions: () => request<SessionSummary[]>("GET", "/api/sessions"),
	createSession: (req: CreateSessionRequest) => request<SessionSummary>("POST", "/api/sessions", req),
	deleteSession: (id: string) => request<{ ok: boolean }>("DELETE", `/api/sessions/${encodeURIComponent(id)}`),
	presets: () => request<PresetsResponse>("GET", "/api/presets"),
	ompSessions: () => request<OmpSessionInfo[]>("GET", "/api/omp-sessions"),
	fsList: (path: string) => request<DirListing>("GET", `/api/fs/list?path=${encodeURIComponent(path)}`),
	fsDirs: (path: string, limit = 50, signal?: AbortSignal) =>
		request<DirSuggestResponse>("GET", `/api/fs/dirs?path=${encodeURIComponent(path)}&limit=${limit}`, undefined, signal),
	fsSearch: (cwd: string, q: string, limit = 25, signal?: AbortSignal) =>
		request<FileSearchResponse>("GET", `/api/fs/search?cwd=${encodeURIComponent(cwd)}&q=${encodeURIComponent(q)}&limit=${limit}`, undefined, signal),
	fsRead: (path: string) => request<FileContent>("GET", `/api/fs/read?path=${encodeURIComponent(path)}`),
	fsMkdir: (parent: string, name: string) => request<{ path: string }>("POST", "/api/fs/mkdir", { parent, name }),
	uploadFile: async (sessionId: string, file: File): Promise<UploadedFileInfo> => {
		const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/uploads`, {
			method: "POST",
			headers: {
				"Content-Type": "application/octet-stream",
				"X-Upload-Filename": encodeURIComponent(file.name || "upload.bin"),
				...(file.type ? { "X-Upload-Mime": file.type } : {}),
			},
			body: file,
		});
		if (!res.ok) {
			let message = `${res.status} ${res.statusText}`;
			try {
				const data: unknown = await res.json();
				if (data && typeof data === "object" && "error" in data && typeof data.error === "string") message = data.error;
			} catch { /* keep status line */ }
			throw new ApiError(res.status, message);
		}
		return (await res.json()) as UploadedFileInfo;
	},
	gitStatus: (cwd: string) => request<GitStatus>("GET", `/api/git/status?cwd=${encodeURIComponent(cwd)}`),
	gitDiff: (cwd: string, rev?: string, path?: string) => {
		const params = new URLSearchParams({ cwd });
		if (rev) params.set("rev", rev);
		if (path) params.set("path", path);
		return request<GitDiff>("GET", `/api/git/diff?${params}`);
	},
};

export function rawUrl(path: string, render = false, download = false): string {
	return `/api/fs/raw?path=${encodeURIComponent(path)}${render ? "&render=1" : ""}${download ? "&download=1" : ""}`;
}

/** An office document converted to PDF by the server (FileContent.kind "document"). */
export function previewUrl(path: string): string {
	return `/api/fs/preview?path=${encodeURIComponent(path)}`;
}
