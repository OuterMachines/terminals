import type { Screen } from "#terminals/engine"

const SIGNATURE_ROWS = 3
const PRUNE_SEARCH_ROWS = 4096
const PROMPT_REDRAW_ROWS = 4
const CARRIED_CHARACTERS = 1024 * 1024
const MAPPED_ROWS = 4096

type Line = { readonly row: number; text: string }

type Anchor = {
  readonly index: number
  readonly texts: ReadonlyArray<string>
}

export type OutputWatch = {
  readonly send: boolean
  readonly alternate: boolean
  readonly shown: ReadonlyArray<string>
  from: number
  before: string | null
  accepted: number | null
  back: number | null
  begun: number | null
  next: number
  pending: Line | null
  wrapped: boolean
  tail: string
  wanted: string | null
  met: boolean
  returning: boolean
  command: number | null
  output: number | null
  echo: string | null
  reset: boolean
  lines: number | null
  remap: boolean
}

type Accepted = {
  row: number | null
  output: number | null
  echo: string | null
  lines: number | null
  remap: boolean
  started: boolean
}

type Move = {
  readonly watch: OutputWatch
  readonly consumed: boolean
  readonly offset: number
  readonly sameLine: boolean
  readonly commandLines: number | null
}

export class ShownRows {
  private pruned = 0
  private anchor: Anchor | null = null
  private last: Accepted | null = null
  private readonly watches = new Set<OutputWatch>()

  private active() {
    return this.watches.size > 0 || this.last !== null
  }

  private top(screen: Screen) {
    return this.pruned + screen.scrollbackLength()
  }

  private cursorRow(screen: Screen) {
    return this.top(screen) + screen.cursor().y
  }

  private lineStart(screen: Screen) {
    const top = this.top(screen)
    let row = screen.cursor().y
    while (row > 0 && screen.wrapped(row)) row -= 1
    if (row > 0 || !screen.continuesAtTop()) return top + row
    const length = screen.scrollbackLength()
    if (length === 0) return top
    let index = length - 1
    while (
      index > 0 &&
      (screen.scrollback(index - 1, index)[0] ?? "").length >= screen.cols
    )
      index -= 1
    return this.pruned + index
  }

  watch(screen: Screen, send: boolean): OutputWatch {
    if (!this.active()) {
      this.anchor = null
      this.follow(screen)
    }
    const alternate = screen.alternate()
    const cursor = screen.cursor().y
    const top = this.top(screen)
    const line = screen
      .shownLines()
      .findLast((candidate) => candidate.row <= cursor)
    const from = send ? top + cursor + 1 : top + (line?.row ?? cursor)
    if (send && !alternate)
      this.last = {
        row: this.lineStart(screen),
        output: top + cursor + 1,
        echo: null,
        lines: null,
        remap: false,
        started: false,
      }
    const last = this.last
    const floor =
      !send &&
      !alternate &&
      last !== null &&
      last.row !== null &&
      last.row < from
        ? last
        : null
    const watch: OutputWatch = {
      send,
      alternate,
      shown: alternate ? screen.lines() : [],
      from,
      before: send ? null : (line?.text ?? ""),
      accepted: null,
      back: null,
      begun: null,
      next: 0,
      pending: null,
      wrapped: false,
      tail: "",
      wanted: null,
      met: false,
      returning: false,
      command: send ? this.lineStart(screen) : (floor?.row ?? null),
      output: send ? top + cursor + 1 : (floor?.output ?? null),
      echo: floor?.echo ?? null,
      reset: false,
      lines: null,
      remap: false,
    }
    this.watches.add(watch)
    return watch
  }

  forget(watch: OutputWatch) {
    this.watches.delete(watch)
    if (!this.active()) this.anchor = null
  }

  commandStarted(screen: Screen) {
    if (!this.active() || screen.alternate()) return
    this.follow(screen)
    const row = this.cursorRow(screen)
    const last = this.last
    if (last !== null && !last.started) {
      last.started = true
      last.output = row
      this.rememberLast(screen)
    }
    for (const watch of this.watches)
      if (watch.send && !watch.alternate && watch.accepted === null) {
        watch.accepted = row
        watch.output = row
        this.remember(screen, watch)
      }
  }

