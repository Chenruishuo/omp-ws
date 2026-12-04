// File-extension → language id (highlight.js + fenced-code labels).

const BY_EXT: Record<string, string> = {
	ts: "typescript",
	tsx: "typescript",
	mts: "typescript",
	cts: "typescript",
	js: "javascript",
	jsx: "javascript",
	mjs: "javascript",
	cjs: "javascript",
	py: "python",
	rb: "ruby",
	rs: "rust",
	go: "go",
	java: "java",
	kt: "kotlin",
	swift: "swift",
	c: "c",
	h: "c",
	cc: "cpp",
	cpp: "cpp",
	cxx: "cpp",
	hpp: "cpp",
	cs: "csharp",
	php: "php",
	sh: "bash",
	bash: "bash",
	zsh: "bash",
	fish: "bash",
	ps1: "powershell",
	sql: "sql",
	html: "xml",
	htm: "xml",
	xml: "xml",
	svg: "xml",
	css: "css",
	scss: "scss",
	less: "less",
	json: "json",
	jsonl: "json",
	yaml: "yaml",
	yml: "yaml",
	toml: "ini",
	ini: "ini",
	conf: "ini",
	md: "markdown",
	markdown: "markdown",
	tex: "latex",
	r: "r",
	lua: "lua",
	pl: "perl",
	scala: "scala",
	dart: "dart",
	diff: "diff",
	patch: "diff",
	dockerfile: "dockerfile",
	makefile: "makefile",
	cmake: "cmake",
	gradle: "gradle",
	proto: "protobuf",
	graphql: "graphql",
	vue: "xml",
	svelte: "xml",
};

const BY_NAME: Record<string, string> = {
	dockerfile: "dockerfile",
	makefile: "makefile",
	gnumakefile: "makefile",
	cmakelists: "cmake",
};

/** Language id for a path, or "" when unknown. */
export function languageForPath(path: string): string {
	const base = path.split("/").pop() ?? path;
	const lowered = base.toLowerCase();
	const name = lowered.replace(/\.(txt|in)$/, "");
	if (Object.hasOwn(BY_NAME, name)) return BY_NAME[name]!;
	const dot = lowered.lastIndexOf(".");
	if (dot < 0) return "";
	const ext = lowered.slice(dot + 1);
	return Object.hasOwn(BY_EXT, ext) ? BY_EXT[ext]! : "";
}

const IMAGE_EXT: Record<string, true> = { png: true, jpg: true, jpeg: true, gif: true, webp: true, bmp: true, ico: true, avif: true, svg: true };

export function isImagePath(path: string): boolean {
	const dot = path.lastIndexOf(".");
	return dot >= 0 && IMAGE_EXT[path.slice(dot + 1).toLowerCase()] === true;
}

export function isMarkdownPath(path: string): boolean {
	return /\.(md|markdown)$/i.test(path);
}

export function isHtmlPath(path: string): boolean {
	return /\.(html?|svg)$/i.test(path);
}
