import { describe, it } from "@effect/vitest"
import { existsSync } from "node:fs"
import {
  cleanUp,
  completeScenario,
  expectThat,
  inPty,
  type McpClient,
  mcpClient,
  type Scenario,
  startScenario,
  terminals,
  waitUntil,
} from "#terminals-scenarios/support"
import { Effect } from "effect"

const DEV_COMMAND = "sleep 2; printf 'dev server ready on 4173\\n'; sleep 600"
const PASSWORD_LINE =
  "read -r -s -p 'Password: ' secret; echo; echo \"took ${#secret} characters\""

const idIn = (text: string) => /\bt-[a-z0-9]{6}\b/u.exec(text)?.[0] ?? ""

const openDevAndTests = (scenario: Scenario, agent: McpClient) =>
  Effect.gen(function* () {
    yield* scenario.checkpoint(
      "six-tools",
      Effect.gen(function* () {
        const tools = yield* agent.tools()
        yield* expectThat(
          [
            "terminal_open",
            "terminal_read",
            "terminal_send",
            "terminal_wait",
            "terminal_list",
            "terminal_close",
          ].every((tool) => tools.includes(tool)) && tools.length === 6,
          `the MCP server lists ${tools.join(", ")}`,
        )
      }),
    )
    const dev = yield* scenario.checkpoint(
      "dev-opened",
      Effect.gen(function* () {
        const opened = yield* agent.call("terminal_open", {
          label: "dev",
          command: DEV_COMMAND,
        })
        yield* expectThat(
          !opened.isError && idIn(opened.text) !== "",
          `terminal_open dev answered ${opened.text}`,
        )
        return idIn(opened.text)
      }),
    )
    yield* scenario.checkpoint(
      "dev-ready",
      Effect.gen(function* () {
        const waited = yield* agent.call("terminal_wait", {
          terminal: "dev",
          for: "text",
          text: "ready on 4173",
          seconds: 15,
        })
        yield* expectThat(
          !waited.isError && waited.text.startsWith("The terminal shows"),
          `terminal_wait answered ${waited.text}`,
        )
        const read = yield* agent.call("terminal_read", { terminal: dev })
        yield* expectThat(
          read.text.includes("dev server ready on 4173"),
          `terminal_read dev showed ${read.text}`,
        )
      }),
    )
    yield* scenario.checkpoint(
      "tests-opened",
      Effect.gen(function* () {
        const opened = yield* agent.call("terminal_open", { label: "tests" })
        yield* expectThat(
          !opened.isError,
          `terminal_open tests answered ${opened.text}`,
        )
        const waited = yield* agent.call("terminal_wait", {
          terminal: "tests",
          for: "prompt",
          seconds: 15,
        })
        yield* expectThat(
          !waited.isError,
          `terminal_wait tests answered ${waited.text}`,
        )
      }),
    )
    return dev
  })

const passwordRefusedThenTypedByThePerson = (
  scenario: Scenario,
  agent: McpClient,
) =>
  Effect.gen(function* () {
    yield* scenario.checkpoint(
      "password-prompt-shown",
      Effect.gen(function* () {
        const sent = yield* agent.call("terminal_send", {
          terminal: "tests",
          text: PASSWORD_LINE,
          keys: ["Enter"],
        })
        yield* expectThat(
          !sent.isError,
          `sending the read line answered ${sent.text}`,
        )
        const waited = yield* agent.call("terminal_wait", {
          terminal: "tests",
          for: "text",
          text: "Password:",
          seconds: 15,
        })
        yield* expectThat(
          !waited.isError,
          `waiting for the prompt answered ${waited.text}`,
        )
      }),
    )
    yield* scenario.checkpoint(
      "secret-refused",
      Effect.gen(function* () {
        const typed = yield* agent.call("terminal_send", {
          terminal: "tests",
          text: "hunter22",
          keys: ["Enter"],
        })
        yield* expectThat(
          typed.isError && typed.text.includes("terminals attach"),
          `typing at the password prompt answered ${typed.text}`,
        )
      }),
    )
    yield* scenario.checkpoint(
      "person-typed-and-detached",
      Effect.gen(function* () {
        const person = yield* inPty(scenario, ["attach", "tests"])
        yield* person.waitFor(
          "the attach banner",
          (screen) => screen.includes("Ctrl-] detaches"),
          10,
        )
        yield* person.type("hunter22\r")
        yield* person.waitFor(
          "the program's answer",
          (screen) => screen.includes("took 8 characters"),
          10,
        )
        yield* person.type("\u001d")
        const code = yield* person.exited()
        yield* expectThat(code === 0, `terminals attach exited ${String(code)}`)
      }),
    )
    yield* scenario.checkpoint(
      "agent-told-the-person-typed",
      Effect.gen(function* () {
        const read = yield* agent.call("terminal_read", { terminal: "tests" })
        yield* expectThat(
          read.text.includes("took 8 characters") &&
            read.text.includes("The person attached") &&
            !read.text.includes("hunter22"),
          `terminal_read tests showed ${read.text}`,
        )
      }),
    )
  })

