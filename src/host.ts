import { randomBytes } from "#terminals/channel"
import {
  descriptorChunks,
  descriptorLines,
  descriptorWriter,
  type PipeWriter,
} from "#terminals/pipes"
import {
  foregroundOf,
  groupMembers,
  identityOf,
  programOf,
  type ProgramIdentity,
  sessionMembers,
  stateOf,
} from "#terminals/processes"
import { type Facts, ToolRefusal, type Verdict } from "#terminals/protocol"
import {
  cleanShellEnvironment,
  personShell,
  shellLaunch,
  supervisorBash as findSupervisorBash,
} from "#terminals/shell"
import type { Spawner } from "#terminals/spawn"
import {
  backRequest,
  carriesExcept,
  drawRequest,
  foregroundRequest,
  type InFrontEvent,
  jobCommand,
  type JobCommand,
  jobEnvironment,
  killLine,
  LOGIN_NAMES,
  pickJob,
  restoreScript,
  runRequest,
  SUPERVISOR_SCRIPT,
  supervisorEvent,
} from "#terminals/supervisor"
import {
  type Attached,
  coalescedSender,
  type InFront,
  type Job,
  type Supervised,
  Terminal,
} from "#terminals/terminal"
import {
  Effect,
  Exit,
  FileSystem,
  Path,
  Scope,
  Semaphore,
  Stream,
} from "effect"

export function screenText(lines: ReadonlyArray<string>) {
  const kept = [...lines]
  while (kept.length > 0 && kept.at(-1) === "") kept.pop()
  return kept.join("\n")
}

export const DEFAULT_COLS = 120
export const DEFAULT_ROWS = 32
const READ_SETTLE_MS = 400
const OPEN_PROMPT_MS = 8000
const STALL_MS = 20_000
const SWEEP_EVERY_MS = 15_000
const EXITED_KEPT_MS = 10 * 60_000
const POLL_MS = 50
const CAPTURE_WAIT_MS = 1500
const ID_LETTERS = "abcdefghijkmnpqrstuvwxyz23456789"
const SENDS_KEPT = 20
const SENDS_REVIEWED = 10
const SCROLLBACK_REVIEWED = 40
const WATCH_MS = 40
const TYPED_KEPT = 4096
const GO = new TextEncoder().encode("g")
const ESCAPE = "\u001b"

