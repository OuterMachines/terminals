import { HostError } from "#terminals/protocol"
import { dlopen, FFIType, ptr } from "bun:ffi"
import { Effect, FileSystem } from "effect"

const PROC_ALL_PIDS = 1
const STATUS_AT = 4
const STOPPED_STATUS = 4
const ZOMBIE_STATUS = 5
const PROC_PIDTBSDINFO = 3
const BSDINFO_BYTES = 136
const PPID_AT = 16
const COMM_AT = 48
const COMM_BYTES = 16
const NAME_AT = 64
const NAME_BYTES = 32
const PGID_AT = 100
const TDEV_AT = 108
const TPGID_AT = 112
const START_SECONDS_AT = 120
const START_MICROSECONDS_AT = 128
const MAX_PIDS = 16384

type ProcessState = "running" | "stopped" | "gone"

type ProcessRow = {
  readonly pid: number
  readonly state: ProcessState
  readonly parent: number
  readonly group: number
  readonly terminal: number
  readonly session: number
  readonly foreground: number
  readonly started: string
  readonly name: string
}

function openLibproc() {
  return dlopen("/usr/lib/libproc.dylib", {
    proc_pidpath: {
      args: [FFIType.i32, FFIType.ptr, FFIType.u32],
      returns: FFIType.i32,
    },
    proc_listpids: {
      args: [FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.i32],
      returns: FFIType.i32,
    },
    proc_pidinfo: {
      args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32],
      returns: FFIType.i32,
    },
  })
}

function openSystem() {
  return dlopen("/usr/lib/libSystem.B.dylib", {
    getsid: { args: [FFIType.i32], returns: FFIType.i32 },
  })
}

type OpenedLibrary = {
  libproc: ReturnType<typeof openLibproc> | null
  system: ReturnType<typeof openSystem> | null
}

const opened: OpenedLibrary = { libproc: null, system: null }

function library() {
  opened.libproc ??= openLibproc()
  return opened.libproc
}

function sessionOf(pid: number) {
  opened.system ??= openSystem()
  return opened.system.symbols.getsid(pid)
}

const decoder = new TextDecoder()

function cString(bytes: Uint8Array) {
  const end = bytes.indexOf(0)
  return decoder.decode(end < 0 ? bytes : bytes.subarray(0, end))
}

function darwinRow(pid: number): ProcessRow | null {
  const info = new Uint8Array(BSDINFO_BYTES)
  const read = library().symbols.proc_pidinfo(
    pid,
    PROC_PIDTBSDINFO,
    0n,
    ptr(info),
    BSDINFO_BYTES,
  )
  if (read !== BSDINFO_BYTES) return null
  const view = new DataView(info.buffer)
  const name = cString(info.subarray(NAME_AT, NAME_AT + NAME_BYTES))
  const status = view.getUint32(STATUS_AT, true)
  return {
    pid,
    state:
      status === STOPPED_STATUS
        ? "stopped"
        : status === ZOMBIE_STATUS
          ? "gone"
          : "running",
    parent: view.getUint32(PPID_AT, true),
    group: view.getUint32(PGID_AT, true),
    terminal: view.getUint32(TDEV_AT, true),
    session: sessionOf(pid),
    foreground: view.getUint32(TPGID_AT, true),
    started: String(
      view.getBigUint64(START_SECONDS_AT, true) * 1_000_000n +
        view.getBigUint64(START_MICROSECONDS_AT, true),
    ),
    name:
      name === ""
        ? cString(info.subarray(COMM_AT, COMM_AT + COMM_BYTES))
        : name,
  }
}

function darwinTable() {
  return Effect.try({
    try: () => {
      const pids = new Int32Array(MAX_PIDS)
      const bytes = library().symbols.proc_listpids(
        PROC_ALL_PIDS,
        0,
        ptr(pids),
        pids.byteLength,
      )
      const rows: Array<ProcessRow> = []
      for (const pid of pids.subarray(0, Math.max(0, bytes / 4))) {
        if (pid <= 0) continue
        const row = darwinRow(pid)
        if (row !== null) rows.push(row)
      }
      return rows
    },
    catch: (cause) =>
      new HostError({
        message: `The process table could not be read: ${String(cause)}`,
      }),
  })
}

