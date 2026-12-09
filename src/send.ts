import { keyBytes, keyName, renderKeys } from "#terminals/keys"
import { type Facts, ToolRefusal, type Verdict } from "#terminals/protocol"
import { type JobCommand, jobCommand, killLine } from "#terminals/supervisor"
import { Effect } from "effect"

const CONTROL_IN_LINE = /[\u0000-\u0008\u000b-\u001f\u007f\u0080-\u009f]/u

export type ShellJob = Exclude<JobCommand, { readonly kind: "kill" }>

export type LinePlan =
  | { readonly kind: "looks" }
  | { readonly kind: "refused"; readonly message: string }
  | { readonly kind: "job"; readonly command: ShellJob }
  | { readonly kind: "runs"; readonly line: string; readonly shown: string }

export type SendPlan =
  | { readonly kind: "refused"; readonly message: string }
  | { readonly kind: "hand_over"; readonly message: string }
  | {
      readonly kind: "send"
      readonly verdict: Verdict
      readonly line: string | null
      readonly program: string
    }

export function renderedLine(text: string | undefined) {
  return (text ?? "").replace(/[\r\n]+$/u, "")
}

export function onlyControl(
  text: string | undefined,
  keys: ReadonlyArray<string>,
) {
  return (
    (text === undefined || text === "") &&
    keys.length > 0 &&
    keys.every((key) => /^(?:(?:c|ctrl)-.|escape|esc)$/iu.test(key))
  )
}

export function onlySignals(
  text: string | undefined,
  keys: ReadonlyArray<string>,
) {
  const typed = text ?? ""
  return (
    typed.length + keys.length > 0 &&
    /^[\u0003\u001c]*$/u.test(typed) &&
    keys.every((key) => {
      const named = keyName(key)
      return named === "C-c" || named === "C-\\"
    })
  )
}

export function bytesOf(
  applicationCursor: boolean,
  text: string | undefined,
  keys: ReadonlyArray<string>,
) {
  return Effect.gen(function* () {
    let bytes = (text ?? "").replaceAll(/\r?\n/gu, "\r")
    for (const key of keys) {
      const encoded = keyBytes(key, applicationCursor)
      if (encoded === undefined)
        return yield* new ToolRefusal({
          message: `${key} is not a key terminal_send knows; use Enter, Tab, Escape, Backspace, Space, Delete, Home, End, PageUp, PageDown, Up, Down, Left, Right, C-<letter> or M-<key>.`,
        })
      bytes += encoded
    }
    return bytes
  })
}

export function shellLinePlan(
  facts: Facts,
  supervised: NonNullable<Facts["supervised"]>,
  text: string | undefined,
  keys: ReadonlyArray<string>,
): LinePlan {
  const names = keys.map(keyName)
  const typed = (text ?? "").replaceAll("\r\n", "\n").replaceAll("\r", "\n")
  if (
    typed === "" &&
    names.length > 0 &&
    names.every((name) => name === "C-c" || name === "C-l")
  )
    return { kind: "looks" }
  const enter = names.length === 1 && names[0] === "Enter"
  const line = enter ? typed : typed.replace(/\n$/u, "")
  const whole =
    (enter || (names.length === 0 && typed.endsWith("\n"))) &&
    !CONTROL_IN_LINE.test(line)
  if (!whole) {
    const extra = [
      ...names.filter((name) => name !== "Enter"),
      ...(CONTROL_IN_LINE.test(line) ? ["control characters in the text"] : []),
    ]
    return {
      kind: "refused",
      message: `${facts.id} is at its prompt: terminal_send there takes one command line as text ending in the key Enter, and nothing else. ${extra.length === 0 ? "Text without Enter is not a line" : `${extra.join(", ")} would not be part of the line`}, so nothing was typed. Send the whole line as text with keys ["Enter"]; C-c alone clears the line and C-l alone redraws the screen.`,
    }
  }
  if (line.trim() === "") return { kind: "looks" }
  const job = jobCommand(line)
  if (job !== null && job.kind !== "kill") return { kind: "job", command: job }
  const resolved =
    job?.kind === "kill" ? killLine(supervised.jobs, job.words) : line
  if (resolved === null)
    return {
      kind: "refused",
      message: `${line.trim()} names a job ${facts.id} does not have; terminal_list shows its jobs. Nothing ran.`,
    }
  return { kind: "runs", line: resolved, shown: line }
}

