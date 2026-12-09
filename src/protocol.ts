import { Data, Effect, Option, Schema } from "effect"

export const RELAY_HELLO = "notifications/terminals/relay_hello"
export const RELAY_REPLACED = "notifications/terminals/relay_replaced"
export const RELAY_ACCEPTED = "notifications/terminals/relay_accepted"
export const RELAY_REFUSED = "notifications/terminals/relay_refused"

export const HOST_PROTOCOL = 2

const HOST_FOLDER = /^p(0|[1-9][0-9]{0,8})$/u

export function hostFolderName(protocol: number) {
  return `p${String(protocol)}`
}

export function protocolOfHostFolder(name: string) {
  const found = HOST_FOLDER.exec(name)
  return found === null ? null : Number(found[1])
}

export const FROZEN_LIST_METHOD = "terminals/frozen/list"
export const FROZEN_CLOSE_METHOD = "terminals/frozen/close"
export const FROZEN_END_METHOD = "terminals/frozen/end"

export const FACTS_METHOD = "terminals/facts"

export const JsonRpcIdSchema = Schema.Union([Schema.String, Schema.Number])
export type JsonRpcId = Schema.Schema.Type<typeof JsonRpcIdSchema>
export type JsonObject = Schema.Schema.Type<typeof Schema.JsonObject>
export type Params = Schema.Json | undefined

export const MessageSchema = Schema.Struct({
  id: Schema.optional(JsonRpcIdSchema),
  method: Schema.optional(Schema.String),
  params: Schema.optional(Schema.JsonObject),
  result: Schema.optional(Schema.Json),
  error: Schema.optional(Schema.Struct({ message: Schema.String })),
})
export type Message = Schema.Schema.Type<typeof MessageSchema>

export const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(MessageSchema),
)

const RelayHelloSchema = Schema.Struct({
  connection: Schema.String.check(Schema.isPattern(/^c-[0-9a-f]{12}$/u)),
  pid: Schema.Int,
  nonce: Schema.NonEmptyString,
  proof: Schema.NonEmptyString,
  protocol: Schema.Int,
})
export const decodeRelayHello = Schema.decodeUnknownOption(RelayHelloSchema)

const RelayAcceptedSchema = Schema.Struct({
  nonce: Schema.NonEmptyString,
  proof: Schema.NonEmptyString,
  protocol: Schema.Int,
})
export const decodeRelayAccepted =
  Schema.decodeUnknownOption(RelayAcceptedSchema)

export class ToolRefusal extends Data.TaggedError("ToolRefusal")<{
  readonly message: string
}> {}

export class HostError extends Data.TaggedError("HostError")<{
  readonly message: string
}> {}

export function decodedOr<A>(
  decode: (input: Params) => Option.Option<A>,
  input: Params,
  tool: string,
): Effect.Effect<A, ToolRefusal> {
  return Option.match(decode(input), {
    onNone: () =>
      Effect.fail(
        new ToolRefusal({
          message: `${tool} takes the arguments its definition lists.`,
        }),
      ),
    onSome: (value) => Effect.succeed(value),
  })
}

const FrozenTerminalSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  task: Schema.NullOr(Schema.String),
  running: Schema.Boolean,
})
export type FrozenTerminal = Schema.Schema.Type<typeof FrozenTerminalSchema>

export const decodeFrozenList = Schema.decodeUnknownOption(
  Schema.Struct({ terminals: Schema.Array(FrozenTerminalSchema) }),
)

export const decodeFrozenClose = Schema.decodeUnknownOption(
  Schema.Struct({ terminal: Schema.String }),
)

export const decodeFrozenEnd = Schema.decodeUnknownOption(
  Schema.Struct({
    task: Schema.String,
    terminals: Schema.optional(Schema.Array(Schema.String)),
    final: Schema.Boolean,
  }),
)

export const decodeFrozenEnded = Schema.decodeUnknownOption(
  Schema.Struct({ ended: Schema.Int }),
)

const IdentitySchema = Schema.Struct({
  name: Schema.String,
  executable: Schema.String,
  argv: Schema.Array(Schema.String),
})

const ShellStateSchema = Schema.Struct({
  folder: Schema.String,
  exported: Schema.Record(Schema.String, Schema.String),
  plain: Schema.Record(Schema.String, Schema.String),
})

const FactsSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  alive: Schema.Boolean,
  described: Schema.String,
  state: Schema.String,
  typing: Schema.Boolean,
  hiddenInput: Schema.Boolean,
  applicationCursor: Schema.Boolean,
  atPrompt: Schema.Boolean,
  others: Schema.Int,
  front: Schema.NullOr(
    Schema.Struct({
      group: Schema.Int,
      members: Schema.Array(IdentitySchema),
      typed: Schema.String,
      path: Schema.String,
    }),
  ),
  program: Schema.String,
  startedBy: Schema.NullOr(Schema.String),
  ownShell: Schema.NullOr(Schema.String),
  supervised: Schema.NullOr(
    Schema.Struct({
      waiting: Schema.Boolean,
      writable: Schema.Boolean,
      state: ShellStateSchema,
      jobs: Schema.Array(
        Schema.Struct({
          n: Schema.Int,
          group: Schema.Int,
          state: Schema.Literals(["running", "stopped"]),
        }),
      ),
    }),
  ),
  screen: Schema.Array(Schema.String),
  scrollback: Schema.Array(Schema.String),
  sent: Schema.Array(
    Schema.Struct({
      at: Schema.String,
      to: Schema.String,
      keys: Schema.String,
    }),
  ),
})
export type Facts = Schema.Schema.Type<typeof FactsSchema>
export const decodeFacts = Schema.decodeUnknownOption(FactsSchema)

const JobVerdictSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("jobs") }),
  Schema.Struct({
    kind: Schema.Literals(["fg", "bg", "wait"]),
    job: Schema.NullOr(Schema.Int),
  }),
])

const VerdictSchema = Schema.Struct({
  front: Schema.Struct({
    group: Schema.NullOr(Schema.Int),
    typed: Schema.NullOr(Schema.String),
    atPrompt: Schema.Boolean,
  }),
  keys: Schema.String,
  act: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("runs"),
      line: Schema.String,
      shown: Schema.String,
    }),
    Schema.Struct({
      kind: Schema.Literal("job"),
      command: JobVerdictSchema,
      shown: Schema.String,
    }),
    Schema.Struct({
      kind: Schema.Literal("looks"),
      names: Schema.Array(Schema.String),
    }),
    Schema.Struct({
      kind: Schema.Literal("acts"),
      bytes: Schema.String,
      to: Schema.String,
      controlOnly: Schema.Boolean,
    }),
  ]),
})
export type Verdict = Schema.Schema.Type<typeof VerdictSchema>
export const decodeVerdict = Schema.decodeUnknownOption(VerdictSchema)
