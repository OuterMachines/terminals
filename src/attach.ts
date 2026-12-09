import type { Fleet } from "#terminals/fleet"
import { COMMAND } from "#terminals/name"
import { ToolRefusal } from "#terminals/protocol"
import { Deferred, Effect } from "effect"

const DETACH = 0x1d

export const attachHere = (fleet: Fleet, ref: string, takeover: boolean) =>
  Effect.gen(function* () {
    if (!process.stdin.isTTY || !process.stdout.isTTY)
      yield* new ToolRefusal({
        message: `${COMMAND} attach needs a terminal to attach from.`,
      })
    const ended = yield* Deferred.make<string>()
    const finish = (message: string) => {
      Effect.runFork(Deferred.succeed(ended, message))
    }
    const attachment = yield* fleet.attach(
      ref,
      {
        cols: process.stdout.columns,
        rows: process.stdout.rows,
        takeover,
      },
      {
        data: (bytes) => {
          process.stdout.write(bytes)
        },
        end: (message) => finish(message),
      },
    )
    process.stderr.write(
      `\r\n[Attached to ${ref}. ${takeover ? "You hold its keyboard" : "Watching until you type; your first key takes the keyboard"}. Ctrl-] detaches.]\r\n`,
    )
    const resized = () =>
      attachment.resize(process.stdout.columns, process.stdout.rows)
    const typed = (chunk: Buffer) => {
      const at = chunk.indexOf(DETACH)
      if (at >= 0) {
        if (at > 0) attachment.write(chunk.subarray(0, at))
        attachment.detach()
        finish(`Detached from ${ref}.`)
        return
      }
      attachment.write(chunk)
    }
    process.stdin.setRawMode(true)
    process.stdin.resume()
    process.stdin.on("data", typed)
    process.stdout.on("resize", resized)
    const message = yield* Deferred.await(ended)
    process.stdin.off("data", typed)
    process.stdout.off("resize", resized)
    process.stdin.setRawMode(false)
    process.stdin.pause()
    process.stderr.write(`\r\n[${message || `Detached from ${ref}.`}]\r\n`)
  })