export function frontOf(facts: Facts): Verdict["front"] {
  return {
    group: facts.front?.group ?? null,
    typed: facts.front?.typed ?? null,
    atPrompt: facts.atPrompt,
  }
}

export function lineVerdict(
  facts: Facts,
  plan: Exclude<LinePlan, { readonly kind: "refused" }>,
  text: string | undefined,
  keys: ReadonlyArray<string>,
): Verdict {
  const front = frontOf(facts)
  const rendered = renderKeys(text, keys)
  if (plan.kind === "runs")
    return {
      front,
      keys: rendered,
      act: { kind: "runs", line: plan.line, shown: plan.shown },
    }
  if (plan.kind === "job")
    return {
      front,
      keys: rendered,
      act: { kind: "job", command: plan.command, shown: renderedLine(text) },
    }
  return {
    front,
    keys: rendered,
    act: { kind: "looks", names: keys.map(keyName) },
  }
}

export function inputVerdict(
  facts: Facts,
  bytes: string,
  program: string,
  text: string | undefined,
  keys: ReadonlyArray<string>,
): Verdict {
  return {
    front: frontOf(facts),
    keys: renderKeys(text, keys),
    act: {
      kind: "acts",
      bytes,
      to: program,
      controlOnly: onlyControl(text, keys),
    },
  }
}

export function programOf(facts: Facts) {
  return facts.startedBy === null
    ? facts.program
    : `${facts.program} (started by ${JSON.stringify(facts.startedBy.slice(0, 80))})`
}

export const planSend = (input: {
  readonly facts: Facts
  readonly text: string | undefined
  readonly keys: ReadonlyArray<string>
  readonly person: boolean
  readonly attach: (id: string) => string
}) =>
  Effect.gen(function* () {
    const { facts, text, keys } = input
    if (!facts.alive) {
      const refused: SendPlan = {
        kind: "refused",
        message: `${facts.described}, so nothing was typed.`,
      }
      return refused
    }
    if (!input.person && facts.typing) {
      const refused: SendPlan = {
        kind: "refused",
        message: `The person is typing in this terminal (${facts.id}), so nothing was typed. You will be told here once they detach; read it then.`,
      }
      return refused
    }
    if (facts.hiddenInput && !onlyControl(text, keys)) {
      const handOver: SendPlan = {
        kind: "hand_over",
        message: `${facts.id} is reading input it does not show, as a password prompt does, so nothing was typed. Never type a secret: ask the person to type it with ${input.attach(facts.id)}, then read the terminal again.`,
      }
      return handOver
    }
    const bytes = yield* bytesOf(facts.applicationCursor, text, keys)
    const supervised = facts.supervised
    const program = programOf(facts)
    if (supervised !== null && facts.atPrompt) {
      const plan = shellLinePlan(facts, supervised, text, keys)
      if (plan.kind === "refused") return plan
      const sending: SendPlan = {
        kind: "send",
        verdict: lineVerdict(facts, plan, text, keys),
        line: plan.kind === "runs" ? plan.line : null,
        program: "the terminal's prompt",
      }
      return sending
    }
    if (supervised !== null && supervised.waiting) {
      const waiting: SendPlan =
        onlyControl(text, keys) &&
        keys.length === 1 &&
        keyName(keys[0] ?? "") === "C-c"
          ? {
              kind: "send",
              verdict: lineVerdict(facts, { kind: "looks" }, text, keys),
              line: null,
              program: "the terminal's prompt",
            }
          : {
              kind: "refused",
              message: `${facts.id} is waiting for its jobs to end, so nothing was typed; terminal_wait waits on it, and C-c alone stops waiting.`,
            }
      return waiting
    }
    if (supervised !== null && !supervised.writable) {
      const between: SendPlan = {
        kind: "refused",
        message: `${facts.id} is between programs (${facts.state}), so nothing was typed; read it and send again.`,
      }
      return between
    }
    const sending: SendPlan = {
      kind: "send",
      verdict: inputVerdict(facts, bytes, program, text, keys),
      line:
        facts.supervised === null && facts.atPrompt ? renderedLine(text) : null,
      program,
    }
    return sending
  })
