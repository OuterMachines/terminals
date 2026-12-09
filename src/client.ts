import { ownUid, type Places, preparedFolder } from "#terminals/places"
import { ToolRefusal } from "#terminals/protocol"
import {
  type AttachParams,
  type ClientFrame,
  decodeHostMessage,
  EntriesAnswerSchema,
  type EntrySchema,
  type HostRequest,
  OpenAnswerSchema,
  type OpenParams,
  TextAnswerSchema,
  type TextCall,
} from "#terminals/wire"
import {
  Data,
  Deferred,
  Effect,
  FileSystem,
  Option,
  Schema,
  Semaphore,
} from "effect"

export class LinkError extends Data.TaggedError("LinkError")<{
  readonly message: string
}> {}

export type LineChannel = {
  readonly send: (line: string) => void
  readonly onLine: (handler: (line: string) => void) => void
  readonly onClose: (handler: (reason: string) => void) => void
  readonly close: () => void
}

export type AttachSinkIn = {
  readonly data: (bytes: Uint8Array) => void
  readonly end: (message: string) => void
}

export type Attachment = {
  readonly write: (bytes: Uint8Array) => void
  readonly resize: (cols: number, rows: number) => void
  readonly detach: () => void
}

export type HostLink = {
  readonly name: string
  readonly local: boolean
  readonly reach: string | undefined
  readonly open: (
    params: OpenParams,
  ) => Effect.Effect<typeof OpenAnswerSchema.Type, LinkError | ToolRefusal>
  readonly text: (
    call: TextCall,
  ) => Effect.Effect<string, LinkError | ToolRefusal>
  readonly entries: () => Effect.Effect<
    ReadonlyArray<typeof EntrySchema.Type>,
    LinkError | ToolRefusal
  >
  readonly attach: (
    params: AttachParams,
    sink: AttachSinkIn,
  ) => Effect.Effect<Attachment, LinkError | ToolRefusal>
  readonly close: () => void
}

export type LinkTarget = {
  readonly name: string
  readonly local: boolean
  readonly reach: string | undefined
  readonly connect: Effect.Effect<LineChannel, LinkError>
}

type Answered = {
  readonly result?: Schema.Json | undefined
  readonly error?: { readonly message: string } | undefined
  readonly lost?: string | undefined
}

type Connection = {
  readonly channel: LineChannel
  closedWith: string | null
}

const decodedAs = <A>(schema: Schema.Codec<A>, value: Schema.Json) =>
  Schema.decodeUnknownEffect(schema)(value).pipe(
    Effect.mapError(
      () =>
        new LinkError({
          message:
            "The terminals host answered in a shape this client does not read; update terminals on both sides.",
        }),
    ),
  )

