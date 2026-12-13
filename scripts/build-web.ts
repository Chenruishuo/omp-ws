// Builds the SPA into dist/web/: bundle web/main.tsx (minified, linked
// sourcemaps), copy index.html + styles.css, KaTeX CSS + fonts, and the
// highlight.js github/github-dark themes media-query-switched. Fully offline.
import { cp, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const outDir = join(root, "dist", "web");

async function main(): Promise<void> {
	await rm(outDir, { recursive: true, force: true });
	await mkdir(outDir, { recursive: true });

	const result = await Bun.build({
		entrypoints: [join(root, "web", "main.tsx")],
		outdir: outDir,
		target: "browser",
		format: "esm",
		minify: true,
		sourcemap: "linked",
		// Chunks are what main.js loads on demand (pdf.js for the viewer).
		splitting: true,
		naming: { entry: "[name].[ext]", chunk: "chunk-[hash].[ext]" },
	});
	if (!result.success) {
		for (const log of result.logs) console.error(log);
		throw new Error("Bun.build failed");
	}

	await cp(join(root, "web", "index.html"), join(outDir, "index.html"));
	await cp(join(root, "web", "styles.css"), join(outDir, "styles.css"));

	// KaTeX CSS + fonts (the CSS references url(fonts/...)).
	const katexDist = join(root, "node_modules", "katex", "dist");
	await cp(join(katexDist, "katex.min.css"), join(outDir, "katex.css"));
	await cp(join(katexDist, "fonts"), join(outDir, "fonts"), { recursive: true });

	// highlight.js themes: light by default, dark under prefers-color-scheme.
	const hlStyles = join(root, "node_modules", "highlight.js", "styles");
	const light = await Bun.file(join(hlStyles, "github.css")).text();
	const dark = await Bun.file(join(hlStyles, "github-dark.css")).text();
	const themed = [
		"@media (prefers-color-scheme: light) {",
		light,
		"}",
		"@media (prefers-color-scheme: dark) {",
		dark,
		"}",
		// Keep highlighted code transparent on our own surfaces.
		".hljs { background: transparent; }",
	].join("\n");
	await Bun.write(join(outDir, "hljs.css"), themed);

	// pdf.js, loaded with the first PDF: its worker, viewer CSS (and the images it references), CJK character
	// maps, standard fonts, and image decoders, all served from /pdfjs/.
	const pdfjsDist = join(root, "node_modules", "pdfjs-dist");
	const pdfOut = join(outDir, "pdfjs");
	await mkdir(pdfOut, { recursive: true });
	await cp(join(pdfjsDist, "build", "pdf.worker.min.mjs"), join(pdfOut, "pdf.worker.js"));
	// The upstream sheet also styles generic .dialog elements used by the rest of this SPA.
	const viewerCss = await Bun.file(join(pdfjsDist, "web", "pdf_viewer.css")).text();
	await Bun.write(join(pdfOut, "pdf_viewer.css"), `.pdf-stage {\n${viewerCss.replaceAll(":root", "&")}\n& { --viewer-container-height: inherit; }\n}`);
	await cp(join(pdfjsDist, "web", "images"), join(pdfOut, "images"), { recursive: true });
	for (const dir of ["cmaps", "standard_fonts", "wasm", "iccs"]) await cp(join(pdfjsDist, dir), join(pdfOut, dir), { recursive: true });

	const files = await readdir(outDir, { recursive: true });
	// Built once, not on every request over a VPN/SSH tunnel. Fonts are already compressed.
	await Promise.all(files.filter(f => f.endsWith(".js") || f.endsWith(".css")).map(async name => {
		const path = join(outDir, name);
		const bytes = await Bun.file(path).bytes();
		await Bun.write(`${path}.gz`, Bun.gzipSync(bytes));
	}));
	const sizes = files.filter(f => f.endsWith(".js") || f.endsWith(".css"))
		.map(f => `  ${f}: ${(Bun.file(join(outDir, f)).size / 1024).toFixed(1)} KB`);
	console.log(`built dist/web (${files.length} entries)\n${sizes.join("\n")}`);
}

await main();
