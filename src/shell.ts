import { Effect, FileSystem, Path } from "effect"

export const OPENING_ENVIRONMENT = "TERMINALS_OPENING"
export const SHELL_ENVIRONMENT = "TERMINALS_SHELL"
const PERSON_ZSH_ENV = `export TERMINALS_USER_ZDOTDIR="\${TERMINALS_USER_ZDOTDIR:-$HOME}"
TERMINALS_SHIM_ZDOTDIR="$ZDOTDIR"
ZDOTDIR="$TERMINALS_USER_ZDOTDIR"
[[ -f "$ZDOTDIR/.zshenv" ]] && source "$ZDOTDIR/.zshenv"
TERMINALS_USER_ZDOTDIR="\${ZDOTDIR:-$HOME}"
ZDOTDIR="$TERMINALS_SHIM_ZDOTDIR"
`

const PERSON_ZSH_RC = `_terminals_opening="\${${OPENING_ENVIRONMENT}-}"
_terminals_shell="\${${SHELL_ENVIRONMENT}-zsh}"
unset ${OPENING_ENVIRONMENT} ${SHELL_ENVIRONMENT}
ZDOTDIR="$TERMINALS_USER_ZDOTDIR"
[[ -f "$ZDOTDIR/.zshrc" ]] && source "$ZDOTDIR/.zshrc"
autoload -Uz add-zsh-hook add-zle-hook-widget
typeset -g _terminals_marked=0
_terminals_precmd() {
  local terminals_status=$?
  (( _terminals_marked )) && printf '\\e]133;D;%s\\a' "$terminals_status"
  _terminals_marked=1
  printf '\\e]133;A\\a'
}
_terminals_preexec() { printf '\\e]133;C\\a' }
_terminals_line_init() { printf '\\e]133;B\\a' }
add-zsh-hook precmd _terminals_precmd
add-zsh-hook preexec _terminals_preexec
add-zle-hook-widget line-init _terminals_line_init
_terminals_open() {
  local opening="$_terminals_opening" shell="$_terminals_shell"
  unset _terminals_opening _terminals_shell
  [[ -n "$opening" ]] || return 0
  _terminals_marked=1
  printf '\\e]133;C\\a'
  command "$shell" +o bg_nice -i -c "$opening"
}
_terminals_open
`

const PERSON_BASH_RC = `_terminals_opening="\${${OPENING_ENVIRONMENT}-}"
unset ${OPENING_ENVIRONMENT} ${SHELL_ENVIRONMENT}
[[ -f "$HOME/.bashrc" ]] && source "$HOME/.bashrc"
_terminals_marked=0
_terminals_armed=0
_terminals_prompt() {
  local terminals_status=$?
  _terminals_armed=0
  (( _terminals_marked )) && printf '\\e]133;D;%s\\a' "$terminals_status"
  _terminals_marked=1
  printf '\\e]133;A\\a'
}
_terminals_arm() { _terminals_armed=1; }
_terminals_command() {
  if (( _terminals_armed )) && [[ -z "\${READLINE_POINT+x}" && "$BASH_COMMAND" != _terminals_* ]]; then
    _terminals_armed=0
    printf '\\e]133;C\\a'
  fi
}
if [[ "$(declare -p PROMPT_COMMAND 2>/dev/null)" == "declare -a"* ]]; then
  PROMPT_COMMAND=(_terminals_prompt "\${PROMPT_COMMAND[@]}")
else
  PROMPT_COMMAND="_terminals_prompt\${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
fi
if (( BASH_VERSINFO[0] > 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4) )); then
  PS0="\${PS0-}"'\\e]133;C\\a'
else
  PROMPT_COMMAND="$PROMPT_COMMAND;_terminals_arm"
  trap _terminals_command DEBUG
fi
PS1="$PS1"'\\[\\e]133;B\\a\\]'
_terminals_open() {
  local opening="$_terminals_opening"
  unset _terminals_opening
  [[ -n "$opening" ]] || return 0
  _terminals_marked=1
  printf '\\e]133;C\\a'
  "$BASH" -i -c "$opening"
}
_terminals_open
`

