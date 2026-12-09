const encoder = new TextEncoder()

export const SUPERVISOR_SCRIPT = `terminals_bash=$1
shift
terminals_fore=("$@")
if [ -e /dev/fd/0 ]; then terminals_fds=/dev/fd; else terminals_fds=/proc/self/fd; fi
terminals_saved=$(stty -g)
terminals_idle() {
  stty -icanon -echo -isig min 0 time 0
  cat >/dev/null
}
terminals_give() {
  trap '' TTOU
  (cd / && exec 3>&- 4>&- 5>&- /usr/bin/env -i PATH=/usr/bin:/bin "\${terminals_fore[@]}" "$1")
  trap ':' TTOU
}
trap ':' INT QUIT TSTP TTIN TTOU
terminals_self=$$
terminals_idle
printf 'ready %s\\n' "$terminals_self" >&3
while IFS= read -r -d '' terminals_kind <&3; do
  case $terminals_kind in
    run)
      IFS= read -r -d '' terminals_seq <&3
      IFS= read -r -d '' terminals_dir <&3
      IFS= read -r -d '' terminals_count <&3
      terminals_env=()
      terminals_i=0
      while [ "$terminals_i" -lt "$terminals_count" ]; do
        IFS= read -r -d '' terminals_value <&3
        terminals_env[$terminals_i]=$terminals_value
        terminals_i=$((terminals_i + 1))
      done
      IFS= read -r -d '' terminals_line <&3
      IFS= read -r -d '' terminals_restore <&3
      cat >/dev/null
      stty "$terminals_saved"
      set -m
      (IFS= read -r -n 1 terminals_go <&4; exec 3>&- 4>&- 6>&5; if [ "$terminals_fds" = /dev/fd ]; then exec 5< <(printf '%s' "$terminals_restore"); else exec 5<<<"$terminals_restore"; fi; unset terminals_restore; cd -- "$terminals_dir" && exec /usr/bin/env -i "\${terminals_env[@]}" BASH_ENV="$terminals_fds/5" "$terminals_bash" --norc --noprofile -c "$terminals_line") &
      terminals_pid=$!
      set +m
      terminals_give "$terminals_pid"
      printf 'started %s %s\\n' "$terminals_seq" "$terminals_pid" >&3
      ;;
    fg)
      IFS= read -r -d '' terminals_seq <&3
      IFS= read -r -d '' terminals_group <&3
      cat >/dev/null
      stty "$terminals_saved"
      terminals_give "$terminals_group"
      kill -CONT -- "-$terminals_group" 2>/dev/null
      printf 'started %s %s\\n' "$terminals_seq" "$terminals_group" >&3
      ;;
    back)
      IFS= read -r -d '' terminals_seq <&3
      IFS= read -r -d '' terminals_how <&3
      IFS= read -r -d '' terminals_child <&3
      terminals_give "$terminals_self"
      terminals_idle
      terminals_status=-
      if [ "$terminals_how" = ended ] && [ -n "$terminals_child" ]; then
        wait "$terminals_child" 2>/dev/null
        terminals_status=$?
      fi
      printf '%s %s %s\\n' "$terminals_how" "$terminals_seq" "$terminals_status" >&3
      ;;
    draw)
      IFS= read -r -d '' terminals_text <&3
      printf '%s' "$terminals_text"
      ;;
  esac
done
`

function fields(values: ReadonlyArray<string>) {
  return encoder.encode(values.map((value) => `${value}\u0000`).join(""))
}

export function runRequest(input: {
  readonly seq: number
  readonly folder: string
  readonly environment: ReadonlyArray<string>
  readonly line: string
  readonly restore: string
}) {
  return fields([
    "run",
    String(input.seq),
    input.folder,
    String(input.environment.length),
    ...input.environment,
    input.line,
    input.restore,
  ])
}

export function foregroundRequest(seq: number, group: number) {
  return fields(["fg", String(seq), String(group)])
}

export function backRequest(
  seq: number,
  how: "ended" | "stopped",
  child: number | null,
) {
  return fields(["back", String(seq), how, child === null ? "" : String(child)])
}

export function drawRequest(text: string) {
  return fields(["draw", text.replaceAll("\u0000", "")])
}

export type SupervisorEvent =
  | { readonly kind: "ready"; readonly pid: number }
  | { readonly kind: "started"; readonly seq: number; readonly pid: number }
  | {
      readonly kind: "ended" | "stopped"
      readonly seq: number
      readonly status: number | null
    }

