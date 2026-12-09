import type { Schema } from "effect"

export const OPEN_TOOL = "terminal_open"
export const READ_TOOL = "terminal_read"
export const SEND_TOOL = "terminal_send"
export const WAIT_TOOL = "terminal_wait"
export const CLOSE_TOOL = "terminal_close"
export const LIST_TOOL = "terminal_list"

export const DESCRIBED_TOOLS = [
  OPEN_TOOL,
  READ_TOOL,
  SEND_TOOL,
  WAIT_TOOL,
  CLOSE_TOOL,
  LIST_TOOL,
] as const

export type ToolDefinition = {
  readonly name: string
  readonly description: string
  readonly inputSchema: Schema.JsonObject
  readonly annotations?: { readonly readOnlyHint: boolean }
}

export type ToolTexts = {
  readonly terminal: string
  readonly open: string
  readonly send: string
  readonly list: string
}

export const STANDALONE_TOOL_TEXTS: ToolTexts = {
  terminal:
    "The terminal's id from terminal_open or terminal_list, or its label.",
  open: "Open a terminal: a shell, or a shell running command. It stays open until it is closed, across agent sessions; later calls name only its id.",
  send: 'Type into a terminal: text, then keys such as "Enter", "C-c", "C-z", "Up", "Tab", "Escape". Send a command line as text with keys ["Enter"].',
  list: "List the open terminals.",
}

type SchemaProperties = Record<string, Schema.Json>

export function terminalTools(
  texts: ToolTexts,
  hosts: ReadonlyArray<string> = [],
): ReadonlyArray<ToolDefinition> {
  const terminal = { type: "string", description: texts.terminal }
  const openProperties: SchemaProperties = {}
  openProperties.command = {
    type: "string",
    description: "A command line to run.",
  }
  openProperties.folder = {
    type: "string",
    description: "Its starting folder.",
  }
  openProperties.label = { type: "string", description: "A short name." }
  const listProperties: SchemaProperties = {}
  if (hosts.length > 1) {
    const host = {
      type: "string",
      enum: [...hosts],
      description: `The host: ${hosts.join(", ")}. Ids of terminals on another host start with its name, as ${hosts.at(-1) ?? ""}:t-abc123.`,
    }
    openProperties.host = host
    listProperties.host = host
  }
  return [
    {
      name: OPEN_TOOL,
      description: texts.open,
      inputSchema: {
        type: "object",
        properties: openProperties,
        additionalProperties: false,
      },
    },
    {
      name: READ_TOOL,
      description:
        "Read a terminal's screen as text, or with lines its last lines of scrollback.",
      inputSchema: {
        type: "object",
        properties: {
          terminal,
          lines: {
            type: "integer",
            minimum: 1,
            maximum: 2000,
            description: "Scrollback lines to include above the screen.",
          },
        },
        required: ["terminal"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: SEND_TOOL,
      description: texts.send,
      inputSchema: {
        type: "object",
        properties: {
          terminal,
          text: { type: "string" },
          keys: { type: "array", items: { type: "string" } },
        },
        required: ["terminal"],
        additionalProperties: false,
      },
    },
    {
      name: WAIT_TOOL,
      description:
        'Wait until a terminal shows text, its program exits, it is back at its prompt, or it goes quiet. Answers "stalled" when output stopped first, "timed_out" when time ran out.',
      inputSchema: {
        type: "object",
        properties: {
          terminal,
          for: { type: "string", enum: ["text", "prompt", "exit", "quiet"] },
          text: { type: "string" },
          seconds: {
            type: "number",
            minimum: 1,
            maximum: 300,
            description: "At most this long, 30 when absent.",
          },
        },
        required: ["terminal", "for"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: CLOSE_TOOL,
      description: "Close a terminal and end what runs in it.",
      inputSchema: {
        type: "object",
        properties: { terminal },
        required: ["terminal"],
        additionalProperties: false,
      },
    },
    {
      name: LIST_TOOL,
      description: texts.list,
      inputSchema: {
        type: "object",
        properties: listProperties,
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
  ]
}
