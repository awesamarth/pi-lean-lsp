# pi-lean-lsp

LSP diagnostics for [Pi](https://pi.dev), appended to every `edit` and `write` result. The agent sees type errors the moment it makes them, without running a build.

```
Successfully replaced 1 block(s) in math.ts.
LSP: no errors in math.ts
This edit introduced 1 error in other files:
main.ts:2:37 Argument of type 'number' is not assignable to parameter of type 'string'. [2345]
```

```bash
pi install npm:pi-lean-lsp
```

- **No tools, no prompt cost.** Nothing is added to the model's tool list; results ride along with edits.
- **Catches breakage in other files.** Before an edit, files that mention the edited file get a diagnostics baseline; after it, only errors that are new in those files are reported. Pre-existing errors are not repeated.
- **TypeScript 7 out of the box.** Uses TypeScript 7's built-in server (`tsc --lsp --stdio`): the project's own `tsc` if it is 7+, else any TypeScript 7 `tsc` on your PATH, else `typescript-language-server` (which needs TypeScript 6 or older).
- **Never blocks an edit for long.** At most 3 s before an edit and 3 s after; if a server is slow, the edit goes through without diagnostics.
- Servers start on the first edit of a matching file, are shared per project root, and stop after 10 idle minutes or when Pi exits. About 500 lines, zero dependencies.

## Servers

| Language | Server (first found) | Root markers |
|---|---|---|
| TypeScript / JavaScript | `tsc --lsp --stdio` (TS 7+), `typescript-language-server --stdio` | `tsconfig.json`, `jsconfig.json`, `package.json` |
| Python | `basedpyright-langserver`, `pyright-langserver` | `pyproject.toml`, `pyrightconfig.json`, `setup.py`, … |
| Go | `gopls` | `go.mod`, `go.work` |
| Rust | `rust-analyzer` | `Cargo.toml` |
| C / C++ | `clangd` | `compile_commands.json`, `.clangd`, `CMakeLists.txt`, … |

Servers are looked up in the project's `node_modules/.bin`, then on PATH. Nothing is installed for you.

Cross-file checks need servers with pull diagnostics (TypeScript 7 has them). Other servers report the edited file only.

## Settings

In `~/.pi/agent/settings.json` or `.pi/settings.json`:

```json
{
  "leanLsp": {
    "servers": {
      "c": false,
      "zig": { "extensions": [".zig"], "roots": ["build.zig"], "commands": [["zls"]] }
    }
  }
}
```

`false` turns a built-in server off; an object adds a server or overrides fields of a built-in one.

## License

MIT
