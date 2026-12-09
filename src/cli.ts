import { BunRuntime, BunServices } from "@effect/platform-bun"
import { attachHere } from "#terminals/attach"
import {
  commandChannel,
  type HostLink,
  linkOver,
  localChannel,
  pipeToLocal,
} from "#terminals/client"
import { loadEngine } from "#terminals/engine"
import { ENGINE_FILE } from "#terminals/engine-file"
import { type Fleet, LOCAL_HOST, makeFleet } from "#terminals/fleet"
import { runMcp } from "#terminals/mcp"
import { COMMAND, VERSION } from "#terminals/name"
import { placesOf } from "#terminals/places"
import { giveTerminal } from "#terminals/processes"
import { serveHost } from "#terminals/serve"
import type { ShellKind } from "#terminals/service"
import { Data, Effect, FileSystem, Path, Schema } from "effect"

class UsageError extends Data.TaggedError("UsageError")<{
  readonly message: string
}> {}

const USAGE = `${COMMAND} ${VERSION}: real terminals for coding agents and the people beside them.

  ${COMMAND} mcp [--shell login|prompt]         an MCP server on stdin and stdout
  ${COMMAND} ls [--json]                        list the open terminals
  ${COMMAND} open [--label L] [--folder F] [--shell login|prompt] [--on HOST] [command...]
                                               flags go before the command; the rest is the command
  ${COMMAND} attach <id or label> [--takeover]  watch a terminal; your first key takes it; Ctrl-] detaches
  ${COMMAND} read <id or label> [--lines N]
  ${COMMAND} send <id or label> [text] [--key K]...
  ${COMMAND} wait <id or label> --for text|prompt|exit|quiet [--text T] [--seconds S]
  ${COMMAND} close <id or label>
  ${COMMAND} serve [--idle-seconds N]           the host that holds the terminals (started on demand)
  ${COMMAND} pipe                               connect stdin and stdout to this machine's host

  --via <command>       reach the host through a command, e.g. --via "ssh box ${COMMAND} pipe"
  --host <name>=<command>  add a host reached through a command; ids on it start with <name>:
`

type Parsed = {
  readonly command: string
  readonly words: ReadonlyArray<string>
  readonly flags: ReadonlyMap<string, ReadonlyArray<string>>
}

const VALUED = new Set([
  "--via",
  "--host",
  "--label",
  "--folder",
  "--shell",
  "--lines",
  "--key",
  "--for",
  "--text",
  "--seconds",
  "--idle-seconds",
  "--on",
])

function parse(argv: ReadonlyArray<string>): Parsed {
  const flags = new Map<string, Array<string>>()
  const words: Array<string> = []
  let command = ""
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index] ?? ""
    if (word === "--" && command !== "") {
      words.push(...argv.slice(index + 1))
      break
    }
    if (command === "open" && words.length > 0) {
      words.push(word)
      continue
    }
    if (word.startsWith("--")) {
      const equals = word.indexOf("=")
      const name = equals > 0 ? word.slice(0, equals) : word
      const given =
        equals > 0
          ? word.slice(equals + 1)
          : VALUED.has(name)
            ? (argv[(index += 1)] ?? "")
            : "true"
      flags.set(name, [...(flags.get(name) ?? []), given])
      continue
    }
    if (command === "") command = word
    else words.push(word)
  }
  return { command, words, flags }
}

const PLAIN_WORD = /^[\w@%+=:,./-]+$/u

