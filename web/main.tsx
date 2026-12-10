import { render } from "preact";
import { App } from "./app.tsx";
import { installCopyHandler } from "./lib/copy.ts";
import { app } from "./lib/store.ts";

installCopyHandler(document);

const root = document.getElementById("root");
if (root) {
	render(<App />, root);
	void app.start();
}
