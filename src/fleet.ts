import type { AttachSinkIn, HostLink, LinkError } from "#terminals/client"
import { COMMAND } from "#terminals/name"
import { ToolRefusal } from "#terminals/protocol"
import type {
  EntrySchema,
  OpenParams,
  SendArgs,
  TextCall,
  WaitArgs,
} from "#terminals/wire"
import { Effect } from "effect"

export const LOCAL_HOST = "local"

const TERMINAL_ID = /\bt-[a-z0-9]{6}\b/gu

export type FleetEntry = typeof EntrySchema.Type & { readonly host: string }

export type Unreachable = { readonly host: string; readonly message: string }

export type FleetEntries = {
  readonly terminals: ReadonlyArray<FleetEntry>
  readonly unreachable: ReadonlyArray<Unreachable>
}

const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`

type Routed = { readonly link: HostLink; readonly ref: string }

export type AttachOptions = {
  readonly cols: number
  readonly rows: number
  readonly takeover: boolean
}

export function makeFleet(links: ReadonlyArray<HostLink>) {
  const byName = new Map(links.map((link) => [link.name, link]))
  const several = links.length > 1

  const prefixed = (link: HostLink) => several && link.name !== LOCAL_HOST

  const reachedBy = (link: HostLink) =>
    link.reach === undefined
      ? ""
      : prefixed(link)
        ? `--host ${quoted(`${link.name}=${link.reach}`)} `
        : `--via ${quoted(link.reach)} `

  const shown = (link: HostLink, text: string) => {
    const hinted =
      link.reach === undefined
        ? text
        : text.replaceAll(
            `${COMMAND} attach `,
            `${COMMAND} ${reachedBy(link)}attach `,
          )
    return prefixed(link)
      ? hinted.replaceAll(TERMINAL_ID, (id) => `${link.name}:${id}`)
      : hinted
  }

  const named = (host: string | undefined) => {
    const link =
      host === undefined || host === ""
        ? (byName.get(LOCAL_HOST) ?? links[0])
        : byName.get(host)
    return link === undefined
      ? Effect.fail(
          new ToolRefusal({
            message: `There is no host named ${host ?? ""}; the hosts are ${links.map((found) => found.name).join(", ")}.`,
          }),
        )
      : Effect.succeed(link)
  }

  const entriesOf = (link: HostLink) =>
    link.entries().pipe(
      Effect.map((terminals) =>
        terminals.map(
          (entry): FleetEntry => ({
            ...entry,
            id: prefixed(link) ? `${link.name}:${entry.id}` : entry.id,
            described: shown(link, entry.described),
            host: link.name,
          }),
        ),
      ),
    )

  const route = (ref: string) =>
    Effect.gen(function* () {
      const at = ref.indexOf(":")
      if (at > 0) {
        const link = byName.get(ref.slice(0, at))
        if (link !== undefined) {
          const routed: Routed = { link, ref: ref.slice(at + 1) }
          return routed
        }
      }
      if (!several || /^t-[a-z0-9]{6}$/u.test(ref)) {
        const routed: Routed = { link: yield* named(undefined), ref }
        return routed
      }
      const found: Array<Routed> = []
      const missed: Array<string> = []
      for (const link of links) {
        const entries = yield* link.entries().pipe(
          Effect.catchTag("LinkError", (failure) =>
            Effect.sync(() => {
              missed.push(`${link.name} (${failure.message})`)
              return []
            }),
          ),
        )
        if (entries.some((entry) => entry.label === ref))
          found.push({ link, ref })
      }
      const [only] = found
      if (found.length === 1 && only !== undefined) return only
      const notReached =
        missed.length === 0
          ? ""
          : ` ${missed.join(" and ")} could not be reached.`
      return yield* new ToolRefusal({
        message:
          found.length === 0
            ? `There is no terminal ${ref} on any host reached; terminal_list lists them.${notReached}`
            : `${ref} names terminals on ${found.map((hit) => hit.link.name).join(" and ")}; name it as <host>:${ref}.`,
      })
    })

  const refusedFrom =
    (link: HostLink) =>
    <A>(effect: Effect.Effect<A, LinkError | ToolRefusal>) =>
      effect.pipe(
        Effect.mapError((failure) =>
          failure instanceof ToolRefusal
            ? new ToolRefusal({ message: shown(link, failure.message) })
            : failure,
        ),
      )

  const textCall = (ref: string, call: (terminal: string) => TextCall) =>
    Effect.gen(function* () {
      const routed = yield* route(ref)
      const text = yield* routed.link
        .text(call(routed.ref))
        .pipe(refusedFrom(routed.link))
      return shown(routed.link, text)
    })

  return {
    hosts: links.map((link) => link.name),
    open: (host: string | undefined, params: OpenParams) =>
      Effect.gen(function* () {
        const link = yield* named(host)
        const answer = yield* link.open(params).pipe(refusedFrom(link))
        return {
          terminal: prefixed(link)
            ? `${link.name}:${answer.terminal}`
            : answer.terminal,
          text: shown(link, answer.text),
        }
      }),
    read: (ref: string, lines: number | undefined) =>
      textCall(ref, (terminal) => ({
        method: "read",
        params: { terminal, lines },
      })),
    send: (ref: string, args: SendArgs) =>
      textCall(ref, (terminal) => ({
        method: "send",
        params: { terminal, text: args.text, keys: args.keys },
      })),
    wait: (ref: string, args: WaitArgs) =>
      textCall(ref, (terminal) => ({
        method: "wait",
        params: {
          terminal,
          for: args.for,
          text: args.text,
          seconds: args.seconds,
        },
      })),
    close: (ref: string) =>
      textCall(ref, (terminal) => ({
        method: "close",
        params: { terminal },
      })),
    list: (host: string | undefined) =>
      Effect.gen(function* () {
        const chosen =
          host === undefined || host === "" ? links : [yield* named(host)]
        if (!several) {
          const [only] = chosen
          if (only === undefined) return ""
          return shown(only, yield* only.text({ method: "list", params: {} }))
        }
        const parts: Array<string> = []
        for (const link of chosen) {
          const text = yield* link.text({ method: "list", params: {} }).pipe(
            Effect.map((listed) => shown(link, listed)),
            Effect.catchTag("LinkError", (failure) =>
              Effect.succeed(`It could not be reached: ${failure.message}`),
            ),
          )
          parts.push(`On ${link.name}:\n${text}`)
        }
        return parts.join("\n")
      }),
    entries: () =>
      Effect.gen(function* () {
        const terminals: Array<FleetEntry> = []
        const missed: Array<Unreachable> = []
        for (const link of links) {
          const reached = yield* entriesOf(link).pipe(
            Effect.map((found): ReadonlyArray<FleetEntry> => found),
            Effect.catchTag("LinkError", (failure: LinkError) =>
              Effect.sync(() => {
                missed.push({ host: link.name, message: failure.message })
                return []
              }),
            ),
          )
          terminals.push(...reached)
        }
        const answer: FleetEntries = { terminals, unreachable: missed }
        return answer
      }),
    attach: (ref: string, options: AttachOptions, sink: AttachSinkIn) =>
      Effect.gen(function* () {
        const routed = yield* route(ref)
        return yield* routed.link.attach(
          { terminal: routed.ref, ...options },
          sink,
        )
      }),
    isLocal: (host: string | undefined) =>
      (host === undefined || host === "" || host === LOCAL_HOST) &&
      byName.get(LOCAL_HOST)?.local === true,
    shutdown: () => {
      for (const link of links) link.close()
    },
  }
}

export type Fleet = ReturnType<typeof makeFleet>