const shellWord = (word: string) =>
  PLAIN_WORD.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`

const flag = (parsed: Parsed, name: string) => parsed.flags.get(name)?.at(-1)

const shellOf = (parsed: Parsed): ShellKind =>
  flag(parsed, "--shell") === "prompt" ? "prompt" : "login"

const compiled = import.meta.path.startsWith("/$bunfs/")

const selfCommand = (sub: string) =>
  compiled
    ? [process.execPath, sub]
    : [process.execPath, "--no-env-file", import.meta.path, sub]

const environment = () => {
  const kept: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env))
    if (value !== undefined) kept[name] = value
  return kept
}

const linksOf = (parsed: Parsed) =>
  Effect.gen(function* () {
    const places = yield* placesOf(process.env)
    const context = yield* Effect.context<FileSystem.FileSystem>()
    const links: Array<HostLink> = []
    const via = flag(parsed, "--via")
    if (via !== undefined)
      links.push(
        linkOver({
          name: LOCAL_HOST,
          local: false,
          reach: via,
          connect: commandChannel(via),
        }),
      )
    else
      links.push(
        linkOver({
          name: LOCAL_HOST,
          local: true,
          reach: undefined,
          connect: localChannel({
            places,
            start: selfCommand("serve"),
            environment: environment(),
          }).pipe(Effect.provideContext(context)),
        }),
      )
    for (const given of parsed.flags.get("--host") ?? []) {
      const equals = given.indexOf("=")
      const name = given.slice(0, Math.max(0, equals))
      if (equals <= 0 || name === LOCAL_HOST)
        return yield* new UsageError({
          message: `--host takes <name>=<command>, with a name other than ${LOCAL_HOST}, as --host box="ssh box ${COMMAND} pipe".`,
        })
      const reach = given.slice(equals + 1)
      links.push(
        linkOver({ name, local: false, reach, connect: commandChannel(reach) }),
      )
    }
    return makeFleet(links)
  })

const needsRef = (parsed: Parsed) => {
  const ref = parsed.words[0]
  return ref === undefined
    ? Effect.fail(
        new UsageError({
          message: `${COMMAND} ${parsed.command} needs a terminal's id or label.`,
        }),
      )
    : Effect.succeed(ref)
}

const printed = (text: string) =>
  Effect.sync(() => {
    process.stdout.write(text.endsWith("\n") ? text : `${text}\n`)
  })

const failedWith = (code: number) =>
  Effect.sync(() => {
    process.exitCode = code
  })

const withFleet = <A, E, R>(
  parsed: Parsed,
  use: (fleet: Fleet) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(linksOf(parsed), use, (fleet) =>
    Effect.sync(() => fleet.shutdown()),
  )

const numberOf = (given: string | undefined) =>
  given === undefined ? undefined : Number(given)

const decodeWaitFor = Schema.decodeUnknownEffect(
  Schema.Literals(["text", "prompt", "exit", "quiet"]),
)

const stateOf = (entry: {
  readonly running: boolean
  readonly alive: boolean
}) => (entry.running ? "running" : entry.alive ? "idle" : "exited")

const serve = (parsed: Parsed) =>
  Effect.gen(function* () {
    const places = yield* placesOf(process.env)
    const engine = yield* loadEngine(ENGINE_FILE)
    const idle = Number(
      flag(parsed, "--idle-seconds") ??
        process.env.TERMINALS_IDLE_SECONDS ??
        "30",
    )
    yield* serveHost({
      places,
      engine,
      foreground: selfCommand("foreground"),
      shell: shellOf(parsed),
      idleMs: (Number.isFinite(idle) && idle >= 0 ? idle : 30) * 1000,
    }).pipe(Effect.scoped)
  })

const foreground = (parsed: Parsed) =>
  Effect.gen(function* () {
    if (!(yield* giveTerminal(Number(parsed.words[0])))) yield* failedWith(1)
  })

const pipe = () =>
  Effect.gen(function* () {
    const places = yield* placesOf(process.env)
    const channel = yield* localChannel({
      places,
      start: selfCommand("serve"),
      environment: environment(),
    })
    yield* pipeToLocal(channel)
  })

const mcp = (parsed: Parsed) =>
  Effect.gen(function* () {
    const fleet = yield* linksOf(parsed)
    yield* runMcp({
      fleet,
      shell: shellOf(parsed),
      cwd: process.cwd(),
      environment: environment(),
    })
  })

const listed = (parsed: Parsed) =>
  withFleet(parsed, (fleet) =>
    Effect.gen(function* () {
      const { terminals: entries, unreachable } = yield* fleet.entries()
      for (const missing of unreachable) {
        process.stderr.write(
          `${missing.host} could not be reached: ${missing.message}\n`,
        )
        yield* failedWith(1)
      }
      if (flag(parsed, "--json") === "true")
        yield* printed(JSON.stringify(entries, null, 2))
      else if (entries.length === 0) yield* printed("No terminals are open.")
      else
        yield* printed(
          entries
            .map(
              (entry) =>
                `${entry.id}\t${entry.label}\t${stateOf(entry)}\t${entry.folder}`,
            )
            .join("\n"),
        )
    }),
  )

const opened = (parsed: Parsed) =>
  withFleet(parsed, (fleet) =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const host = flag(parsed, "--on")
      const local = fleet.isLocal(host)
      const command =
        parsed.words.length === 1
          ? (parsed.words[0] ?? "")
          : parsed.words.map(shellWord).join(" ")
      const folder = flag(parsed, "--folder")
      const answer = yield* fleet.open(host, {
        command: command === "" ? undefined : command,
        label: flag(parsed, "--label"),
        shell: shellOf(parsed),
        folder: local ? path.resolve(process.cwd(), folder ?? "") : folder,
        environment: local ? environment() : undefined,
      })
      yield* printed(answer.text)
    }),
  )