function linuxRow(pid: number) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const stat = yield* fileSystem
      .readFileString(`/proc/${String(pid)}/stat`)
      .pipe(Effect.orElseSucceed(() => ""))
    const close = stat.lastIndexOf(")")
    if (close < 0) return null
    const fields = stat.slice(close + 2).split(" ")
    const parent = Number(fields[1])
    if (!Number.isInteger(parent)) return null
    const letter = fields[0] ?? ""
    const row: ProcessRow = {
      pid,
      state:
        letter === "T" || letter === "t"
          ? "stopped"
          : letter === "Z" || letter === "X"
            ? "gone"
            : "running",
      parent,
      group: Number(fields[2]),
      terminal: Number(fields[3]),
      session: Number(fields[3]),
      foreground: Number(fields[5]),
      started: fields[19] ?? "",
      name: stat.slice(stat.indexOf("(") + 1, close),
    }
    return row
  })
}

function linuxTable() {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const names = yield* fileSystem.readDirectory("/proc")
    const rows: Array<ProcessRow> = []
    for (const name of names) {
      if (!/^\d+$/u.test(name)) continue
      const row = yield* linuxRow(Number(name))
      if (row !== null) rows.push(row)
    }
    return rows
  }).pipe(
    Effect.mapError(
      (cause) =>
        new HostError({
          message: `The process table could not be read: ${String(cause)}`,
        }),
    ),
  )
}

function processTable() {
  return process.platform === "linux" ? linuxTable() : darwinTable()
}

function processRow(pid: number) {
  return process.platform === "linux"
    ? linuxRow(pid)
    : Effect.try({
        try: () => darwinRow(pid),
        catch: (cause) =>
          new HostError({
            message: `The process ${String(pid)} could not be read: ${String(cause)}`,
          }),
      }).pipe(Effect.orElseSucceed(() => null))
}

export function stateOf(pid: number) {
  return processRow(pid).pipe(
    Effect.map((row): ProcessState => row?.state ?? "gone"),
  )
}

type GroupMember = {
  readonly pid: number
  readonly state: ProcessState
  readonly name: string
}

export function groupMembers(group: number) {
  return processTable().pipe(
    Effect.map((rows) =>
      rows
        .filter((row) => row.group === group && row.state !== "gone")
        .map(
          (row): GroupMember => ({
            pid: row.pid,
            state: row.state,
            name: row.name,
          }),
        ),
    ),
  )
}

export function giveTerminal(group: number) {
  return Effect.try({
    try: () => {
      const libc = dlopen(
        process.platform === "darwin"
          ? "/usr/lib/libSystem.B.dylib"
          : "libc.so.6",
        {
          tcsetpgrp: {
            args: [FFIType.i32, FFIType.i32],
            returns: FFIType.i32,
          },
        },
      )
      const given = libc.symbols.tcsetpgrp(0, group)
      libc.close()
      return given === 0
    },
    catch: (cause) =>
      new HostError({
        message: `The terminal could not be given to ${String(group)}: ${String(cause)}`,
      }),
  })
}

export type Foreground = {
  readonly group: number
  readonly name: string
  readonly pid: number
}

export function foregroundOf(shell: number) {
  return Effect.gen(function* () {
    const own = yield* processRow(shell)
    if (own === null || own.foreground <= 0) return null
    if (own.foreground === shell) {
      const found: Foreground = { group: shell, name: own.name, pid: shell }
      return found
    }
    const leader = yield* processRow(own.foreground)
    const found: Foreground = {
      group: own.foreground,
      name: leader?.name ?? "a program",
      pid: own.foreground,
    }
    return found
  })
}

export function sessionMembers(leader: number, leaderStarted: string | null) {
  return Effect.gen(function* () {
    const rows = yield* processTable()
    const own = rows.find((row) => row.pid === leader)
    const members = new Map<number, ProcessRow>()
    if (
      own !== undefined &&
      leaderStarted !== null &&
      own.started !== leaderStarted
    )
      return []
    if (own !== undefined) members.set(leader, own)
    const sameSession = (row: ProcessRow) =>
      row.session === leader ||
      (process.platform !== "linux" &&
        own !== undefined &&
        own.terminal !== 0 &&
        row.terminal === own.terminal)
    let grew = true
    while (grew) {
      grew = false
      for (const row of rows) {
        if (members.has(row.pid)) continue
        if (members.has(row.parent) || sameSession(row)) {
          members.set(row.pid, row)
          grew = true
        }
      }
    }
    return [...members.values()]
  })
}

