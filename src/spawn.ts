import type { Subprocess } from "bun"
import { Data } from "effect"

export class SpawnRefused extends Data.TaggedError("SpawnRefused")<{
  readonly message: string
}> {}

export type SpawnRequest = {
  readonly purpose: string
  readonly cmd: ReadonlyArray<string>
  readonly cwd?: string
  readonly env: Readonly<Record<string, string>>
  readonly detached?: boolean
  readonly terminal?: Bun.Terminal
  readonly channels?: boolean
  readonly stdin?: "ignore" | Uint8Array
}

export type Spawner = (request: SpawnRequest) => Subprocess

export const CHANNEL_STDIO = [
  "inherit",
  "inherit",
  "inherit",
  "pipe",
  "pipe",
  "pipe",
] as const

type SpawnPlace = { cwd?: string; detached?: boolean }

export function placeOf(request: SpawnRequest) {
  const place: SpawnPlace = {}
  if (request.cwd !== undefined) place.cwd = request.cwd
  if (request.detached !== undefined) place.detached = request.detached
  return place
}

export const bunSpawner: Spawner = (request) => {
  const cmd = [...request.cmd]
  const env = { ...request.env }
  if (request.terminal === undefined)
    return Bun.spawn({
      cmd,
      env,
      ...placeOf(request),
      stdin: request.stdin ?? "ignore",
      stdout: "ignore",
      stderr: "ignore",
    })
  return Bun.spawn({
    cmd,
    env,
    ...placeOf(request),
    terminal: request.terminal,
    ...(request.channels === true ? { stdio: [...CHANNEL_STDIO] } : {}),
  })
}