const attached = (parsed: Parsed) =>
  Effect.gen(function* () {
    const ref = yield* needsRef(parsed)
    yield* withFleet(parsed, (fleet) =>
      attachHere(fleet, ref, flag(parsed, "--takeover") === "true"),
    )
  })

const readOut = (parsed: Parsed) =>
  Effect.gen(function* () {
    const ref = yield* needsRef(parsed)
    yield* withFleet(parsed, (fleet) =>
      Effect.flatMap(
        fleet.read(ref, numberOf(flag(parsed, "--lines"))),
        printed,
      ),
    )
  })

const sent = (parsed: Parsed) =>
  Effect.gen(function* () {
    const ref = yield* needsRef(parsed)
    const text = parsed.words.slice(1).join(" ")
    yield* withFleet(parsed, (fleet) =>
      Effect.flatMap(
        fleet.send(ref, {
          text: text === "" ? undefined : text,
          keys: parsed.flags.get("--key"),
        }),
        printed,
      ),
    )
  })

const waited = (parsed: Parsed) =>
  Effect.gen(function* () {
    const ref = yield* needsRef(parsed)
    const waitFor = yield* decodeWaitFor(flag(parsed, "--for") ?? "quiet").pipe(
      Effect.mapError(
        () =>
          new UsageError({
            message: "--for takes text, prompt, exit or quiet.",
          }),
      ),
    )
    const answer = yield* withFleet(parsed, (fleet) =>
      fleet.wait(ref, {
        for: waitFor,
        text: flag(parsed, "--text"),
        seconds: numberOf(flag(parsed, "--seconds")),
      }),
    )
    const happened =
      answer.startsWith("The terminal ") ||
      (waitFor === "exit" && answer.startsWith("The terminal's program exited"))
    if (!happened) yield* failedWith(1)
    yield* printed(answer)
  })

const closed = (parsed: Parsed) =>
  Effect.gen(function* () {
    const ref = yield* needsRef(parsed)
    yield* withFleet(parsed, (fleet) =>
      Effect.flatMap(fleet.close(ref), printed),
    )
  })

const commands = (parsed: Parsed) => {
  switch (parsed.command) {
    case "serve":
      return serve(parsed)
    case "foreground":
      return foreground(parsed)
    case "pipe":
      return pipe()
    case "mcp":
      return mcp(parsed)
    case "ls":
      return listed(parsed)
    case "open":
      return opened(parsed)
    case "attach":
      return attached(parsed)
    case "read":
      return readOut(parsed)
    case "send":
      return sent(parsed)
    case "wait":
      return waited(parsed)
    case "close":
      return closed(parsed)
    case "version":
    case "--version":
      return printed(VERSION)
    case "":
    case "help":
    case "--help":
      return printed(USAGE)
    default:
      return Effect.fail(
        new UsageError({
          message: `${COMMAND} has no command ${parsed.command}.\n\n${USAGE}`,
        }),
      )
  }
}

type Failure = { readonly message: string }

const main = commands(parse(process.argv.slice(2))).pipe(
  Effect.catch((failure: Failure) =>
    Effect.sync(() => {
      process.stderr.write(`${failure.message}\n`)
      process.exitCode = failure instanceof UsageError ? 2 : 1
    }),
  ),
  Effect.andThen(Effect.sync(() => process.exit())),
)

BunRuntime.runMain(main.pipe(Effect.provide(BunServices.layer)))
