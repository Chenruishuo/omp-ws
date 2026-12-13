// Hand-rolled option parser: `--name value`, `--name=value`, `-n value`, and `--`
// to end option parsing (so prompt text may start with a dash).
import { usageError } from "./errors.ts";

export interface OptionSpec {
	name: string;
	short?: string;
	/** The option takes a value; otherwise it is a boolean flag. */
	value?: true;
}

/** Every option any command accepts; one parse serves the globals and the command. */
export const OPTION_SPECS: readonly OptionSpec[] = [
	// globals
	{ name: "url", value: true },
	{ name: "state-dir", value: true },
	{ name: "omp-sessions-dir", value: true },
	{ name: "json" },
	{ name: "help", short: "h" },
	{ name: "version" },
	// list / status / ui / subagents / rename
	// tail
	{ name: "n", short: "n", value: true },
	{ name: "full" },
	{ name: "wake" },
	// model
	{ name: "limit", value: true },
	// subagent
	{ name: "from-byte", value: true },
	// send
	{ name: "mode", value: true },
	{ name: "wait" },
	{ name: "timeout", value: true },
	{ name: "wait-through-dialogs" },
	{ name: "allow-self" },
	// answer
	{ name: "id", value: true },
	{ name: "yes" },
	{ name: "no" },
	{ name: "choose", value: true },
	{ name: "text", value: true },
	{ name: "answer", value: true },
	{ name: "custom", value: true },
	{ name: "field", value: true },
	{ name: "cancel" },
	{ name: "raw", value: true },
	// abort / restart / sleep / wake
	{ name: "restore-queue" },
	// new
	{ name: "cwd", value: true },
	{ name: "name", value: true },
	{ name: "model", value: true },
	{ name: "thinking", value: true },
	{ name: "preset", value: true },
	{ name: "resume", value: true },
	{ name: "ephemeral" },
	// watch
	{ name: "on", value: true },
	{ name: "session", value: true },
	{ name: "exclude", value: true },
	{ name: "include-self" },
	{ name: "stall-after", value: true },
	{ name: "dedupe", value: true },
	{ name: "once" },
	{ name: "notify-session", value: true },
	{ name: "notify-batch", value: true },
	{ name: "exec", value: true },
];

export class Args {
	/** Positionals, in order; `rest[0]` used to be the command name. */
	readonly rest: string[];
	private readonly lists = new Map<string, string[]>();

	constructor(argv: readonly string[], specs: readonly OptionSpec[] = OPTION_SPECS) {
		const long = new Map<string, OptionSpec>();
		const short = new Map<string, OptionSpec>();
		for (const spec of specs) {
			if (long.has(spec.name)) continue;
			long.set(spec.name, spec);
			if (spec.short !== undefined) short.set(spec.short, spec);
		}
		const rest: string[] = [];
		for (let i = 0; i < argv.length; i++) {
			const arg = argv[i]!;
			if (arg === "--") {
				rest.push(...argv.slice(i + 1));
				break;
			}
			if (arg.startsWith("--")) {
				const eq = arg.indexOf("=");
				const name = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
				const spec = long.get(name);
				if (!spec) throw usageError(`unknown option --${name}`);
				if (spec.value !== true) {
					if (eq > 0) throw usageError(`--${name} takes no value`);
					this.add(spec.name, "true");
					continue;
				}
				const value = eq > 0 ? arg.slice(eq + 1) : argv[++i];
				if (value === undefined) throw usageError(`--${name} needs a value`);
				this.add(spec.name, value);
				continue;
			}
			if (arg.startsWith("-") && arg !== "-") {
				const spec = short.get(arg.slice(1));
				if (!spec) throw usageError(`unknown option ${arg}`);
				if (spec.value !== true) {
					this.add(spec.name, "true");
					continue;
				}
				const value = argv[++i];
				if (value === undefined) throw usageError(`${arg} needs a value`);
				this.add(spec.name, value);
				continue;
			}
			rest.push(arg);
		}
		this.rest = rest;
	}

	private add(name: string, value: string): void {
		const list = this.lists.get(name) ?? [];
		list.push(value);
		this.lists.set(name, list);
	}

	flag(name: string): boolean {
		return this.lists.has(name);
	}

	value(name: string): string | undefined {
		return this.lists.get(name)?.at(-1);
	}

	values(name: string): string[] {
		return this.lists.get(name) ?? [];
	}

	/** Names of the options that were given (for per-command validation). */
	given(): string[] {
		return [...this.lists.keys()];
	}

}
