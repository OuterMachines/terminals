import { Screen } from "#terminals/engine"
import { type OutputWatch, ShownRows } from "#terminals/shown"
import { CaptureFrames, type ShellState } from "#terminals/supervisor"
import {
  type Foreground,
  sessionMembers,
  stillTheSame,
} from "#terminals/processes"
import { HostError } from "#terminals/protocol"
import { SpawnRefused, type Spawner } from "#terminals/spawn"
import type { Subprocess } from "bun"
import { Effect, Result } from "effect"

const SCROLLBACK_BYTES = 10 * 1024 * 1024
const IDLE_BEFORE_COMPRESSING_MS = 60_000
const ECHO = 0x8
const ICANON = process.platform === "darwin" ? 0x100 : 0x2
const HANG_UP_GRACE_MS = 2000
const TAKE_THE_TERMINAL =
  'terminals_tty=$(tty) && exec 0<>"$terminals_tty" 1>&0 2>&0 && exec "$@"'

type MarkState = "starting" | "prompt" | "running"

export type Job = {
  readonly n: number
  readonly group: number
  readonly line: string
  child: number | null
  state: "running" | "stopped"
}

export type InFront = {
  readonly seq: number
  readonly line: string
  readonly job: number | null
  readonly kind: "run" | "fg"
  group: number | null
  child: number | null
  writable: boolean
  readonly nonce: string | null
}

export type Supervised = {
  readonly channel: number
  readonly go: number
  readonly capture: number
  readonly frames: CaptureFrames
  pid: number | null
  seq: number
  state: ShellState
  readonly fixed: Readonly<Record<string, string>>
  inFront: InFront | null
  waitingFor: ReadonlyArray<number> | null
  readonly jobs: Array<Job>
  readonly done: Array<string>
  editor: string
  cursor: number
  readonly history: Array<string>
  recalled: number | null
  lastStatus: number | null
  lostState: boolean
}

const MARK_BYTES = 256
const MODE_BYTES = 32
const ALTERNATE_MODES = new Set(["47", "1047", "1049"])

type Sent = {
  readonly at: string
  readonly to: string
  readonly keys: string
}

