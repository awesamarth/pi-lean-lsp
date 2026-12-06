// Minimal LSP client over stdio: enough to open/sync documents and get diagnostics (pull or push).
import { type ChildProcess, spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

export interface Diagnostic {
	line: number;
	col: number;
	message: string;
	severity: number;
	code?: string | number;
}

type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };

export const uriOf = (path: string) => pathToFileURL(path).href;

const toDiagnostic = (d: any): Diagnostic => ({
	line: (d.range?.start?.line ?? 0) + 1,
	col: (d.range?.start?.character ?? 0) + 1,
	message: String(d.message ?? "").split("\n")[0]!,
	severity: d.severity ?? 1,
	code: d.code,
});

export class LspClient {
	alive = true;
	lastUsed = Date.now();
	capabilities: any = {};
	private buf: Buffer = Buffer.alloc(0);
	private nextId = 1;
	private pending = new Map<number, Pending>();
	private versions = new Map<string, number>();
	private syncedAt = new Map<string, number>();
	private published = new Map<string, { diagnostics: Diagnostic[]; at: number }>();
	private onPublish = new Set<() => void>();

	private constructor(
		private proc: ChildProcess,
		readonly root: string,
	) {
		proc.stdout!.on("data", (chunk: Buffer) => this.read(chunk));
		proc.stderr!.on("data", () => {});
		proc.stdin!.on("error", () => {});
		proc.on("error", () => this.die());
		proc.on("exit", () => this.die());
	}

	static async start(command: string, args: string[], root: string, timeoutMs: number): Promise<LspClient> {
		const client = new LspClient(spawn(command, args, { cwd: root, stdio: "pipe" }), root);
		const result = await client.request(
			"initialize",
			{
				processId: process.pid,
				rootUri: uriOf(root),
				workspaceFolders: [{ uri: uriOf(root), name: root }],
				capabilities: {
					textDocument: {
						synchronization: { didSave: true },
						publishDiagnostics: { versionSupport: true },
						diagnostic: { dynamicRegistration: false },
					},
					workspace: { configuration: true, workspaceFolders: true },
				},
			},
			timeoutMs,
		);
		if (!result) {
			client.kill();
			throw new Error(`${command} did not initialize`);
		}
		client.capabilities = result.capabilities ?? {};
		client.notify("initialized", {});
		return client;
	}

	/** Open the document, or send its new full text if already open, then save. */
	sync(path: string, text: string, languageId: string): void {
		const uri = uriOf(path);
		const version = (this.versions.get(uri) ?? 0) + 1;
		this.versions.set(uri, version);
		this.syncedAt.set(uri, Date.now());
		this.lastUsed = Date.now();
		if (version === 1) {
			this.notify("textDocument/didOpen", { textDocument: { uri, languageId, version, text } });
		} else {
			this.notify("textDocument/didChange", { textDocument: { uri, version }, contentChanges: [{ text }] });
		}
		if (this.capabilities.textDocumentSync?.save) this.notify("textDocument/didSave", { textDocument: { uri }, text });
	}

	isOpen = (path: string) => this.versions.has(uriOf(path));

	close(path: string): void {
		const uri = uriOf(path);
		if (!this.versions.delete(uri)) return;
		this.published.delete(uri);
		this.notify("textDocument/didClose", { textDocument: { uri } });
	}

	get canPull(): boolean {
		return !!this.capabilities.diagnosticProvider;
	}

