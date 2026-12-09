import { Data, Effect, FileSystem, Predicate } from "effect"

export class EngineError extends Data.TaggedError("EngineError")<{
  readonly message: string
}> {}

const ENGINE_FUNCTIONS = [
  "ghostty_render_state_get_bg_color",
  "ghostty_render_state_get_cursor_visible",
  "ghostty_render_state_get_cursor_x",
  "ghostty_render_state_get_cursor_y",
  "ghostty_render_state_get_fg_color",
  "ghostty_render_state_get_grapheme",
  "ghostty_render_state_get_viewport",
  "ghostty_render_state_is_row_dirty",
  "ghostty_render_state_mark_clean",
  "ghostty_render_state_update",
  "ghostty_terminal_free",
  "ghostty_terminal_get_mode",
  "ghostty_terminal_get_scrollback_grapheme",
  "ghostty_terminal_get_scrollback_length",
  "ghostty_terminal_get_scrollback_line",
  "ghostty_terminal_has_response",
  "ghostty_terminal_is_alternate_screen",
  "ghostty_terminal_is_row_wrapped",
  "ghostty_terminal_new_with_config",
  "ghostty_terminal_read_response",
  "ghostty_terminal_resize",
  "ghostty_terminal_write",
  "ghostty_wasm_alloc_u8_array",
  "ghostty_wasm_free_u8_array",
] as const

type EngineFunction = (typeof ENGINE_FUNCTIONS)[number]

const CELL_BYTES = 16
const CONFIG_BYTES = 80
const GRAPHEME_CODEPOINTS = 16
const RESPONSE_BYTES = 256
const SNAPSHOT_MODES = [1, 1000, 1002, 1003, 1004, 1006, 2004]
const SNAPSHOT_TALL_ROWS = 16384

const BOLD = 1
const ITALIC = 2
const UNDERLINE = 4
const STRIKETHROUGH = 8
const INVERSE = 16
const INVISIBLE = 32
const BLINK = 64
const FAINT = 128

type Cell = {
  readonly codepoint: number
  readonly fg: number
  readonly bg: number
  readonly flags: number
  readonly width: number
  readonly grapheme: boolean
}

type Cursor = {
  readonly x: number
  readonly y: number
  readonly visible: boolean
}

type ShownLine = {
  readonly row: number
  readonly text: string
}

export function loadEngine(wasmPath: string) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const failed = (cause: unknown) =>
      new EngineError({
        message: `Ghostty's terminal engine could not be loaded from ${wasmPath}: ${String(cause)}`,
      })
    const bytes = yield* fileSystem
      .readFile(wasmPath)
      .pipe(Effect.mapError(failed))
    return yield* Effect.tryPromise({
      try: () => WebAssembly.compile(Uint8Array.from(bytes)),
      catch: failed,
    })
  })
}

function rgb(red: number, green: number, blue: number) {
  return (red << 16) | (green << 8) | blue
}

function styleOf(cell: Cell, fg: number, bg: number) {
  const parts = ["0"]
  if (cell.flags & BOLD) parts.push("1")
  if (cell.flags & FAINT) parts.push("2")
  if (cell.flags & ITALIC) parts.push("3")
  if (cell.flags & UNDERLINE) parts.push("4")
  if (cell.flags & BLINK) parts.push("5")
  if (cell.flags & INVERSE) parts.push("7")
  if (cell.flags & INVISIBLE) parts.push("8")
  if (cell.flags & STRIKETHROUGH) parts.push("9")
  if (cell.fg !== fg)
    parts.push(
      `38;2;${String((cell.fg >> 16) & 255)};${String((cell.fg >> 8) & 255)};${String(cell.fg & 255)}`,
    )
  if (cell.bg !== bg)
    parts.push(
      `48;2;${String((cell.bg >> 16) & 255)};${String((cell.bg >> 8) & 255)};${String(cell.bg & 255)}`,
    )
  return `\u001b[${parts.join(";")}m`
}

export class Screen {
  private readonly memory: WebAssembly.Memory
  private readonly functions: ReadonlyMap<EngineFunction, Function>
  private readonly handle: number
  private buffer = 0
  private bufferBytes = 0
  private columns: number
  private rowCount: number