export type Attached = {
  readonly id: string
  readonly connection: string
  readonly send: (bytes: Uint8Array) => void
  readonly end: (reason: string) => void
  readonly cols: number
  readonly rows: number
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const WATCHER_BACKLOG_BYTES = 1024 * 1024

type CoalescedSending = {
  queued: Array<Uint8Array>
  bytes: number
  redraw: boolean
  sending: boolean
}

export function coalescedSender(input: {
  readonly send: (bytes: Uint8Array) => Effect.Effect<void>
  readonly redraw: () => Uint8Array
}) {
  const state: CoalescedSending = {
    queued: [],
    bytes: 0,
    redraw: false,
    sending: false,
  }
  const drain: Effect.Effect<void> = Effect.suspend(() => {
    if (state.redraw) {
      state.redraw = false
      return input.send(input.redraw()).pipe(Effect.andThen(drain))
    }
    if (state.queued.length === 0) {
      state.sending = false
      return Effect.void
    }
    const chunk = Buffer.concat(state.queued)
    state.queued = []
    state.bytes = 0
    return input.send(chunk).pipe(Effect.andThen(drain))
  })
  return (bytes: Uint8Array) => {
    if (!state.redraw) {
      state.queued.push(bytes)
      state.bytes += bytes.length
      if (state.bytes > WATCHER_BACKLOG_BYTES) {
        state.redraw = true
        state.queued = []
        state.bytes = 0
      }
    }
    if (state.sending) return
    state.sending = true
    Effect.runFork(drain)
  }
}

function signal(pid: number, name: NodeJS.Signals) {
  return Result.try({
    try: () => process.kill(pid, name),
    catch: () => new HostError({ message: `${String(pid)} is gone.` }),
  })
}

export class Terminal {
  readonly id: string
  readonly label: string
  readonly folder: string
  readonly base: string
  readonly command: string | null
  readonly shellName: string
  readonly tag: string | null
  readonly note: string | null
  readonly supervised: Supervised | null
  owner: string | null
  marks: MarkState = "starting"
  prompted = false
  others = 0
  newest: string | null = null
  foreground: Foreground | null = null
  running: string | null = null
  readonly sent: Array<Sent> = []
  readonly described = new Map<string, string>()
  exitCode: number | null = null
  exitedAt: number | null = null
  leaderStarted: string | null = null
  lastStatus: number | null = null
  lastOutputAt = Date.now()
  lastUseAt = Date.now()
  private sendMark: OutputWatch | null = null
  private readonly shownRows = new ShownRows()
  writer: Attached | null = null
  readonly watchers = new Map<string, Attached>()
  readonly notes: Array<string> = []
  private screen: Screen | null
  private packed: Uint8Array | null = null
  private readonly module: WebAssembly.Module
  private readonly pty: Bun.Terminal
  private readonly process: Subprocess
  private readonly listeners = new Set<() => void>()
  private readonly markBuffer: Array<number> = []
  private readonly modeBuffer: Array<number> = []
  private cols: number
  private rows: number
  private readonly changed: () => void

  private constructor(input: {
    readonly id: string
    readonly label: string
    readonly folder: string
    readonly base: string
    readonly command: string | null
    readonly owner: string | null
    readonly shellName: string
    readonly tag: string | null
    readonly note: string | null
    readonly supervised: ((process: Subprocess) => Supervised) | null
    readonly module: WebAssembly.Module
    readonly screen: Screen
    readonly cols: number
    readonly rows: number
    readonly changed: () => void
    readonly start: (pty: Bun.Terminal) => Subprocess
  }) {
    this.id = input.id
    this.label = input.label
    this.folder = input.folder
    this.base = input.base
    this.command = input.command
    this.owner = input.owner
    this.shellName = input.shellName
    this.tag = input.tag
    this.note = input.note
    this.module = input.module
    this.cols = input.cols
    this.rows = input.rows
    this.changed = input.changed
    this.screen = input.screen
    this.pty = new Bun.Terminal({
      cols: input.cols,
      rows: input.rows,
      data: (_pty, data) => this.output(data),
    })
    this.process = input.start(this.pty)
    this.supervised =
      input.supervised === null ? null : input.supervised(this.process)
  }

  static open(input: {
    readonly id: string
    readonly label: string
    readonly folder: string
    readonly base: string
    readonly command: string | null
    readonly owner: string | null
    readonly shellName: string
    readonly tag: string | null
    readonly note: string | null
    readonly supervision: {
      readonly state: ShellState
      readonly fixed: Readonly<Record<string, string>>
      readonly carries: (name: string) => boolean
    } | null
    readonly argv: ReadonlyArray<string>
    readonly environment: Readonly<Record<string, string>>
    readonly spawn: Spawner
    readonly module: WebAssembly.Module
    readonly cols: number
    readonly rows: number
    readonly changed: () => void
  }) {
    const supervision = input.supervision
    return Effect.try({
      try: () =>
        new Terminal({
          ...input,
          supervised:
            supervision === null
              ? null
              : (started) => {
                  const [channel, go, capture] = started.stdio.slice(3)
                  if (
                    typeof channel !== "number" ||
                    typeof go !== "number" ||
                    typeof capture !== "number"
                  )
                    throw new Error("the supervisor has no channel")
                  return {
                    channel,
                    go,
                    capture,
                    frames: new CaptureFrames(supervision.carries),
                    pid: null,
                    seq: 0,
                    state: supervision.state,
                    fixed: supervision.fixed,
                    inFront: null,
                    waitingFor: null,
                    jobs: [],
                    done: [],
                    editor: "",
                    cursor: 0,
                    history: [],
                    recalled: null,
                    lastStatus: null,
                    lostState: false,
                  }
                },
          screen: new Screen(
            input.module,
            input.cols,
            input.rows,
            SCROLLBACK_BYTES,
          ),
          start: (pty) =>
            input.spawn({
              purpose: `terminal ${input.id}`,
              cmd: [
                "/bin/sh",
                "-c",
                TAKE_THE_TERMINAL,
                "terminals",
                ...input.argv,
              ],
              cwd: input.folder,
              env: input.environment,
              terminal: pty,
              detached: true,
              ...(supervision === null ? {} : { channels: true }),
            }),
        }),
      catch: (cause) =>
        new HostError({
          message:
            cause instanceof SpawnRefused
              ? cause.message
              : `The terminal could not start: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    })
  }

  get exited() {
    return this.process.exited
  }

  get alive() {
    return this.exitCode === null
  }

  get pid() {
    return this.process.pid
  }

  private live() {
    if (this.screen !== null) return this.screen
    const screen = new Screen(
      this.module,
      this.cols,
      this.rows,
      SCROLLBACK_BYTES,
    )
    if (this.packed !== null) screen.write(Bun.zstdDecompressSync(this.packed))
    this.packed = null
    this.screen = screen
    return screen
  }

  markSend() {
    this.dropSendMark()
    this.sendMark = this.shownRows.watch(this.live(), true)
  }

  dropSendMark() {
    if (this.sendMark !== null) this.shownRows.forget(this.sendMark)
    this.sendMark = null
  }

  watchOutput() {
    const watch = this.sendMark ?? this.shownRows.watch(this.live(), false)
    this.sendMark = null
    return watch
  }

  shows(watch: OutputWatch, wanted: string) {
    this.lastUseAt = Date.now()
    return this.shownRows.shows(this.live(), watch, wanted)
  }

  endWatch(watch: OutputWatch) {
    this.shownRows.forget(watch)
  }

  private output(data: Uint8Array) {
    this.lastOutputAt = Date.now()
    const screen = this.live()
    let from = 0
    for (const [index, byte] of data.entries()) {
      const switched = this.scanMode(byte)
      if (switched !== null) {
        screen.write(data.subarray(from, index))
        if (switched) this.shownRows.enteringAlternate(screen)
        screen.write(data.subarray(index, index + 1))
        from = index + 1
        if (!switched) this.shownRows.leftAlternate(screen)
      }
      const body = this.scanMark(byte)
      if (body === null) continue
      screen.write(data.subarray(from, index + 1))
      from = index + 1
      this.mark(body, screen)
    }
    if (from < data.length) screen.write(data.subarray(from))
    this.shownRows.wrote(screen)
    const response = screen.responses()
    if (response !== null && this.alive) this.pty.write(response)
    if (this.writer !== null || this.watchers.size > 0) {
      const changes = encoder.encode(screen.changes())
      this.writer?.send(changes)
      for (const watcher of this.watchers.values()) watcher.send(changes)
    }
    this.notify()
  }

  private scanMode(byte: number) {
    const buffer = this.modeBuffer
    if (buffer.length === 0) {
      if (byte === 0x1b) buffer.push(byte)
      return null
    }
    if (buffer.length === 1 || buffer.length === 2) {
      const expected = buffer.length === 1 ? 0x5b : 0x3f
      if (byte === expected) buffer.push(byte)
      else buffer.length = byte === 0x1b ? 1 : 0
      return null
    }
    if ((byte >= 0x30 && byte <= 0x39) || byte === 0x3b) {
      buffer.push(byte)
      if (buffer.length > MODE_BYTES) buffer.length = 0
      return null
    }
    const modes = decoder.decode(Uint8Array.from(buffer.slice(3))).split(";")
    buffer.length = byte === 0x1b ? 1 : 0
    if (byte !== 0x68 && byte !== 0x6c) return null
    if (!modes.some((mode) => ALTERNATE_MODES.has(mode))) return null
    return byte === 0x68
  }

  private scanMark(byte: number) {
    const buffer = this.markBuffer
    if (buffer.length === 0) {
      if (byte === 0x1b) buffer.push(byte)
      return null
    }
    if (buffer.length === 1) {
      if (byte === 0x5d) buffer.push(byte)
      else buffer.length = 0
      return null
    }
    if (byte === 0x07 || (byte === 0x5c && buffer.at(-1) === 0x1b)) {
      const body = decoder.decode(
        Uint8Array.from(buffer.slice(2, byte === 0x07 ? undefined : -1)),
      )
      buffer.length = 0
      return body
    }
    buffer.push(byte)
    if (buffer.length > MARK_BYTES) buffer.length = 0
    return null
  }

  private mark(body: string, screen: Screen) {
    if (!body.startsWith("133;")) return
    const kind = body.slice(4, 5)
    const before = this.marks
    if (kind === "A" || kind === "B") {
      this.marks = "prompt"
      if (kind === "B") {
        this.prompted = true
        this.running = null
      }
    } else if (kind === "C") {
      this.marks = "running"
      this.shownRows.commandStarted(screen)
    } else if (kind === "D") {
      const status = Number.parseInt(body.slice(6), 10)
      this.lastStatus = Number.isNaN(status) ? null : status
    }
    if (before !== this.marks) this.changed()
  }

  atPrompt() {
    const supervised = this.supervised
    if (supervised !== null)
      return (
        supervised.pid !== null &&
        supervised.inFront === null &&
        supervised.waitingFor === null
      )
    return this.marks === "prompt"
  }

  runsSomething() {
    return this.others > 0
  }

  hiddenInput() {
    if (!this.alive) return false
    const flags = this.pty.localFlags
    return (flags & ECHO) === 0 && (flags & ICANON) !== 0
  }

  applicationCursor() {
    return this.live().mode(1)
  }

  write(bytes: string | Uint8Array) {
    this.lastUseAt = Date.now()
    if (this.alive) this.pty.write(bytes)
  }

  resize(cols: number, rows: number) {
    if (cols === this.cols && rows === this.rows) return
    const screen = this.live()
    this.cols = cols
    this.rows = rows
    if (this.alive) this.pty.resize(cols, rows)
    this.shownRows.resized(screen, () => screen.resize(cols, rows))
  }

  lines() {
    this.lastUseAt = Date.now()
    return this.live().lines()
  }

  scrollback(count: number) {
    this.lastUseAt = Date.now()
    const screen = this.live()
    const length = screen.scrollbackLength()
    return screen.scrollback(Math.max(0, length - count), length)
  }

  scrollbackLength() {
    return this.live().scrollbackLength()
  }

  scrollbackSince(from: number) {
    const screen = this.live()
    const length = screen.scrollbackLength()
    return screen.scrollback(Math.min(from, length), length)
  }

  redraw() {
    this.lastUseAt = Date.now()
    return this.live().redraw()
  }

  onChange(listener: () => void) {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private notify() {
    for (const listener of Array.from(this.listeners)) listener()
  }

  endClients(reason: string) {
    for (const client of [this.writer, ...this.watchers.values()])
      client?.end(reason)
    this.writer = null
    this.watchers.clear()
  }

  exitedWith(code: number) {
    this.exitCode = code
    this.exitedAt = Date.now()
    this.others = 0
    this.pty.close()
    this.endClients(`The terminal's program exited with ${String(code)}.`)
    this.notify()
    this.changed()
  }

  compressIfIdle(now: number) {
    if (
      this.screen === null ||
      this.writer !== null ||
      this.watchers.size > 0 ||
      this.listeners.size > 0 ||
      now - Math.max(this.lastOutputAt, this.lastUseAt) <
        IDLE_BEFORE_COMPRESSING_MS ||
      this.screen.alternate()
    )
      return false
    this.packed = Bun.zstdCompressSync(this.screen.finalSnapshot())
    this.screen.free()
    this.screen = null
    return true
  }

  release() {
    this.screen?.free()
    this.screen = null
    this.packed = null
  }

  close() {
    return closeTerminal(this)
  }
}

function closeTerminal(terminal: Terminal) {
  return Effect.gen(function* () {
    terminal.endClients("The terminal was closed.")
    const members = yield* sessionMembers(
      terminal.pid,
      terminal.leaderStarted,
    ).pipe(Effect.orElseSucceed(() => []))
    if (!terminal.alive && members.length === 0) {
      terminal.others = 0
      terminal.release()
      return
    }
    for (const member of members)
      if (member.pid !== terminal.pid || terminal.alive)
        signal(member.pid, "SIGHUP")
    yield* Effect.promise(() => terminal.exited).pipe(
      Effect.timeout(HANG_UP_GRACE_MS),
      Effect.ignore,
    )
    const left = yield* sessionMembers(
      terminal.pid,
      terminal.leaderStarted,
    ).pipe(Effect.orElseSucceed(() => []))
    const known = new Map(members.map((member) => [member.pid, member]))
    for (const member of left)
      if (!known.has(member.pid)) known.set(member.pid, member)
    const same = yield* stillTheSame([...known.values()])
    for (const pid of same)
      if (pid !== terminal.pid || terminal.alive) signal(pid, "SIGKILL")
    yield* Effect.promise(() => terminal.exited).pipe(
      Effect.timeout(HANG_UP_GRACE_MS),
      Effect.ignore,
    )
    terminal.others = 0
    terminal.release()
  })
}