  enteringAlternate(screen: Screen) {
    if (!this.active() || screen.alternate()) return
    this.follow(screen)
    const lineStart = this.lineStart(screen)
    const last = this.last
    if (last !== null)
      last.lines =
        last.row === null
          ? null
          : this.linesBetween(screen, last.row, lineStart)
    for (const watch of this.watches) {
      if (watch.alternate) continue
      watch.lines =
        watch.command === null
          ? null
          : this.linesBetween(screen, watch.command, lineStart)
      const start = this.startOf(watch)
      if (start !== null && start <= lineStart)
        this.consume(screen, watch, start, lineStart)
    }
  }

  leftAlternate(screen: Screen) {
    if (!this.active() || screen.alternate()) return
    this.follow(screen)
    const lineStart = this.lineStart(screen)
    const last = this.last
    if (last !== null && last.remap) {
      last.remap = false
      last.row =
        last.lines === null
          ? null
          : this.linesBack(screen, lineStart, last.lines)
      last.output = last.row === null ? null : this.lineAfter(screen, last.row)
    }
    for (const watch of this.watches) {
      if (watch.remap) {
        watch.remap = false
        this.remapCommand(screen, watch, lineStart, watch.lines)
      }
      if (!watch.returning) continue
      watch.returning = false
      this.moveTo(watch, lineStart, true)
      watch.before = null
    }
  }

  private remapCommand(
    screen: Screen,
    watch: OutputWatch,
    lineStart: number,
    lines: number | null,
  ) {
    const command =
      lines === null ? null : this.linesBack(screen, lineStart, lines)
    watch.command = command
    watch.output = command === null ? null : this.lineAfter(screen, command)
    if (command === null) watch.reset = true
  }

  private textAt(screen: Screen, row: number) {
    const top = this.top(screen)
    if (row < top) return null
    return (
      screen
        .shownLines()
        .find((candidate) => candidate.row >= 0 && top + candidate.row === row)
        ?.text ?? null
    )
  }

  private rememberLast(screen: Screen) {
    const last = this.last
    if (last === null || last.echo !== null || last.row === null) return
    if (this.cursorRow(screen) <= last.row) return
    last.echo = this.textAt(screen, last.row)
    if (last.echo === null) return
    for (const watch of this.watches)
      if (watch.command === last.row && watch.echo === null)
        watch.echo = last.echo
  }

  private remember(screen: Screen, watch: OutputWatch) {
    const command = watch.command
    if (watch.echo !== null || command === null) return
    const text = this.textAt(screen, command)
    if (text === null) return
    watch.echo = text
    const last = this.last
    if (last !== null && last.row === command && last.echo === null)
      last.echo = text
  }

  private continues(screen: Screen, row: number) {
    const top = this.top(screen)
    if (row >= top) {
      const at = row - top
      return at === 0 ? screen.continuesAtTop() : screen.wrapped(at)
    }
    const index = row - this.pruned
    if (index <= 0) return false
    return (screen.scrollback(index - 1, index)[0] ?? "").length >= screen.cols
  }

  private linesBetween(screen: Screen, from: number, to: number) {
    if (from > to || to - from > MAPPED_ROWS || from < this.pruned) return null
    let count = 0
    for (let row = to; row > from; row -= 1)
      if (!this.continues(screen, row)) count += 1
    return count
  }

  private linesBack(screen: Screen, from: number, count: number) {
    let row = from
    let left = count
    while (left > 0) {
      row -= 1
      if (row < this.pruned || from - row > MAPPED_ROWS) return null
      if (!this.continues(screen, row)) left -= 1
    }
    return row
  }

  private lineAfter(screen: Screen, row: number) {
    const last = this.top(screen) + screen.rows
    let next = row + 1
    while (next < last && this.continues(screen, next)) next += 1
    return next
  }

  private restart(screen: Screen, watch: OutputWatch, row: number) {
    if (watch.alternate) watch.back = row
    else watch.accepted = row
    if (row < (watch.command ?? row)) watch.reset = true
    this.remember(screen, watch)
  }

