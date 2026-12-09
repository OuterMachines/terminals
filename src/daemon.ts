import { channel, proofOf, proves, randomBytes } from "#terminals/channel"
import {
  ACCEPT_WITHIN_MS,
  exit,
  hostFolderAt,
  hostPid,
  hostRecord,
  LIVENESS_EVERY_MS,
  alive,
  sealing,
} from "#terminals/hosts"
import {
  drainPipe,
  makeFifo,
  openPipe,
  pipeLines,
  pipeWriter,
  type PipeWriter,
} from "#terminals/pipes"
import {
  decodeMessage,
  decodeRelayHello,
  HOST_PROTOCOL,
  HostError,
  hostFolderName,
  RELAY_ACCEPTED,
  RELAY_HELLO,
  RELAY_REFUSED,
} from "#terminals/protocol"
import { keepOwnDescriptorsPrivate } from "#terminals/processes"
import type { Spawner } from "#terminals/spawn"
import { Effect, FileSystem, Option, Path, Result, Scope, Stream } from "effect"

const IDLE_EXIT_MS = 60_000

export type HostProtocol = {
  readonly connect: (
    id: string,
    writer: PipeWriter,
    full: boolean,
  ) => Effect.Effect<void>
  readonly disconnect: (id: string) => Effect.Effect<void>
  readonly handle: (id: string, line: string) => Effect.Effect<void>
  readonly busy: () => boolean
  readonly finished: () => boolean
}

export type DaemonOptions<R> = {
  readonly stateFolder: string
  readonly spawn: Spawner
  readonly refused: string
  readonly host: (
    folder: string,
  ) => Effect.Effect<HostProtocol, never, R | Scope.Scope>
}

function wholeFirstLine(stream: ReadableStream<Uint8Array>) {
  return Stream.fromReadableStream({
    evaluate: () => stream,
    onError: () => new HostError({ message: "No secret came on stdin." }),
  }).pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.runCollect,
    Effect.map((lines) => lines[0] ?? ""),
  )
}

export function runDaemon<R>(options: DaemonOptions<R>) {
  const { stateFolder } = options
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* keepOwnDescriptorsPrivate().pipe(Effect.ignore)
    const folder = path.join(stateFolder, hostFolderName(HOST_PROTOCOL))
    const secretText = yield* wholeFirstLine(Bun.stdin.stream()).pipe(
      Effect.timeout(ACCEPT_WITHIN_MS),
      Effect.orElseSucceed(() => ""),
    )
    const secret = Buffer.from(secretText.trim(), "base64url")
    if (secret.length < 32) return yield* exit(1)
    yield* fileSystem.makeDirectory(folder, { recursive: true, mode: 0o700 })
    const host = yield* hostFolderAt(folder)
    const record = yield* hostRecord()
    const claimed = yield* fileSystem
      .writeFileString(host.pid, record, {
        mode: 0o600,
        flag: "wx",
      })
      .pipe(Effect.result)
    if (Result.isFailure(claimed)) {
      if ((yield* hostPid(host)) !== null) return yield* exit(0)
      yield* fileSystem.writeFileString(host.pid, record, {
        mode: 0o600,
      })
    }
    yield* makeFifo(host.door, options.spawn)
    yield* openPipe(host.door)
    const terminals = yield* options.host(folder)
    const relays = new Map<string, number>()
    const seen = new Set<string>()
    const lastSeen = { at: Date.now() }
    const refuseHello = (output: string) =>
      Effect.gen(function* () {
        const info = yield* fileSystem
          .stat(output)
          .pipe(Effect.orElseSucceed(() => null))
        if (info?.type !== "FIFO") return
        const writer = yield* pipeWriter(output)
        yield* writer.write(
          `${JSON.stringify({ jsonrpc: "2.0", method: RELAY_REFUSED, params: { message: options.refused } })}\n`,
        )
        yield* Effect.sleep(200)
      }).pipe(Effect.scoped, Effect.ignore)
    const connect = (hello: {
      readonly connection: string
      readonly pid: number
      readonly nonce: string
      readonly protocol: number
    }) =>
      Effect.gen(function* () {
        const input = path.join(folder, `${hello.connection}.in`)
        const output = path.join(folder, `${hello.connection}.out`)
        const hostNonce = Buffer.from(yield* randomBytes(16)).toString(
          "base64url",
        )
        const sealed = channel({
          secret,
          connection: hello.connection,
          relayNonce: hello.nonce,
          hostNonce,
          sends: "h",
        })
        const plain = yield* pipeWriter(output)
        yield* plain.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            method: RELAY_ACCEPTED,
            params: {
              nonce: hostNonce,
              proof: proofOf(
                secret,
                "accept",
                hello.connection,
                hello.nonce,
                hostNonce,
              ),
              protocol: HOST_PROTOCOL,
            },
          })}\n`,
        )
        const writer: PipeWriter = yield* pipeWriter(
          output,
          sealing(sealed.seal),
        )
        relays.set(hello.connection, hello.pid)
        yield* terminals.connect(
          hello.connection,
          writer,
          hello.protocol === HOST_PROTOCOL,
        )
        yield* pipeLines(input).pipe(
          Stream.mapEffect(sealed.open),
          Stream.runForEach((line) => terminals.handle(hello.connection, line)),
          Effect.raceFirst(writer.failed),
          Effect.raceFirst(plain.failed),
          Effect.ignore,
        )
        relays.delete(hello.connection)
        yield* terminals.disconnect(hello.connection)
        yield* drainPipe(output)
        for (const end of [input, output])
          yield* fileSystem.remove(end, { force: true }).pipe(Effect.ignore)
      }).pipe(Effect.scoped, Effect.ignore)
    const answerHello = (line: string) =>
      Effect.gen(function* () {
        lastSeen.at = Date.now()
        const message = Option.getOrUndefined(decodeMessage(line))
        if (message?.method !== RELAY_HELLO) return
        const hello = Option.getOrUndefined(decodeRelayHello(message.params))
        if (hello === undefined) return
        const output = path.join(folder, `${hello.connection}.out`)
        if (
          seen.has(hello.nonce) ||
          !proves(
            secret,
            hello.proof,
            "hello",
            hello.connection,
            String(hello.pid),
            hello.nonce,
          )
        ) {
          yield* refuseHello(output).pipe(Effect.forkScoped)
          return
        }
        seen.add(hello.nonce)
        yield* connect(hello).pipe(Effect.forkScoped)
      })
    yield* pipeLines(host.door).pipe(
      Stream.runForEach(answerHello),
      Effect.ignore,
      Effect.forkScoped,
    )
    yield* Effect.gen(function* () {
      yield* Effect.sleep(LIVENESS_EVERY_MS)
      for (const [connection, pid] of Array.from(relays.entries()))
        if (!alive(pid)) {
          relays.delete(connection)
          yield* terminals.disconnect(connection)
        }
      if (terminals.busy()) lastSeen.at = Date.now()
    }).pipe(
      Effect.repeat({
        until: () =>
          terminals.finished() || Date.now() - lastSeen.at >= IDLE_EXIT_MS,
      }),
    )
    for (const end of [host.pid, host.door])
      yield* fileSystem.remove(end, { force: true }).pipe(Effect.ignore)
    return yield* exit(0)
  })
}
