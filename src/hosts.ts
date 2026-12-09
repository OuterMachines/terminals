import { identityOf } from "#terminals/processes"
import { HostError, type JsonObject } from "#terminals/protocol"
import type { PipeWriter, Sealed } from "#terminals/pipes"
import { Effect, FileSystem, Path, Result } from "effect"

export const LIVENESS_EVERY_MS = 2000
export const ACCEPT_WITHIN_MS = 5000

export type HostFolder = {
  readonly folder: string
  readonly door: string
  readonly pid: string
}

export function hostFolderAt(folder: string) {
  return Effect.gen(function* () {
    const path = yield* Path.Path
    const found: HostFolder = {
      folder,
      door: path.join(folder, "door"),
      pid: path.join(folder, "pid"),
    }
    return found
  })
}

export function alive(pid: number) {
  return (
    Number.isInteger(pid) &&
    pid > 0 &&
    Result.match(
      Result.try({
        try: () => process.kill(pid, 0),
        catch: (cause) =>
          new HostError({
            message:
              cause instanceof Error &&
              "code" in cause &&
              cause.code === "EPERM"
                ? "elsewhere"
                : "gone",
          }),
      }),
      {
        onSuccess: () => true,
        onFailure: (error) => error.message === "elsewhere",
      },
    )
  )
}

function ownIdentity() {
  return identityOf(process.pid).pipe(Effect.orElseSucceed(() => null))
}

export function hostPid(host: HostFolder) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const text = yield* fileSystem
      .readFileString(host.pid)
      .pipe(Effect.orElseSucceed(() => ""))
    const [pidText = "", started = ""] = text.trim().split(" ")
    const pid = Number.parseInt(pidText, 10)
    if (!alive(pid)) return null
    const found = yield* identityOf(pid).pipe(Effect.orElseSucceed(() => null))
    const own = yield* ownIdentity()
    if (found === null || own === null) return pid
    return found.started === started && found.name === own.name ? pid : null
  })
}

export function hostRecord() {
  return Effect.gen(function* () {
    const own = yield* ownIdentity()
    return `${String(process.pid)} ${own?.started ?? ""}`
  })
}

export const exit = (code: number) => Effect.sync(() => process.exit(code))

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export function sealing(
  seal: (
    line: string,
  ) => Effect.Effect<
    { readonly text: string; readonly commit: Effect.Effect<void> },
    HostError
  >,
) {
  return (bytes: Uint8Array) =>
    seal(decoder.decode(bytes).replace(/\n$/u, "")).pipe(
      Effect.map(
        (sealed): Sealed => ({
          bytes: encoder.encode(`${sealed.text}\n`),
          commit: sealed.commit,
        }),
      ),
    )
}

export function hexOf(bytes: Uint8Array) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")
}

export const reply = (stdout: PipeWriter, message: JsonObject) =>
  stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
