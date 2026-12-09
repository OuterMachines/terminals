import manifest from "#terminals-manifest" with { type: "json" }

export const COMMAND = "terminals"
export const VERSION: string =
  typeof TERMINALS_RELEASE_VERSION === "string"
    ? TERMINALS_RELEASE_VERSION
    : manifest.version