export function stillTheSame(members: ReadonlyArray<ProcessRow>) {
  return Effect.gen(function* () {
    const same: Array<number> = []
    for (const member of members) {
      const now = yield* processRow(member.pid)
      if (now !== null && now.started === member.started) same.push(member.pid)
    }
    return same
  })
}

type ProcessIdentity = {
  readonly pid: number
  readonly started: string
  readonly name: string
}

export function identityOf(pid: number) {
  return processRow(pid).pipe(
    Effect.map((row) => {
      if (row === null) return null
      const identity: ProcessIdentity = {
        pid: row.pid,
        started: row.started,
        name: row.name,
      }
      return identity
    }),
  )
}

const PR_SET_DUMPABLE = 4

export function keepOwnDescriptorsPrivate() {
  return Effect.try({
    try: () => {
      if (process.platform !== "linux") return
      const libc = dlopen("libc.so.6", {
        prctl: {
          args: [
            FFIType.i32,
            FFIType.u64,
            FFIType.u64,
            FFIType.u64,
            FFIType.u64,
          ],
          returns: FFIType.i32,
        },
      })
      libc.symbols.prctl(PR_SET_DUMPABLE, 0n, 0n, 0n, 0n)
      libc.close()
    },
    catch: (cause) =>
      new HostError({
        message: `This process could not keep its descriptors from other processes: ${String(cause)}`,
      }),
  })
}

const PATH_BYTES = 4096
const CTL_KERN = 1
const KERN_PROCARGS2 = 49
const ARGS_BYTES = 262_144

function openSysctl() {
  return dlopen("/usr/lib/libSystem.B.dylib", {
    sysctl: {
      args: [
        FFIType.ptr,
        FFIType.u32,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.u64,
      ],
      returns: FFIType.i32,
    },
  })
}

type OpenedSystem = {
  system: ReturnType<typeof openSysctl> | null
}

const openedSystem: OpenedSystem = { system: null }

function darwinExecutable(pid: number) {
  const buffer = new Uint8Array(PATH_BYTES)
  const length = library().symbols.proc_pidpath(pid, ptr(buffer), PATH_BYTES)
  return length > 0 ? decoder.decode(buffer.subarray(0, length)) : ""
}

function darwinArguments(pid: number) {
  openedSystem.system ??= openSysctl()
  const name = new Int32Array([CTL_KERN, KERN_PROCARGS2, pid])
  const buffer = new Uint8Array(ARGS_BYTES)
  const size = new BigUint64Array([BigInt(ARGS_BYTES)])
  const read = openedSystem.system.symbols.sysctl(
    ptr(name),
    3,
    ptr(buffer),
    ptr(size),
    null,
    0n,
  )
  if (read !== 0) return []
  const bytes = buffer.subarray(0, Number(size[0] ?? 0n))
  const count = new DataView(bytes.buffer).getInt32(0, true)
  let index = bytes.indexOf(0, 4)
  if (index < 0) return []
  while (index < bytes.length && bytes[index] === 0) index += 1
  const words: Array<string> = []
  while (words.length < count && index < bytes.length) {
    const end = bytes.indexOf(0, index)
    const stop = end < 0 ? bytes.length : end
    words.push(decoder.decode(bytes.subarray(index, stop)))
    index = stop + 1
  }
  return words
}

export type ProgramIdentity = {
  readonly name: string
  readonly executable: string
  readonly argv: ReadonlyArray<string>
}

export function programOf(pid: number, name: string) {
  return Effect.gen(function* () {
    if (process.platform === "linux") {
      const fileSystem = yield* FileSystem.FileSystem
      const executable = yield* fileSystem
        .readLink(`/proc/${String(pid)}/exe`)
        .pipe(Effect.orElseSucceed(() => ""))
      const line = yield* fileSystem
        .readFileString(`/proc/${String(pid)}/cmdline`)
        .pipe(Effect.orElseSucceed(() => ""))
      const found: ProgramIdentity = {
        name,
        executable,
        argv: line.split("\u0000").filter((word) => word !== ""),
      }
      return found
    }
    return yield* Effect.try({
      try: (): ProgramIdentity => ({
        name,
        executable: darwinExecutable(pid),
        argv: darwinArguments(pid),
      }),
      catch: (cause) =>
        new HostError({
          message: `The process ${String(pid)} could not be read: ${String(cause)}`,
        }),
    }).pipe(
      Effect.orElseSucceed(
        (): ProgramIdentity => ({ name, executable: "", argv: [] }),
      ),
    )
  })
}