describe("the developer flow", () => {
  it.live(
    "an-agent-opens-dev-and-tests-and-reads-them",
    () =>
      Effect.gen(function* () {
        const scenario = yield* startScenario("agent-opens-and-reads")
        const agent = yield* mcpClient(scenario)
        yield* openDevAndTests(scenario, agent)
        yield* agent.close()
        yield* completeScenario(scenario)
      }).pipe(Effect.ensuring(cleanUp())),
    30_000,
  )

  it.live(
    "a-secret-is-refused-and-the-person-types-it-through-attach",
    () =>
      Effect.gen(function* () {
        const scenario = yield* startScenario("secret-through-attach")
        const agent = yield* mcpClient(scenario)
        yield* openDevAndTests(scenario, agent)
        yield* passwordRefusedThenTypedByThePerson(scenario, agent)
        yield* agent.close()
        yield* completeScenario(scenario)
      }).pipe(Effect.ensuring(cleanUp())),
    45_000,
  )

  it.live(
    "a-new-agent-session-still-sees-dev",
    () =>
      Effect.gen(function* () {
        const scenario = yield* startScenario("new-session-sees-dev")
        const first = yield* mcpClient(scenario)
        const dev = yield* openDevAndTests(scenario, first)
        yield* first.close()
        yield* scenario.checkpoint(
          "dev-listed-to-a-new-session",
          Effect.gen(function* () {
            const second = yield* mcpClient(scenario)
            const listed = yield* second.call("terminal_list", {})
            yield* expectThat(
              listed.text.includes(dev) && listed.text.includes("dev"),
              `terminal_list in a new session showed ${listed.text}`,
            )
            const read = yield* second.call("terminal_read", {
              terminal: "dev",
            })
            yield* expectThat(
              read.text.includes("dev server ready on 4173"),
              `terminal_read dev in a new session showed ${read.text}`,
            )
            yield* second.close()
          }),
        )
        yield* completeScenario(scenario)
      }).pipe(Effect.ensuring(cleanUp())),
    30_000,
  )

  it.live(
    "the-host-leaves-once-nothing-is-open",
    () =>
      Effect.gen(function* () {
        const scenario = yield* startScenario("host-leaves")
        const socket = `${scenario.environment.TERMINALS_HOME}/s`
        yield* scenario.checkpoint(
          "terminal-outlives-its-command",
          Effect.gen(function* () {
            const opened = yield* terminals(scenario, [
              "open",
              "--label",
              "watch",
              "sleep 600",
            ])
            yield* expectThat(
              opened.code === 0,
              `open answered ${opened.stderr}${opened.stdout}`,
            )
            yield* Effect.sleep("3 seconds")
            const listed = yield* terminals(scenario, ["ls"])
            yield* expectThat(
              listed.stdout.includes("\twatch\trunning"),
              `ls after the idle grace showed ${listed.stdout}${listed.stderr}`,
            )
          }),
        )
        yield* scenario.checkpoint(
          "host-gone-after-close",
          Effect.gen(function* () {
            const closed = yield* terminals(scenario, ["close", "watch"])
            yield* expectThat(
              closed.code === 0,
              `close answered ${closed.stderr}${closed.stdout}`,
            )
            yield* waitUntil(
              "the host leaving",
              10,
              Effect.sync(() => !existsSync(socket)),
            )
          }),
        )
        yield* completeScenario(scenario)
      }).pipe(Effect.ensuring(cleanUp())),
    30_000,
  )
})
