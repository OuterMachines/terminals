import { HostError } from "#terminals/protocol"
import type { Spawner } from "#terminals/spawn"
import { Deferred, Effect, FileSystem, Queue, Stdio, Stream } from "effect"

const MKFIFO = ["/usr/bin/mkfifo", "/bin/mkfifo"]
const DRAIN_MS = 2000

export function makeFifo(path: string, spawn: Spawner) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    if (yield* fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false)))
      return yield* Effect.void
    const tools = yield* Effect.filter(MKFIFO, (tool) =>
      fileSystem.exists(tool).pipe(Effect.orElseSucceed(() => false)),
    )
    const tool = tools[0]
    if (tool === undefined)
      return yield* new HostError({
        message:
          "This place has no mkfifo, so the terminals' host has no pipe.",
      })
    const made = yield* Effect.tryPromise({
      try: () =>
        spawn({
          purpose: "the terminals' host pipe",
          cmd: [tool, "-m", "600", path],
          env: { PATH: "/usr/bin:/bin" },
        }).exited,
      catch: () =>
        new HostError({ message: `The pipe ${path} could not be made.` }),
    })
    if (made !== 0)
      return yield* new HostError({
        message: `The pipe ${path} could not be made.`,
      })
    return yield* Effect.void
  })
}

export function openPipe(path: string) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    return yield* fileSystem
      .open(path, { flag: "a+" })
      .pipe(
        Effect.mapError(
          () =>
            new HostError({ message: `The pipe ${path} could not be opened.` }),
        ),
      )
  })
}

export type PipeWriter = {
  readonly write: (text: string | Uint8Array) => Effect.Effect<void>
  readonly failed: Effect.Effect<never, HostError>
}

export type Sealed = {
  readonly bytes: Uint8Array
  readonly commit: Effect.Effect<void>
}

const LINES_QUEUED = 64

const encoder = new TextEncoder()

function queuedWriter(input: {
  readonly name: string
  readonly put: (bytes: Uint8Array) => Effect.Effect<void, HostError>
  readonly seal?: (bytes: Uint8Array) => Effect.Effect<Sealed, HostError>
}) {
  return Effect.gen(function* () {
    const queue = yield* Queue.bounded<Uint8Array>(LINES_QUEUED)
    const failure = yield* Deferred.make<never, HostError>()
    const sealed = (bytes: Uint8Array) =>
      input.seal === undefined
        ? Effect.succeed({ bytes, commit: Effect.void })
        : input.seal(bytes)
    yield* Queue.take(queue).pipe(
      Effect.flatMap(sealed),
      Effect.flatMap((line) =>
        input.put(line.bytes).pipe(Effect.andThen(line.commit)),
      ),
      Effect.forever,
      Effect.catch((error: HostError) =>
        Effect.logWarning(
          `The terminals host stopped writing to ${input.name}: ${error.message}`,
        ).pipe(
          Effect.andThen(Deferred.fail(failure, error)),
          Effect.andThen(Queue.shutdown(queue)),
        ),
      ),
      Effect.forkScoped,
    )
    const writer: PipeWriter = {
      write: (text) =>
        Queue.offer(
          queue,
          typeof text === "string" ? encoder.encode(text) : text,
        ).pipe(Effect.asVoid),
      failed: Deferred.await(failure),
    }
    return writer
  })
}

function sinkPut(sink: Bun.FileSink, name: string) {
  return (bytes: Uint8Array) =>
    Effect.tryPromise({
      try: async () => {
        await sink.write(bytes)
        await sink.flush()
      },
      catch: () => new HostError({ message: `${name} could not be written.` }),
    })
}

export function pipeWriter(
  pipe: string,
  seal?: (bytes: Uint8Array) => Effect.Effect<Sealed, HostError>,
) {
  return Effect.gen(function* () {
    yield* openPipe(pipe)
    const sink = Bun.file(pipe).writer()
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => Promise.resolve(sink.end())).pipe(Effect.ignore),
    )
    return yield* queuedWriter({
      name: `the pipe ${pipe}`,
      put: sinkPut(sink, `The pipe ${pipe}`),
      ...(seal === undefined ? {} : { seal }),
    })
  })
}

function textLines(stream: Stream.Stream<Uint8Array, HostError>) {
  return stream.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.filter((line) => line.trim().length > 0),
  )
}

export function pipeLines(path: string) {
  return textLines(
    Stream.fromReadableStream({
      evaluate: () => Bun.file(path).stream(),
      onError: () =>
        new HostError({ message: `The pipe ${path} could not be read.` }),
    }),
  )
}

export function descriptorLines(descriptor: number) {
  return textLines(
    Stream.fromReadableStream({
      evaluate: () => Bun.file(descriptor).stream(),
      onError: () =>
        new HostError({
          message: `The channel ${String(descriptor)} could not be read.`,
        }),
    }),
  )
}

export function descriptorWriter(descriptor: number) {
  return Effect.gen(function* () {
    const sink = Bun.file(descriptor).writer()
    return yield* queuedWriter({
      name: `the channel ${String(descriptor)}`,
      put: sinkPut(sink, `The channel ${String(descriptor)}`),
    })
  })
}

export function drainPipe(path: string) {
  return pipeLines(path).pipe(
    Stream.runDrain,
    Effect.timeout(DRAIN_MS),
    Effect.ignore,
  )
}

export function stdoutWriter() {
  return Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio
    const chunks = yield* Queue.bounded<Uint8Array>(LINES_QUEUED)
    return yield* queuedWriter({
      name: "standard output",
      put: (bytes) =>
        Queue.offer(chunks, bytes).pipe(
          Effect.flatMap((taken) =>
            taken
              ? Effect.void
              : Effect.fail(
                  new HostError({ message: "Standard output closed." }),
                ),
          ),
        ),
    }).pipe(
      Effect.tap(() =>
        Stream.fromQueue(chunks).pipe(
          Stream.run(stdio.stdout()),
          Effect.catch(() => Queue.shutdown(chunks)),
          Effect.forkScoped,
        ),
      ),
    )
  })
}

export function descriptorChunks(descriptor: number) {
  return Stream.fromReadableStream({
    evaluate: () => Bun.file(descriptor).stream(),
    onError: () =>
      new HostError({
        message: `The channel ${String(descriptor)} could not be read.`,
      }),
  })
}
