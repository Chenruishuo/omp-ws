import { render } from "preact";
import { App } from "./app.tsx";
import { app } from "./lib/store.ts";

const root = document.getElementById("root");
if (root) {
	render(<App />, root);
	void app.start();
}
