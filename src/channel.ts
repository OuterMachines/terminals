import { HostError } from "#terminals/protocol"
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes as cryptoRandomBytes,
  timingSafeEqual,
} from "node:crypto"
import { Effect } from "effect"

const TAG_BYTES = 16

export const randomBytes = (size: number) =>
  Effect.sync(() => new Uint8Array(cryptoRandomBytes(size)))

export function proofOf(secret: Uint8Array, ...parts: ReadonlyArray<string>) {
  return createHmac("sha256", secret)
    .update(parts.join("\n"))
    .digest("base64url")
}

export function proves(
  secret: Uint8Array,
  proof: string,
  ...parts: ReadonlyArray<string>
) {
  const wanted = Buffer.from(proofOf(secret, ...parts))
  const given = Buffer.from(proof)
  return wanted.length === given.length && timingSafeEqual(wanted, given)
}

function nonceOf(direction: "r" | "h", sequence: number) {
  const iv = Buffer.alloc(12)
  iv.write(direction, 0, "ascii")
  iv.writeBigUInt64BE(BigInt(sequence), 4)
  return iv
}

type SealedLine = {
  readonly text: string
  readonly commit: Effect.Effect<void>
}

type Channel = {
  readonly seal: (line: string) => Effect.Effect<SealedLine, HostError>
  readonly open: (line: string) => Effect.Effect<string, HostError>
}

export function channel(input: {
  readonly secret: Uint8Array
  readonly connection: string
  readonly relayNonce: string
  readonly hostNonce: string
  readonly sends: "r" | "h"
}): Channel {
  const key = createHmac("sha256", input.secret)
    .update(
      ["key", input.connection, input.relayNonce, input.hostNonce].join("\n"),
    )
    .digest()
  const receives = input.sends === "r" ? "h" : "r"
  const counts = { sent: 0, received: 0 }
  return {
    seal: (line) =>
      Effect.try({
        try: () => {
          const sequence = counts.sent + 1
          const cipher = createCipheriv(
            "aes-256-gcm",
            key,
            nonceOf(input.sends, sequence),
          )
          const body = Buffer.concat([
            cipher.update(line, "utf8"),
            cipher.final(),
            cipher.getAuthTag(),
          ])
          const sealed: SealedLine = {
            text: `${String(sequence)}.${body.toString("base64url")}`,
            commit: Effect.sync(() => {
              counts.sent = sequence
            }),
          }
          return sealed
        },
        catch: () => new HostError({ message: "A line could not be sealed." }),
      }),
    open: (line) =>
      Effect.gen(function* () {
        const dot = line.indexOf(".")
        const sequence = Number(line.slice(0, dot))
        if (dot <= 0 || sequence !== counts.received + 1)
          return yield* new HostError({
            message: "A line arrived out of order or twice.",
          })
        const body = Buffer.from(line.slice(dot + 1), "base64url")
        const text = yield* Effect.try({
          try: () => {
            const decipher = createDecipheriv(
              "aes-256-gcm",
              key,
              nonceOf(receives, sequence),
            )
            decipher.setAuthTag(body.subarray(body.length - TAG_BYTES))
            return Buffer.concat([
              decipher.update(body.subarray(0, body.length - TAG_BYTES)),
              decipher.final(),
            ]).toString("utf8")
          },
          catch: () =>
            new HostError({
              message:
                "A line on the terminals host's pipe was not sealed by this connection.",
            }),
        })
        counts.received = sequence
        return text
      }),
  }
}
