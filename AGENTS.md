# AGENTS.md

Guidance for coding agents working on `@outermachines/terminals`, the
`terminals` command.

## What it is

One package that is both a command and a library:

- `src/cli.ts` is the command. It parses arguments and dispatches.
- `src/serve.ts` is the per-user host: a public unix socket (`Bun.listen`,
  mode 0600, peer uid checked in `src/peer.ts`) proxied to an internal
  `Bun.serve` socket that answers `POST /v1/call` and the `/v1/stream` and
  `/v1/attach` WebSockets.
- `src/client.ts` and `src/fleet.ts` reach one or several hosts: the local
  socket, or any command's stdio (`--via`, `--host`, `terminals pipe`).
- `src/mcp.ts` is the MCP server over stdio.
- `src/service.ts` is the library core (`startTerminals`, Effect);
  `src/library.ts` adds the promise wrapper `createTerminals`.
- `src/host.ts` is the terminal table both this command and Outer's terminals
  plugin build on (`makeTerminals`); `src/send.ts` plans what a send types and
  refuses hidden input; `src/engine.ts` runs Ghostty's emulator from
  `ghostty-vt.wasm`.

The npm name lives only in `package.json`; the command's name only in
`src/name.ts`.

## Rules

- It stands alone: no `@outer/*` imports and no relative imports. An oxlint
  override for `packages/terminals/**` refuses both, and runs with lint.
- Bun only, apart from `src/launcher.ts`: the npm package's `terminals` bin,
  which runs under Node, finds the platform package's binary
  (`src/platform-binary.ts`, or `TERMINALS_BINARY`) and runs it.
  `bun run release:terminals -- --to <empty folder>` builds the binaries and
  packs the npm packages.
- Effect for schemas, errors, files and paths. No code comments.
- Outer's terminals plugin imports this package from the workspace; a change
  to `src/host.ts`, `src/terminal.ts`, `src/supervisor.ts` or the engine
  changes Outer too. Run Outer's `terminals` suite as well as this package's
  scenarios after such a change.

## Checking a change

```bash
bun run --cwd packages/terminals test
```

The scenarios in `scenarios/` drive the real command and MCP server, each
with its own `HOME` and `TERMINALS_HOME` under `$TERMINALS_SCENARIO_ROOT`
(default `/tmp/terminals-scenarios`), and keep a `report.jsonl` there. Set
`TERMINALS_COMMAND` to a compiled binary to run them against it. The feature
page is `docs/verification/features/terminals-tool.md`.

Never point a test at your own terminals host: always give it its own
`TERMINALS_HOME`.