  constructor(
    module: WebAssembly.Module,
    cols: number,
    rows: number,
    scrollbackBytes: number,
  ) {
    const instance = new WebAssembly.Instance(module, {
      env: { log: () => undefined },
    })
    const memory = instance.exports.memory
    if (!(memory instanceof WebAssembly.Memory))
      throw new EngineError({
        message: "Ghostty's terminal engine has no memory to share.",
      })
    this.memory = memory
    const functions = new Map<EngineFunction, Function>()
    for (const name of ENGINE_FUNCTIONS) {
      const found = instance.exports[name]
      if (!Predicate.isFunction(found))
        throw new EngineError({
          message: `Ghostty's terminal engine has no ${name}.`,
        })
      functions.set(name, found)
    }
    this.functions = functions
    this.columns = cols
    this.rowCount = rows
    const config = this.call("ghostty_wasm_alloc_u8_array", CONFIG_BYTES)
    new Uint8Array(this.memory.buffer, config, CONFIG_BYTES).fill(0)
    new DataView(this.memory.buffer).setUint32(config, scrollbackBytes, true)
    this.handle = this.call(
      "ghostty_terminal_new_with_config",
      cols,
      rows,
      config,
    )
    this.call("ghostty_wasm_free_u8_array", config, CONFIG_BYTES)
  }

  private call(name: EngineFunction, ...args: ReadonlyArray<number | boolean>) {
    const run = this.functions.get(name)
    const result: unknown = run === undefined ? 0 : run(...args)
    return Predicate.isNumber(result) ? result : 0
  }

  get cols() {
    return this.columns
  }

  get rows() {
    return this.rowCount
  }

  write(bytes: Uint8Array) {
    if (bytes.length === 0) return
    const pointer = this.call("ghostty_wasm_alloc_u8_array", bytes.length)
    new Uint8Array(this.memory.buffer).set(bytes, pointer)
    this.call("ghostty_terminal_write", this.handle, pointer, bytes.length)
    this.call("ghostty_wasm_free_u8_array", pointer, bytes.length)
  }

  resize(cols: number, rows: number) {
    if (cols === this.columns && rows === this.rowCount) return
    this.columns = cols
    this.rowCount = rows
    this.call("ghostty_terminal_resize", this.handle, cols, rows)
  }

  free() {
    if (this.buffer !== 0)
      this.call("ghostty_wasm_free_u8_array", this.buffer, this.bufferBytes)
    this.buffer = 0
    this.call("ghostty_terminal_free", this.handle)
  }

  private scratch(bytes: number) {
    if (this.buffer === 0 || this.bufferBytes < bytes) {
      if (this.buffer !== 0)
        this.call("ghostty_wasm_free_u8_array", this.buffer, this.bufferBytes)
      this.buffer = this.call("ghostty_wasm_alloc_u8_array", bytes)
      this.bufferBytes = bytes
    }
    return this.buffer
  }

  private cellsAt(pointer: number, count: number): ReadonlyArray<Cell> {
    const view = new DataView(this.memory.buffer, pointer, count * 16)
    const cells: Array<Cell> = []
    for (let index = 0; index < count; index += 1) {
      const at = index * CELL_BYTES
      cells.push({
        codepoint: view.getUint32(at, true),
        fg: rgb(
          view.getUint8(at + 4),
          view.getUint8(at + 5),
          view.getUint8(at + 6),
        ),
        bg: rgb(
          view.getUint8(at + 7),
          view.getUint8(at + 8),
          view.getUint8(at + 9),
        ),
        flags: view.getUint8(at + 10),
        width: view.getUint8(at + 11),
        grapheme: view.getUint8(at + 14) > 0,
      })
    }
    return cells
  }

  private grapheme(
    read: (pointer: number, count: number) => number,
    cell: Cell,
  ) {
    if (!cell.grapheme)
      return cell.codepoint === 0 ? " " : String.fromCodePoint(cell.codepoint)
    const pointer = this.call(
      "ghostty_wasm_alloc_u8_array",
      GRAPHEME_CODEPOINTS * 4,
    )
    const count = read(pointer, GRAPHEME_CODEPOINTS)
    const codepoints =
      count <= 0
        ? [cell.codepoint]
        : [
            ...new Uint32Array(
              this.memory.buffer.slice(pointer, pointer + count * 4),
            ),
          ]
    this.call("ghostty_wasm_free_u8_array", pointer, GRAPHEME_CODEPOINTS * 4)
    return String.fromCodePoint(...codepoints.filter((value) => value > 0))
  }

