// LSP diagnostics after edits: no model-facing tool, results are appended to edit/write tool results.
// Before an edit, files that mention the edited file get a diagnostics baseline; after it, errors that are new in
// those files are reported too, so a changed signature that breaks a caller shows up immediately.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Diagnostic, LspClient } from "./client.ts";
import { findRoot, languageId, loadServers, resolveCommand, type ServerConfig, serverFor } from "./servers.ts";

const INIT_TIMEOUT_MS = 15_000;
const BEFORE_BUDGET_MS = 3_000; // max time spent before an edit (baseline)
const DIAGNOSTICS_TIMEOUT_MS = 3_000;
const MAX_DEPENDENTS = 15;
const MAX_SHOWN = 10;
const IDLE_MS = 10 * 60_000;

type Target = { client: LspClient; file: string; config: ServerConfig };
type Baseline = { target?: Target; deps: Map<string, Set<string>>; opened: string[]; complete: boolean };

const errorsOf = (diagnostics: Diagnostic[] | undefined) => (diagnostics ?? []).filter((d) => d.severity === 1);
const keyOf = (d: Diagnostic) => `${d.line}:${d.col}:${d.message}`;
const withTimeout = <T>(promise: Promise<T>, ms: number) =>
	Promise.race([promise, new Promise<undefined>((r) => setTimeout(() => r(undefined), Math.max(0, ms)))]);

/** Files under `root` with the same kind of extension that mention the edited file's name (likely importers). */
function findDependents(file: string, root: string, extensions: string[]): Promise<string[]> {
	const stem = basename(file, extname(file));
	const name = stem === "index" || stem === "mod" || stem === "__init__" ? basename(dirname(file)) : stem;
	const globs = extensions.flatMap((e) => ["-g", `*${e}`]);
	return new Promise((done) =>
		execFile("rg", ["-l", "-w", "-F", ...globs, "--", name, root], { timeout: 1500, maxBuffer: 1 << 20 }, (_e, out) =>
			done(
				String(out ?? "")
					.split("\n")
					.filter((p) => p && resolve(p) !== file)
					.slice(0, MAX_DEPENDENTS),
			),
		),
	);
}

export default function (pi: ExtensionAPI) {
	const clients = new Map<string, Promise<LspClient | undefined>>();
	const failures = new Map<string, number>();
	const baselines = new Map<string, Baseline>();

	const targetFor = async (rawPath: unknown, cwd: string): Promise<Target | undefined> => {
		if (typeof rawPath !== "string" || !rawPath) return undefined;
		const path = rawPath.replace(/^@/, "").replace(/^~(?=\/)/, process.env.HOME ?? "~");
		const file = isAbsolute(path) ? path : resolve(cwd, path);
		const match = serverFor(file, loadServers(pi.getSettings()));
		if (!match) return undefined;
		const [name, config] = match;
		const root = findRoot(file, config.roots, cwd);
		const key = `${name}\0${root}`;
		if ((failures.get(key) ?? 0) >= 2) return undefined;
		let pending = clients.get(key);
		if (!pending) {
			const command = resolveCommand(config, root);
			if (!command) return undefined;
			pending = LspClient.start(command[0]!, command.slice(1), root, INIT_TIMEOUT_MS).catch(() => {
				failures.set(key, (failures.get(key) ?? 0) + 1);
				clients.delete(key);
				return undefined;
			});
			clients.set(key, pending);
		}
		const client = await pending;
		if (client && !client.alive) {
			clients.delete(key);
			failures.set(key, (failures.get(key) ?? 0) + 1);
			return undefined;
		}
		return client ? { client, file, config } : undefined;
	};

	// Before an edit: baseline errors in files that mention it. Bounded so it never noticeably delays the edit.
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		// Registered up front: if the budget runs out, the edit goes ahead and this baseline is simply not used.
		const baseline: Baseline = { deps: new Map(), opened: [], complete: false };
		baselines.set(event.toolCallId, baseline);
		try {
			await withTimeout(
				(async () => {
					const target = await targetFor((event.input as any)?.path, ctx.cwd);
					baseline.target = target;
					if (!target?.client.canPull) return; // cross-file checks need pull diagnostics to stay fast
					for (const dep of await findDependents(target.file, target.client.root, target.config.extensions)) {
						if (!target.client.isOpen(dep)) {
							target.client.sync(dep, await readFile(dep, "utf8"), languageId(dep));
							baseline.opened.push(dep);
						}
						const diagnostics = await target.client.diagnostics(dep, DIAGNOSTICS_TIMEOUT_MS);
						if (diagnostics) baseline.deps.set(dep, new Set(errorsOf(diagnostics).map(keyOf)));
					}
					baseline.complete = true;
				})(),
				BEFORE_BUDGET_MS,
			);
		} catch {}
	});

	// After an edit: errors in the edited file, plus errors that are new in its dependents.
	pi.on("tool_result", async (event, ctx) => {
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		const baseline = baselines.get(event.toolCallId);
		baselines.delete(event.toolCallId);
		if (event.isError) return;
		try {
			const target = baseline?.target ?? (await targetFor((event.input as any)?.path, ctx.cwd));
			if (!target) return;
			const { client, file } = target;
			client.sync(file, await readFile(file, "utf8"), languageId(file));
			const own = await client.diagnostics(file, DIAGNOSTICS_TIMEOUT_MS);
			if (!own) return;
			const rel = (p: string) => relative(ctx.cwd, p) || p;
			const line = (p: string, d: Diagnostic) => `${rel(p)}:${d.line}:${d.col} ${d.message}${d.code ? ` [${d.code}]` : ""}`;

			const errors = errorsOf(own);
			const out = [
				errors.length
					? `LSP: ${errors.length} error${errors.length === 1 ? "" : "s"} in ${rel(file)}`
					: `LSP: no errors in ${rel(file)}`,
				...errors.slice(0, MAX_SHOWN).map((d) => line(file, d)),
			];
			if (errors.length > MAX_SHOWN) out.push(`… ${errors.length - MAX_SHOWN} more`);

			const broken: string[] = [];
			for (const [dep, before] of baseline?.complete ? baseline.deps : []) {
				const fresh = errorsOf(await client.diagnostics(dep, DIAGNOSTICS_TIMEOUT_MS)).filter((d) => !before.has(keyOf(d)));
				broken.push(...fresh.map((d) => line(dep, d)));
			}
			for (const dep of baseline?.opened ?? []) client.close(dep);
			if (broken.length) {
				out.push(`This edit introduced ${broken.length} error${broken.length === 1 ? "" : "s"} in other files:`);
				out.push(...broken.slice(0, MAX_SHOWN));
				if (broken.length > MAX_SHOWN) out.push(`… ${broken.length - MAX_SHOWN} more`);
			}
			return {
				content: [...event.content, { type: "text", text: out.join("\n") }],
				structuredContent: event.structuredContent,
			};
		} catch {
			return undefined;
		}
	});

	const shutdown = async () => {
		for (const pending of clients.values()) (await pending)?.kill();
		clients.clear();
	};
	const idle = setInterval(async () => {
		for (const [key, pending] of clients) {
			const client = await pending;
			if (client && Date.now() - client.lastUsed > IDLE_MS) {
				client.kill();
				clients.delete(key);
			}
		}
	}, 60_000);
	idle.unref?.();

	pi.on("session_shutdown", async () => {
		await shutdown();
	});
}