export type InFrontEvent = Extract<
  SupervisorEvent,
  { readonly kind: "ended" | "stopped" }
>

export function supervisorEvent(line: string): SupervisorEvent | null {
  const [kind, first, second] = line.trim().split(" ")
  const number = (text: string | undefined) => {
    const value = Number(text)
    return text !== undefined && text !== "" && Number.isInteger(value)
      ? value
      : null
  }
  const one = number(first)
  const two = number(second)
  if (kind === "ready" && one !== null) return { kind, pid: one }
  if (kind === "started" && one !== null && two !== null)
    return { kind, seq: one, pid: two }
  if ((kind === "ended" || kind === "stopped") && one !== null)
    return { kind, seq: one, status: two }
  return null
}

const FIXED = new Set([
  "IFS",
  "PS0",
  "PS1",
  "PS2",
  "PS3",
  "PS4",
  "PROMPT_COMMAND",
  "PROMPT_DIRTRIM",
  "ENV",
  "SHELLOPTS",
  "INPUTRC",
  "LANG",
  "LANGUAGE",
  "CDPATH",
  "GLOBIGNORE",
  "EXECIGNORE",
  "FIGNORE",
  "FUNCNEST",
  "TMOUT",
  "POSIXLY_CORRECT",
  "HOSTFILE",
  "OPTARG",
  "OPTERR",
  "OPTIND",
  "PWD",
  "OLDPWD",
  "SHLVL",
  "PPID",
  "UID",
  "EUID",
  "GROUPS",
  "RANDOM",
  "SRANDOM",
  "SECONDS",
  "LINENO",
  "PIPESTATUS",
  "FUNCNAME",
  "DIRSTACK",
  "HISTCMD",
  "HOSTNAME",
  "HOSTTYPE",
  "MACHTYPE",
  "OSTYPE",
  "COLUMNS",
  "LINES",
  "REPLY",
  "TERM_PROGRAM_VERSION",
  "_",
])

const FIXED_PREFIXES = [
  "BASH",
  "LC_",
  "HIST",
  "MAIL",
  "COMP_",
  "EPOCH",
  "READLINE_",
  "__terminals_",
]

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u

export function carriesExcept(reserved: ReadonlyArray<string>) {
  const fixed = [...FIXED_PREFIXES, ...reserved]
  return (name: string) =>
    NAME.test(name) &&
    !FIXED.has(name) &&
    !fixed.some((prefix) => name.startsWith(prefix))
}

export type ShellState = {
  readonly folder: string
  readonly exported: Readonly<Record<string, string>>
  readonly plain: Readonly<Record<string, string>>
}

type Captured = {
  readonly status: number | null
  readonly folder: string | null
  readonly exported: Readonly<Record<string, string>>
  readonly plain: Readonly<Record<string, string>>
}

const TOKENS_KEPT = 1_000_000

function capturedOf(
  parts: ReadonlyArray<string>,
  carries: (name: string) => boolean,
): Captured | null {
  const exported = new Set<string>()
  const arrays = new Set<string>()
  const values = new Map<string, string>()
  let status: number | null = null
  let folder: string | null = null
  let index = 0
  while (index < parts.length) {
    const kind = parts[index]
    const name = parts[index + 1] ?? ""
    if (kind === "status") {
      const value = Number(name)
      status = Number.isInteger(value) ? value : null
      index += 2
    } else if (kind === "cwd") {
      folder = name
      index += 2
    } else if (kind === "x") {
      exported.add(name)
      index += 2
    } else if (kind === "a") {
      arrays.add(name)
      index += 2
    } else if (kind === "v") {
      values.set(name, parts[index + 2] ?? "")
      index += 3
    } else return null
  }
  if (folder === null) return null
  const kept: Record<string, string> = {}
  const plain: Record<string, string> = {}
  for (const [name, value] of values) {
    if (!carries(name) || arrays.has(name)) continue
    if (exported.has(name)) kept[name] = value
    else plain[name] = value
  }
  return { status, folder, exported: kept, plain }
}

const FIELDS_AFTER = new Map([
  ["status", 1],
  ["cwd", 1],
  ["x", 1],
  ["a", 1],
  ["v", 2],
])

export class CaptureFrames {
  private rest = ""
  private tokens: Array<string> = []
  private readonly expected = new Map<number, string>()
  private readonly found = new Map<number, Captured | null>()
  private readonly carries: (name: string) => boolean

