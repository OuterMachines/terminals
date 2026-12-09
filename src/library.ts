import { BunServices } from "@effect/platform-bun"
import { loadEngine } from "#terminals/engine"
import { ENGINE_FILE } from "#terminals/engine-file"
import type { WaitRequest } from "#terminals/host"
import {
  type AttachSink,
  startTerminals,
  type OpenArguments,
  type Policy,
  type PolicyAnswer,
  type SendArguments,
  type SendRequest,
  type ShellKind,
  type TerminalEntry,
} from "#terminals/service"
import { Effect, Exit, Scope } from "effect"

export {
  startTerminals,
  type AttachSink,
  type OpenArguments,
  type Policy,
  type PolicyAnswer,
  type SendArguments,
  type SendRequest,
  type ShellKind,
  type TerminalEntry,
}

export type PromisePolicy = {
  readonly beforeSend: (
    request: SendRequest,
  ) => PolicyAnswer | Promise<PolicyAnswer>
}

export type TerminalsOptions = {
  readonly folder: string
  readonly foreground: ReadonlyArray<string>
  readonly shell?: ShellKind | undefined
  readonly policy?: PromisePolicy | undefined
  readonly environment?:
    | Readonly<Record<string, string | undefined>>
    | undefined
}

export type Watcher = {
  readonly cols: number
  readonly rows: number
  readonly takeover?: boolean
  readonly data: (bytes: Uint8Array) => void
  readonly end: (message: string) => void
}

export type Watching = {
  readonly type: (bytes: Uint8Array) => Promise<void>
  readonly resize: (cols: number, rows: number) => Promise<void>
  readonly detach: () => Promise<void>
}

const effectPolicy = (policy: PromisePolicy): Policy => ({
  beforeSend: (request) =>
    Effect.promise(async () => policy.beforeSend(request)),
})

export async function createTerminals(options: TerminalsOptions) {
  const scope = Scope.makeUnsafe()
  const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>) =>
    Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)))
  const service = await run(
    Effect.gen(function* () {
      const engine = yield* loadEngine(ENGINE_FILE)
      return yield* startTerminals({
        folder: options.folder,
        engine,
        foreground: options.foreground,
        shell: options.shell,
        policy:
          options.policy === undefined
            ? undefined
            : effectPolicy(options.policy),
        environment: options.environment,
      })
    }).pipe(Scope.provide(scope)),
  )
  return {
    open: (args: OpenArguments = {}) => run(service.openAndView(args)),
    read: (terminal: string, lines?: number) =>
      run(service.read(terminal, lines)),
    send: (terminal: string, args: SendArguments) =>
      run(service.send(terminal, args)),
    wait: (terminal: string, request: WaitRequest) =>
      run(service.wait(terminal, request)),
    close: (terminal: string) => run(service.close(terminal)),
    list: () => run(service.entries()),
    attach: async (terminal: string, watcher: Watcher): Promise<Watching> => {
      const key = await run(
        service.attach(terminal, {
          cols: watcher.cols,
          rows: watcher.rows,
          takeover: watcher.takeover ?? false,
          send: (bytes) => Effect.sync(() => watcher.data(bytes)),
          end: watcher.end,
        }),
      )
      return {
        type: (bytes) => run(service.frame(key, { data: bytes })),
        resize: (cols, rows) => run(service.frame(key, { cols, rows })),
        detach: () => run(service.detach(key)),
      }
    },
    shutdown: () => run(Scope.close(scope, Exit.void)),
  }
}

export type Terminals = Awaited<ReturnType<typeof createTerminals>>
