import type { ProgramIdentity } from "#terminals/processes"
import {
  Deferred,
  Duration,
  Effect,
  FileSystem,
  Option,
  Path,
  Semaphore,
  Stream,
} from "effect"

const SHELLS = new Set([
  "bash",
  "rbash",
  "sh",
  "zsh",
  "fish",
  "dash",
  "ash",
  "ksh",
  "mksh",
  "oksh",
  "loksh",
  "yash",
  "posh",
  "tcsh",
  "csh",
  "nu",
  "xonsh",
  "elvish",
  "pwsh",
  "powershell",
  "busybox",
  "toybox",
  "osh",
  "ysh",
  "oil",
  "rc",
  "es",
])

const READERS = new Set([
  ...SHELLS,
  "python",
  "pypy",
  "ipython",
  "bpython",
  "ptpython",
  "jupyter",
  "node",
  "bun",
  "deno",
  "ruby",
  "irb",
  "pry",
  "perl",
  "re.pl",
  "php",
  "psysh",
  "lua",
  "luajit",
  "r",
  "rscript",
  "julia",
  "ghci",
  "ghc",
  "stack",
  "cabal",
  "erl",
  "iex",
  "elixir",
  "scala",
  "amm",
  "sbcl",
  "clisp",
  "ecl",
  "guile",
  "racket",
  "racosh",
  "chez",
  "scheme",
  "petite",
  "ocaml",
  "utop",
  "jshell",
  "kotlinc",
  "groovysh",
  "clojure",
  "clj",
  "lein",
  "swift",
  "tclsh",
  "wish",
  "expect",
  "octave",
  "matlab",
  "maxima",
  "gnuplot",
  "dc",
  "rlwrap",
  "gdb",
  "lldb",
  "pdb",
  "jdb",
  "dlv",
  "ssh",
  "mosh",
  "mosh-client",
  "telnet",
  "nc",
  "ncat",
  "netcat",
  "socat",
  "sftp",
  "ftp",
  "lftp",
  "tftp",
  "su",
  "doas",
  "runuser",
  "script",
  "chroot",
  "nsenter",
  "unshare",
  "psql",
  "mysql",
  "mariadb",
  "sqlite3",
  "sqlite",
  "duckdb",
  "clickhouse-client",
  "redis-cli",
  "valkey-cli",
  "mongosh",
  "mongo",
  "cqlsh",
  "sqlcmd",
  "usql",
  "litecli",
  "pgcli",
  "mycli",
  "tmux",
  "screen",
  "zellij",
  "dtach",
  "abduco",
  "rex",
  "herdr",
  "ranger",
  "nnn",
  "mc",
  "lf",
  "vifm",
  "yazi",
  "w3m",
  "lynx",
  "links",
  "elinks",
])

const READERS_WHEN = new Map<string, (argv: ReadonlyArray<string>) => boolean>([
  [
    "sudo",
    (argv) =>
      argv.length <= 1 ||
      argv.some(
        (word) =>
          /^-[A-Za-z]*[si]/u.test(word) ||
          word === "--shell" ||
          word === "--login",
      ),
  ],
  ...["docker", "podman", "nerdctl", "lima", "colima"].map(
    (name) =>
      [
        name,
        (argv: ReadonlyArray<string>) =>
          argv.some(
            (word) =>
              word === "exec" ||
              word === "run" ||
              word === "attach" ||
              word === "shell",
          ),
      ] as const,
  ),
  [
    "kubectl",
    (argv) =>
      argv.some(
        (word) =>
          word === "exec" ||
          word === "attach" ||
          word === "run" ||
          word === "debug",
      ),
  ],
  ["nix", (argv) => argv.includes("repl") || argv.includes("shell")],
  [
    "clickhouse",
    (argv) =>
      argv.length <= 1 ||
      argv.some((word) => word === "client" || word === "local"),
  ],
  ["flatpak", (argv) => argv.includes("run") || argv.includes("enter")],
  ["machinectl", (argv) => argv.includes("shell") || argv.includes("login")],
])

export type Escapes = {
  readonly resets: string
  readonly forms: (command: string) => boolean
  readonly entered?: (command: string) => boolean
}