const PLAIN_OPENING = `terminals_opening=$${OPENING_ENVIRONMENT}
unset ${OPENING_ENVIRONMENT} ${SHELL_ENVIRONMENT}
"$0" -c "$terminals_opening"
unset terminals_opening
exec "$0" -i`

const SHELL_READS = new Set([
  "ENV",
  "BASH_ENV",
  "SHELLOPTS",
  "BASHOPTS",
  "BASH_COMPAT",
  "BASH_LOADABLES_PATH",
  "BASH_XTRACEFD",
  "PROMPT_COMMAND",
  "PROMPT_DIRTRIM",
  "PS0",
  "PS1",
  "PS2",
  "PS3",
  "PS4",
  "INPUTRC",
  "POSIXLY_CORRECT",
  "GLOBIGNORE",
  "EXECIGNORE",
  "FIGNORE",
  "CDPATH",
  "HISTFILE",
  "HISTCONTROL",
  "HISTIGNORE",
  "HOSTFILE",
  "IFS",
  "TMOUT",
  "ZDOTDIR",
])

export function cleanShellEnvironment(
  environment: Readonly<Record<string, string>>,
) {
  const kept: Record<string, string> = {}
  for (const [name, value] of Object.entries(environment))
    if (!SHELL_READS.has(name) && !name.startsWith("BASH_FUNC_"))
      kept[name] = value
  return kept
}

type ShellLaunch = {
  readonly argv: ReadonlyArray<string>
  readonly environment: Readonly<Record<string, string>>
}

export function shellLaunch(input: {
  readonly stateFolder: string
  readonly shell: string
  readonly opening: string | null
  readonly person: boolean
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const name = path.basename(input.shell)
    const opened: Record<string, string> =
      input.opening === null
        ? {}
        : {
            [OPENING_ENVIRONMENT]: input.opening,
            [SHELL_ENVIRONMENT]: input.shell,
          }
    if (input.person && name === "zsh") {
      const folder = path.join(input.stateFolder, "zsh")
      yield* fileSystem.makeDirectory(folder, { recursive: true })
      yield* fileSystem.writeFileString(
        path.join(folder, ".zshenv"),
        PERSON_ZSH_ENV,
      )
      yield* fileSystem.writeFileString(
        path.join(folder, ".zshrc"),
        PERSON_ZSH_RC,
      )
      const zsh: ShellLaunch = {
        argv: [input.shell, "-i"],
        environment: { ...opened, ZDOTDIR: folder },
      }
      return zsh
    }
    if (input.person && name === "bash") {
      const file = path.join(input.stateFolder, "bashrc")
      yield* fileSystem.writeFileString(file, PERSON_BASH_RC)
      const bash: ShellLaunch = {
        argv: [input.shell, "--rcfile", file, "-i"],
        environment: { ...opened, BASH_SILENCE_DEPRECATION_WARNING: "1" },
      }
      return bash
    }
    const plain: ShellLaunch = {
      argv:
        input.opening === null
          ? [input.shell, "-i"]
          : [input.shell, "-c", PLAIN_OPENING],
      environment: opened,
    }
    return plain
  })
}

const SUPERVISOR_BASHES = ["/bin/bash", "/usr/bin/bash"]

function firstThere(candidates: ReadonlyArray<string>) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    for (const candidate of candidates)
      if (
        yield* fileSystem
          .exists(candidate)
          .pipe(Effect.orElseSucceed(() => false))
      )
        return candidate
    return null
  })
}

export const supervisorBash = firstThere(SUPERVISOR_BASHES)

export function personShell(environment: Readonly<Record<string, string>>) {
  return firstThere(
    [
      environment.SHELL,
      process.platform === "darwin" ? "/bin/zsh" : "/bin/bash",
      "/bin/zsh",
      "/bin/bash",
      "/usr/bin/bash",
      "/usr/bin/zsh",
    ].filter(
      (candidate): candidate is string =>
        candidate !== undefined && /\/(zsh|bash)$/u.test(candidate),
    ),
  ).pipe(Effect.map((found) => found ?? "/bin/sh"))
}
