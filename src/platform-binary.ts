import manifest from "#terminals-manifest" with { type: "json" }
import { COMMAND } from "#terminals/name"
import { Data, Effect, Path } from "effect"

const PLATFORM_PACKAGE = `${manifest.name}-${process.platform}-${process.arch}`

class TerminalsBinaryMissing extends Data.TaggedError(
  "TerminalsBinaryMissing",
)<{
  readonly message: string
}> {}

const missing = () =>
  new TerminalsBinaryMissing({
    message: `${COMMAND} has no binary for ${process.platform}-${process.arch}: install ${PLATFORM_PACKAGE}, or name one in TERMINALS_BINARY`,
  })

export const platformBinary = Effect.gen(function* () {
  const named = process.env["TERMINALS_BINARY"]
  if (named !== undefined && named !== "") return named
  const path = yield* Path.Path
  const found = yield* Effect.try({
    try: () => import.meta.resolve(`${PLATFORM_PACKAGE}/package.json`),
    catch: missing,
  })
  const file = yield* path
    .fromFileUrl(new URL(found))
    .pipe(Effect.mapError(missing))
  return path.join(path.dirname(file), "bin", COMMAND)
}).pipe(Effect.provide(Path.layer))
