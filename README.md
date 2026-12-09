# terminals

Real terminals for coding agents, and the people beside them.

An agent opens a terminal, runs a dev server or a test watcher in it, waits for
it to be ready and reads its screen. The terminal stays open between turns and
across agent sessions until something closes it. When a program asks for a
password, the agent is refused and told to ask you; you attach, type it, and
detach, and the agent is told you did.

```bash
npm install -g @outermachines/terminals
```

macOS (arm64, x64) and Linux (arm64, x64, glibc). Bash must be installed.

## With an agent

Add the MCP server to your agent. For Claude Code:

```bash
claude mcp add terminals -- terminals mcp
```

It offers six tools: `terminal_open`, `terminal_read`, `terminal_send`,
`terminal_wait`, `terminal_list` and `terminal_close`.

## From your shell

```bash
terminals ls
```

```bash
terminals attach tests
```

`attach` shows the terminal and watches until you press a key; your first key
takes the keyboard from the agent. `Ctrl-]` detaches. `--takeover` takes the
keyboard at once.

| Command | What it does |
| --- | --- |
| `terminals ls [--json]` | List the open terminals: id, label, state, folder |
| `terminals open [--label L] [--folder F] [--shell login\|prompt] [command...]` | Open a terminal |
| `terminals attach <id or label> [--takeover]` | Watch a terminal and type into it |
| `terminals read <id or label> [--lines N]` | Print its screen, or its last lines |
| `terminals send <id or label> [text] [--key Enter]...` | Type into it |
| `terminals wait <id or label> --for text\|prompt\|exit\|quiet [--text T] [--seconds S]` | Wait for it; text counts only once written after the wait starts; exits 1 if it did not happen (a timeout, a stall, or the program exiting first) |
| `terminals close <id or label>` | Close it and end what it runs |
| `terminals serve [--idle-seconds N]` | Run the host in the foreground |
| `terminals pipe` | Connect stdin and stdout to this machine's host |

## How it works

Every command talks to one host per user, which holds the terminals. The first
command that needs it starts it. The host listens on a unix socket that only
you can open (mode 0600, and each connection's user id is checked), and leaves
once no terminal is open and nothing is connected for `--idle-seconds` (30).

The socket lives in `$TERMINALS_HOME`, or else `$TMPDIR/terminals` on macOS,
`$XDG_RUNTIME_DIR/terminals` on Linux, or `~/.cache/terminals`.

A terminal runs your login shell, with your startup files, by default. With
`--shell prompt` it runs a supervised bash prompt that reports the folder,
the running program and each command's exit to the host, which lets the host
refuse a line typed while a program reads input it does not show.

Terminal screens are kept by Ghostty's terminal emulator, compiled to
WebAssembly and embedded in the command.

## Other machines

Reach another machine's host through any command that connects stdin and
stdout to `terminals pipe` there, as ssh's ProxyCommand does:

```bash
terminals --via "ssh devbox terminals pipe" ls
```

Give an agent several machines at once:

```bash
claude mcp add terminals -- terminals mcp --host devbox="ssh devbox terminals pipe"
```

`terminal_open` and `terminal_list` then take a `host`, and ids on other hosts
read `devbox:t-abc123`. A terminal opened on another machine starts in that
user's home folder unless a folder there is named, and gets that machine's
environment, never this one's. A host that cannot be reached is named in
`terminal_list` while the others are still listed, and the next call reaches it
again once it is back.

## As a library

```ts
import { createTerminals } from "@outermachines/terminals/library"

const terminals = await createTerminals({
  folder: "/tmp/my-terminals",
  foreground: ["terminals", "foreground"],
  policy: {
    beforeSend: ({ line }) =>
      line?.startsWith("rm ")
        ? { kind: "refuse", reason: "This tool does not delete files." }
        : { kind: "run" },
  },
})
const opened = await terminals.open({ label: "dev", command: "bun run dev" })
await terminals.wait("dev", { for: "text", text: "ready" })
console.log(await terminals.read("dev"))
await terminals.shutdown()
```

`startTerminals` is the same API in Effect. Bun only: the library ships as
TypeScript source, so a project that typechecks it needs `@types/bun` and
`resolveJsonModule`.

## Building from source

```bash
bun install
bun run compile
```

`dist/terminals` is the command for this machine. `bun run test` runs the
scenarios, from source or, with `TERMINALS_COMMAND=$PWD/dist/terminals`,
against that build.

## License

Apache-2.0. See NOTICE for Ghostty and ghostty-web.
