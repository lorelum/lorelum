import { describe, expect, test } from "bun:test";
import { invokesLoreCommand } from "./lore-command-detector.js";

describe("invokesLoreCommand (posix)", () => {
  test.each([
    // Direct invocations and paths
    "lore get practice.id",
    "lore",
    "/usr/local/bin/lore query 'auth'",
    "./dist/lore pack list",
    '"/Users/me/my tools/lore" get practice.id',
    "'/opt/lorelum/lore' get practice.id",
    "lore.cmd get practice.id",
    "lore.exe get practice.id",
    "/c/tools/lore.cmd get practice.id",
    // Compound statements, pipelines, subshells, control flow
    "cd /tmp && lore get practice.id",
    "false || lore query 'retry'",
    "echo before; lore get practice.id",
    "echo before | lore get practice.id",
    "echo before |& lore get practice.id",
    "echo before\nlore get practice.id",
    "(lore get practice.id)",
    "{ lore get practice.id; }",
    "if lore pack list >/dev/null; then echo ok; fi",
    "if ! lore get practice.id; then echo fail; fi",
    'for id in a b; do lore get "$id"; done',
    "case $x in a) lore get practice.id ;; esac",
    "case $x in (a|b) lore get practice.id ;; esac",
    "fn() { lore get practice.id; }",
    // Command and process substitutions (including inside double quotes and assignments)
    'printf "%s" "$(lore get practice.id)"',
    'out="$(echo "$(lore get practice.id)")"',
    'echo "prefix `lore get practice.id` suffix"',
    "echo `lore get practice.id`",
    'RESULT="$(lore query "abc")" echo "$RESULT"',
    'echo "${VAL:-$(lore get practice.id)}"',
    "diff <(lore pack list) <(cat expected.txt)",
    "echo hi >(lore get practice.id)",
    // Env assignments and leading redirections
    "FOO=bar lore get practice.id",
    "FOO='hello world' BAR=2 /usr/local/bin/lore query 'x'",
    ">/dev/null lore get practice.id",
    "2>/dev/null lore get practice.id",
    "</dev/null 2>&1 lore get practice.id",
    // Transparent wrappers and combinations
    "env lore get practice.id",
    'env "FOO=hello world" lore get practice.id',
    "env -i -u DEBUG -C /tmp FOO=1 lore get practice.id",
    "/usr/bin/env -- FOO=1 lore get practice.id",
    "command lore get practice.id",
    "command -p lore get practice.id",
    "command -- lore get practice.id",
    "exec lore get practice.id",
    "exec -l -a custom /usr/local/bin/lore get practice.id",
    "time lore get practice.id",
    "time -p lore query 'perf'",
    "nohup lore get practice.id &",
    "nice -n 5 lore get practice.id",
    "stdbuf -oL lore get practice.id",
    "stdbuf -o L lore get practice.id",
    "timeout 10 lore get practice.id",
    "timeout -s TERM -k 5 30s env FOO=1 lore get practice.id",
    "rtk lore get practice.id",
    "rtk proxy lore query 'hints'",
    "rtk -v proxy env FOO=1 /usr/local/bin/lore get practice.id",
    // Heredoc edge cases that still execute lore
    "python3 - <<'PY' && lore get practice.id\nprint('hello')\nPY",
    "cat <<EOF\n$(lore get practice.id)\nEOF",
    "cat <<EOF\n`lore get practice.id`\nEOF",
    // Line continuation
    "env FOO=1 \\\n  lore get practice.id",
  ])("matches command invocation: %s", (command) => {
    expect(invokesLoreCommand(command, "posix")).toBe(true);
  });

  test.each([
    // Ordinary non-lore commands and similar names
    "",
    "pwd",
    "git status",
    "explorer",
    "lore-dev get practice.id",
    "other_lore",
    "lore2",
    "echo lorelum",
    // Arguments and quoted strings mentioning standalone `lore` (Issue #351 core repros)
    'git commit -m "feat(hints): add lore hint working-set management"',
    'gh pr create --title "fix lore hook" --body "mentions lore query"',
    'gh issue comment 351 --body "run lore get after hook"',
    "echo lore",
    "echo 'lore get practice.id'",
    'echo "lore get practice.id"',
    "rg lore packages/cli",
    "git log --grep lore -n 5",
    "which lore",
    "type lore",
    "command -v lore",
    "command -V lore",
    "command -pv lore",
    ">lore echo ok",
    // Wrapper option/assignment values containing `lore`
    "env FOO=lore git status",
    "env -u lore git status",
    "exec -a lore echo hi",
    "rtk git commit -m 'fix lore'",
    "rtk proxy gh pr create --title 'fix lore hook'",
    "rtk proxy proxy lore",
    // Comments
    "# lore get practice.id\ngit status",
    "git status # lore get practice.id",
    // Heredocs and inline scripts
    "python3 - <<'PY'\nprint(\"lore\")\nPY",
    'python3 - <<"PY"\nprint("$(lore get practice.id)")\nPY',
    "cat <<-'EOF'\n\tlore get practice.id\n\tEOF",
    "cat <<EOF\nmentions lore in plain text\nEOF\ngit status",
    "cat <<< 'lore get practice.id'",
    "bun -e 'console.log(\"lore\")'",
    "python3 -c \"print('lore')\"",
    // Indirect scripts belong to `all-shell`
    "sh scripts/read-practice.sh",
    'bash -c "lore get practice.id"',
    // Unterminated malformed inputs degrade safely without throwing
    'echo "unterminated lore',
    "cat <<'EOF'\nlore without closing delimiter",
    "echo $(unterminated",
  ])("does not match non-invocation: %s", (command) => {
    expect(invokesLoreCommand(command, "posix")).toBe(false);
  });
});