function backgrounded(line: string) {
  return line.trimEnd().endsWith("&") ? "" : " &"
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" })

function graphemes(text: string) {
  return Array.from(segmenter.segment(text), (part) => part.segment)
}

function newestFirst(
  a: { readonly started: string },
  b: { readonly started: string },
) {
  const first = BigInt(a.started || "0")
  const second = BigInt(b.started || "0")
  return first === second ? 0 : first > second ? -1 : 1
}

function processKey(member: {
  readonly pid: number
  readonly started: string
}) {
  return `${String(member.pid)}:${member.started}`
}

function jobsSentence(jobs: ReadonlyArray<Job>) {
  return jobs
    .map(
      (job) =>
        `[${String(job.n)}] ${job.state} ${JSON.stringify(job.line.slice(0, 60))}`,
    )
    .join(", ")
}

function supervisedSentence(terminal: Terminal, supervised: Supervised) {
  if (supervised.pid === null) return "starting"
  const jobs =
    supervised.jobs.length === 0
      ? ""
      : `, with job${supervised.jobs.length === 1 ? "" : "s"} ${jobsSentence(supervised.jobs)}`
  if (supervised.waitingFor !== null)
    return `waiting for its job${supervised.waitingFor.length === 1 ? "" : "s"} to end (C-c stops waiting)${jobs}`
  const front = supervised.inFront
  if (front === null)
    return supervised.lastStatus === null
      ? `at its prompt${jobs}`
      : `at its prompt, the last command exited with ${String(supervised.lastStatus)}${jobs}`
  const program =
    terminal.foreground !== null && terminal.foreground.group !== terminal.pid
      ? terminal.foreground.name
      : "a program"
  return `running ${program}, started by ${JSON.stringify(front.line.slice(0, 80))}${jobs}`
}

export function stateSentence(terminal: Terminal) {
  if (!terminal.alive)
    return terminal.others > 0
      ? `its shell exited with ${String(terminal.exitCode)}, and ${String(terminal.others)} process${terminal.others === 1 ? "" : "es"} it started still run${terminal.others === 1 ? "s" : ""}${terminal.newest === null ? "" : ` (${terminal.newest})`}; terminal_close ends them`
      : `exited with ${String(terminal.exitCode)}`
  if (terminal.supervised !== null)
    return supervisedSentence(terminal, terminal.supervised)
  const others =
    terminal.others > 0
      ? `, with ${String(terminal.others)} process${terminal.others === 1 ? "" : "es"} it started still running`
      : ""
  if (terminal.atPrompt() && terminal.prompted)
    return terminal.lastStatus === null
      ? `at its prompt${others}`
      : `at its prompt, the last command exited with ${String(terminal.lastStatus)}${others}`
  if (terminal.marks === "starting" && !terminal.prompted) return "starting"
  const program =
    terminal.foreground !== null && terminal.foreground.group !== terminal.pid
      ? terminal.foreground.name
      : terminal.newest
  const started =
    terminal.running === null
      ? ""
      : `, started by ${JSON.stringify(terminal.running.slice(0, 80))}`
  return program === null
    ? `running a program${started}`
    : `running ${program}${started}`
}

export type Wording = {
  readonly attach: (id: string) => string
  readonly lostState: (line: string) => string
  readonly changed: (id: string, state: string) => string
}

export const STANDALONE_WORDING: Wording = {
  attach: (id) => `terminals attach ${id}`,
  lostState: (line) =>
    `The line ${JSON.stringify(line.slice(0, 80))} did not hand back its folder and variables (it replaced the prompt's exit trap, or exec'd another program), so the next line starts with them as they were before it.`,
  changed: (id, state) =>
    `${id} changed between this send being checked and typed (it is now ${state}), so nothing was typed; read it and send again.`,
}

export type HostOptions = {
  readonly folder: string
  readonly spawn: Spawner
  readonly wording: Wording
  readonly report: Effect.Effect<void>
  readonly detached: Effect.Effect<void>
  readonly reserved: ReadonlyArray<string>
  readonly idVariable: string
  readonly foreground: ReadonlyArray<string>
}

export type OpenRequest = {
  readonly command: string | null
  readonly folder: string
  readonly label: string | undefined
  readonly base: string
  readonly environment: Readonly<Record<string, string | undefined>>
  readonly owner: string | null
  readonly login: boolean
  readonly tag: string | null
  readonly note: string | null
  readonly module: WebAssembly.Module
}

export type WaitRequest = {
  readonly for: "text" | "prompt" | "exit" | "quiet"
  readonly text: string | undefined
  readonly seconds: number | undefined
}

export type AttachRequest = {
  readonly cols: number
  readonly rows: number
  readonly takeover: boolean
  readonly send: (bytes: Uint8Array) => Effect.Effect<void>
  readonly end: (message: string) => void
}

export type FrameIn = {
  readonly cols?: number | undefined
  readonly rows?: number | undefined
  readonly data?: Uint8Array | undefined
  readonly end?: boolean | undefined
}

export function closedSentence(terminal: Terminal) {
  return `Closed ${terminal.id} (${terminal.label}) and ended everything it ran.`
}

export const supervisorBash = findSupervisorBash

export const makeTerminals = (options: HostOptions) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const scope = yield* Effect.scope
    const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>()
    const folder = options.folder
    const wording = options.wording
    const carries = carriesExcept(options.reserved)
    const report = Effect.suspend(() => options.report)
    const reported = () => {
      Effect.runFork(report)
    }
    const terminals = new Map<string, Terminal>()
    const terminalScopes = new Map<string, Scope.Closeable>()
    const streams = new Map<string, Terminal>()
    const attachments = new Map<
      string,
      {
        readonly attachedAt: string
        typedAt: string | null
        heldAt: string | null
        heldUntil: string | null
        cols: number
        rows: number
        toldOfWriter: string | null
      }
    >()

    const refuse = (message: string) =>
      Effect.fail(new ToolRefusal({ message }))

    const describeTerminal = (terminal: Terminal) =>
      `${terminal.id} (${terminal.label}) in ${terminal.supervised?.state.folder ?? terminal.folder}: ${stateSentence(terminal)}${terminal.note === null ? "" : `; ${terminal.note}`}`

    const notesOf = (terminal: Terminal) => {
      const notes = terminal.notes.splice(0)
      return notes.length === 0 ? "" : `\n${notes.join("\n")}`
    }

    const forget = (terminal: Terminal) =>
      Effect.gen(function* () {
        terminals.delete(terminal.id)
        const owned = terminalScopes.get(terminal.id)
        terminalScopes.delete(terminal.id)
        if (owned !== undefined) yield* Scope.close(owned, Exit.void)
        terminal.release()
        yield* report
      })

    const shown = (terminal: Terminal) =>
      terminal.alive
        ? Effect.void
        : refreshActivity(terminal).pipe(
            Effect.andThen(
              terminal.runsSomething() ? Effect.void : forget(terminal),
            ),
          )

    const view = (terminal: Terminal, lines?: number) =>
      Effect.gen(function* () {
        const scrollback =
          lines === undefined || lines <= 0
            ? ""
            : `${screenText(terminal.scrollback(lines))}\n`
        const text = `${describeTerminal(terminal)}${notesOf(terminal)}\n---\n${scrollback}${screenText(terminal.lines())}`
        yield* shown(terminal)
        return text
      })

    const list = (listed: ReadonlyArray<Terminal>) =>
      Effect.gen(function* () {
        const lines = listed.map(
          (terminal) => `${describeTerminal(terminal)}${notesOf(terminal)}`,
        )
        for (const terminal of listed) yield* shown(terminal)
        return lines.join("\n")
      })

    const until = (done: () => boolean, withinMs: number) =>
      Effect.gen(function* () {
        const started = Date.now()
        while (!done() && Date.now() - started < withinMs)
          yield* Effect.sleep(POLL_MS)
      })

    const settled = (terminal: Terminal, withinMs: number) =>
      Effect.gen(function* () {
        const started = Date.now()
        while (true) {
          const now = Date.now()
          const quiet =
            now - terminal.lastOutputAt >= READ_SETTLE_MS &&
            now - started >= READ_SETTLE_MS
          if (!terminal.alive || quiet || now - started >= withinMs) return
          yield* Effect.sleep(POLL_MS)
        }
      })

    const typedInto = new WeakMap<
      Terminal,
      { readonly group: number; text: string }
    >()
    const helpersOf = new WeakMap<Terminal, ReadonlySet<string>>()
    const loginOf = new WeakMap<Terminal, Readonly<Record<string, string>>>()

    const typedFor = (terminal: Terminal, group: number) => {
      const found = typedInto.get(terminal)
      if (found !== undefined && found.group === group) return found
      const made = { group, text: "" }
      typedInto.set(terminal, made)
      return made
    }

    const remember = (terminal: Terminal, group: number, bytes: string) => {
      const typed = typedFor(terminal, group)
      typed.text = `${typed.text}${bytes}`.slice(-TYPED_KEPT)
    }

    const sendTurns = new WeakMap<Terminal, Semaphore.Semaphore>()

    const sendTurnOf = (terminal: Terminal) => {
      const found = sendTurns.get(terminal)
      if (found !== undefined) return found
      const made = Semaphore.makeUnsafe(1)
      sendTurns.set(terminal, made)
      return made
    }

    const frontFacts = (terminal: Terminal, group: number) =>
      Effect.gen(function* () {
        const members = yield* groupMembers(group).pipe(
          Effect.orElseSucceed(() => []),
        )
        const identities: Array<ProgramIdentity> = []
        for (const member of members)
          identities.push(yield* programOf(member.pid, member.name))
        return {
          group,
          members: identities,
          typed: typedFor(terminal, group).text,
          path: loginOf.get(terminal)?.PATH ?? process.env.PATH ?? "",
        }
      }).pipe(Effect.provide(services))

    const refreshActivity = (terminal: Terminal) =>
      Effect.gen(function* () {
        if (terminal.leaderStarted === null && terminal.alive)
          terminal.leaderStarted = yield* identityOf(terminal.pid).pipe(
            Effect.map((found) => found?.started ?? null),
            Effect.orElseSucceed(() => null),
          )
        const members = yield* sessionMembers(
          terminal.pid,
          terminal.leaderStarted,
        ).pipe(Effect.orElseSucceed(() => []))
        if (!terminal.alive) {
          const left = members.filter(
            (member) =>
              member.pid !== terminal.pid &&
              !(helpersOf.get(terminal)?.has(processKey(member)) ?? false),
          )
          terminal.others = left.length
          terminal.newest = left.toSorted(newestFirst)[0]?.name ?? null
          return
        }
        const everyOther = members.filter(
          (member) => member.pid !== terminal.pid,
        )
        if (
          terminal.supervised === null &&
          terminal.prompted &&
          !helpersOf.has(terminal)
        )
          helpersOf.set(
            terminal,
            new Set(everyOther.map((member) => processKey(member))),
          )
        const helpers = helpersOf.get(terminal)
        const byPid = new Map(members.map((member) => [member.pid, member]))
        const helper = (member: (typeof members)[number]) => {
          if (helpers === undefined) return false
          let at: (typeof members)[number] | undefined = member
          for (
            let step = 0;
            at !== undefined && step < members.length;
            step += 1
          ) {
            if (at.pid === terminal.pid) return false
            if (helpers.has(processKey(at))) return true
            at = byPid.get(at.parent)
          }
          return false
        }
        const others = everyOther.filter((member) => !helper(member))
        terminal.others = others.length
        terminal.newest = others.toSorted(newestFirst)[0]?.name ?? null
        const front = yield* foregroundOf(terminal.pid).pipe(
          Effect.orElseSucceed(() => null),
        )
        const newestInFront =
          front === null || front.group === terminal.pid
            ? undefined
            : members
                .filter((member) => member.group === front.group)
                .toSorted(newestFirst)[0]
        terminal.foreground =
          front === null || newestInFront === undefined
            ? front
            : {
                group: front.group,
                name: newestInFront.name,
                pid: newestInFront.pid,
              }
      }).pipe(Effect.provide(services))

    const channels = new Map<
      string,
      { readonly write: PipeWriter; readonly go: PipeWriter }
    >()

    const tell = (terminal: Terminal, bytes: Uint8Array) =>
      Effect.suspend(
        () => channels.get(terminal.id)?.write.write(bytes) ?? Effect.void,
      )

    const draw = (terminal: Terminal, text: string) =>
      tell(terminal, drawRequest(text))

    const promptText = (terminal: Terminal, supervised: Supervised) => {
      const at = supervised.state.folder
      const inside = path.relative(terminal.base, at)
      const shownAt =
        inside === ""
          ? "~"
          : inside.startsWith("..") || path.isAbsolute(inside)
            ? at
            : inside
      return `${shownAt} $ `
    }

    const editorTail = (supervised: Supervised) => {
      const after = graphemes(supervised.editor).length - supervised.cursor
      return `${supervised.editor}${after > 0 ? `${ESCAPE}[${String(after)}D` : ""}`
    }

    const drawPrompt = (terminal: Terminal) =>
      Effect.gen(function* () {
        const supervised = terminal.supervised
        if (supervised === null) return
        const done = supervised.done.splice(0)
        yield* draw(
          terminal,
          `${done.map((note) => `${note}\r\n`).join("")}${ESCAPE}]133;A;redraw=0\u0007${promptText(terminal, supervised)}${ESCAPE}]133;B\u0007${editorTail(supervised)}`,
        )
      })

    const redrawLine = (terminal: Terminal, supervised: Supervised) =>
      draw(
        terminal,
        `\r${ESCAPE}[K${promptText(terminal, supervised)}${editorTail(supervised)}`,
      )

    const nextJob = (supervised: Supervised) =>
      Math.max(0, ...supervised.jobs.map((job) => job.n)) + 1

    const keepJob = (supervised: Supervised, job: Job) => {
      supervised.jobs.push(job)
      supervised.jobs.sort((a, b) => a.n - b.n)
    }

    const sweepJobs = (terminal: Terminal) =>
      Effect.gen(function* () {
        const supervised = terminal.supervised
        if (supervised === null) return
        for (const job of supervised.jobs.slice()) {
          const members = yield* groupMembers(job.group).pipe(
            Effect.orElseSucceed(() => []),
          )
          if (members.length > 0) {
            job.state = members.every((member) => member.state === "stopped")
              ? "stopped"
              : "running"
            continue
          }
          supervised.jobs.splice(supervised.jobs.indexOf(job), 1)
          supervised.done.push(
            `[${String(job.n)}]   Done                    ${job.line}`,
          )
        }
      }).pipe(Effect.provide(services))

    const settleFront = (
      terminal: Terminal,
      supervised: Supervised,
      front: InFront,
      event: InFrontEvent,
    ) =>
      Effect.gen(function* () {
        supervised.inFront = null
        if (front.nonce !== null) {
          const frames = supervised.frames
          const arrived = Date.now()
          while (
            event.kind === "ended" &&
            !frames.arrived(front.seq) &&
            Date.now() - arrived < CAPTURE_WAIT_MS
          ) {
            yield* Effect.sleep(POLL_MS)
          }
          const captured =
            event.kind === "ended" ? (frames.take(front.seq) ?? null) : null
          frames.forget(front.seq)
          if (event.kind === "ended") {
            if (captured === null) {
              supervised.lostState = true
              terminal.notes.push(wording.lostState(front.line))
            } else {
              supervised.lostState = false
              supervised.state = {
                folder: captured.folder ?? supervised.state.folder,
                exported: captured.exported,
                plain: captured.plain,
              }
            }
          }
        }
        if (event.kind === "ended" && front.kind === "run")
          supervised.lastStatus = event.status
        if (
          event.kind === "ended" &&
          event.status !== null &&
          event.status > 128
        )
          yield* draw(terminal, "\r\n")
        const group = front.group
        const left =
          group === null
            ? []
            : yield* groupMembers(group).pipe(Effect.orElseSucceed(() => []))
        if (event.kind === "stopped" && group !== null) {
          const n = front.job ?? nextJob(supervised)
          keepJob(supervised, {
            n,
            group,
            line: front.line,
            child: front.child,
            state: "stopped",
          })
          yield* draw(
            terminal,
            `\r\n[${String(n)}]+  Stopped                 ${front.line}\r\n`,
          )
        } else if (left.length > 0 && group !== null)
          keepJob(supervised, {
            n: front.job ?? nextJob(supervised),
            group,
            line: front.line,
            child: null,
            state: "running",
          })
        yield* sweepJobs(terminal)
        yield* drawPrompt(terminal)
        yield* report
      }).pipe(Effect.provide(services))

    const watch = (terminal: Terminal, front: InFront) =>
      Effect.gen(function* () {
        while (terminal.alive && terminal.supervised?.inFront === front) {
          const child = front.child
          const group = front.group
          let how: "ended" | "stopped" | null = null
          if (child !== null) {
            const state = yield* stateOf(child).pipe(
              Effect.orElseSucceed(() => "gone" as const),
            )
            how =
              state === "gone"
                ? "ended"
                : state === "stopped"
                  ? "stopped"
                  : null
          } else if (group !== null) {
            const members = yield* groupMembers(group).pipe(
              Effect.orElseSucceed(() => []),
            )
            how =
              members.length === 0
                ? "ended"
                : members.every((member) => member.state === "stopped")
                  ? "stopped"
                  : null
          } else how = "ended"
          if (how !== null) {
            front.writable = false
            return yield* tell(
              terminal,
              backRequest(front.seq, how, how === "ended" ? child : null),
            )
          }
          yield* Effect.sleep(WATCH_MS)
        }
        return yield* Effect.void
      }).pipe(Effect.provide(services))

    const onSupervisor = (terminal: Terminal, line: string) =>
      Effect.gen(function* () {
        const supervised = terminal.supervised
        const event = supervisorEvent(line)
        if (supervised === null || event === null) return yield* Effect.void
        if (event.kind === "ready") {
          supervised.pid = event.pid
          terminal.prompted = true
          yield* drawPrompt(terminal)
          return yield* report
        }
        const front = supervised.inFront
        if (front === null || front.seq !== event.seq) return yield* Effect.void
        if (event.kind === "started") {
          if (front.kind === "run") {
            front.group = event.pid
            front.child = event.pid
            yield* channels.get(terminal.id)?.go.write(GO) ?? Effect.void
          }
          front.writable = true
          yield* watch(terminal, front).pipe(Effect.forkIn(scope))
          return yield* report
        }
        return yield* settleFront(terminal, supervised, front, event)
      })

    const supervise = (terminal: Terminal, owned: Scope.Closeable) =>
      Effect.gen(function* () {
        const supervised = terminal.supervised
        if (supervised === null) return
        const write = yield* descriptorWriter(supervised.channel).pipe(
          Scope.provide(owned),
        )
        const go = yield* descriptorWriter(supervised.go).pipe(
          Scope.provide(owned),
        )
        channels.set(terminal.id, { write, go })
        yield* descriptorLines(supervised.channel).pipe(
          Stream.runForEach((line) => onSupervisor(terminal, line)),
          Effect.ignore,
          Effect.forkIn(owned),
        )
        yield* descriptorChunks(supervised.capture).pipe(
          Stream.decodeText,
          Stream.runForEach((text) =>
            Effect.sync(() => supervised.frames.feed(text)),
          ),
          Effect.ignore,
          Effect.forkIn(owned),
        )
      })

    const fixedEnvironment = (environment: Readonly<Record<string, string>>) =>
      Object.fromEntries([
        ["BASH_SILENCE_DEPRECATION_WARNING", "1"],
        ...Object.entries(environment).filter(
          ([name]) =>
            name === "LANG" ||
            name === "LANGUAGE" ||
            name.startsWith("LC_") ||
            options.reserved.some((prefix) => name.startsWith(prefix)),
        ),
      ])

    const runLine = (terminal: Terminal, line: string, shown: string | null) =>
      Effect.gen(function* () {
        const supervised = terminal.supervised
        if (supervised === null || !terminal.atPrompt())
          return yield* refuse(
            `${terminal.id} is ${stateSentence(terminal)}, so it takes no line now; read it and send again.`,
          )
        supervised.seq += 1
        const seq = supervised.seq
        const nonce = Buffer.from(yield* randomBytes(16)).toString("hex")
        supervised.frames.expect(seq, nonce)
        const there = yield* fileSystem
          .exists(supervised.state.folder)
          .pipe(Effect.orElseSucceed(() => false))
        if (!there)
          terminal.notes.push(
            `${supervised.state.folder} is gone, so the line ran in ${terminal.folder}.`,
          )
        const front: InFront = {
          seq,
          line,
          job: null,
          kind: "run",
          group: null,
          child: null,
          writable: false,
          nonce,
        }
        supervised.inFront = front
        terminal.lastUseAt = Date.now()
        if (shown !== null)
          yield* draw(terminal, `${shown.replaceAll("\n", "\r\n")}\r\n`)
        yield* tell(
          terminal,
          runRequest({
            seq,
            folder: there ? supervised.state.folder : terminal.folder,
            environment: jobEnvironment(
              supervised.state,
              supervised.fixed,
              carries,
            ),
            line,
            restore: restoreScript(supervised.state, seq, nonce, carries),
          }),
        )
        return yield* until(
          () => supervised.inFront !== front || front.writable,
          OPEN_PROMPT_MS,
        )
      })

    const jobsText = (supervised: Supervised) =>
      supervised.jobs
        .map(
          (job, index) =>
            `[${String(job.n)}]${index === supervised.jobs.length - 1 ? "+" : index === supervised.jobs.length - 2 ? "-" : " "}  ${(job.state === "running" ? "Running" : "Stopped").padEnd(24)}${job.line}${job.state === "running" ? backgrounded(job.line) : ""}`,
        )
        .join("\r\n")

    const jobLine = (
      terminal: Terminal,
      command: JobCommand,
      shown: string | null,
    ) =>
      Effect.gen(function* () {
        const supervised = terminal.supervised
        if (supervised === null || !terminal.atPrompt())
          return yield* refuse(
            `${terminal.id} is ${stateSentence(terminal)}, so it takes no line now.`,
          )
        yield* sweepJobs(terminal)
        if (shown !== null)
          yield* draw(terminal, `${shown.replaceAll("\n", "\r\n")}\r\n`)
        if (command.kind === "jobs") {
          const listed = jobsText(supervised)
          if (listed !== "") yield* draw(terminal, `${listed}\r\n`)
          return yield* drawPrompt(terminal)
        }
        if (command.kind === "kill") return yield* drawPrompt(terminal)
        const job = pickJob(supervised.jobs, command.job, command.kind === "bg")
        if (command.kind === "wait") {
          const groups =
            command.job === null
              ? supervised.jobs.map((found) => found.group)
              : job === undefined
                ? []
                : [job.group]
          if (groups.length === 0) return yield* drawPrompt(terminal)
          supervised.waitingFor = groups
          yield* Effect.gen(function* () {
            while (supervised.waitingFor === groups && terminal.alive) {
              const left = yield* Effect.forEach(groups, (group) =>
                groupMembers(group).pipe(Effect.orElseSucceed(() => [])),
              )
              if (left.every((members) => members.length === 0)) break
              yield* Effect.sleep(WATCH_MS * 5)
            }
            if (supervised.waitingFor !== groups) return yield* Effect.void
            supervised.waitingFor = null
            yield* sweepJobs(terminal)
            yield* drawPrompt(terminal)
            return yield* report
          }).pipe(Effect.provide(services), Effect.forkIn(scope))
          return yield* report
        }
        if (job === undefined) {
          yield* draw(
            terminal,
            `${command.kind}: ${command.job === null ? "no current job" : `%${String(command.job)}: no such job`}\r\n`,
          )
          return yield* drawPrompt(terminal)
        }
        if (command.kind === "bg") {
          yield* Effect.try({
            try: () => process.kill(-job.group, "SIGCONT"),
            catch: () =>
              new ToolRefusal({ message: `Job ${String(job.n)} is gone.` }),
          }).pipe(Effect.ignore)
          job.state = "running"
          yield* draw(
            terminal,
            `[${String(job.n)}]+ ${job.line}${backgrounded(job.line)}\r\n`,
          )
          yield* drawPrompt(terminal)
          return yield* report
        }
        supervised.jobs.splice(supervised.jobs.indexOf(job), 1)
        supervised.seq += 1
        const front: InFront = {
          seq: supervised.seq,
          line: job.line,
          job: job.n,
          kind: "fg",
          group: job.group,
          child: job.child,
          writable: false,
          nonce: null,
        }
        supervised.inFront = front
        yield* draw(terminal, `${job.line}\r\n`)
        yield* tell(terminal, foregroundRequest(front.seq, job.group))
        return yield* until(
          () => supervised.inFront !== front || front.writable,
          OPEN_PROMPT_MS,
        )
      })

    const personLine = (terminal: Terminal, line: string) =>
      Effect.gen(function* () {
        if (line.trim() === "") return yield* drawPrompt(terminal)
        const supervised = terminal.supervised
        if (supervised === null) return yield* Effect.void
        const job = jobCommand(line)
        if (job?.kind === "kill") {
          const resolved = killLine(supervised.jobs, job.words)
          if (resolved === null) {
            yield* draw(terminal, "kill: no such job\r\n")
            return yield* drawPrompt(terminal)
          }
          return yield* runLine(terminal, resolved, null)
        }
        if (job !== null) return yield* jobLine(terminal, job, null)
        return yield* runLine(terminal, line, null)
      }).pipe(Effect.ignore)

    const editKeys = (
      terminal: Terminal,
      supervised: Supervised,
      text: string,
    ) =>
      Effect.gen(function* () {
        let chars = graphemes(supervised.editor)
        let cursor = Math.min(supervised.cursor, chars.length)
        let index = 0
        const input = graphemes(text)
        const set = () => {
          supervised.editor = chars.join("")
          supervised.cursor = cursor
        }
        while (index < input.length) {
          const char = input[index] ?? ""
          index += 1
          if (char === ESCAPE) {
            const rest = input.slice(index, index + 8).join("")
            const sequence = /^(?:\[[0-9;]*[A-Za-z~]|O[A-Za-z])/u.exec(rest)
            const code = sequence?.[0] ?? ""
            index += graphemes(code).length
            if (code === "[D" || code === "OD") cursor = Math.max(0, cursor - 1)
            else if (code === "[C" || code === "OC")
              cursor = Math.min(chars.length, cursor + 1)
            else if (code === "[H" || code === "OH") cursor = 0
            else if (code === "[F" || code === "OF") cursor = chars.length
            else if (code === "[3~") chars.splice(cursor, 1)
            else if (
              code === "[A" ||
              code === "OA" ||
              code === "[B" ||
              code === "OB"
            ) {
              const history = supervised.history
              const up = code.endsWith("A")
              const at = supervised.recalled ?? history.length
              const next = up
                ? Math.max(0, at - 1)
                : Math.min(history.length, at + 1)
              supervised.recalled = next
              chars = graphemes(history[next] ?? "")
              cursor = chars.length
            }
            continue
          }
          const code = char.codePointAt(0) ?? 0
          if (char === "\r" || char === "\n") {
            const line = chars.join("")
            chars = []
            cursor = 0
            set()
            supervised.recalled = null
            if (line.trim() !== "") supervised.history.push(line)
            yield* draw(terminal, "\r\n")
            yield* personLine(terminal, line)
            if (!terminal.atPrompt()) return
            continue
          }
          if (code === 0x03) {
            chars = []
            cursor = 0
            set()
            yield* draw(terminal, "^C\r\n")
            yield* drawPrompt(terminal)
            continue
          }
          if (code === 0x0c) {
            set()
            yield* draw(terminal, `${ESCAPE}[H${ESCAPE}[2J`)
            yield* drawPrompt(terminal)
            continue
          }
          if (code === 0x7f || code === 0x08) {
            if (cursor > 0) {
              chars.splice(cursor - 1, 1)
              cursor -= 1
            }
          } else if (code === 0x01) cursor = 0
          else if (code === 0x05) cursor = chars.length
          else if (code === 0x15) {
            chars.splice(0, cursor)
            cursor = 0
          } else if (code === 0x0b) chars.splice(cursor)
          else if (code === 0x17) {
            let from = cursor
            while (from > 0 && chars[from - 1] === " ") from -= 1
            while (from > 0 && chars[from - 1] !== " ") from -= 1
            chars.splice(from, cursor - from)
            cursor = from
          } else if (code >= 0x20 && code !== 0x7f) {
            chars.splice(cursor, 0, char)
            cursor += 1
          }
        }
        set()
        yield* redrawLine(terminal, supervised)
      })
    const open = (request: OpenRequest) =>
      Effect.gen(function* () {
        const id = `t-${[...(yield* randomBytes(6))].map((byte) => ID_LETTERS[byte % ID_LETTERS.length]).join("")}`
        const bash = request.login ? null : yield* findSupervisorBash
        if (!request.login && bash === null)
          return yield* refuse(
            "There is no bash at /bin/bash or /usr/bin/bash, so this terminal cannot run its line-at-a-time prompt.",
          )
        const given: Record<string, string> = {}
        for (const [name, value] of Object.entries(request.environment))
          if (value !== undefined && name !== "ZDOTDIR") given[name] = value
        given[options.idVariable] = id
        const inherited = request.login ? given : cleanShellEnvironment(given)
        const stateFolder = path.join(folder, "shells", id)
        yield* fileSystem
          .makeDirectory(stateFolder, { recursive: true, mode: 0o700 })
          .pipe(
            Effect.mapError(
              () =>
                new ToolRefusal({
                  message: `${stateFolder} could not be made.`,
                }),
            ),
          )
        const shell = bash ?? (yield* personShell(inherited))
        if (shell === null)
          return yield* refuse("There is no shell to open in this terminal.")
        const supervisedShell = !request.login
        const command = request.command
        const terminalEnvironment = Object.fromEntries([
          ...Object.entries(inherited),
          ["TERM", "xterm-256color"],
          ["COLORTERM", "truecolor"],
        ])
        const launch = supervisedShell
          ? {
              argv: [
                shell,
                "--norc",
                "--noprofile",
                "-c",
                SUPERVISOR_SCRIPT,
                "terminals-supervisor",
                shell,
                ...options.foreground,
              ],
              environment: {},
            }
          : yield* shellLaunch({
              stateFolder,
              shell,
              opening: command,
              person: true,
            }).pipe(
              Effect.mapError(
                () =>
                  new ToolRefusal({
                    message: "The shell could not be set up.",
                  }),
              ),
            )
        const owned = yield* Scope.fork(scope)
        const fixed = fixedEnvironment(terminalEnvironment)
        const exported: Record<string, string> = {}
        for (const [name, value] of Object.entries(terminalEnvironment))
          if (carries(name)) exported[name] = value
        const supervisorEnvironment = Object.fromEntries([
          ["PATH", "/usr/bin:/bin"],
          ["TERM", "xterm-256color"],
          ...Object.entries(fixed),
          ...["HOME", "TMPDIR", "USER", "LOGNAME"].flatMap((name) => {
            const value = terminalEnvironment[name]
            return value === undefined ? [] : [[name, value] as const]
          }),
        ])
        const terminal = yield* Terminal.open({
          id,
          label:
            request.label?.trim() ||
            (command === null ? path.basename(shell) : command.slice(0, 40)),
          folder: request.folder,
          base: request.base,
          command,
          owner: request.owner,
          shellName: path.basename(shell),
          tag: request.tag,
          note: request.note,
          supervision: supervisedShell
            ? {
                state: { folder: request.folder, exported, plain: {} },
                fixed,
                carries,
              }
            : null,
          argv: launch.argv,
          environment: supervisedShell
            ? supervisorEnvironment
            : { ...terminalEnvironment, ...launch.environment },
          spawn: options.spawn,
          module: request.module,
          cols: DEFAULT_COLS,
          rows: DEFAULT_ROWS,
          changed: reported,
        }).pipe(Effect.mapError((error) => new ToolRefusal(error)))
        loginOf.set(
          terminal,
          Object.fromEntries(
            LOGIN_NAMES.flatMap((name) => {
              const value = terminalEnvironment[name]
              return value === undefined ? [] : [[name, value] as const]
            }),
          ),
        )
        terminal.running = supervisedShell ? null : command
        terminals.set(id, terminal)
        terminalScopes.set(id, owned)
        yield* supervise(terminal, owned)
        yield* Effect.promise(() => terminal.exited).pipe(
          Effect.flatMap((code) =>
            Effect.gen(function* () {
              terminal.exitedWith(code)
              yield* report
            }),
          ),
          Effect.forkIn(scope),
        )
        yield* report
        yield* until(
          () =>
            !terminal.alive ||
            terminal.prompted ||
            (!supervisedShell &&
              command !== null &&
              terminal.marks === "running"),
          OPEN_PROMPT_MS,
        )
        if (supervisedShell && command !== null && terminal.atPrompt())
          yield* runLine(terminal, command, command)
        yield* settled(terminal, command === null ? 2000 : 3000)
        yield* report
        return terminal
      })

    const read = (terminal: Terminal, lines: number | undefined) =>
      Effect.gen(function* () {
        terminal.dropSendMark()
        return yield* view(terminal, lines)
      })

    const typingRefusal = (terminal: Terminal) =>
      terminal.writer === null
        ? null
        : `The person is typing in this terminal (${terminal.id}), so nothing was typed. You will be told here once they detach; read it then.`

    const frontGroupOf = (terminal: Terminal) =>
      terminal.foreground !== null && terminal.foreground.group !== terminal.pid
        ? terminal.foreground.group
        : null

    const factsOf = (terminal: Terminal) =>
      Effect.gen(function* () {
        yield* refreshActivity(terminal)
        const group = frontGroupOf(terminal)
        const supervised = terminal.supervised
        const facts: Facts = {
          id: terminal.id,
          label: terminal.label,
          alive: terminal.alive,
          described: describeTerminal(terminal),
          state: stateSentence(terminal),
          typing: terminal.writer !== null,
          hiddenInput: terminal.hiddenInput(),
          applicationCursor: terminal.alive && terminal.applicationCursor(),
          atPrompt: terminal.atPrompt(),
          others: terminal.others,
          front: group === null ? null : yield* frontFacts(terminal, group),
          program:
            group !== null && terminal.foreground !== null
              ? terminal.foreground.name
              : (terminal.newest ?? terminal.shellName),
          startedBy: supervised?.inFront?.line ?? terminal.running,
          ownShell: terminal.tag,
          supervised:
            supervised === null
              ? null
              : {
                  waiting: supervised.waitingFor !== null,
                  writable: supervised.inFront?.writable === true,
                  state: supervised.state,
                  jobs: supervised.jobs.map((job) => ({
                    n: job.n,
                    group: job.group,
                    state: job.state,
                  })),
                },
          screen: [...terminal.lines()],
          scrollback: [...terminal.scrollback(SCROLLBACK_REVIEWED)],
          sent: terminal.sent.slice(-SENDS_REVIEWED),
        }
        return facts
      })
    const sendJudged = (
      terminal: Terminal,
      verdict: Verdict,
      person: boolean,
    ) =>
      Effect.gen(function* () {
        if (!terminal.alive)
          return yield* refuse(
            `${describeTerminal(terminal)}, so nothing was typed.`,
          )
        const typing = person ? null : typingRefusal(terminal)
        if (typing !== null) return yield* refuse(typing)
        yield* refreshActivity(terminal)
        const group = frontGroupOf(terminal)
        if (
          group !== verdict.front.group ||
          (group === null ? null : typedFor(terminal, group).text) !==
            verdict.front.typed ||
          terminal.atPrompt() !== verdict.front.atPrompt
        )
          return yield* refuse(
            wording.changed(terminal.id, stateSentence(terminal)),
          )
        const supervised = terminal.supervised
        const act = verdict.act
        if (act.kind === "runs" || act.kind === "job") {
          if (supervised === null)
            return yield* refuse(`${terminal.id} takes no shell lines.`)
          terminal.sent.push({
            at: new Date().toISOString(),
            to: "the terminal's prompt",
            keys: verdict.keys,
          })
          if (terminal.sent.length > SENDS_KEPT) terminal.sent.shift()
          terminal.markSend()
          if (act.kind === "runs") yield* runLine(terminal, act.line, act.shown)
          else yield* jobLine(terminal, act.command, act.shown)
        } else if (act.kind === "looks") {
          terminal.markSend()
          if (supervised !== null && supervised.inFront === null) {
            if (supervised.waitingFor !== null) {
              supervised.waitingFor = null
              yield* draw(terminal, "^C\r\n")
              yield* drawPrompt(terminal)
            } else if (act.names.includes("C-l")) {
              yield* draw(terminal, `${ESCAPE}[H${ESCAPE}[2J`)
              yield* drawPrompt(terminal)
            } else if (act.names.includes("C-c")) {
              yield* draw(terminal, "^C\r\n")
              yield* drawPrompt(terminal)
            }
          }
        } else {
          if (terminal.hiddenInput() && !act.controlOnly)
            return yield* refuse(
              `${terminal.id} began reading input it does not show, as a password prompt does, just before this was typed, so nothing was typed. Never type a secret: the person types it with ${wording.attach(terminal.id)}.`,
            )
          if (supervised !== null && supervised.inFront?.writable !== true)
            return yield* refuse(
              `The program in ${terminal.id} ended just before this was typed, so nothing was typed; read it and send again.`,
            )
          terminal.markSend()
          terminal.write(act.bytes)
          remember(terminal, terminal.foreground?.group ?? -1, act.bytes)
          terminal.sent.push({
            at: new Date().toISOString(),
            to: act.to,
            keys: verdict.keys,
          })
          if (terminal.sent.length > SENDS_KEPT) terminal.sent.shift()
        }
        yield* settled(terminal, 3000)
        yield* report
        return yield* view(terminal)
      })

    const wait = (terminal: Terminal, args: WaitRequest) =>
      Effect.gen(function* () {
        if (
          args.for === "text" &&
          (args.text === undefined || args.text === "")
        )
          return yield* refuse("terminal_wait for text needs the text.")
        const seconds = Math.min(300, Math.max(1, args.seconds ?? 30))
        const watch = terminal.watchOutput()
        const started = Date.now()
        const wanted = args.text ?? ""
        const met = () => {
          if (args.for === "exit") return !terminal.alive
          if (args.for === "prompt")
            return terminal.atPrompt() || !terminal.alive
          if (args.for === "quiet")
            return Date.now() - terminal.lastOutputAt >= 2000
          return terminal.shows(watch, wanted)
        }
        const stallAfter = Math.min(STALL_MS, seconds * 1000 - 1)
        const outcome = yield* Effect.gen(function* () {
          while (true) {
            if (met())
              return args.for === "exit" || !terminal.alive ? "exited" : "met"
            if (!terminal.alive) return "exited"
            const now = Date.now()
            if (now - started >= seconds * 1000) return "timed_out"
            if (
              args.for !== "quiet" &&
              now - terminal.lastOutputAt >= stallAfter &&
              now - started >= stallAfter
            )
              return "stalled"
            yield* Effect.sleep(POLL_MS * 4)
          }
        }).pipe(Effect.ensuring(Effect.sync(() => terminal.endWatch(watch))))
        const what =
          args.for === "text"
            ? `shows ${JSON.stringify(args.text)}`
            : args.for === "prompt"
              ? "is at its prompt"
              : "went quiet"
        const said =
          outcome === "met"
            ? `The terminal ${what}.`
            : outcome === "exited"
              ? "The terminal's program exited."
              : outcome === "stalled"
                ? `stalled: nothing was written to the terminal for ${String(Math.round((Date.now() - terminal.lastOutputAt) / 1000))} s before it ${args.for === "text" ? "showed the text" : args.for === "prompt" ? "was back at its prompt" : "exited"}; it may be waiting for input.`
                : `timed_out: ${String(seconds)} s passed while the terminal was still writing.`
        return `${said}\n${yield* view(terminal)}`
      })

    const closeOne = (terminal: Terminal) =>
      Effect.gen(function* () {
        yield* terminal.close().pipe(Effect.provide(services))
        yield* forget(terminal)
      })
    const claimKeyboard = (terminal: Terminal, client: Attached) => {
      const previous = terminal.writer
      const now = new Date().toISOString()
      if (previous !== null && previous.id !== client.id) {
        const lost = attachments.get(previous.id)
        if (lost !== undefined) lost.heldUntil = now
        terminal.watchers.set(previous.id, previous)
        previous.send(
          new TextEncoder().encode(
            `\r\n[Another attach took the keyboard of ${terminal.id}; this one watches now.]\r\n`,
          ),
        )
      }
      terminal.watchers.delete(client.id)
      terminal.writer = client
      const size = attachments.get(client.id)
      if (size !== undefined) {
        size.heldAt ??= now
        size.heldUntil = null
      }
      terminal.resize(size?.cols ?? client.cols, size?.rows ?? client.rows)
    }

    const attach = (
      terminal: Terminal,
      connection: string,
      key: string,
      asked: AttachRequest,
    ) =>
      Effect.gen(function* () {
        const frame = coalescedSender({
          send: asked.send,
          redraw: () => new TextEncoder().encode(terminal.redraw()),
        })
        const client: Attached = {
          id: key,
          connection,
          send: frame,
          end: (message) => {
            streams.delete(key)
            attachments.delete(key)
            asked.end(message)
          },
          cols: asked.cols,
          rows: asked.rows,
        }
        attachments.set(key, {
          attachedAt: new Date().toISOString(),
          typedAt: null,
          heldAt: null,
          heldUntil: null,
          cols: asked.cols,
          rows: asked.rows,
          toldOfWriter: null,
        })
        if (asked.takeover) claimKeyboard(terminal, client)
        else terminal.watchers.set(key, client)
        streams.set(key, terminal)
        frame(new TextEncoder().encode(terminal.redraw()))
        yield* report
      })
    const detach = (key: string) =>
      Effect.gen(function* () {
        const terminal = streams.get(key)
        if (terminal === undefined) return
        streams.delete(key)
        terminal.watchers.delete(key)
        const attached = attachments.get(key)
        attachments.delete(key)
        if (terminal.writer?.id === key) {
          terminal.writer = null
          const supervised = terminal.supervised
          if (supervised !== null && supervised.editor !== "") {
            supervised.editor = ""
            supervised.cursor = 0
            if (terminal.atPrompt()) yield* redrawLine(terminal, supervised)
          }
        }
        if (attached !== undefined && attached.heldAt !== null) {
          const now = new Date().toISOString()
          const typed =
            attached.typedAt === null
              ? " without typing in it"
              : `, typed in it from ${attached.typedAt}`
          terminal.notes.push(
            `The person attached to ${terminal.id} at ${attached.attachedAt}, held its keyboard from ${attached.heldAt} to ${attached.heldUntil ?? now}${typed} and detached at ${now}; read its screen before acting on it.`,
          )
        }
        yield* options.detached
      })

    const onlyFocusReports = (bytes: Uint8Array) =>
      bytes.length > 0 &&
      Buffer.from(bytes)
        .toString("latin1")
        .replaceAll("\u001b[I", "")
        .replaceAll("\u001b[O", "") === ""

    const keyFromWatcher = (terminal: Terminal, key: string) => {
      const client = terminal.watchers.get(key)
      const attached = attachments.get(key)
      if (client === undefined || attached === undefined) return false
      const writer = terminal.writer
      if (writer === null) {
        claimKeyboard(terminal, client)
        return true
      }
      if (attached.toldOfWriter !== writer.id) {
        attached.toldOfWriter = writer.id
        const since = attachments.get(writer.id)?.typedAt
        client.send(
          new TextEncoder().encode(
            `\r\n[Your other attach to ${terminal.id} is typing in it${since === null || since === undefined ? "" : ` (since ${since})`}, so this key was not sent; ${wording.attach(terminal.id)} --takeover claims the keyboard.]\r\n`,
          ),
        )
      }
      return false
    }

    const frameIn = (key: string, frame: FrameIn) =>
      Effect.gen(function* () {
        if (frame.end === true) return yield* detach(key)
        const terminal = streams.get(key)
        const attached = attachments.get(key)
        if (terminal === undefined || attached === undefined)
          return yield* Effect.void
        if (
          frame.cols !== undefined &&
          frame.rows !== undefined &&
          frame.cols > 0 &&
          frame.rows > 0
        ) {
          attached.cols = frame.cols
          attached.rows = frame.rows
          if (terminal.writer?.id === key)
            terminal.resize(frame.cols, frame.rows)
        }
        if (frame.data !== undefined) {
          const bytes = Buffer.from(frame.data)
          if (bytes.length === 0) return yield* Effect.void
          const supervised = terminal.supervised
          if (onlyFocusReports(bytes)) {
            if (terminal.writer?.id !== key) return yield* Effect.void
            if (supervised === null || supervised.inFront?.writable === true)
              terminal.write(bytes)
            return yield* Effect.void
          }
          if (terminal.writer?.id !== key && !keyFromWatcher(terminal, key))
            return yield* Effect.void
          attached.typedAt ??= new Date().toISOString()
          const typed = () =>
            foregroundOf(terminal.pid).pipe(
              Effect.orElseSucceed(() => null),
              Effect.map((front) =>
                remember(terminal, front?.group ?? -1, bytes.toString("utf8")),
              ),
              Effect.provide(services),
            )
          if (supervised === null) {
            yield* typed()
            terminal.write(bytes)
          } else if (terminal.atPrompt())
            yield* editKeys(terminal, supervised, bytes.toString("utf8"))
          else if (supervised.waitingFor !== null) {
            if (bytes.includes(0x03)) {
              supervised.waitingFor = null
              yield* draw(terminal, "^C\r\n")
              yield* drawPrompt(terminal)
            }
          } else if (supervised.inFront?.writable === true) {
            yield* typed()
            terminal.write(bytes)
          }
        }
        return yield* Effect.void
      })
    yield* Effect.gen(function* () {
      const now = Date.now()
      for (const terminal of Array.from(terminals.values())) {
        terminal.compressIfIdle(now)
        if (
          terminal.exitedAt !== null &&
          now - terminal.exitedAt >= EXITED_KEPT_MS &&
          !terminal.runsSomething()
        )
          yield* forget(terminal)
      }
      yield* report
    }).pipe(
      Effect.andThen(Effect.sleep(SWEEP_EVERY_MS)),
      Effect.forever,
      Effect.forkIn(scope),
    )
    yield* Effect.addFinalizer(() =>
      Effect.forEach(Array.from(terminals.values()), closeOne, {
        discard: true,
      }),
    )
    return {
      folder,
      lookup: (id: string) => terminals.get(id),
      all: () => Array.from(terminals.values()),
      count: () => terminals.size,
      attachedCount: () => streams.size,
      attachedKeys: () => Array.from(streams.keys()),
      open,
      view,
      list,
      read,
      describe: describeTerminal,
      factsOf,
      refresh: refreshActivity,
      sendJudged,
      sendTurnOf,
      wait,
      close: closeOne,
      attach,
      frame: frameIn,
      detach,
      forget,
    }
  })

export type Terminals = Effect.Success<ReturnType<typeof makeTerminals>>
