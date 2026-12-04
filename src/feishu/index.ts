// Feishu bridge entry point (see docs/ARCHITECTURE.md "Feishu bridge").
// Returns null when <stateDir>/secrets/feishu.env is absent or unusable.
import type { SessionHub } from "../server/hub-types.ts";
import { FeishuBridge, type BridgeOptions } from "./bridge.ts";
import { loadFeishuConfig, type FeishuLog } from "./config.ts";
import { createLarkTransport, type LarkTransport } from "./transport.ts";

export type { LarkTransport } from "./transport.ts";
export { FeishuBridge } from "./bridge.ts";

export async function startFeishuBridge(
	hub: SessionHub,
	opts: { stateDir: string; log: FeishuLog },
): Promise<{ stop(): Promise<void> } | null> {
	const config = await loadFeishuConfig(opts.stateDir, opts.log);
	if (!config) return null;
	const transport = createLarkTransport(config, opts.log);
	return startFeishuBridgeWith(hub, transport, { stateDir: opts.stateDir, log: opts.log });
}

/** Test seam: same wiring with an injected transport (and optional fake clock). */
export async function startFeishuBridgeWith(
	hub: SessionHub,
	transport: LarkTransport,
	opts: BridgeOptions,
): Promise<{ stop(): Promise<void> }> {
	const bridge = new FeishuBridge(hub, transport, opts);
	await bridge.start();
	return { stop: () => bridge.stop() };
}
