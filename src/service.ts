import {
  type FrameIn,
  makeTerminals,
  STANDALONE_WORDING,
  type WaitRequest,
} from "#terminals/host"
import { ToolRefusal } from "#terminals/protocol"
import { planSend } from "#terminals/send"
import { bunSpawner, type Spawner } from "#terminals/spawn"
import type { Terminal } from "#terminals/terminal"
import { Effect, FileSystem, Path } from "effect"

export type ShellKind = "login" | "prompt"

export type SendRequest = {
  readonly terminal: { readonly id: string; readonly label: string }
  readonly inFront: string
  readonly keys: string
  readonly line: string | null
  readonly screen: ReadonlyArray<string>
}

export type PolicyAnswer =
  | { readonly kind: "run" }
  | { readonly kind: "refuse"; readonly reason: string }
  | { readonly kind: "ask"; readonly question: string }

export type Policy = {
  readonly beforeSend: (request: SendRequest) => Effect.Effect<PolicyAnswer>
}

export type ServiceOptions = {
  readonly folder: string
  readonly engine: WebAssembly.Module
  readonly foreground: ReadonlyArray<string>
  readonly shell?: ShellKind | undefined
  readonly policy?: Policy | undefined
  readonly spawn?: Spawner | undefined
  readonly environment?:
    | Readonly<Record<string, string | undefined>>
    | undefined
  readonly changed?: (() => void) | undefined
}

export type OpenArguments = {
  readonly command?: string | undefined
  readonly folder?: string | undefined
  readonly label?: string | undefined
  readonly shell?: ShellKind | undefined
  readonly environment?:
    | Readonly<Record<string, string | undefined>>
    | undefined
}

export type SendArguments = {
  readonly text?: string | undefined
  readonly keys?: ReadonlyArray<string> | undefined
}

export type TerminalEntry = {
  readonly id: string
  readonly label: string
  readonly folder: string
  readonly alive: boolean
  readonly running: boolean
  readonly described: string
}

export type AttachSink = {
  readonly cols: number
  readonly rows: number
  readonly takeover: boolean
  readonly send: (bytes: Uint8Array) => Effect.Effect<void>
  readonly end: (message: string) => void
}

const refuse = (message: string) => Effect.fail(new ToolRefusal({ message }))

const RUNS = { kind: "run" } as const