export function linkOver(target: LinkTarget): HostLink {
  const waiting = new Map<string, (message: Answered) => void>()
  const sinks = new Map<string, AttachSinkIn>()
  const connecting = Semaphore.makeUnsafe(1)
  let next = 0
  let live: Connection | null = null
  let shut = false

  const heard = (line: string) => {
    const decoded = decodeHostMessage(line)
    if (Option.isNone(decoded)) return
    const message = decoded.value
    if (message.id !== undefined) {
      const found = waiting.get(message.id)
      waiting.delete(message.id)
      found?.(message)
      return
    }
    if (message.stream === undefined) return
    const sink = sinks.get(message.stream)
    if (sink === undefined) return
    if (message.end === true) {
      sinks.delete(message.stream)
      sink.end(message.message ?? "")
      return
    }
    if (message.data !== undefined)
      sink.data(Buffer.from(message.data, "base64"))
  }

  const connected = connecting.withPermits(1)(
    Effect.gen(function* () {
      if (shut)
        return yield* new LinkError({
          message: `The link to ${target.name} is closed.`,
        })
      if (live !== null && live.closedWith === null) return live
      const channel = yield* target.connect
      const connection: Connection = { channel, closedWith: null }
      channel.onLine(heard)
      channel.onClose((reason) => {
        connection.closedWith = reason
        for (const resolve of waiting.values()) resolve({ lost: reason })
        waiting.clear()
        for (const sink of sinks.values()) sink.end(reason)
        sinks.clear()
      })
      live = connection
      return connection
    }),
  )

  const request = (call: HostRequest["call"]) =>
    Effect.gen(function* () {
      const connection = yield* connected
      next += 1
      const id = `c-${String(next)}`
      const answered = yield* Effect.callback<Answered>((resume) => {
        waiting.set(id, (message) => resume(Effect.succeed(message)))
        const sent: HostRequest = { id, call }
        connection.channel.send(JSON.stringify(sent))
      })
      if (answered.lost !== undefined)
        return yield* new LinkError({
          message: `${target.name}: ${answered.lost}`,
        })
      if (answered.error !== undefined)
        return yield* new ToolRefusal({ message: answered.error.message })
      return answered.result ?? null
    })

  return {
    name: target.name,
    local: target.local,
    reach: target.reach,
    open: (params) =>
      request({ method: "open", params }).pipe(
        Effect.flatMap((value) => decodedAs(OpenAnswerSchema, value)),
      ),
    text: (call) =>
      request(call).pipe(
        Effect.flatMap((value) => decodedAs(TextAnswerSchema, value)),
        Effect.map((answer) => answer.text),
      ),
    entries: () =>
      request({ method: "entries", params: {} }).pipe(
        Effect.flatMap((value) => decodedAs(EntriesAnswerSchema, value)),
        Effect.map((answer) => answer.terminals),
      ),
    attach: (params, sink) =>
      Effect.gen(function* () {
        const connection = yield* connected
        next += 1
        const stream = `s-${String(next)}`
        sinks.set(stream, sink)
        yield* request({
          method: "attach",
          params: { ...params, stream },
        }).pipe(Effect.tapError(() => Effect.sync(() => sinks.delete(stream))))
        const sendFrame = (frame: ClientFrame) =>
          connection.channel.send(JSON.stringify(frame))
        const attachment: Attachment = {
          write: (bytes) =>
            sendFrame({ stream, data: Buffer.from(bytes).toString("base64") }),
          resize: (cols, rows) => sendFrame({ stream, cols, rows }),
          detach: () => {
            sinks.delete(stream)
            sendFrame({ stream, end: true })
          },
        }
        return attachment
      }),
    close: () => {
      shut = true
      live?.channel.close()
    },
  }
}

function webSocketChannel(socket: WebSocket): LineChannel {
  const lineHandlers: Array<(line: string) => void> = []
  const closeHandlers: Array<(reason: string) => void> = []
  socket.binaryType = "arraybuffer"
  socket.addEventListener("message", (event) => {
    const text =
      event.data instanceof ArrayBuffer
        ? Buffer.from(event.data).toString("utf8")
        : String(event.data)
    for (const handler of lineHandlers) handler(text)
  })
  socket.addEventListener("close", (event) => {
    for (const handler of closeHandlers)
      handler(event.reason || "The terminals host closed the connection.")
  })
  return {
    send: (line) => socket.send(line),
    onLine: (handler) => lineHandlers.push(handler),
    onClose: (handler) => closeHandlers.push(handler),
    close: () => socket.close(),
  }
}

export function streamChannel(input: {
  readonly lines: ReadableStream<Uint8Array>
  readonly write: (line: string) => void
  readonly end: () => void
}): LineChannel {
  const lineHandlers: Array<(line: string) => void> = []
  const closeHandlers: Array<(reason: string) => void> = []
  const decoder = new TextDecoder()
  void (async () => {
    let buffered = ""
    for await (const chunk of input.lines) {
      buffered += decoder.decode(chunk, { stream: true })
      let at = buffered.indexOf("\n")
      while (at >= 0) {
        const line = buffered.slice(0, at)
        buffered = buffered.slice(at + 1)
        if (line.trim() !== "")
          for (const handler of lineHandlers) handler(line)
        at = buffered.indexOf("\n")
      }
    }
    for (const handler of closeHandlers)
      handler("The connection to the terminals host ended.")
  })()
  return {
    send: (line) => input.write(`${line}\n`),
    onLine: (handler) => lineHandlers.push(handler),
    onClose: (handler) => closeHandlers.push(handler),
    close: input.end,
  }
}

