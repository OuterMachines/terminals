import { appendFileSync, existsSync, mkdirSync, realpathSync } from "node:fs"
import { Data, Duration, Effect, Schema } from "effect"

export class CheckpointFailed extends Data.TaggedError("CheckpointFailed")<{
  readonly message: string
}> {}

const PACKAGE = realpathSync(new URL("..", import.meta.url).pathname)

export const terminalsCommandLine = (): ReadonlyArray<string> => {
  const built = process.env.TERMINALS_COMMAND
  return built === undefined || built === ""
    ? [process.execPath, "--no-env-file", `${PACKAGE}/src/cli.ts`]
    : [built]
}

export type ReportFields = Readonly<Record<string, string | number | boolean>>
export type ToolArguments = Readonly<Record<string, Schema.Json>>

export type Scenario = {
  readonly name: string
  readonly root: string
  readonly environment: Record<string, string>
  readonly event: (kind: string, fields?: ReportFields) => void
  readonly checkpoint: <A, E>(
    name: string,
    step: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | CheckpointFailed>
}

const started: Array<Record<string, string>> = []

export const scenarioEnvironment = (root: string, home: string) => {
  mkdirSync(`${root}/${home}`, { recursive: true })
  const environment = {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: `${root}/${home}`,
    TERMINALS_HOME: `${root}/${home}/t`,
    TERMINALS_IDLE_SECONDS: "2",
    SHELL: "/bin/bash",
    TERM: "xterm-256color",
    LANG: "en_US.UTF-8",
  }
  started.push(environment)
  return environment
}

const EntriesSchema = Schema.Array(Schema.Struct({ id: Schema.String }))
const decodeEntries = Schema.decodeUnknownOption(
  Schema.fromJsonString(EntriesSchema),
)

export const cleanUp = () =>
  Effect.promise(async () => {
    for (const environment of started.splice(0)) {
      if (!existsSync(`${environment.TERMINALS_HOME}/s`)) continue
      const listed = Bun.spawnSync({
        cmd: [...terminalsCommandLine(), "ls", "--json"],
        env: environment,
        stdout: "pipe",
        stderr: "ignore",
      })
      const entries = decodeEntries(listed.stdout.toString())
      if (entries._tag === "None") continue
      for (const entry of entries.value)
        Bun.spawnSync({
          cmd: [...terminalsCommandLine(), "close", entry.id],
          env: environment,
          stdout: "ignore",
          stderr: "ignore",
        })
    }
  })

export const startScenario = (name: string) =>
  Effect.sync((): Scenario => {
    const base =
      process.env.TERMINALS_SCENARIO_ROOT ?? "/tmp/terminals-scenarios"
    const root = `${base}/${name.slice(0, 24)}-${String(Date.now() % 1_000_000)}`
    mkdirSync(`${root}/home`, { recursive: true })
    mkdirSync(`${root}/work`, { recursive: true })
    const report = `${root}/report.jsonl`
    const event = (kind: string, fields: ReportFields = {}) => {
      const line = JSON.stringify({
        at: new Date().toISOString(),
        scenario: name,
        kind,
        ...fields,
      })
      appendFileSync(report, `${line}\n`)
      process.stdout.write(`${line}\n`)
    }
    event("scenario_started", { root })
    return {
      name,
      root,
      environment: scenarioEnvironment(root, "home"),
      event,
      checkpoint: (checkpoint, step) =>
        step.pipe(
          Effect.tap(() =>
            Effect.sync(() => event("checkpoint_reached", { checkpoint })),
          ),
          Effect.tapError((error) =>
            Effect.sync(() =>
              event("checkpoint_failed", { checkpoint, error: String(error) }),
            ),
          ),
        ),
    }
  })

export const completeScenario = (scenario: Scenario) =>
  Effect.sync(() => scenario.event("scenario_completed"))

type Ran = {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

export const terminals = (
  scenario: Scenario,
  args: ReadonlyArray<string>,
  input: {
    readonly environment?: Record<string, string>
    readonly cwd?: string
    readonly seconds?: number
  } = {},
) =>
  Effect.tryPromise({
    try: async (): Promise<Ran> => {
      const child = Bun.spawn({
        cmd: [...terminalsCommandLine(), ...args],
        cwd: input.cwd ?? `${scenario.root}/work`,
        env: input.environment ?? scenario.environment,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      })
      const timer = setTimeout(() => child.kill(), (input.seconds ?? 20) * 1000)
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      clearTimeout(timer)
      return { code, stdout, stderr }
    },
    catch: (cause) =>
      new CheckpointFailed({
        message: `terminals ${args.join(" ")}: ${String(cause)}`,
      }),
  })

export const expectThat = (holds: boolean, message: string) =>
  holds ? Effect.void : Effect.fail(new CheckpointFailed({ message }))

const ResultSchema = Schema.Struct({
  id: Schema.optional(Schema.Union([Schema.Number, Schema.String])),
  result: Schema.optional(
    Schema.Struct({
      content: Schema.optional(
        Schema.Array(
          Schema.Struct({ type: Schema.String, text: Schema.String }),
        ),
      ),
      isError: Schema.optional(Schema.Boolean),
      tools: Schema.optional(
        Schema.Array(Schema.Struct({ name: Schema.String })),
      ),
    }),
  ),
})
const decodeResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(ResultSchema),
)

export type ToolAnswer = { readonly text: string; readonly isError: boolean }

export type McpClient = {
  readonly tools: () => Effect.Effect<ReadonlyArray<string>, CheckpointFailed>
  readonly call: (
    name: string,
    args: ToolArguments,
    seconds?: number,
  ) => Effect.Effect<ToolAnswer, CheckpointFailed>
  readonly close: () => Effect.Effect<void>
}

export const mcpClient = (
  scenario: Scenario,
  extra: ReadonlyArray<string> = [],
  environment: Record<string, string> = scenario.environment,
) =>
  Effect.gen(function* () {
    const child = Bun.spawn({
      cmd: [...terminalsCommandLine(), "mcp", ...extra],
      cwd: `${scenario.root}/work`,
      env: environment,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    })
    const waiting = new Map<number, (line: string) => void>()
    let next = 0
    void (async () => {
      const decoder = new TextDecoder()
      let buffered = ""
      for await (const chunk of child.stdout) {
        buffered += decoder.decode(chunk, { stream: true })
        let at = buffered.indexOf("\n")
        while (at >= 0) {
          const line = buffered.slice(0, at)
          buffered = buffered.slice(at + 1)
          const decoded = decodeResult(line)
          if (decoded._tag === "Some" && typeof decoded.value.id === "number") {
            const found = waiting.get(decoded.value.id)
            waiting.delete(decoded.value.id)
            found?.(line)
          }
          at = buffered.indexOf("\n")
        }
      }
    })()
    const request = (method: string, params: Schema.Json, seconds = 20) =>
      Effect.callback<typeof ResultSchema.Type, CheckpointFailed>((resume) => {
        next += 1
        const id = next
        waiting.set(id, (line) => {
          const decoded = decodeResult(line)
          resume(
            decoded._tag === "Some"
              ? Effect.succeed(decoded.value)
              : Effect.fail(
                  new CheckpointFailed({
                    message: `unreadable answer ${line}`,
                  }),
                ),
          )
        })
        void child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
        )
        void child.stdin.flush()
      }).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(seconds),
          orElse: () =>
            Effect.fail(
              new CheckpointFailed({
                message: `${method} had no answer within ${String(seconds)} s`,
              }),
            ),
        }),
      )
    yield* request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "terminals-scenarios", version: "1" },
    })
    void child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    )
    const client: McpClient = {
      tools: () =>
        request("tools/list", {}).pipe(
          Effect.map((answer) =>
            (answer.result?.tools ?? []).map((tool) => tool.name),
          ),
        ),
      call: (name, args, seconds = 20) =>
        request("tools/call", { name, arguments: args }, seconds).pipe(
          Effect.map((answer) => ({
            text: (answer.result?.content ?? [])
              .map((part) => part.text)
              .join("\n"),
            isError: answer.result?.isError === true,
          })),
          Effect.tap((answer) =>
            Effect.sync(() =>
              scenario.event("tool_answer", {
                tool: name,
                isError: answer.isError,
                text: answer.text.slice(0, 2000),
              }),
            ),
          ),
        ),
      close: () =>
        Effect.promise(async () => {
          void child.stdin.end()
          const timer = setTimeout(() => child.kill(), 5000)
          await child.exited
          clearTimeout(timer)
        }),
    }
    return client
  })