  wrote(screen: Screen) {
    if (!this.active()) return
    this.follow(screen)
    if (screen.alternate()) return
    this.rememberLast(screen)
    const row = this.cursorRow(screen)
    for (const watch of this.watches) {
      if (watch.returning) {
        watch.returning = false
        this.moveTo(watch, this.lineStart(screen), true)
        watch.before = null
        continue
      }
      if (watch.alternate) {
        watch.back ??= row
        continue
      }
      const allowed = watch.accepted === null ? PROMPT_REDRAW_ROWS : 0
      const command = watch.command
      if (command === null) {
        const reference = watch.accepted ?? watch.from - 1
        if (row < reference - allowed)
          this.restart(screen, watch, this.top(screen))
        continue
      }
      if (row > command) this.remember(screen, watch)
      const start = watch.accepted ?? watch.from
      if (row >= start) continue
      const output = watch.output ?? start
      if (row >= output) this.restart(screen, watch, row)
      else if (row >= command - allowed) {
        if (start > output) this.restart(screen, watch, output)
      } else this.restart(screen, watch, this.top(screen))
    }
  }

  resized(screen: Screen, resize: () => void) {
    if (!this.active()) {
      resize()
      return
    }
    this.follow(screen)
    const moves: Array<Move> = []
    const last = this.last
    let lastLines: number | null = null
    if (screen.alternate()) {
      if (last !== null) last.remap = true
      for (const watch of this.watches) {
        if (!watch.alternate || watch.back !== null) watch.returning = true
        if (!watch.alternate && watch.command !== null) watch.remap = true
      }
    } else {
      const cursor = this.cursorRow(screen)
      const lineStart = this.lineStart(screen)
      lastLines =
        last === null || last.row === null
          ? null
          : this.linesBetween(screen, last.row, lineStart)
      for (const watch of this.watches) {
        const start = this.startOf(watch)
        if (start === null) continue
        const command = watch.alternate ? null : watch.command
        const commandLines =
          command === null
            ? null
            : this.linesBetween(screen, command, lineStart)
        if (start > lineStart) {
          moves.push({
            watch,
            consumed: false,
            offset: start - cursor,
            sameLine: false,
            commandLines,
          })
          continue
        }
        this.consume(screen, watch, start, lineStart)
        moves.push({
          watch,
          consumed: true,
          offset: 0,
          sameLine: start === lineStart,
          commandLines,
        })
      }
    }
    const wasAlternate = screen.alternate()
    resize()
    this.anchor = null
    this.follow(screen)
    if (screen.alternate()) {
      for (const move of moves) move.watch.returning = true
      return
    }
    const cursor = this.cursorRow(screen)
    const lineStart = this.lineStart(screen)
    if (last !== null && !wasAlternate) {
      last.row =
        lastLines === null ? null : this.linesBack(screen, lineStart, lastLines)
      last.output = last.row === null ? null : this.lineAfter(screen, last.row)
    }
    for (const move of moves) {
      this.moveTo(
        move.watch,
        move.consumed ? lineStart : cursor + move.offset,
        move.consumed,
      )
      if (move.consumed && !move.sameLine) move.watch.before = null
      if (move.watch.command === null || move.watch.alternate) continue
      this.remapCommand(screen, move.watch, lineStart, move.commandLines)
    }
  }

  private startOf(watch: OutputWatch) {
    return watch.alternate ? watch.back : (watch.accepted ?? watch.from)
  }

  private moveTo(watch: OutputWatch, row: number, lineStart: boolean) {
    if (watch.alternate) watch.back = row
    else if (watch.accepted !== null) watch.accepted = row
    else watch.from = row
    watch.begun = row
    watch.next = lineStart ? row : row - 1
    watch.pending = null
    watch.wrapped = false
  }

  private begin(watch: OutputWatch, start: number) {
    if (watch.begun === start) return
    watch.begun = start
    watch.next = start - 1
    watch.pending = null
    watch.wrapped = false
  }

  private kept(watch: OutputWatch, line: Line, start: number) {
    if (line.row < start) return false
    if (line.row === start && line.text === watch.before) return false
    return watch.echo === null || line.text !== watch.echo
  }