  private viewport() {
    this.call("ghostty_render_state_update", this.handle)
    const count = this.columns * this.rowCount
    const pointer = this.scratch(count * CELL_BYTES)
    const read = this.call(
      "ghostty_render_state_get_viewport",
      this.handle,
      pointer,
      count,
    )
    return read < 0 ? [] : this.cellsAt(pointer, count)
  }

  wrapped(row: number) {
    return (
      row > 0 &&
      row < this.rowCount &&
      this.call("ghostty_terminal_is_row_wrapped", this.handle, row) !== 0
    )
  }

  continuesAtTop() {
    return this.call("ghostty_terminal_is_row_wrapped", this.handle, 0) !== 0
  }

  private rowText(
    cells: ReadonlyArray<Cell>,
    glyph: (col: number, cell: Cell) => string,
    wrapped = false,
  ) {
    let text = ""
    cells.forEach((cell, col) => {
      if (cell.width === 0) return
      text += glyph(col, cell)
    })
    return wrapped ? text : text.trimEnd()
  }

  lines(): ReadonlyArray<string> {
    return this.shownLines().map((line) => line.text)
  }

  shownLines(): ReadonlyArray<ShownLine> {
    const cells = this.viewport()
    const lines: Array<ShownLine> = []
    const continues = (row: number) =>
      row < this.rowCount &&
      this.call("ghostty_terminal_is_row_wrapped", this.handle, row) !== 0
    for (let row = 0; row < this.rowCount; row += 1) {
      const rowCells = cells.slice(row * this.columns, (row + 1) * this.columns)
      const text = this.rowText(
        rowCells,
        (col, cell) =>
          this.grapheme(
            (pointer, count) =>
              this.call(
                "ghostty_render_state_get_grapheme",
                this.handle,
                row,
                col,
                pointer,
                count,
              ),
            cell,
          ),
        continues(row + 1),
      )
      const last = lines.at(-1)
      if (last !== undefined && continues(row))
        lines[lines.length - 1] = { row: last.row, text: `${last.text}${text}` }
      else lines.push({ row: row === 0 && continues(0) ? -1 : row, text })
    }
    return lines
  }

  scrollbackLength() {
    return this.call("ghostty_terminal_get_scrollback_length", this.handle)
  }

  private scrollbackCells(offset: number) {
    const pointer = this.scratch(this.columns * CELL_BYTES)
    const read = this.call(
      "ghostty_terminal_get_scrollback_line",
      this.handle,
      offset,
      pointer,
      this.columns,
    )
    return read < 0 ? [] : this.cellsAt(pointer, read)
  }

  scrollback(from: number, to: number): ReadonlyArray<string> {
    this.call("ghostty_render_state_update", this.handle)
    const lines: Array<string> = []
    for (let offset = from; offset < to; offset += 1)
      lines.push(
        this.rowText(this.scrollbackCells(offset), (col, cell) =>
          this.grapheme(
            (pointer, count) =>
              this.call(
                "ghostty_terminal_get_scrollback_grapheme",
                this.handle,
                offset,
                col,
                pointer,
                count,
              ),
            cell,
          ),
        ),
      )
    return lines
  }

  cursor(): Cursor {
    this.call("ghostty_render_state_update", this.handle)
    return {
      x: this.call("ghostty_render_state_get_cursor_x", this.handle),
      y: this.call("ghostty_render_state_get_cursor_y", this.handle),
      visible:
        this.call("ghostty_render_state_get_cursor_visible", this.handle) !== 0,
    }
  }

  alternate() {
    return this.call("ghostty_terminal_is_alternate_screen", this.handle) !== 0
  }

  mode(mode: number) {
    return (
      this.call("ghostty_terminal_get_mode", this.handle, mode, false) !== 0
    )
  }

  responses() {
    if (this.call("ghostty_terminal_has_response", this.handle) === 0)
      return null
    const pointer = this.call("ghostty_wasm_alloc_u8_array", RESPONSE_BYTES)
    const read = this.call(
      "ghostty_terminal_read_response",
      this.handle,
      pointer,
      RESPONSE_BYTES,
    )
    const bytes =
      read <= 0
        ? null
        : new Uint8Array(this.memory.buffer.slice(pointer, pointer + read))
    this.call("ghostty_wasm_free_u8_array", pointer, RESPONSE_BYTES)
    return bytes
  }

  private defaults() {
    return {
      fg: this.call("ghostty_render_state_get_fg_color", this.handle),
      bg: this.call("ghostty_render_state_get_bg_color", this.handle),
    }
  }