  constructor(carries: (name: string) => boolean) {
    this.carries = carries
  }

  expect(seq: number, nonce: string) {
    this.expected.set(seq, nonce)
  }

  arrived(seq: number) {
    return this.found.has(seq)
  }

  take(seq: number) {
    if (!this.found.has(seq)) return undefined
    const captured = this.found.get(seq) ?? null
    this.found.delete(seq)
    this.expected.delete(seq)
    return captured
  }

  forget(seq: number) {
    this.expected.delete(seq)
    this.found.delete(seq)
  }

  feed(text: string) {
    const parts = `${this.rest}${text}`.split("\u0000")
    this.rest = parts.pop() ?? ""
    if (this.rest.length > TOKENS_KEPT) this.rest = ""
    this.tokens.push(...parts)
    if (this.tokens.length > TOKENS_KEPT) this.tokens = []
    this.scan()
  }

  private scan() {
    while (true) {
      const begin = this.tokens.indexOf("begin")
      if (begin < 0) {
        this.tokens = []
        return
      }
      if (begin > 0) this.tokens.splice(0, begin)
      if (this.tokens.length < 3) return
      const seq = Number(this.tokens[1])
      const nonce = this.tokens[2] ?? ""
      if (this.expected.get(seq) !== nonce || this.found.has(seq)) {
        this.tokens.splice(0, 1)
        continue
      }
      let index = 3
      let ended: boolean | null = null
      while (index < this.tokens.length) {
        const kind = this.tokens[index] ?? ""
        if (kind === "end") {
          if (index + 1 >= this.tokens.length) break
          ended = this.tokens[index + 1] === nonce
          break
        }
        const after = FIELDS_AFTER.get(kind)
        if (after === undefined) {
          ended = false
          break
        }
        index += 1 + after
      }
      if (ended === null) return
      this.found.set(
        seq,
        ended ? capturedOf(this.tokens.slice(3, index), this.carries) : null,
      )
      this.tokens.splice(0, ended ? index + 2 : 3)
    }
  }
}