	/** Current diagnostics for an open document, or undefined if the server did not answer in time. */
	async diagnostics(path: string, timeoutMs: number): Promise<Diagnostic[] | undefined> {
		const uri = uriOf(path);
		this.lastUsed = Date.now();
		if (this.canPull) {
			const result = await this.request("textDocument/diagnostic", { textDocument: { uri } }, timeoutMs);
			return result?.items?.map(toDiagnostic);
		}
		// Push servers: wait for a publish after our last sync, then let it settle briefly.
		const since = this.syncedAt.get(uri) ?? 0;
		const deadline = Date.now() + timeoutMs;
		const fresh = () => (this.published.get(uri)?.at ?? 0) >= since;
		while (this.alive && Date.now() < deadline) {
			if (fresh()) {
				const at = this.published.get(uri)!.at;
				await this.waitForPublish(Math.min(300, deadline - Date.now()));
				if (this.published.get(uri)!.at === at) break;
			} else {
				await this.waitForPublish(deadline - Date.now());
			}
		}
		return fresh() ? this.published.get(uri)!.diagnostics : undefined;
	}

	kill(): void {
		if (!this.alive) return;
		this.request("shutdown", null, 500).finally(() => {
			this.notify("exit", null);
			setTimeout(() => this.proc.kill(), 200).unref();
		});
		this.die();
	}

	private waitForPublish(ms: number): Promise<void> {
		return new Promise((resolve) => {
			const done = () => {
				clearTimeout(timer);
				this.onPublish.delete(done);
				resolve();
			};
			const timer = setTimeout(done, Math.max(0, ms));
			this.onPublish.add(done);
		});
	}

	private request(method: string, params: unknown, timeoutMs: number): Promise<any> {
		if (!this.alive) return Promise.resolve(undefined);
		const id = this.nextId++;
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				resolve(undefined);
			}, timeoutMs);
			const settle = (value: any) => {
				clearTimeout(timer);
				this.pending.delete(id);
				resolve(value);
			};
			this.pending.set(id, { resolve: settle, reject: () => settle(undefined) });
			this.send({ id, method, params });
		});
	}

	private notify(method: string, params: unknown): void {
		this.send({ method, params });
	}

	private send(message: object): void {
		if (!this.alive && !("method" in message && (message as any).method === "exit")) return;
		const body = JSON.stringify({ jsonrpc: "2.0", ...message });
		this.proc.stdin!.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
	}

	private read(chunk: Buffer): void {
		this.buf = Buffer.concat([this.buf as Uint8Array, chunk as Uint8Array]);
		for (;;) {
			const end = this.buf.indexOf("\r\n\r\n");
			if (end < 0) return;
			const length = Number(/Content-Length: *(\d+)/i.exec(this.buf.subarray(0, end).toString())?.[1]);
			if (!Number.isFinite(length)) {
				this.buf = this.buf.subarray(end + 4);
				continue;
			}
			if (this.buf.length < end + 4 + length) return;
			const raw = this.buf.subarray(end + 4, end + 4 + length).toString();
			this.buf = this.buf.subarray(end + 4 + length);
			try {
				this.handle(JSON.parse(raw));
			} catch {}
		}
	}

	private handle(message: any): void {
		if (message.method && message.id !== undefined) {
			// Server-to-client request: answer so the server never blocks on us.
			const items = message.params?.items;
			const result =
				message.method === "workspace/configuration" && Array.isArray(items)
					? items.map(() => null)
					: message.method === "workspace/workspaceFolders"
						? [{ uri: uriOf(this.root), name: this.root }]
						: null;
			this.send({ id: message.id, result });
		} else if (message.method === "textDocument/publishDiagnostics") {
			const diagnostics = (message.params?.diagnostics ?? []).map(toDiagnostic);
			this.published.set(message.params.uri, { diagnostics, at: Date.now() });
			for (const wake of [...this.onPublish]) wake();
		} else if (message.id !== undefined) {
			const pending = this.pending.get(message.id);
			if (!pending) return;
			if (message.error) pending.reject(new Error(message.error.message));
			else pending.resolve(message.result ?? null);
		}
	}

	private die(): void {
		this.alive = false;
		for (const pending of this.pending.values()) pending.reject(new Error("server exited"));
		this.pending.clear();
		for (const wake of [...this.onPublish]) wake();
	}
}
