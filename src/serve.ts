import { alive } from "#terminals/hosts"
import { peerUid } from "#terminals/peer"
import {
  ownUid,
  PlaceError,
  type Places,
  preparedFolder,
} from "#terminals/places"
import type { ToolRefusal } from "#terminals/protocol"
import {
  startTerminals,
  type Policy,
  type ShellKind,
  type TerminalService,
} from "#terminals/service"
import {
  type AttachParams,
  answerCall,
  decodeAttachParams,
  decodeClientFrame,
  decodeHostCall,
  decodeRequest,
  decodeResize,
  type HostCall,
  refusedAnswer,
} from "#terminals/wire"
import type { ServerWebSocket, Socket } from "bun"
import {
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Option,
  Path,
  Predicate,
  type Scope,
} from "effect"

export type HostOptions = {
  readonly places: Places
  readonly engine: WebAssembly.Module
  readonly foreground: ReadonlyArray<string>
  readonly shell?: ShellKind | undefined
  readonly policy?: Policy | undefined
  readonly idleMs: number
}

type Socketed = {
  readonly kind: "attach" | "stream"
  readonly params: AttachParams | null
  readonly keys: Map<string, string>
}

type Relay = {
  pending: Array<Uint8Array>
  target: Socket<Relay> | null
  peer: Socket<Relay> | null
  closed: boolean
}

const flush = (relay: Relay) => {
  const target = relay.target
  if (target === null) return
  while (relay.pending.length > 0) {
    const chunk = relay.pending[0]
    if (chunk === undefined) return
    const written = target.write(chunk)
    if (written < chunk.length) {
      relay.pending[0] = chunk.subarray(Math.max(written, 0))
      return
    }
    relay.pending.shift()
  }
}

const forward = (relay: Relay, data: Uint8Array) => {
  relay.pending.push(new Uint8Array(data))
  flush(relay)
}

const lockOwner = (lock: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const text = yield* fileSystem
      .readFileString(path.join(lock, "pid"))
      .pipe(Effect.orElseSucceed(() => ""))
    const pid = Number(text.trim())
    return Number.isInteger(pid) && pid > 0 && alive(pid) ? pid : null
  })

const MINIMUM_IDLE_MS = 2000

const moved = (from: string, to: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    return yield* fileSystem.rename(from, to).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    )
  })

const takeLock = (lock: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const staged = `${lock}.${String(process.pid)}`
    const stale = `${lock}.stale.${String(process.pid)}`
    yield* fileSystem.remove(staged, { recursive: true }).pipe(Effect.ignore)
    yield* fileSystem.makeDirectory(staged, { mode: 0o700 })
    yield* fileSystem.writeFileString(
      path.join(staged, "pid"),
      String(process.pid),
    )
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (yield* moved(staged, lock)) return true
      if ((yield* lockOwner(lock)) !== null) break
      if (!(yield* moved(lock, stale))) continue
      if ((yield* lockOwner(stale)) !== null) {
        yield* moved(stale, lock)
        break
      }
      yield* fileSystem.remove(stale, { recursive: true }).pipe(Effect.ignore)
    }
    yield* fileSystem.remove(staged, { recursive: true }).pipe(Effect.ignore)
    return false
  })

