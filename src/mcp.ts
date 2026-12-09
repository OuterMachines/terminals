import type { LinkError } from "#terminals/client"
import type { Fleet } from "#terminals/fleet"
import { COMMAND, VERSION } from "#terminals/name"
import { ToolRefusal } from "#terminals/protocol"
import type { ShellKind } from "#terminals/service"
import {
  CLOSE_TOOL,
  LIST_TOOL,
  OPEN_TOOL,
  READ_TOOL,
  SEND_TOOL,
  STANDALONE_TOOL_TEXTS,
  terminalTools,
  WAIT_TOOL,
} from "#terminals/tools"
import { Deferred, Effect, Option, Path, Schema } from "effect"

const IdSchema = Schema.Union([Schema.String, Schema.Number])

const MessageSchema = Schema.Struct({
  id: Schema.optional(IdSchema),
  method: Schema.optional(Schema.String),
  params: Schema.optional(Schema.Json),
})
const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(MessageSchema),
)

const ToolCallSchema = Schema.Struct({
  name: Schema.String,
  arguments: Schema.optional(
    Schema.Struct({
      terminal: Schema.optional(Schema.String),
      command: Schema.optional(Schema.String),
      folder: Schema.optional(Schema.String),
      label: Schema.optional(Schema.String),
      host: Schema.optional(Schema.String),
      lines: Schema.optional(Schema.Int),
      text: Schema.optional(Schema.String),
      keys: Schema.optional(Schema.Array(Schema.String)),
      for: Schema.optional(
        Schema.Literals(["text", "prompt", "exit", "quiet"]),
      ),
      seconds: Schema.optional(Schema.Number),
    }),
  ),
})
type ToolCall = typeof ToolCallSchema.Type
const decodeToolCall = Schema.decodeUnknownOption(ToolCallSchema)
const decodeProtocol = Schema.decodeUnknownOption(
  Schema.Struct({ protocolVersion: Schema.String }),
)

const INSTRUCTIONS =
  "Real terminals that stay open between turns and across agent sessions. Use them for programs that run on (dev servers, watchers, REPLs) or ask questions as they go; run a short command whose output you need once with your own shell tool. Call terminal_list first: an earlier session's terminal may already run what you need. Never type a secret: a terminal reading hidden input refuses typing, and the person types it with terminals attach <id>."

const refused = (message: string) => new ToolRefusal({ message })

export type McpInput = {
  readonly fleet: Fleet
  readonly shell: ShellKind
  readonly cwd: string
  readonly environment: Readonly<Record<string, string>>
}

export const runMcp = (input: McpInput) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const fleet = input.fleet
    const tools = terminalTools(STANDALONE_TOOL_TEXTS, fleet.hosts)
    const ended = yield* Deferred.make<void>()
    const write = (message: Schema.Json) =>
      Effect.sync(() => {
        process.stdout.write(`${JSON.stringify(message)}\n`)
      })

    const callTool = (call: ToolCall) =>
      Effect.gen(function* () {
        const args = call.arguments ?? {}
        const terminal = args.terminal ?? ""
        switch (call.name) {
          case OPEN_TOOL: {
            const local = fleet.isLocal(args.host)
            const opened = yield* fleet.open(args.host, {
              command: args.command,
              label: args.label,
              shell: input.shell,
              folder: local
                ? path.resolve(input.cwd, args.folder ?? "")
                : args.folder,
              environment: local ? input.environment : undefined,
            })
            return opened.text
          }
          case READ_TOOL:
            return yield* fleet.read(terminal, args.lines)
          case SEND_TOOL:
            return yield* fleet.send(terminal, {
              text: args.text,
              keys: args.keys,
            })
          case WAIT_TOOL:
            return yield* fleet.wait(terminal, {
              for: args.for ?? "quiet",
              text: args.text,
              seconds: args.seconds,
            })
          case CLOSE_TOOL:
            return yield* fleet.close(terminal)
          case LIST_TOOL:
            return yield* fleet.list(args.host)
          default:
            return yield* refused(`There is no tool named ${call.name}.`)
        }
      })

    const answerTool = (params: Schema.Json | undefined) =>
      Effect.gen(function* () {
        const call = decodeToolCall(params)
        if (Option.isNone(call))
          return yield* refused(
            "The tool call is not in a shape this server reads.",
          )
        return yield* callTool(call.value)
      }).pipe(
        Effect.map((text) => ({ content: [{ type: "text", text }] })),
        Effect.catch((failure: ToolRefusal | LinkError) =>
          Effect.succeed({
            content: [{ type: "text", text: failure.message }],
            isError: true,
          }),
        ),
      )

    const handle = (line: string) =>
      Effect.gen(function* () {
        const decoded = decodeMessage(line)
        if (Option.isNone(decoded)) return
        const { id, method, params } = decoded.value
        if (method === undefined || id === undefined) return
        if (method === "initialize")
          yield* write({
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: Option.match(decodeProtocol(params), {
                onNone: () => "2025-06-18",
                onSome: (asked) => asked.protocolVersion,
              }),
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: COMMAND, version: VERSION },
              instructions: INSTRUCTIONS,
            },
          })
        else if (method === "ping")
          yield* write({ jsonrpc: "2.0", id, result: {} })
        else if (method === "tools/list")
          yield* write({ jsonrpc: "2.0", id, result: { tools: [...tools] } })
        else if (method === "tools/call")
          yield* write({
            jsonrpc: "2.0",
            id,
            result: yield* answerTool(params),
          })
        else
          yield* write({
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: "Method not found" },
          })
      })

    const context = yield* Effect.context<Path.Path>()
    const run = Effect.runForkWith(context)
    void (async () => {
      const decoder = new TextDecoder()
      let buffered = ""
      for await (const chunk of Bun.stdin.stream()) {
        buffered += decoder.decode(chunk, { stream: true })
        let at = buffered.indexOf("\n")
        while (at >= 0) {
          const line = buffered.slice(0, at)
          buffered = buffered.slice(at + 1)
          if (line.trim() !== "") run(handle(line))
          at = buffered.indexOf("\n")
        }
      }
      run(Deferred.succeed(ended, undefined))
    })()
    yield* Deferred.await(ended)
    fleet.shutdown()
  })