export const startTerminals = (options: ServiceOptions) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const changed = options.changed
    const core = yield* makeTerminals({
      folder: options.folder,
      spawn: options.spawn ?? bunSpawner,
      wording: STANDALONE_WORDING,
      report: changed === undefined ? Effect.void : Effect.sync(changed),
      detached: Effect.void,
      reserved: ["TERMINALS_"],
      idVariable: "TERMINALS_TERMINAL",
      foreground: options.foreground,
    })
    let attachments = 0

    const listed = () =>
      core
        .all()
        .filter((terminal) => terminal.alive || terminal.runsSomething())

    const resolve = (ref: string) =>
      Effect.suspend(() => {
        const exact = core.lookup(ref)
        if (exact !== undefined) return Effect.succeed(exact)
        const named = listed().filter((terminal) => terminal.label === ref)
        const [only] = named
        if (named.length === 1 && only !== undefined)
          return Effect.succeed(only)
        if (named.length > 1)
          return refuse(
            `${ref} names ${String(named.length)} terminals (${named.map((terminal) => terminal.id).join(", ")}); name one by its id.`,
          )
        return refuse(
          `There is no terminal ${ref} here; terminal_list lists the open terminals.`,
        )
      })

    const open = (args: OpenArguments) =>
      Effect.gen(function* () {
        const label = args.label?.trim()
        const taken =
          label === undefined || label === ""
            ? undefined
            : listed().find((terminal) => terminal.label === label)
        if (taken !== undefined)
          return yield* refuse(
            `A terminal labelled ${label ?? ""} is already open (${taken.id}); read it, or close it first.`,
          )
        const base = process.cwd()
        const folder =
          args.folder === undefined || args.folder.trim() === ""
            ? base
            : path.resolve(base, args.folder)
        const exists = yield* fileSystem
          .exists(folder)
          .pipe(Effect.orElseSucceed(() => false))
        if (!exists) return yield* refuse(`${folder} is not a folder here.`)
        const command =
          args.command === undefined || args.command.trim() === ""
            ? null
            : args.command
        const terminal = yield* core.open({
          command,
          folder,
          label,
          base: folder,
          environment: args.environment ?? options.environment ?? process.env,
          owner: null,
          login: (args.shell ?? options.shell ?? "login") === "login",
          tag: null,
          note: null,
          module: options.engine,
        })
        return terminal
      })

    const openAndView = (args: OpenArguments) =>
      Effect.flatMap(open(args), (terminal) => core.view(terminal))

    const read = (ref: string, lines?: number) =>
      Effect.flatMap(resolve(ref), (terminal) => core.read(terminal, lines))

    const sendTo = (terminal: Terminal, args: SendArguments, person: boolean) =>
      Effect.gen(function* () {
        const facts = yield* core.factsOf(terminal)
        const text = args.text
        const keys = args.keys ?? []
        const plan = yield* planSend({
          facts,
          text,
          keys,
          person,
          attach: STANDALONE_WORDING.attach,
        })
        if (plan.kind !== "send") return yield* refuse(plan.message)
        const answer =
          options.policy === undefined
            ? RUNS
            : yield* options.policy.beforeSend({
                terminal: { id: terminal.id, label: terminal.label },
                inFront: plan.program,
                keys: plan.verdict.keys,
                line: plan.line,
                screen: facts.screen,
              })
        if (answer.kind === "refuse")
          return yield* refuse(
            `${answer.reason} Nothing was typed into ${terminal.id}.`,
          )
        if (answer.kind === "ask")
          return yield* refuse(
            `Typing this into ${terminal.id} needs the person's approval: ${answer.question} Ask them, then send again. Nothing was typed.`,
          )
        return yield* core.sendJudged(terminal, plan.verdict, person)
      })

    const send = (ref: string, args: SendArguments, person = false) =>
      Effect.flatMap(resolve(ref), (terminal) =>
        sendTo(terminal, args, person).pipe(
          core.sendTurnOf(terminal).withPermits(1),
        ),
      )

    const wait = (ref: string, request: WaitRequest) =>
      Effect.gen(function* () {
        if (
          request.for === "text" &&
          (request.text === undefined || request.text === "")
        )
          return yield* refuse("terminal_wait for text needs the text.")
        const terminal = yield* resolve(ref)
        return yield* core.wait(terminal, request)
      })

    const close = (ref: string) =>
      Effect.gen(function* () {
        const terminal = yield* resolve(ref)
        yield* core.close(terminal)
        return `Closed ${terminal.id} (${terminal.label}) and ended everything it ran.`
      })

    const list = () =>
      Effect.gen(function* () {
        const open = listed()
        if (open.length === 0) return "No terminals are open."
        return yield* core.list(open)
      })

    const entries = () =>
      Effect.gen(function* () {
        const found: Array<TerminalEntry> = []
        for (const terminal of listed()) {
          yield* core.refresh(terminal)
          found.push({
            id: terminal.id,
            label: terminal.label,
            folder: terminal.supervised?.state.folder ?? terminal.folder,
            alive: terminal.alive,
            running: terminal.runsSomething(),
            described: core.describe(terminal),
          })
        }
        return found
      })

    const attach = (ref: string, sink: AttachSink) =>
      Effect.gen(function* () {
        const terminal = yield* resolve(ref)
        if (!terminal.alive) return yield* refuse(`${core.describe(terminal)}.`)
        attachments += 1
        const key = `a-${String(attachments)}`
        yield* core.attach(terminal, "standalone", key, {
          cols: sink.cols,
          rows: sink.rows,
          takeover: sink.takeover,
          send: sink.send,
          end: sink.end,
        })
        return key
      })

    const frame = (key: string, input: FrameIn) => core.frame(key, input)

    const detach = (key: string) => core.detach(key)

    return {
      open,
      openAndView,
      read,
      send,
      wait,
      close,
      list,
      entries,
      attach,
      frame,
      detach,
      count: () => core.count(),
      attachedCount: () => core.attachedCount(),
    }
  })

export type TerminalService = Effect.Success<ReturnType<typeof startTerminals>>
