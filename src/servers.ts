// Language server table and lookup: which server handles a file, where its project root is, how to start it.
import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { delimiter, dirname, extname, join } from "node:path";

export interface ServerConfig {
	extensions: string[];
	roots: string[];
	/** Commands to try in order; the first whose binary is found is used. */
	commands: string[][];
}

export const DEFAULT_SERVERS: Record<string, ServerConfig> = {
	typescript: {
		extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
		roots: ["tsconfig.json", "jsconfig.json", "package.json"],
		// TypeScript 7 ships its own server and no tsserver.js, which typescript-language-server needs.
		commands: [
			["tsc", "--lsp", "--stdio"],
			["typescript-language-server", "--stdio"],
		],
	},
	python: {
		extensions: [".py", ".pyi"],
		roots: ["pyproject.toml", "pyrightconfig.json", "setup.py", "setup.cfg", "requirements.txt"],
		commands: [
			["basedpyright-langserver", "--stdio"],
			["pyright-langserver", "--stdio"],
		],
	},
	go: { extensions: [".go"], roots: ["go.mod", "go.work"], commands: [["gopls"]] },
	rust: { extensions: [".rs"], roots: ["Cargo.toml"], commands: [["rust-analyzer"]] },
	c: {
		extensions: [".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh"],
		roots: ["compile_commands.json", "compile_flags.txt", ".clangd", "CMakeLists.txt"],
		commands: [["clangd"]],
	},
};

const LANGUAGE_IDS: Record<string, string> = {
	".ts": "typescript", ".mts": "typescript", ".cts": "typescript", ".tsx": "typescriptreact",
	".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascriptreact",
	".py": "python", ".pyi": "python", ".go": "go", ".rs": "rust", ".c": "c", ".h": "c",
};

export const languageId = (path: string) => LANGUAGE_IDS[extname(path)] ?? "cpp";

/** Built-in servers merged with `leanLsp.servers` from settings (`false` disables one). */
export function loadServers(settings: unknown): Record<string, ServerConfig> {
	const overrides = ((settings as any)?.leanLsp?.servers ?? {}) as Record<string, Partial<ServerConfig> | false>;
	const servers: Record<string, ServerConfig> = {};
	for (const name of new Set([...Object.keys(DEFAULT_SERVERS), ...Object.keys(overrides)])) {
		const override = overrides[name];
		if (override === false) continue;
		const merged = { ...DEFAULT_SERVERS[name], ...override } as ServerConfig;
		if (merged.extensions?.length && merged.commands?.length) servers[name] = { ...merged, roots: merged.roots ?? [] };
	}
	return servers;
}

export function serverFor(path: string, servers: Record<string, ServerConfig>): [string, ServerConfig] | undefined {
	const ext = extname(path);
	return Object.entries(servers).find(([, s]) => s.extensions.includes(ext));
}

/** Nearest ancestor directory of `path` containing a root marker, else `fallback`. */
export function findRoot(path: string, markers: string[], fallback: string): string {
	for (let dir = dirname(path); ; dir = dirname(dir)) {
		if (markers.some((m) => existsSync(join(dir, m)))) return dir;
		if (dirname(dir) === dir) return fallback;
	}
}

const executable = (path: string) => {
	try {
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
};

/** Every copy of a binary: the project's node_modules/.bin (walking up from root) first, then PATH. */
function candidates(bin: string, root: string): string[] {
	const found: string[] = [];
	for (let dir = root; ; dir = dirname(dir)) {
		found.push(join(dir, "node_modules", ".bin", bin));
		if (dirname(dir) === dir) break;
	}
	found.push(...(process.env.PATH ?? "").split(delimiter).filter(Boolean).map((d) => join(d, bin)));
	return [...new Set(found)].filter(executable);
}

const tscVersions = new Map<string, number>();
function tscMajor(bin: string): number {
	if (!tscVersions.has(bin)) {
		let major = 0;
		try {
			major = Number(/Version (\d+)/.exec(execFileSync(bin, ["--version"], { timeout: 5000 }).toString())?.[1] ?? 0);
		} catch {}
		tscVersions.set(bin, major);
	}
	return tscVersions.get(bin)!;
}

/**
 * The first command whose binary exists, as [absolute binary, ...args]. For `tsc --lsp` any copy that is TypeScript 7+
 * qualifies (older ones have no language server), so a global TS 7 also covers projects pinned to an older TypeScript.
 */
export function resolveCommand(config: ServerConfig, root: string): string[] | undefined {
	for (const [bin, ...args] of config.commands) {
		const needsTs7 = bin === "tsc" && args.includes("--lsp");
		const path = candidates(bin!, root).find((p) => !needsTs7 || tscMajor(p) >= 7);
		if (path) return [path, ...args];
	}
	return undefined;
}