  private styled(
    cells: ReadonlyArray<Cell>,
    glyph: (col: number, cell: Cell) => string,
    full = false,
  ) {
    const { fg, bg } = this.defaults()
    let text = ""
    let style = ""
    let blank = ""
    cells.forEach((cell, col) => {
      if (cell.width === 0) return
      const next = styleOf(cell, fg, bg)
      const character = glyph(col, cell)
      if (
        character === " " &&
        cell.bg === bg &&
        (cell.flags & (INVERSE | UNDERLINE | STRIKETHROUGH)) === 0
      ) {
        blank += " "
        return
      }
      if (blank.length > 0) {
        if (style !== "\u001b[0m") text += "\u001b[0m"
        style = "\u001b[0m"
        text += blank
        blank = ""
      }
      if (next !== style) text += next
      style = next
      text += character
    })
    if (full && blank.length > 0) text += `\u001b[0m${blank}`
    return `${text}\u001b[0m`
  }

  private rowRendering(cells: ReadonlyArray<Cell>, row: number, full = false) {
    return this.styled(
      cells.slice(row * this.columns, (row + 1) * this.columns),
      (col, cell) =>
        this.grapheme(
          (pointer, count) =>
            this.call(
              "ghostty_render_state_get_grapheme",
              this.handle,
              row,
              col,
              pointer,
              count,
            ),
          cell,
        ),
      full,
    )
  }

  private cursorRendering() {
    const cursor = this.cursor()
    return `\u001b[${String(cursor.y + 1)};${String(cursor.x + 1)}H${cursor.visible ? "\u001b[?25h" : "\u001b[?25l"}`
  }

  redraw() {
    const cells = this.viewport()
    let text = "\u001b[?25l\u001b[H\u001b[2J"
    for (let row = 0; row < this.rowCount; row += 1)
      text += `\u001b[${String(row + 1)};1H${this.rowRendering(cells, row)}`
    this.call("ghostty_render_state_mark_clean", this.handle)
    return text + this.cursorRendering()
  }

  changes() {
    const dirty = this.call("ghostty_render_state_update", this.handle)
    if (dirty === 0) return ""
    const cells = this.viewport()
    let text = "\u001b[?25l"
    for (let row = 0; row < this.rowCount; row += 1)
      if (
        dirty === 2 ||
        this.call("ghostty_render_state_is_row_dirty", this.handle, row) !== 0
      )
        text += `\u001b[${String(row + 1)};1H\u001b[2K${this.rowRendering(cells, row)}`
    this.call("ghostty_render_state_mark_clean", this.handle)
    return text + this.cursorRendering()
  }

  finalSnapshot() {
    const cursor = this.cursor()
    const modes = SNAPSHOT_MODES.filter((mode) => this.mode(mode))
    const autowrap = this.mode(7)
    const kept = this.scrollbackLength()
    if (kept > 0 && !this.alternate()) {
      this.write(
        new TextEncoder().encode(
          `\u001b[r\u001b[?6l\u001b[${String(this.rowCount)};1H`,
        ),
      )
      this.resize(
        this.columns,
        Math.max(
          this.rowCount,
          Math.min(kept + this.rowCount, SNAPSHOT_TALL_ROWS),
        ),
      )
    }
    const parts: Array<string> = []
    this.call("ghostty_render_state_update", this.handle)
    const left = this.scrollbackLength()
    for (let offset = 0; offset < left; offset += 1)
      parts.push(
        `${this.styled(this.scrollbackCells(offset), (col, cell) =>
          this.grapheme(
            (pointer, count) =>
              this.call(
                "ghostty_terminal_get_scrollback_grapheme",
                this.handle,
                offset,
                col,
                pointer,
                count,
              ),
            cell,
          ),
        )}\r\n`,
      )
    const cells = this.viewport()
    for (let row = 0; row < this.rowCount; row += 1) {
      const soft = this.wrapped(row + 1)
      parts.push(this.rowRendering(cells, row, soft))
      if (row + 1 < this.rowCount && !soft) parts.push("\r\n")
    }
    parts.push(
      `\u001b[${String(cursor.y + 1)};${String(cursor.x + 1)}H${cursor.visible ? "\u001b[?25h" : "\u001b[?25l"}`,
    )
    for (const mode of modes) parts.push(`\u001b[?${String(mode)}h`)
    if (!autowrap) parts.push("\u001b[?7l")
    return new TextEncoder().encode(parts.join(""))
  }
}