const VIM_EX_ESCAPE =
  /:[\s\d%.$,;'<>+\-/?\\&*]*(?:!|(?:sh(?:ell)?|te(?:rminal)?|py(?:thon)?3?|pyx|python3|lua(?:do|file)?|perl(?:do)?|ru(?:by)?|rubydo|so(?:urce)?)(?![A-Za-z])|r(?:ead)?\s*!|w(?:rite)?\s+!)/u

const VIM_SYSTEM_CALL = /:.*\bsystem(?:list)?\s*\(/u

const VIM_EXPRESSION_REGISTER = "\u0012="

function vimEntersExMode(command: string) {
  return !command.includes(":") && command.includes("Q")
}

const VIM_ESCAPES: Escapes = {
  resets: "\u001b\r\n",
  forms: (command) =>
    VIM_EX_ESCAPE.test(command) ||
    VIM_SYSTEM_CALL.test(command) ||
    command.includes(VIM_EXPRESSION_REGISTER) ||
    vimEntersExMode(command) ||
    (!command.includes(":") && command.includes("!")),
  entered: vimEntersExMode,
}

const PAGER_ESCAPES: Escapes = {
  resets: "\u001b\r\n",
  forms: (command) => /[!|v]/u.test(command),
}

const EMACS_ESCAPES: Escapes = {
  resets: "\r\n",
  forms: (command) => /\u001b[!&x:|]/u.test(command),
}

const containing = (triggers: string): Escapes => ({
  resets: "\u001b\r\n",
  forms: (command) => triggers.split("").some((char) => command.includes(char)),
})

const ANY_INPUT: Escapes = { resets: "", forms: () => true }

const VIM_NAMES = new Set([
  "vi",
  "vim",
  "nvim",
  "view",
  "vimdiff",
  "rvim",
  "rview",
  "gvim",
  "evim",
  "ex",
  "vimx",
  "gview",
  "nvi",
  "elvis",
  "vile",
])

const VIM_EX_FLAG = /^-[A-Za-z]*[eE][A-Za-z]*$/u

const ESCAPES = new Map<string, Escapes>([
  ...[...VIM_NAMES].map((name) => [name, VIM_ESCAPES] as const),
  ...["less", "more", "most", "man", "pager", "lv", "pg", "bat"].map(
    (name) => [name, PAGER_ESCAPES] as const,
  ),
  ...["emacs", "emacs-nox", "emacsclient", "mg", "zile", "jed"].map(
    (name) => [name, EMACS_ESCAPES] as const,
  ),
  ...["nano", "rnano", "pico"].map(
    (name) => [name, containing("\u0012\u0014")] as const,
  ),
  ["micro", containing("\u0005\u0002")],
  ...["ed", "red"].map((name) => [name, containing("!")] as const),
  ...["mail", "mailx", "s-nail"].map(
    (name) => [name, containing("!|~")] as const,
  ),
  ...["mutt", "neomutt"].map((name) => [name, containing("!|:")] as const),
  ["tig", containing("!:")],
  ...["joe", "kak", "hx", "helix"].map((name) => [name, ANY_INPUT] as const),
])

const SEARCHED_FOLDERS = [
  "/bin",
  "/usr/bin",
  "/usr/local/bin",
  "/opt/homebrew/bin",
  "/sbin",
  "/usr/sbin",
]

const FOLDERS_SEARCHED_AT_MOST = 64

const HASHED_AT_MOST = 256 * 1024 * 1024
const HASH_AWAITED_AT_MOST = Duration.seconds(2)

const HASH_CHUNK_BYTES = 1024 * 1024

function stemOf(name: string) {
  return name
    .toLowerCase()
    .replace(/\.(exe|bin)$/u, "")
    .replace(/[0-9][0-9.]*$/u, "")
    .replace(/[-.]$/u, "")
}

function namesOf(word: string) {
  const base = word.slice(word.lastIndexOf("/") + 1).replace(/^-/u, "")
  if (base === "") return []
  const lower = base.toLowerCase()
  const beforeDot = lower.includes(".")
    ? lower.slice(0, lower.indexOf("."))
    : ""
  return [
    lower,
    stemOf(lower),
    ...(beforeDot === "" ? [] : [beforeDot, stemOf(beforeDot)]),
  ].filter((name) => name !== "")
}

function knownName(name: string) {
  return (
    READERS.has(name) ||
    READERS_WHEN.has(name) ||
    ESCAPES.has(name) ||
    name === "clickhouse"
  )
}

type Interpreter = {
  readonly code: string
  readonly module: string
  readonly readerModules: ReadonlySet<string>
  readonly codeWords: ReadonlySet<string>
  readonly interactive: string
  readonly interactiveWords: ReadonlySet<string>
  readonly value: string
  readonly valueWords: ReadonlySet<string>
  readonly readers: ReadonlySet<string>
}

const interpreter = (input: {
  readonly code?: string
  readonly module?: string
  readonly readerModules?: ReadonlyArray<string>
  readonly codeWords?: ReadonlyArray<string>
  readonly interactive?: string
  readonly interactiveWords?: ReadonlyArray<string>
  readonly value?: string
  readonly valueWords?: ReadonlyArray<string>
  readonly readers?: ReadonlyArray<string>
}): Interpreter => ({
  code: input.code ?? "",
  module: input.module ?? "",
  readerModules: new Set(input.readerModules ?? []),
  codeWords: new Set(input.codeWords ?? []),
  interactive: input.interactive ?? "",
  interactiveWords: new Set(input.interactiveWords ?? []),
  value: input.value ?? "",
  valueWords: new Set(input.valueWords ?? []),
  readers: new Set(input.readers ?? []),
})

const SHELL_ARGUMENTS = interpreter({
  code: "c",
  codeWords: ["--command", "--commands", "-command", "-Command"],
  interactive: "is",
  interactiveWords: ["--interactive"],
  value: "oO",
  valueWords: ["--rcfile", "--init-file", "+o", "+O"],
})

const INTERPRETERS = new Map<string, Interpreter>([
  ...["python", "pypy"].map(
    (name) =>
      [
        name,
        interpreter({
          code: "cm",
          module: "m",
          readerModules: ["pdb", "code", "asyncio"],
          interactive: "i",
          value: "WX",
          valueWords: ["--check-hash-based-pycs"],
        }),
      ] as const,
  ),
  [
    "node",
    interpreter({
      code: "ep",
      codeWords: ["--eval", "--print", "--test", "--run"],
      interactive: "i",
      interactiveWords: ["--interactive"],
      value: "rC",
      valueWords: [
        "--require",
        "--import",
        "--loader",
        "--experimental-loader",
        "--conditions",
        "--env-file",
        "--title",
        "--input-type",
        "--inspect-port",
      ],
      readers: ["inspect", "debug"],
    }),
  ],
  [
    "bun",
    interpreter({
      code: "e",
      codeWords: ["--eval", "--print"],
      value: "r",
      valueWords: ["--preload", "--require", "--cwd", "--config", "--env-file"],
      readers: ["repl"],
    }),
  ],
  [
    "deno",
    interpreter({
      code: "e",
      codeWords: ["--eval"],
      value: "c",
      valueWords: ["--config", "--import-map", "--location"],
      readers: ["repl"],
    }),
  ],
  [
    "ruby",
    interpreter({
      code: "e",
      value: "IrEC",
      valueWords: ["--encoding"],
    }),
  ],
  ["perl", interpreter({ code: "eE", value: "IMm", interactive: "d" })],
  [
    "php",
    interpreter({
      code: "rRBEF",
      interactive: "a",
      value: "cdz",
      valueWords: ["--php-ini", "--define"],
    }),
  ],
  ...["lua", "luajit"].map(
    (name) =>
      [name, interpreter({ code: "e", interactive: "i", value: "l" })] as const,
  ),
  [
    "julia",
    interpreter({
      code: "eE",
      codeWords: ["--eval", "--print"],
      interactive: "iL",
      interactiveWords: ["--interactive", "--load"],
      value: "tpJ",
      valueWords: ["--threads", "--procs", "--sysimage", "--project"],
    }),
  ],
  ...["r", "rscript"].map(
    (name) =>
      [
        name,
        interpreter({
          code: "e",
          interactive: "i",
          interactiveWords: ["--interactive"],
          valueWords: ["--file"],
        }),
      ] as const,
  ),
  ["tclsh", interpreter({})],
  ["elixir", interpreter({ code: "e", codeWords: ["--eval"], value: "r" })],
  ["scala", interpreter({ code: "e" })],
  ["swift", interpreter({ code: "e", readers: ["repl"] })],
  ["guile", interpreter({ code: "c", value: "L" })],
  ["racket", interpreter({ code: "e", interactive: "i" })],
  ["ocaml", interpreter({})],
  [
    "sbcl",
    interpreter({ codeWords: ["--script"], valueWords: ["--eval", "--load"] }),
  ],
])

function readsCommandLines(
  arguments_: Interpreter,
  argv: ReadonlyArray<string>,
) {
  let program = false
  let interactive = false
  for (let at = 1; at < argv.length; at += 1) {
    const word = argv[at] ?? ""
    if (word === "-") return true
    if (word === "--") {
      program = program || at + 1 < argv.length
      break
    }
    if (arguments_.interactiveWords.has(word)) {
      interactive = true
      continue
    }
    if (arguments_.codeWords.has(word)) {
      program = true
      at += 1
      continue
    }
    if (arguments_.valueWords.has(word)) {
      at += 1
      continue
    }
    if (word.startsWith("--") || (word.startsWith("-") && word.includes("=")))
      continue
    if (/^[-+][A-Za-z0-9]+$/u.test(word) && !word.startsWith("+")) {
      const letters = word.slice(1)
      for (let index = 0; index < letters.length; index += 1) {
        const letter = letters[index] ?? ""
        if (arguments_.interactive.includes(letter)) interactive = true
        if (arguments_.code.includes(letter)) {
          const value =
            index === letters.length - 1
              ? (argv[at + 1] ?? "")
              : letters.slice(index + 1)
          if (
            letter === arguments_.module &&
            arguments_.readerModules.has(value)
          )
            return true
          program = true
          if (index === letters.length - 1) at += 1
          break
        }
        if (arguments_.value.includes(letter)) {
          if (index === letters.length - 1) at += 1
          break
        }
      }
      continue
    }
    if (word.startsWith("+")) continue
    if (arguments_.readers.has(word)) return true
    program = true
    break
  }
  return interactive || !program
}

function vimReadsExCommands(argv: ReadonlyArray<string>) {
  return (
    namesOf(argv[0] ?? "").includes("ex") ||
    argv.slice(1).some((word) => VIM_EX_FLAG.test(word))
  )
}

function readsAs(name: string, argv: ReadonlyArray<string>) {
  if (VIM_NAMES.has(name)) return vimReadsExCommands(argv)
  if (SHELLS.has(name)) return readsCommandLines(SHELL_ARGUMENTS, argv)
  const parsed = INTERPRETERS.get(name)
  if (parsed !== undefined) return readsCommandLines(parsed, argv)
  if (READERS.has(name)) return true
  const when = READERS_WHEN.get(name)
  return when !== undefined && (argv.length === 0 || when(argv))
}

type InstalledProgram = {
  readonly path: string
  readonly name: string
  readonly dev: bigint
  readonly ino: bigint
  readonly size: number
}

export type MemberVerdict = {
  readonly program: string
  readonly reader: "reads" | "unchecked" | null
  readonly escapes: ReadonlyArray<Escapes> | null
}

type FileKey = {
  readonly key: string
}

const installedBySearch = new Map<string, ReadonlyArray<InstalledProgram>>()

const hashes = new Map<string, string>()

const hashing = new Map<string, Deferred.Deferred<void>>()

const hashTurn = Semaphore.makeUnsafe(1)

export const installedPrograms = (searchPath: string) =>
  Effect.gen(function* () {
    const cached = installedBySearch.get(searchPath)
    if (cached !== undefined) return cached
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const folders = [
      ...new Set([
        ...searchPath.split(":").filter((entry) => path.isAbsolute(entry)),
        ...SEARCHED_FOLDERS,
      ]),
    ].slice(0, FOLDERS_SEARCHED_AT_MOST)
    const found = new Map<string, InstalledProgram>()
    for (const folder of folders) {
      const entries = yield* fileSystem
        .readDirectory(folder)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
      for (const entry of entries) {
        const names = namesOf(entry).filter(knownName)
        const name = names[0]
        if (name === undefined) continue
        const real = yield* fileSystem
          .realPath(path.join(folder, entry))
          .pipe(Effect.orElseSucceed(() => null))
        if (real === null || found.has(real)) continue
        const info = yield* fileSystem
          .stat(real)
          .pipe(Effect.orElseSucceed(() => null))
        if (info === null || info.type !== "File") continue
        found.set(real, {
          path: real,
          name,
          dev: info.dev,
          ino: Option.getOrElse(info.ino, () => -1n),
          size: Number(info.size),
        })
      }
    }
    const programs = [...found.values()]
    installedBySearch.set(searchPath, programs)
    return programs
  })

const fileKeyOf = (file: string) =>
  Effect.tryPromise(() => Bun.file(file).stat()).pipe(
    Effect.map(
      (info): FileKey => ({
        key: [
          String(info.dev),
          String(info.ino),
          String(info.size),
          String(info.mtimeMs),
          String(info.ctimeMs),
        ].join(":"),
      }),
    ),
    Effect.orElseSucceed(() => null),
  )

const hashFile = (file: string, key: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const hasher = new Bun.CryptoHasher("sha256")
    yield* fileSystem
      .stream(file, { chunkSize: HASH_CHUNK_BYTES })
      .pipe(
        Stream.runForEach((chunk) => Effect.sync(() => hasher.update(chunk))),
      )
    hashes.set(key, hasher.digest("hex"))
  }).pipe(
    hashTurn.withPermits(1),
    Effect.ensuring(
      Effect.sync(() => {
        const done = hashing.get(key)
        hashing.delete(key)
        if (done !== undefined) Deferred.doneUnsafe(done, Effect.void)
      }),
    ),
    Effect.orElseSucceed(() => undefined),
  )

const hashKnown = (file: string, found: FileKey) =>
  Effect.gen(function* () {
    const known = hashes.get(found.key)
    if (known !== undefined) return known
    let done = hashing.get(found.key)
    if (done === undefined) {
      done = Deferred.makeUnsafe<void>()
      hashing.set(found.key, done)
      yield* hashFile(file, found.key).pipe(Effect.forkDetach)
    }
    yield* Deferred.await(done).pipe(
      Effect.timeout(HASH_AWAITED_AT_MOST),
      Effect.ignore,
    )
    return hashes.get(found.key) ?? null
  })

type InstalledMatch = {
  readonly names: ReadonlyArray<string>
  readonly unchecked: boolean
}

const NO_MATCH: InstalledMatch = { names: [], unchecked: false }

const installedMatch = (
  executable: string,
  installed: ReadonlyArray<InstalledProgram>,
) =>
  Effect.gen(function* () {
    if (executable === "") return NO_MATCH
    const fileSystem = yield* FileSystem.FileSystem
    const info = yield* fileSystem
      .stat(executable)
      .pipe(Effect.orElseSucceed(() => null))
    if (info === null || info.type !== "File") return NO_MATCH
    const ino = Option.getOrElse(info.ino, () => -1n)
    const size = Number(info.size)
    const names = new Set<string>()
    for (const program of installed)
      if (ino !== -1n && program.dev === info.dev && program.ino === ino)
        names.add(program.name)
    const sameSize = installed.filter(
      (program) => program.size === size && !names.has(program.name),
    )
    if (sameSize.length === 0) return { names: [...names], unchecked: false }
    if (size > HASHED_AT_MOST) {
      for (const program of sameSize) names.add(program.name)
      return { names: [...names], unchecked: false }
    }
    const mine = yield* fileKeyOf(executable)
    if (mine === null) return { names: [...names], unchecked: true }
    const mineHash = yield* hashKnown(executable, mine)
    let unchecked = mineHash === null
    for (const program of sameSize) {
      const theirs = yield* fileKeyOf(program.path)
      if (theirs === null) continue
      const theirHash = yield* hashKnown(program.path, theirs)
      if (theirHash === null) unchecked = true
      else if (theirHash === mineHash) names.add(program.name)
    }
    const found: InstalledMatch = { names: [...names], unchecked }
    return found
  })

export const judgeMember = (
  identity: ProgramIdentity,
  installed: ReadonlyArray<InstalledProgram>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const real =
      identity.executable === ""
        ? ""
        : yield* fileSystem
            .realPath(identity.executable)
            .pipe(Effect.orElseSucceed(() => identity.executable))
    const named = [
      real,
      identity.executable,
      identity.argv[0] ?? "",
      identity.name,
    ]
      .filter((word) => word !== "")
      .flatMap((word) => namesOf(word).filter(knownName))
    const matched = yield* installedMatch(real, installed)
    const names = [...new Set([...named, ...matched.names])]
    const program =
      identity.name === "" ? (names[0] ?? "a program") : identity.name
    const escapes = [
      ...new Set(names.flatMap((name) => ESCAPES.get(name) ?? [])),
    ]
    const verdict: MemberVerdict = {
      program,
      reader: names.some((name) => readsAs(name, identity.argv))
        ? "reads"
        : matched.unchecked
          ? "unchecked"
          : null,
      escapes: escapes.length === 0 ? null : escapes,
    }
    return verdict
  })

function commandsIn(escapes: Escapes, text: string) {
  if (escapes.resets === "") return [text]
  const commands: Array<string> = []
  let command = ""
  for (const char of text) {
    if (!escapes.resets.includes(char)) {
      command += char
      continue
    }
    commands.push(command)
    command = ""
  }
  commands.push(command)
  return commands
}

function enteredBefore(found: Escapes, typed: string, sending: string) {
  const entered = found.entered
  return (
    entered !== undefined &&
    commandsIn(found, `${typed}${sending}`).some(entered)
  )
}

export function formsEscape(
  escapes: ReadonlyArray<Escapes>,
  typed: string,
  sending: string,
) {
  return escapes.some(
    (found) =>
      commandsIn(
        found,
        `${commandsIn(found, typed).at(-1) ?? ""}${sending}`,
      ).some(found.forms) || enteredBefore(found, typed, sending),
  )
}