function quotedForShell(value: string) {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

export function restoreScript(
  state: ShellState,
  seq: number,
  nonce: string,
  carries: (name: string) => boolean,
) {
  return [
    "exec 5<&-",
    "unset BASH_ENV",
    ...Object.entries(state.plain)
      .filter(([name]) => carries(name))
      .map(([name, value]) => `${name}=${quotedForShell(value)}`),
    "__terminals_trailer() {",
    "  __terminals_s=$?",
    "  set +eu +o pipefail 2>/dev/null",
    "  set +f",
    "  IFS=$' \\t\\n'",
    "  {",
    `    builtin printf 'begin\\0%s\\0%s\\0status\\0%s\\0cwd\\0%s\\0' ${String(seq)} ${nonce} "$__terminals_s" "$PWD"`,
    `    for __terminals_n in $(builtin compgen -A export); do builtin printf 'x\\0%s\\0' "$__terminals_n"; done`,
    `    for __terminals_n in $(builtin compgen -A arrayvar); do builtin printf 'a\\0%s\\0' "$__terminals_n"; done`,
    `    for __terminals_n in $(builtin compgen -A variable); do builtin printf 'v\\0%s\\0%s\\0' "$__terminals_n" "\${!__terminals_n}"; done`,
    `    builtin printf 'end\\0%s\\0' ${nonce}`,
    "  } >&6 2>/dev/null",
    "}",
    "trap __terminals_trailer EXIT",
    "",
  ].join("\n")
}

export function jobEnvironment(
  state: ShellState,
  fixed: Readonly<Record<string, string>>,
  carries: (name: string) => boolean,
) {
  const environment: Record<string, string> = {}
  for (const [name, value] of Object.entries(state.exported))
    if (carries(name)) environment[name] = value
  for (const [name, value] of Object.entries(fixed))
    if (!carries(name)) environment[name] = value
  return Object.entries(environment).map(([name, value]) => `${name}=${value}`)
}

export const LOGIN_NAMES = [
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "PATH",
] as const

const USED = /\$(?:\{[#!]?([A-Za-z_][A-Za-z0-9_]*)|([A-Za-z_][A-Za-z0-9_]*))/gu

const IDENTIFIER = /[A-Za-z_][A-Za-z0-9_]*/gu

const ARITHMETIC = [
  /\$\(\(([\s\S]*?)\)\)/gu,
  /\(\(([\s\S]*?)\)\)/gu,
  /\$\[([\s\S]*?)\]/gu,
  /[A-Za-z_][A-Za-z0-9_]*\[([^\]\n]*)\]/gu,
  /\$\{[A-Za-z_][A-Za-z0-9_]*:([^}]*)\}/gu,
  /\$\{!([A-Za-z_][A-Za-z0-9_]*)/gu,
  /(?:^|[\s;&|(])let\s+([^;&|\n]*)/gu,
]

const ARITHMETIC_TEST = /\[\[([\s\S]*?)\]\]/gu

const COMPARES = /\s-(?:eq|ne|lt|le|gt|ge)\s/u

function arithmeticNames(line: string) {
  const names = new Set<string>()
  const add = (text: string) => {
    for (const name of text.matchAll(IDENTIFIER)) names.add(name[0])
  }
  for (const pattern of ARITHMETIC)
    for (const match of line.matchAll(pattern)) add(match[1] ?? "")
  for (const match of line.matchAll(ARITHMETIC_TEST))
    if (COMPARES.test(match[1] ?? "")) add(match[1] ?? "")
  return names
}

const REACHED_DEPTH = 8

export function variablesUsed(line: string, state: ShellState) {
  const used = new Map<
    string,
    { readonly value: string; readonly bare: boolean }
  >()
  const valueOf = (name: string) => state.plain[name] ?? state.exported[name]
  for (const match of line.matchAll(USED)) {
    const name = match[1] ?? match[2] ?? ""
    const value = valueOf(name)
    if (value !== undefined && !used.has(name))
      used.set(name, { value, bare: false })
  }
  let reached = [...arithmeticNames(line)]
  for (let depth = 0; depth < REACHED_DEPTH && reached.length > 0; depth += 1) {
    const next: Array<string> = []
    for (const name of reached) {
      const value = valueOf(name)
      if (value === undefined || used.has(name)) continue
      used.set(name, { value, bare: true })
      for (const inner of value.matchAll(IDENTIFIER)) next.push(inner[0])
    }
    reached = next
  }
  return used
}

export type JobCommand =
  | { readonly kind: "jobs" }
  | { readonly kind: "fg" | "bg" | "wait"; readonly job: number | null }
  | { readonly kind: "kill"; readonly words: ReadonlyArray<string> }

const JOB_SPEC = /^%(\d+|%|\+|-)$/u

function jobSpec(word: string) {
  const found = JOB_SPEC.exec(word)
  if (found === null) return undefined
  const named = found[1] ?? ""
  return /^\d+$/u.test(named) ? Number(named) : null
}

export function jobCommand(line: string): JobCommand | null {
  const words = line.trim().split(/[ \t]+/u)
  const [verb, ...rest] = words
  if (verb === "jobs" && rest.every((word) => /^-[lp]+$/u.test(word)))
    return { kind: "jobs" }
  if (verb === "fg" || verb === "bg" || verb === "wait") {
    if (rest.length === 0) return { kind: verb, job: null }
    const [only] = rest
    if (rest.length !== 1 || only === undefined) return null
    const spec = jobSpec(only)
    return spec === undefined ? null : { kind: verb, job: spec }
  }
  if (
    verb === "kill" &&
    rest.some((word) => jobSpec(word) !== undefined) &&
    rest.every((word) => /^[A-Za-z0-9%+_-]+$/u.test(word))
  )
    return { kind: "kill", words: rest }
  return null
}

type JobEntry = {
  readonly n: number
  readonly group: number
  readonly state: "running" | "stopped"
}

export function pickJob<J extends JobEntry>(
  jobs: ReadonlyArray<J>,
  job: number | null,
  stoppedOnly: boolean,
) {
  const candidates = jobs.filter(
    (found) => !stoppedOnly || found.state === "stopped",
  )
  return job === null
    ? candidates.at(-1)
    : candidates.find((found) => found.n === job)
}

export function killLine(
  jobs: ReadonlyArray<JobEntry>,
  words: ReadonlyArray<string>,
) {
  const resolved: Array<string> = []
  let dashed = words.includes("--")
  for (const word of words) {
    const spec = jobSpec(word)
    if (spec === undefined) {
      resolved.push(word)
      continue
    }
    const job = pickJob(jobs, spec, false)
    if (job === undefined) return null
    if (!dashed) {
      resolved.push("--")
      dashed = true
    }
    resolved.push(`-${String(job.group)}`)
  }
  return `kill ${resolved.join(" ")}`
}