export const serveHost = (options: HostOptions) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const places = options.places
    yield* preparedFolder(places.folder)
    if (!(yield* takeLock(places.lock))) return "already" as const
    yield* Effect.addFinalizer(() =>
      fileSystem.remove(places.lock, { recursive: true }).pipe(Effect.ignore),
    )
    const context = yield* Effect.context<
      FileSystem.FileSystem | Path.Path | Scope.Scope
    >()
    const run = Effect.runForkWith(context)
    const service: TerminalService = yield* startTerminals({
      folder: places.folder,
      engine: options.engine,
      foreground: options.foreground,
      shell: options.shell,
      policy: options.policy,
    })
    const done = yield* Deferred.make<void>()
    let connections = 0
    let streams = 0

    const answer = (call: HostCall) =>
      answerCall(service, call).pipe(
        Effect.map((result) => ({ result })),
        Effect.catch((refusal: ToolRefusal) =>
          Effect.succeed(refusedAnswer(refusal)),
        ),
      )

    const attachOver = (
      socket: ServerWebSocket<Socketed>,
      params: AttachParams,
      stream: string | null,
    ) =>
      service
        .attach(params.terminal, {
          cols: params.cols,
          rows: params.rows,
          takeover: params.takeover,
          send: (bytes) =>
            Effect.sync(() => {
              if (stream === null) socket.sendBinary(bytes)
              else
                socket.sendText(
                  JSON.stringify({
                    stream,
                    data: Buffer.from(bytes).toString("base64"),
                  }),
                )
            }),
          end: (message) => {
            if (stream === null) socket.close(1000, message.slice(0, 120))
            else socket.sendText(JSON.stringify({ stream, end: true, message }))
          },
        })
        .pipe(
          Effect.tap((key) =>
            Effect.sync(() => socket.data.keys.set(stream ?? "", key)),
          ),
        )

    for (const stale of [places.socket, places.inner])
      yield* fileSystem.remove(stale, { force: true }).pipe(Effect.ignore)

    const inner = Bun.serve<Socketed>({
      unix: places.inner,
      fetch: async (request, server) => {
        const url = new URL(request.url)
        if (url.pathname === "/v1/call" && request.method === "POST") {
          const call = decodeHostCall(await request.text())
          if (Option.isNone(call))
            return Response.json(
              { error: { message: "A call is {method, params}." } },
              { status: 400 },
            )
          const answered = await Effect.runPromiseWith(context)(
            answer(call.value),
          )
          return Response.json(answered, {
            status: "error" in answered ? 422 : 200,
          })
        }
        if (url.pathname === "/v1/attach") {
          const params = decodeAttachParams({
            terminal: url.searchParams.get("terminal") ?? "",
            cols: Number(url.searchParams.get("cols") ?? "120"),
            rows: Number(url.searchParams.get("rows") ?? "32"),
            takeover: url.searchParams.get("takeover") === "1",
          })
          if (params._tag === "None")
            return new Response("An attach names its terminal.", {
              status: 400,
            })
          return server.upgrade(request, {
            data: { kind: "attach", params: params.value, keys: new Map() },
          })
            ? undefined
            : new Response("Not a WebSocket upgrade.", { status: 400 })
        }
        if (url.pathname === "/v1/stream")
          return server.upgrade(request, {
            data: { kind: "stream", params: null, keys: new Map() },
          })
            ? undefined
            : new Response("Not a WebSocket upgrade.", { status: 400 })
        return new Response("Not found.", { status: 404 })
      },
      websocket: {
        open: (socket) => {
          streams += 1
          const params = socket.data.params
          if (socket.data.kind !== "attach" || params === null) return
          run(
            attachOver(socket, params, null).pipe(
              Effect.catch((refusal: ToolRefusal) =>
                Effect.sync(() =>
                  socket.close(1008, refusal.message.slice(0, 120)),
                ),
              ),
            ),
          )
        },
        message: (socket, message) => {
          const text = Predicate.isString(message)
            ? message
            : Buffer.from(message).toString("utf8")
          if (socket.data.kind === "attach") {
            const key = socket.data.keys.get("")
            if (key === undefined) return
            if (!Predicate.isString(message)) {
              run(service.frame(key, { data: new Uint8Array(message) }))
              return
            }
            const resize = decodeResize(text)
            if (Option.isSome(resize)) run(service.frame(key, resize.value))
            return
          }
          const request = decodeRequest(text)
          if (Option.isSome(request)) {
            const { id, call } = request.value
            const reply = (answered: { readonly id: string }) =>
              Effect.sync(() => socket.sendText(JSON.stringify(answered)))
            if (call.method === "attach") {
              const stream = call.params.stream
              run(
                attachOver(socket, call.params, stream).pipe(
                  Effect.map(() => ({ id, result: { stream } })),
                  Effect.catch((refusal: ToolRefusal) =>
                    Effect.succeed({ id, ...refusedAnswer(refusal) }),
                  ),
                  Effect.flatMap(reply),
                ),
              )
              return
            }
            run(
              answer(call).pipe(
                Effect.flatMap((answered) => reply({ id, ...answered })),
              ),
            )
            return
          }
          const frame = decodeClientFrame(text)
          if (Option.isNone(frame)) return
          const key = socket.data.keys.get(frame.value.stream)
          if (key === undefined) return
          if (frame.value.end === true) {
            socket.data.keys.delete(frame.value.stream)
            run(service.detach(key))
            return
          }
          run(
            service.frame(key, {
              cols: frame.value.cols,
              rows: frame.value.rows,
              data:
                frame.value.data === undefined
                  ? undefined
                  : Buffer.from(frame.value.data, "base64"),
            }),
          )
        },
        close: (socket) => {
          streams -= 1
          for (const key of socket.data.keys.values()) run(service.detach(key))
          socket.data.keys.clear()
        },
      },
    })
    yield* Effect.addFinalizer(() => Effect.promise(() => inner.stop(true)))
    yield* fileSystem.chmod(places.inner, 0o600).pipe(Effect.ignore)

    const outer = Bun.listen<Relay>({
      unix: places.socket,
      socket: {
        open: (socket) => {
          const relay: Relay = {
            pending: [],
            target: null,
            peer: socket,
            closed: false,
          }
          socket.data = relay
          connections += 1
          run(
            Effect.gen(function* () {
              const uid = yield* peerUid(socket.fd)
              if (uid !== ownUid()) {
                socket.terminate()
                return
              }
              const target = yield* Effect.tryPromise(() =>
                Bun.connect<Relay>({
                  unix: places.inner,
                  socket: {
                    open: (innerSocket) => {
                      innerSocket.data = {
                        pending: [],
                        target: socket,
                        peer: innerSocket,
                        closed: false,
                      }
                    },
                    data: (innerSocket, data) =>
                      forward(innerSocket.data, data),
                    drain: (innerSocket) => {
                      flush(relay)
                      flush(innerSocket.data)
                    },
                    close: () => {
                      if (!relay.closed) socket.end()
                    },
                    error: () => {
                      socket.end()
                    },
                  },
                }),
              ).pipe(Effect.orElseSucceed(() => null))
              if (target === null || relay.closed) {
                target?.end()
                socket.end()
                return
              }
              relay.target = target
              flush(relay)
            }),
          )
        },
        data: (socket, data) => forward(socket.data, data),
        drain: (socket) => {
          const target = socket.data.target
          if (target !== null) flush(target.data)
          flush(socket.data)
        },
        close: (socket) => {
          connections -= 1
          socket.data.closed = true
          socket.data.target?.end()
        },
        error: (socket) => {
          socket.end()
        },
      },
    })
    yield* Effect.addFinalizer(() => Effect.sync(() => outer.stop(true)))
    yield* fileSystem.chmod(places.socket, 0o600).pipe(Effect.ignore)
    yield* fileSystem.writeFileString(
      places.log,
      `${new Date().toISOString()} terminals host ${String(process.pid)} serves ${places.socket}\n`,
      { flag: "a" },
    )

    const idleMs = Math.max(options.idleMs, MINIMUM_IDLE_MS)
    let idleSince: number | null = null
    yield* Effect.gen(function* () {
      const quiet =
        service.count() === 0 &&
        service.attachedCount() === 0 &&
        connections === 0 &&
        streams === 0
      const now = Date.now()
      if (!quiet) idleSince = null
      else idleSince ??= now
      if (idleSince !== null && now - idleSince >= idleMs)
        yield* Deferred.succeed(done, undefined)
    }).pipe(
      Effect.andThen(Effect.sleep(500)),
      Effect.forever,
      Effect.forkScoped,
    )
    yield* Effect.addFinalizer((exit) =>
      fileSystem
        .writeFileString(
          places.log,
          `${new Date().toISOString()} terminals host ${String(process.pid)} ends: ${Exit.isSuccess(exit) ? "nothing is open and no client is connected" : "it was stopped"}\n`,
          { flag: "a" },
        )
        .pipe(Effect.ignore),
    )
    yield* Effect.addFinalizer(() =>
      Effect.forEach(
        [places.socket, places.inner],
        (end) => fileSystem.remove(end, { force: true }).pipe(Effect.ignore),
        { discard: true },
      ),
    )
    yield* Deferred.await(done)
    return "served" as const
  }).pipe(
    Effect.catchTag("PlaceError", (error: PlaceError) => Effect.fail(error)),
  )