type Pty = {
  readonly type: (text: string) => Effect.Effect<void>
  readonly screen: () => string
  readonly waitFor: (
    name: string,
    found: (screen: string) => boolean,
    seconds: number,
  ) => Effect.Effect<void, CheckpointFailed>
  readonly exited: () => Effect.Effect<number, CheckpointFailed>
}

export const inPty = (scenario: Scenario, args: ReadonlyArray<string>) =>
  Effect.sync((): Pty => {
    let seen = ""
    const decoder = new TextDecoder()
    const child = Bun.spawn({
      cmd: [...terminalsCommandLine(), ...args],
      cwd: `${scenario.root}/work`,
      env: scenario.environment,
      terminal: {
        cols: 100,
        rows: 30,
        data: (_terminal, bytes) => {
          seen += decoder.decode(bytes, { stream: true })
        },
      },
    })
    const waitFor = (
      name: string,
      found: (screen: string) => boolean,
      seconds: number,
    ) =>
      Effect.gen(function* () {
        const started = Date.now()
        while (!found(seen)) {
          if (Date.now() - started > seconds * 1000)
            yield* new CheckpointFailed({
              message: `${name} not seen within ${String(seconds)} s; the attach showed ${JSON.stringify(seen.slice(-600))}`,
            })
          yield* Effect.sleep(Duration.millis(50))
        }
      })
    return {
      type: (text) =>
        Effect.sync(() => {
          child.terminal?.write(text)
        }),
      screen: () => seen,
      waitFor,
      exited: () =>
        Effect.tryPromise({
          try: () =>
            Promise.race([
              child.exited,
              new Promise<number>((resolve) =>
                setTimeout(() => {
                  child.kill()
                  resolve(-1)
                }, 10_000),
              ),
            ]),
          catch: (cause) => new CheckpointFailed({ message: String(cause) }),
        }),
    }
  })

export const waitUntil = <E>(
  name: string,
  seconds: number,
  probe: Effect.Effect<boolean, E>,
) =>
  Effect.gen(function* () {
    const started = Date.now()
    while (!(yield* probe)) {
      if (Date.now() - started > seconds * 1000)
        yield* new CheckpointFailed({
          message: `${name} did not happen within ${String(seconds)} s`,
        })
      yield* Effect.sleep(Duration.millis(100))
    }
  })