export const commandChannel = (command: string) =>
  Effect.try({
    try: () => {
      const child = Bun.spawn({
        cmd: ["/bin/sh", "-c", command],
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
      })
      return streamChannel({
        lines: child.stdout,
        write: (line) => {
          void child.stdin.write(line)
          void child.stdin.flush()
        },
        end: () => {
          void child.stdin.end()
        },
      })
    },
    catch: (cause) =>
      new LinkError({
        message: `${command} could not be started: ${String(cause)}`,
      }),
  })

const openSocket = (socket: string) =>
  Effect.callback<WebSocket, LinkError>((resume) => {
    const opened = new WebSocket(`ws+unix://${socket}:/v1/stream`)
    const failed = () =>
      resume(
        Effect.fail(
          new LinkError({ message: `No terminals host answers at ${socket}.` }),
        ),
      )
    opened.addEventListener("open", () => {
      opened.removeEventListener("error", failed)
      resume(Effect.succeed(opened))
    })
    opened.addEventListener("error", failed)
  })

const socketIsOurs = (socket: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const info = yield* fileSystem
      .stat(socket)
      .pipe(Effect.orElseSucceed(() => null))
    if (info === null) return false
    const owner = Option.getOrElse(info.uid, () => -1)
    if (owner !== ownUid())
      return yield* new LinkError({
        message: `${socket} belongs to another user (uid ${String(owner)}), so terminals does not use it.`,
      })
    return true
  })

export const localChannel = (input: {
  readonly places: Places
  readonly start: ReadonlyArray<string>
  readonly environment: Readonly<Record<string, string | undefined>>
}) =>
  Effect.gen(function* () {
    const places = input.places
    yield* preparedFolder(places.folder).pipe(
      Effect.mapError((error) => new LinkError({ message: error.message })),
    )
    const first = (yield* socketIsOurs(places.socket))
      ? yield* openSocket(places.socket).pipe(Effect.option)
      : Option.none<WebSocket>()
    if (Option.isSome(first)) return webSocketChannel(first.value)
    const environment: Record<string, string> = {}
    for (const [name, value] of Object.entries(input.environment))
      if (value !== undefined) environment[name] = value
    const startHost = Effect.try({
      try: () => {
        const child = Bun.spawn({
          cmd: [...input.start],
          cwd: environment.HOME ?? places.folder,
          env: environment,
          detached: true,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        })
        child.unref()
        return child
      },
      catch: (cause) =>
        new LinkError({
          message: `The terminals host could not be started: ${String(cause)}`,
        }),
    })
    let host = yield* startHost
    const started = Date.now()
    while (Date.now() - started < 10_000) {
      yield* Effect.sleep(100)
      if (yield* socketIsOurs(places.socket)) {
        const opened = yield* openSocket(places.socket).pipe(Effect.option)
        if (Option.isSome(opened)) return webSocketChannel(opened.value)
      }
      if (host.exitCode !== null) host = yield* startHost
    }
    return yield* new LinkError({
      message: `The terminals host did not start within 10 s; see ${places.log}.`,
    })
  })

export const pipeToLocal = (channel: LineChannel) =>
  Effect.gen(function* () {
    const ended = yield* Deferred.make<void>()
    channel.onLine((line) => {
      process.stdout.write(`${line}\n`)
    })
    channel.onClose(() => {
      Effect.runFork(Deferred.succeed(ended, undefined))
    })
    void (async () => {
      const decoder = new TextDecoder()
      let buffered = ""
      for await (const chunk of Bun.stdin.stream()) {
        buffered += decoder.decode(chunk, { stream: true })
        let at = buffered.indexOf("\n")
        while (at >= 0) {
          const line = buffered.slice(0, at)
          buffered = buffered.slice(at + 1)
          if (line.trim() !== "") channel.send(line)
          at = buffered.indexOf("\n")
        }
      }
      channel.close()
      Effect.runFork(Deferred.succeed(ended, undefined))
    })()
    yield* Deferred.await(ended)
  })
