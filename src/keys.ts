const KEYS = new Map([
  ["enter", "\r"],
  ["return", "\r"],
  ["tab", "\t"],
  ["escape", "\u001b"],
  ["esc", "\u001b"],
  ["backspace", "\u007f"],
  ["space", " "],
  ["delete", "\u001b[3~"],
  ["home", "\u001b[H"],
  ["end", "\u001b[F"],
  ["pageup", "\u001b[5~"],
  ["pagedown", "\u001b[6~"],
])

const ARROWS = new Map([
  ["up", "A"],
  ["down", "B"],
  ["right", "C"],
  ["left", "D"],
])

export function keyBytes(key: string, applicationCursor: boolean) {
  const lower = key.toLowerCase()
  const arrow = ARROWS.get(lower)
  if (arrow !== undefined)
    return applicationCursor ? `\u001bO${arrow}` : `\u001b[${arrow}`
  const named = KEYS.get(lower)
  if (named !== undefined) return named
  const control = /^(?:c|ctrl)-(.)$/iu.exec(key)
  if (control !== null) {
    const letter = (control[1] ?? "").toLowerCase()
    const code = letter.charCodeAt(0)
    if (code >= 97 && code <= 122) return String.fromCharCode(code - 96)
    if (letter === "[") return "\u001b"
    if (letter === "\\") return "\u001c"
    if (letter === "]") return "\u001d"
    return undefined
  }
  const meta = /^(?:m|alt)-(.)$/iu.exec(key)
  if (meta !== null) return `\u001b${meta[1] ?? ""}`
  return undefined
}

const KEY_NAMES = new Map([
  ["enter", "Enter"],
  ["return", "Enter"],
  ["tab", "Tab"],
  ["escape", "Escape"],
  ["esc", "Escape"],
  ["backspace", "Backspace"],
  ["space", "Space"],
  ["delete", "Delete"],
  ["home", "Home"],
  ["end", "End"],
  ["pageup", "PageUp"],
  ["pagedown", "PageDown"],
  ["up", "Up"],
  ["down", "Down"],
  ["left", "Left"],
  ["right", "Right"],
])

export function keyName(key: string) {
  const named = KEY_NAMES.get(key.toLowerCase())
  if (named !== undefined) return named
  const control = /^(?:c|ctrl)-(.)$/iu.exec(key)
  if (control !== null) return `C-${(control[1] ?? "").toLowerCase()}`
  const meta = /^(?:m|alt)-(.)$/iu.exec(key)
  if (meta !== null) return `M-${meta[1] ?? ""}`
  return key
}

export const INVISIBLE =
  /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/u

function controlName(code: number) {
  if (code === 0x0d || code === 0x0a) return "Enter"
  if (code === 0x09) return "Tab"
  if (code === 0x1b) return "Escape"
  if (code === 0x7f) return "Backspace"
  if (code === 0) return "C-@"
  if (code < 0x1b) return `C-${String.fromCharCode(code + 96)}`
  return `\\u{${code.toString(16)}}`
}

function quoted(run: string) {
  let shown = ""
  for (const char of run)
    shown +=
      char === '"' || char === "\\"
        ? `\\${char}`
        : INVISIBLE.test(char)
          ? `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`
          : char
  return `"${shown}"`
}

export function renderKeys(
  text: string | undefined,
  keys: ReadonlyArray<string>,
) {
  const parts: Array<string> = []
  let run = ""
  for (const char of text ?? "") {
    const code = char.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) {
      if (run !== "") parts.push(quoted(run))
      run = ""
      parts.push(controlName(code))
      continue
    }
    run += char
  }
  if (run !== "") parts.push(quoted(run))
  parts.push(...keys.map(keyName))
  return parts.join(" ")
}
