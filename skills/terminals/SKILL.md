---
name: terminals
description: Use real terminals that stay open between turns and across sessions, through the terminals MCP server or the terminals command. Use for dev servers, watchers, REPLs, and programs that ask questions as they run; not for a short command whose output you need once.
---

# Terminals

The `terminals` MCP server gives you terminals that stay open until something
closes them, across your turns and across agent sessions.

## When to use one

- A program that runs on: a dev server, a test watcher, a REPL, a log tail.
- A program that asks questions as it goes: an installer, `git rebase -i`, a
  database shell.
- Run a short command whose output you need once with your own shell tool.

## How

1. `terminal_list` first: a terminal from an earlier session may already run
   what you need. Reuse it by its id or label.
2. `terminal_open` with a `label` (`dev`, `tests`) and a `command`, or none
   for a shell.
3. `terminal_wait` for the text that says it is ready (`for: "text"`), for
   the prompt to come back (`for: "prompt"`), for the program to end
   (`for: "exit"`), or for output to stop (`for: "quiet"`). A wait for text
   matches only output written after it starts, so read first when the text
   may already be on the screen.
4. `terminal_read` its screen, or its last `lines` of scrollback.
5. `terminal_send` text with `keys: ["Enter"]` to run a line; keys such as
   `C-c`, `Up`, `Tab` and `Escape` drive programs.
6. `terminal_close` it when the work no longer needs it. A terminal you leave
   open stays open for the person and for later sessions.

## Secrets

Never type a password, token or passphrase. A terminal reading input it does
not show refuses typing. Tell the person to run `terminals attach <id>`, type
it, and press Ctrl-] to detach; your next read tells you they did. Then read
the screen before going on.

## The person

The person can attach to any terminal at any time. While they hold its
keyboard, your sends are refused; you are told when they detach. Read the
screen again before acting.

## Other machines

When the server was started with `--host`, `terminal_open` and
`terminal_list` take a `host`, and ids on other hosts read `<host>:t-abc123`.
