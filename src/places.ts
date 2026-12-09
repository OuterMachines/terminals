import { Data, Effect, FileSystem, Option, Path } from "effect"

export class PlaceError extends Data.TaggedError("PlaceError")<{
  readonly message: string
}> {}

export type Places = {
  readonly folder: string
  readonly socket: string
  readonly inner: string
  readonly lock: string
  readonly log: string
}

export const placesOf = (
  environment: Readonly<Record<string, string | undefined>>,
) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const home = environment.HOME ?? "/"
    const runtime = environment.XDG_RUNTIME_DIR
    const folder =
      environment.TERMINALS_HOME !== undefined &&
      environment.TERMINALS_HOME !== ""
        ? path.resolve(environment.TERMINALS_HOME)
        : process.platform === "darwin"
          ? path.join(
              environment.TMPDIR ?? path.join(home, ".cache"),
              "terminals",
            )
          : runtime !== undefined && runtime !== ""
            ? path.join(runtime, "terminals")
            : path.join(home, ".cache", "terminals")
    const places: Places = {
      folder,
      socket: path.join(folder, "s"),
      inner: path.join(folder, "h"),
      lock: path.join(folder, "lock"),
      log: path.join(folder, "host.log"),
    }
    return places
  })

export const ownUid = () => process.getuid?.() ?? -1

export const preparedFolder = (folder: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const refused = (reason: string) =>
      new PlaceError({
        message: `${folder}, where terminals keeps its socket, ${reason}, so terminals does not use it.`,
      })
    yield* fileSystem
      .makeDirectory(folder, { recursive: true, mode: 0o700 })
      .pipe(Effect.mapError(() => refused("could not be made")))
    const linked = yield* fileSystem.readLink(folder).pipe(
      Effect.map((target) => target),
      Effect.orElseSucceed(() => null),
    )
    if (linked !== null) return yield* refused(`is a link to ${linked}`)
    const info = yield* fileSystem
      .stat(folder)
      .pipe(Effect.mapError(() => refused("could not be read")))
    if (info.type !== "Directory") return yield* refused("is not a folder")
    const owner = Option.getOrElse(info.uid, () => -1)
    if (owner !== ownUid())
      return yield* refused(`belongs to another user (uid ${String(owner)})`)
    if ((info.mode & 0o777) !== 0o700)
      yield* fileSystem
        .chmod(folder, 0o700)
        .pipe(Effect.mapError(() => refused("is open to others")))
    return folder
  })