  private settle(watch: OutputWatch, start: number) {
    const line = watch.pending
    if (line === null || !this.kept(watch, line, start)) return
    watch.tail = `${watch.tail}\n${line.text}`
    const wanted = watch.wanted
    if (wanted !== null && watch.tail.includes(wanted)) watch.met = true
    watch.tail = watch.tail.slice(-(wanted?.length ?? CARRIED_CHARACTERS))
  }

  private scan(screen: Screen, watch: OutputWatch, start: number) {
    const length = screen.scrollbackLength()
    const first = Math.max(watch.next - this.pruned, 0)
    if (first >= length) return
    for (const [offset, text] of screen.scrollback(first, length).entries()) {
      const pending = watch.pending
      if (watch.wrapped && pending !== null) pending.text += text
      else {
        this.settle(watch, start)
        watch.pending = { row: this.pruned + first + offset, text }
      }
      watch.wrapped = text.length >= screen.cols
    }
    watch.next = this.pruned + length
  }

  private consume(
    screen: Screen,
    watch: OutputWatch,
    start: number,
    lineStart: number,
  ) {
    this.begin(watch, start)
    this.scan(screen, watch, start)
    const top = this.top(screen)
    for (const shown of screen.shownLines()) {
      const pending = watch.pending
      if (shown.row === -1 && pending !== null) {
        pending.text += shown.text
        continue
      }
      const row = top + Math.max(shown.row, 0)
      if (row >= lineStart) break
      this.settle(watch, start)
      watch.pending = { row, text: shown.text }
    }
    const pending = watch.pending
    if (pending !== null && pending.row < lineStart) this.settle(watch, start)
    watch.pending = null
  }

  private holds(screen: Screen, anchor: Anchor, index: number) {
    const first = index - anchor.texts.length + 1
    if (first < 0 || index >= screen.scrollbackLength()) return false
    if (screen.scrollback(index, index + 1)[0] !== anchor.texts.at(-1))
      return false
    return screen
      .scrollback(first, index + 1)
      .every((text, at) => text === anchor.texts[at])
  }

  private follow(screen: Screen) {
    const length = screen.scrollbackLength()
    const anchor = this.anchor
    const moved = anchor !== null && !this.holds(screen, anchor, anchor.index)
    if (anchor !== null && moved) {
      let found = -1
      const lowest = Math.max(0, anchor.index - PRUNE_SEARCH_ROWS)
      for (
        let index = Math.min(anchor.index, length) - 1;
        index >= lowest;
        index -= 1
      )
        if (this.holds(screen, anchor, index)) {
          found = index
          break
        }
      this.pruned += found < 0 ? anchor.index + 1 : anchor.index - found
      if (found < 0) {
        const last = this.last
        if (last !== null) {
          last.row = null
          last.output = null
        }
        for (const watch of this.watches)
          this.restart(screen, watch, this.top(screen))
      }
    }
    if (length < SIGNATURE_ROWS) this.anchor = null
    else if (moved || anchor?.index !== length - 1)
      this.anchor = {
        index: length - 1,
        texts: screen.scrollback(length - SIGNATURE_ROWS, length),
      }
  }

  shows(screen: Screen, watch: OutputWatch, wanted: string) {
    if (screen.alternate()) {
      const shown = watch.alternate ? watch.shown : []
      return screen
        .lines()
        .filter((text, at) => text !== shown[at])
        .join("\n")
        .includes(wanted)
    }
    if (watch.wanted === null) {
      watch.wanted = wanted
      if (watch.tail.includes(wanted)) watch.met = true
      watch.tail = watch.tail.slice(-wanted.length)
    }
    const start = this.startOf(watch)
    if (start === null) return false
    this.begin(watch, start)
    this.scan(screen, watch, start)
    if (watch.met) return true
    const top = this.top(screen)
    let text = watch.tail
    let line: Line | null = watch.pending === null ? null : { ...watch.pending }
    for (const shown of screen.shownLines()) {
      if (shown.row === -1 && line !== null) {
        line.text += shown.text
        continue
      }
      if (line !== null && this.kept(watch, line, start))
        text += `\n${line.text}`
      line = { row: top + shown.row, text: shown.text }
    }
    if (line !== null && this.kept(watch, line, start)) text += `\n${line.text}`
    return text.includes(wanted)
  }
}