describe("invokesLoreCommand (fish)", () => {
  test.each([
    "lore get practice.id",
    "echo (lore get practice.id)",
    'printf "%s" "$(lore get practice.id)"',
    "env FOO=1 lore get practice.id",
    "FOO=bar lore get practice.id",
    "rtk proxy lore query 'test'",
    "cd /tmp; and lore get practice.id",
  ])("matches fish invocation: %s", (command) => {
    expect(invokesLoreCommand(command, "fish")).toBe(true);
  });

  test.each([
    "echo lore",
    "echo 'don\\'t call lore'",
    'git commit -m "fix lore in fish"',
    "echo `lore get practice.id`",
  ])("does not match fish non-invocation: %s", (command) => {
    expect(invokesLoreCommand(command, "fish")).toBe(false);
  });
});

describe("invokesLoreCommand (powershell)", () => {
  test.each([
    "lore get practice.id",
    "LORE.EXE get practice.id",
    "C:\\tools\\lore.cmd get practice.id",
    '& "C:\\Program Files\\Lorelum\\lore.exe" get practice.id',
    ". lore.ps1",
    "$result = lore get practice.id",
    "$result=lore get practice.id",
    'Write-Output "$(lore get practice.id)"',
    'Write-Output @"\n$(lore get practice.id)\n"@',
    "Write-Output @'\nhello\n'@\nlore get practice.id",
    '$res = & "lore" get practice.id',
    "Set-Location C:\\repo; lore query 'test'",
    "rtk lore get practice.id",
    "rtk proxy lore get practice.id",
  ])("matches powershell invocation: %s", (command) => {
    expect(invokesLoreCommand(command, "powershell")).toBe(true);
  });

  test.each([
    'git commit -m "fix lore hook"',
    "Write-Output 'don''t run lore'",
    'Write-Output "escaped `"lore`" literal"',
    "Write-Output @'\nlore get practice.id\n'@",
    'Write-Output @"\nplain lore text\n"@',
    "# lore get practice.id\nGet-Location",
    "<# lore get practice.id #>\nGet-Location",
    '$cmd = "lore"',
    "$cmd = 'lore'",
    '"lore"',
    "echo foo 2>&1 lore",
  ])("does not match powershell non-invocation: %s", (command) => {
    expect(invokesLoreCommand(command, "powershell")).toBe(false);
  });
});

describe("invokesLoreCommand (cmd)", () => {
  test.each([
    "lore get practice.id",
    "LORE.CMD get practice.id",
    '"C:\\Program Files\\lore.exe" get practice.id',
    "@lore get practice.id",
    "call lore.cmd get practice.id",
    "cd /d C:\\repo && lore get practice.id",
    "echo hi & lore get practice.id",
    "(lore get practice.id)",
    "rtk lore get practice.id",
    "rtk proxy lore get practice.id",
    "lore>nul",
    ">nul lore get practice.id",
    "2>nul lore get practice.id",
  ])("matches cmd invocation: %s", (command) => {
    expect(invokesLoreCommand(command, "cmd")).toBe(true);
  });

  test.each([
    "echo lore",
    'git commit -m "fix lore hook"',
    "REM lore get practice.id",
    ":: lore get practice.id",
    "rtk git status && echo lore",
    ">lore echo ok",
  ])("does not match cmd non-invocation: %s", (command) => {
    expect(invokesLoreCommand(command, "cmd")).toBe(false);
  });
});
