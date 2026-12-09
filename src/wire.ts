import { ToolRefusal } from "#terminals/protocol"
import type { TerminalService } from "#terminals/service"
import { Effect, Match, Schema } from "effect"

export const WIRE_VERSION = 1

const ShellSchema = Schema.Literals(["login", "prompt"])
const WaitForSchema = Schema.Literals(["text", "prompt", "exit", "quiet"])

export const OpenParamsSchema = Schema.Struct({
  command: Schema.optional(Schema.String),
  folder: Schema.optional(Schema.String),
  label: Schema.optional(Schema.String),
  shell: Schema.optional(ShellSchema),
  environment: Schema.optional(Schema.Record(Schema.String, Schema.String)),
})
export type OpenParams = typeof OpenParamsSchema.Type

const ReadParamsSchema = Schema.Struct({
  terminal: Schema.String,
  lines: Schema.optional(Schema.Int),
})
export const SendArgsSchema = Schema.Struct({
  text: Schema.optional(Schema.String),
  keys: Schema.optional(Schema.Array(Schema.String)),
})
export type SendArgs = typeof SendArgsSchema.Type
const SendParamsSchema = Schema.Struct({
  terminal: Schema.String,
  text: Schema.optional(Schema.String),
  keys: Schema.optional(Schema.Array(Schema.String)),
})
export const WaitArgsSchema = Schema.Struct({
  for: WaitForSchema,
  text: Schema.optional(Schema.String),
  seconds: Schema.optional(Schema.Number),
})
export type WaitArgs = typeof WaitArgsSchema.Type
const WaitParamsSchema = Schema.Struct({
  terminal: Schema.String,
  for: WaitForSchema,
  text: Schema.optional(Schema.String),
  seconds: Schema.optional(Schema.Number),
})
const TerminalParamsSchema = Schema.Struct({ terminal: Schema.String })
const NoParamsSchema = Schema.Struct({})

export const AttachParamsSchema = Schema.Struct({
  terminal: Schema.String,
  cols: Schema.Int,
  rows: Schema.Int,
  takeover: Schema.Boolean,
})
export type AttachParams = typeof AttachParamsSchema.Type
const StreamAttachParamsSchema = Schema.Struct({
  terminal: Schema.String,
  cols: Schema.Int,
  rows: Schema.Int,
  takeover: Schema.Boolean,
  stream: Schema.String,
})

export const HostCallSchema = Schema.Union([
  Schema.Struct({ method: Schema.Literal("open"), params: OpenParamsSchema }),
  Schema.Struct({ method: Schema.Literal("read"), params: ReadParamsSchema }),
  Schema.Struct({ method: Schema.Literal("send"), params: SendParamsSchema }),
  Schema.Struct({ method: Schema.Literal("wait"), params: WaitParamsSchema }),
  Schema.Struct({
    method: Schema.Literal("close"),
    params: TerminalParamsSchema,
  }),
  Schema.Struct({ method: Schema.Literal("list"), params: NoParamsSchema }),
  Schema.Struct({ method: Schema.Literal("entries"), params: NoParamsSchema }),
  Schema.Struct({ method: Schema.Literal("hello"), params: NoParamsSchema }),
])
export type HostCall = typeof HostCallSchema.Type
export type TextCall = Extract<
  HostCall,
  { readonly method: "read" | "send" | "wait" | "close" | "list" }
>

const AttachCallSchema = Schema.Struct({
  method: Schema.Literal("attach"),
  params: StreamAttachParamsSchema,
})
export type AttachCall = typeof AttachCallSchema.Type

const RequestSchema = Schema.Struct({
  id: Schema.String,
  call: Schema.Union([HostCallSchema, AttachCallSchema]),
})
export type HostRequest = typeof RequestSchema.Type

const ClientFrameSchema = Schema.Struct({
  stream: Schema.String,
  data: Schema.optional(Schema.String),
  cols: Schema.optional(Schema.Int),
  rows: Schema.optional(Schema.Int),
  end: Schema.optional(Schema.Boolean),
})
export type ClientFrame = typeof ClientFrameSchema.Type

const ResizeSchema = Schema.Struct({ cols: Schema.Int, rows: Schema.Int })

const HostMessageSchema = Schema.Struct({
  id: Schema.optional(Schema.String),
  result: Schema.optional(Schema.Json),
  error: Schema.optional(Schema.Struct({ message: Schema.String })),
  stream: Schema.optional(Schema.String),
  data: Schema.optional(Schema.String),
  end: Schema.optional(Schema.Boolean),
  message: Schema.optional(Schema.String),
})
export type HostMessage = typeof HostMessageSchema.Type

export const TextAnswerSchema = Schema.Struct({ text: Schema.String })
export const OpenAnswerSchema = Schema.Struct({
  terminal: Schema.String,
  label: Schema.String,
  text: Schema.String,
})
export const EntrySchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  folder: Schema.String,
  alive: Schema.Boolean,
  running: Schema.Boolean,
  described: Schema.String,
})
export const EntriesAnswerSchema = Schema.Struct({
  terminals: Schema.Array(EntrySchema),
})
export const AttachAnswerSchema = Schema.Struct({ stream: Schema.String })

export const decodeHostCall = Schema.decodeUnknownOption(
  Schema.fromJsonString(HostCallSchema),
)
export const decodeRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(RequestSchema),
)
export const decodeClientFrame = Schema.decodeUnknownOption(
  Schema.fromJsonString(ClientFrameSchema),
)
export const decodeResize = Schema.decodeUnknownOption(
  Schema.fromJsonString(ResizeSchema),
)
export const decodeHostMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(HostMessageSchema),
)
export const decodeAttachParams = Schema.decodeUnknownOption(AttachParamsSchema)

const textOf = (text: string) => ({ text })

export const answerCall = (service: TerminalService, call: HostCall) =>
  Match.value(call).pipe(
    Match.discriminatorsExhaustive("method")({
      open: ({ params }) =>
        Effect.gen(function* () {
          const terminal = yield* service.open(params)
          const text = yield* service.read(terminal.id)
          return { terminal: terminal.id, label: terminal.label, text }
        }),
      read: ({ params }) =>
        Effect.map(service.read(params.terminal, params.lines), textOf),
      send: ({ params }) =>
        Effect.map(
          service.send(params.terminal, {
            text: params.text,
            keys: params.keys,
          }),
          textOf,
        ),
      wait: ({ params }) =>
        Effect.map(
          service.wait(params.terminal, {
            for: params.for,
            text: params.text,
            seconds: params.seconds,
          }),
          textOf,
        ),
      close: ({ params }) => Effect.map(service.close(params.terminal), textOf),
      list: () => Effect.map(service.list(), textOf),
      entries: () =>
        Effect.map(service.entries(), (terminals) => ({ terminals })),
      hello: () => Effect.succeed({ wire: WIRE_VERSION, pid: process.pid }),
    }),
  )

export const refusedAnswer = (refusal: ToolRefusal) => ({
  error: { message: refusal.message },
})

export const unreadableCall = new ToolRefusal({
  message: "The call is not in a shape this terminals host reads.",
})
