"""PreToolUse safety interceptor.

Evaluates tool calls (command execution, file writes/edits) against safety policies.
Blocks destructive actions (deny), flags high-impact operations for confirmation (ask),
and allows safe development workflows (allow).
"""

from __future__ import annotations

import os
import re
import shlex
import sys
from pathlib import Path
from typing import Any

current_dir = Path(__file__).resolve().parent
if str(current_dir) not in sys.path:
    sys.path.insert(0, str(current_dir))

try:
    from .common import find_repo_root, get_field, run_process
except (ImportError, ValueError):
    from common import find_repo_root, get_field, run_process

# Hard block patterns: strictly prohibited destructive operations
DENY_COMMAND_PATTERNS = [
    # Root and primary directory wipes (Unix, GNU, POSIX & Windows)
    (
        re.compile(
            r"\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*|-r\s+-f|-f\s+-r|--recursive\s+--force|--force\s+--recursive|--recursive\s+-f|-f\s+--recursive|--force\s+-r|-r\s+--force)\s+['\"]?(?:\/|\/\*|~|\/etc|\/usr|\/var|\/bin|\/lib|[c-zC-Z]:[\\/])['\"]?(?:\s|[\\/]|$|['\"\)`;|&])",
            re.IGNORECASE,
        ),
        "Recursive deletion of root, home, or system directory is strictly prohibited.",
    ),
    # Windows cmd.exe mass deletion patterns
    (
        re.compile(
            r"\b(del|erase)\b.*(?:\/s|\/f|\/q|-[a-zA-Z]*f).*([c-zC-Z]:[\\/]|\\|\*|\.git)",
            re.IGNORECASE,
        ),
        "Mass deletion targeting drive root or critical system directories is prohibited.",
    ),
    (
        re.compile(
            r"\b(rmdir|rd)\b.*(?:\/s|\/q|-r).*([c-zC-Z]:[\\/]|\\|\.git)",
            re.IGNORECASE,
        ),
        "Recursive directory removal targeting drive root or .git is prohibited.",
    ),
    # PowerShell destructive deletion patterns
    (
        re.compile(
            r"\b(?:remove-item|ri|rmdir|rd|del|erase|clear-item)\b(?=.*(?:-recurse|-r\b|/s))(?=.*(?:-force|-fo\b|/f|/q))(?=.*(?:[c-zC-Z]:[\\/]|/|\*|\.git|~))",
            re.IGNORECASE,
        ),
        "PowerShell recursive forced deletion of critical paths is prohibited.",
    ),
    # Git directory deletion (rm, PowerShell, cmd)
    (
        re.compile(
            r"\b(?:rm|remove-item|ri|del|erase|rd|rmdir)\b.*(?:\s|-[a-zA-Z]*)\.git(?:\s|[\\/]|$|\*|['\"\)`;|&])",
            re.IGNORECASE,
        ),
        "Direct deletion of the .git directory is prohibited.",
    ),
    # Disk & filesystem wiping
    (
        re.compile(
            r"\b(mkfs(\.[a-zA-Z0-9]+)?|fdisk|parted|diskpart|format\s+[a-zA-Z]:(?:\s|$))",
            re.IGNORECASE,
        ),
        "Raw disk partition or format operations are strictly prohibited.",
    ),
    (
        re.compile(
            r"\bdd\s+.*if=(/dev/zero|/dev/urandom|/dev/random)\b",
            re.IGNORECASE,
        ),
        "Direct block storage overwrites via dd are strictly prohibited.",
    ),
    # Fork bombs and execution stalls
    (
        re.compile(r":\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:", re.IGNORECASE),
        "Fork bomb patterns are strictly prohibited.",
    ),
    # Secret exfiltration patterns (piping or posting secret keys to remote endpoints)
    (
        re.compile(
            r"\b(curl|wget|nc|ncat|socat|Invoke-WebRequest|Invoke-RestMethod)\b.*(@\.env|@\.secrets|\.secrets[\\/]|\.pem\b|id_rsa\b|--post-file[=\s]+[^\s]*\.env|-T\s+[^\s]*\.env|--upload-file\s+[^\s]*\.env|-InFile[=\s]+[^\s]*(\.env|\.secrets|\.pem|id_rsa)|-InFile\s+[^\s]*\.env)",
            re.IGNORECASE,
        ),
        "Attempted exfiltration of sensitive secret files (.env, .secrets, private keys).",
    ),
    (
        re.compile(
            r"\b(cat|type|Get-Content)\s+([^\n|]*\.env|[^\n|]*\.secrets|.*\.pem|.*id_rsa)\s*\|\s*(curl|wget|nc|ncat|socat|Invoke-RestMethod|Invoke-WebRequest)\b",
            re.IGNORECASE,
        ),
        "Attempted piping of sensitive secret data to network endpoints.",
    ),
    (
        re.compile(
            r"\bpython(?:3)?\b.*(?:open|read_text|Path).*?(?:\.env|\.secrets|\.pem|id_rsa).*?(?:requests|httpx|urllib|socket|curl|post|send)",
            re.IGNORECASE,
        ),
        "Executing code that reads secrets and sends them over the network is strictly prohibited.",
    ),
    (
        re.compile(
            r"\brm\s+.*(?:\$HOME|\$USERPROFILE|%USERPROFILE%|%HOMEDRIVE%%HOMEPATH%)",
            re.IGNORECASE,
        ),
        "Recursive deletion of a user home directory is strictly prohibited.",
    ),
]

# High-impact and release-class operations requiring forced confirmation
# (force_ask ignores cached "Always Allow" grants, critical under always-proceed).
FORCE_ASK_COMMAND_PATTERNS = [
    # Destructive SQL DDL
    (
        re.compile(
            r"\b(DROP\s+(?:DATABASE|SCHEMA|TABLE|OWNED|ROLE)|TRUNCATE(?:\s+TABLE)?|ALTER\s+TABLE\s+.*\s+DROP\s+COLUMN)\b",
            re.IGNORECASE,
        ),
        "Destructive database schema operation (DROP/TRUNCATE) requires explicit confirmation.",
    ),
    # Destructive Git operations
    (
        re.compile(
            r"\bgit\s+reset\s+--hard\b",
            re.IGNORECASE,
        ),
        "Hard git reset destroys uncommitted changes and requires confirmation.",
    ),
    (
        re.compile(
            r"\bgit\s+clean\s+(-[a-zA-Z]*f[a-zA-Z]*d[a-zA-Z]*|-[a-zA-Z]*d[a-zA-Z]*f[a-zA-Z]*)\b",
            re.IGNORECASE,
        ),
        "Forced git clean removes untracked files and requires confirmation.",
    ),
    # Release-class actions (aligned with .claude/hooks/guard.py)
    (
        re.compile(r"\bgit\s+tag\s+(?!-l\b|--list\b)\S", re.IGNORECASE),
        "Creating a git tag requires explicit owner confirmation.",
    ),
    (
        re.compile(r"\bgit\s+push\b[^\n;|&]*?--tags\b", re.IGNORECASE),
        "Pushing git tags requires explicit owner confirmation.",
    ),
    (
        re.compile(r"\bgh\s+release\s+(?:create|edit|delete|upload)\b", re.IGNORECASE),
        "GitHub Release modifications require explicit owner confirmation.",
    ),
    (
        re.compile(
            r"\bgh\s+workflow\s+run\s+(?:release|build-release-images)\.yml\b",
            re.IGNORECASE,
        ),
        "Release/GHCR workflow dispatch requires explicit owner confirmation.",
    ),
    (
        re.compile(r"\bgh\s+secret\s+(?:set|delete)\b", re.IGNORECASE),
        "Repository secret modifications require explicit owner confirmation.",
    ),
    (
        re.compile(
            r"\bgh\s+api\b[^\n;|&]*?(?:-X|--method)\s*(?:PUT|PATCH|POST|DELETE)\b[^\n;|&]*?(?:rulesets|protection|environments)",
            re.IGNORECASE,
        ),
        "Repository protection/ruleset changes require explicit owner confirmation.",
    ),
    (
        re.compile(r"\b(?:docker\s+push|cosign\s+(?:sign|attest))\b", re.IGNORECASE),
        "Publishing or signing container images requires explicit owner confirmation.",
    ),
]

# Backward-compatible alias for tests referencing ASK_COMMAND_PATTERNS
ASK_COMMAND_PATTERNS = FORCE_ASK_COMMAND_PATTERNS

# Sensitive files that should not be directly overwritten with arbitrary data
CRITICAL_PROTECTED_FILES = {
    ".secrets/jwt_rs256.pem",
    ".secrets/jwt_rs256.pub",
    ".git/config",
    ".git/HEAD",
}
BYTE_PINNED_FILES = frozenset(
    {
        "frontend/src/main.tsx",
        "frontend/scripts/check-bundle-budget.test.mjs",
        "frontend/scripts/authenticated-visual-audit.mjs",
        ".github/workflows/nightly-full-gate.yml",
    }
)
FORBIDDEN_UE_LIVE_PATH = re.compile(
    r"(?:documents|\.\.)[/\\]+ue-live(?![\w-])", re.IGNORECASE
)
SUPPRESSION_PATTERNS = (
    r"nosemgrep",
    r"pragma:\s*allowlist secret",
    r"type:\s*ignore",
    r"eslint-disable",
    r"@ts-ignore",
    r"@ts-nocheck",
    r"suppressHydrationWarning",
    r"pragma:\s*no (?:cover|branch)",
    r"(?:istanbul|c8|v8) ignore",
    r"\b(?:test|it|describe)\.(?:only|fixme|skip)\(",
    r"pytest\.mark\.(?:xfail|skip)",
    r"pytest\.(?:skip|xfail)\(",
    r"#\s*noqa",
    r"//\s*nolint",
    r"pylint:\s*disable",
)
CO_AUTHORED_BY_RE = re.compile(r"co-authored-by:", re.IGNORECASE)
PROTECTED_GIT_BRANCHES = frozenset({"main", "master", "egorribun"})
NO_PUSH_BRANCHES = frozenset({"main", "followups", "next-batch"})
OFF_LIMITS_BRANCHES = frozenset({"followups", "next-batch"})
HOOK_PATH_TOKEN = re.compile(
    r"(?i)(?:^|[^A-Za-z0-9_])\.agents/hooks(?:/|\.json(?=$|[^A-Za-z0-9_.-])|$)"
)
HOOK_MUTATORS = frozenset(
    {
        "add-content",
        "chmod",
        "clear-content",
        "copy",
        "copy-item",
        "cp",
        "del",
        "erase",
        "icacls",
        "install",
        "ln",
        "move-item",
        "mv",
        "new-item",
        "out-file",
        "patch",
        "remove-item",
        "rename-item",
        "rm",
        "rmdir",
        "rd",
        "set-acl",
        "set-content",
        "tee",
        "touch",
        "truncate",
        "xcopy",
        "robocopy",
    }
)
GIT_GLOBAL_WITH_VALUE = {"-c", "-C", "--git-dir", "--work-tree", "--namespace"}
PUSH_WITH_VALUE = {"--exec", "--push-option", "--receive-pack", "--repo", "-o"}
SHELL_FLAGS = {
    "bash": {"-c", "-lc", "-cl"},
    "cmd": {"/c", "/k"},
    "cmd.exe": {"/c", "/k"},
    "powershell": {"-c", "-command"},
    "pwsh": {"-c", "-command"},
    "sh": {"-c"},
    "zsh": {"-c", "-lc", "-cl"},
}
INLINE_WRITE = re.compile(
    r"(?i)(?:\b(?:write(?:_text|_bytes)?|writeFile(?:Sync)?|unlink(?:Sync)?|"
    r"rename(?:Sync)?|replace|remove|chmod|Set-Content|Add-Content|Out-File|"
    r"Remove-Item|Move-Item|Copy-Item|New-Item|copy(?:file|2)?)\s*(?:\(|\b)|"
    r"\bopen\s*\([^)]*,\s*['\"](?:w|a|x)|(?:^|\s)(?:>>?|&>>?|>\|)\s*)"
)


def _shell_segments(command: str) -> list[list[str]]:
    lexer = shlex.shlex(command, posix=True, punctuation_chars=";&|>\n")
    lexer.whitespace = " \t\r"
    lexer.escape = ""
    lexer.whitespace_split = True
    lexer.commenters = "#"
    result: list[list[str]] = []
    current: list[str] = []
    for token in lexer:
        if token and all(char in ";&|\n" for char in token):
            if current:
                result.append(current)
                current = []
        else:
            current.append(token)
    if current:
        result.append(current)
    return result


def _program(token: str) -> str:
    return token.replace("\\", "/").rsplit("/", 1)[-1].casefold()


def _unwrap_command(tokens: list[str]) -> list[str]:
    index = 0
    wrappers = {"sudo", "command", "env", "exec", "nohup", "time"}
    value_options = {"-u", "--unset", "-C", "--chdir", "--user", "--group", "-g"}
    while index < len(tokens) and _program(tokens[index]) in wrappers:
        wrapper = _program(tokens[index])
        index += 1
        if wrapper in {"env", "sudo", "command", "time"}:
            while index < len(tokens) and tokens[index].startswith("-"):
                option = tokens[index]
                index += 2 if option in value_options else 1
        if wrapper == "env":
            while index < len(tokens) and re.match(
                r"^[A-Za-z_][A-Za-z0-9_]*=", tokens[index]
            ):
                index += 1
    while index < len(tokens) and re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", tokens[index]):
        index += 1
    return tokens[index:]


def _git_call(tokens: list[str]) -> tuple[str, list[str]] | None:
    tokens = _unwrap_command(tokens)
    if not tokens or _program(tokens[0]) not in {"git", "git.exe"}:
        return None
    index = 1
    while index < len(tokens) and tokens[index].startswith("-"):
        option = tokens[index]
        if option == "--":
            index += 1
            break
        index += 2 if option in GIT_GLOBAL_WITH_VALUE else 1
    if index >= len(tokens):
        return None
    return tokens[index].casefold(), tokens[index + 1 :]


def _ref_matches_set(
    value: str, targets: frozenset[str], *, refspec: bool = False
) -> bool:
    branch = value.strip("'\"")
    if refspec and ":" in branch:
        branch = branch.rsplit(":", 1)[1]
    branch = branch.lstrip("+").casefold()
    for prefix in ("refs/heads/", "refs/remotes/"):
        if branch.startswith(prefix):
            branch = branch[len(prefix) :]
    if branch.startswith("origin/"):
        branch = branch[len("origin/") :]
    if branch in targets:
        return True
    if branch.count("*") == 1:
        prefix, suffix = branch.split("*", 1)
        return any(
            name.startswith(prefix)
            and name.endswith(suffix)
            and len(name) >= len(prefix) + len(suffix)
            for name in targets
        )
    return False


def _protected_ref(value: str, *, refspec: bool = False) -> bool:
    return _ref_matches_set(value, PROTECTED_GIT_BRANCHES, refspec=refspec)


def _push_state(args: list[str]) -> tuple[list[str], bool, bool]:
    refs: list[str] = []
    force = delete = False
    index = 0
    while index < len(args):
        option = args[index]
        if option == "--":
            refs.extend(args[index + 1 :])
            break
        if option in {
            "--force",
            "--force-with-lease",
            "-f",
            "-uf",
            "-fu",
        } or option.startswith("--force-with-lease="):
            force = True
        if option in {"--delete", "-d", "--prune"}:
            delete = True
        if option == "--mirror":
            force = delete = True
        if option in PUSH_WITH_VALUE:
            index += 2
            continue
        if option.startswith("--") and "=" in option:
            index += 1
            continue
        if option.startswith("-"):
            force = force or (
                not option.startswith("--") and "f" in option[1:].casefold()
            )
            delete = delete or (
                not option.startswith("--") and "d" in option[1:].casefold()
            )
            index += 1
            continue
        refs.append(option)
        index += 1
    if (
        len(refs) > 1
        and ":" not in refs[0]
        and not refs[0].startswith(("+", "refs/heads/"))
    ):
        refs = refs[1:]
    elif (
        len(refs) == 1
        and refs[0].casefold() not in PROTECTED_GIT_BRANCHES
        and ":" not in refs[0]
        and not refs[0].startswith(("+", "refs/heads/"))
    ):
        refs = []
    forced_refspec = any(ref.startswith("+") for ref in refs)
    return (
        refs,
        force or forced_refspec,
        delete or any(ref.startswith(":") for ref in refs),
    )


def _protected_git_reason(tokens: list[str]) -> str | None:
    parsed = _git_call(tokens)
    if parsed is None:
        return None
    command, args = parsed
    if "--no-verify" in {arg.casefold() for arg in args}:
        return "--no-verify is banned; fix the hook failure instead."
    if command in {"commit", "merge", "cherry-pick", "tag", "notes"} and any(
        CO_AUTHORED_BY_RE.search(arg) for arg in args
    ):
        return "No Co-Authored-By trailer is allowed (AGENTS.md / CLAUDE.md)."
    if command == "push":
        refs, force, delete = _push_state(args)
        if any(option in {"--mirror", "--prune"} for option in args):
            return "Mirror or prune pushes may delete protected branches."
        if delete and any(_protected_ref(ref, refspec=True) for ref in refs):
            return "Deleting main/master/egorribun through git push is prohibited."
        if force and (
            not refs or any(_protected_ref(ref, refspec=True) for ref in refs)
        ):
            return "Force-pushing to main/master/egorribun is prohibited."
        if any(_ref_matches_set(ref, NO_PUSH_BRANCHES, refspec=True) for ref in refs):
            return "Pushes go to egorribun or topic/* only; main/followups/next-batch are off limits."
    if command in {"checkout", "switch"}:
        targets = [arg for arg in args if arg != "--" and not arg.startswith("-")]
        if any(_ref_matches_set(target, OFF_LIMITS_BRANCHES) for target in targets):
            return "followups/next-batch branches are off limits."
    if command in {"branch", "update-ref", "symbolic-ref"}:
        deleting = any(
            arg in {"-d", "-D", "--delete"}
            or (
                arg.startswith("-")
                and not arg.startswith("--")
                and "d" in arg[1:].casefold()
            )
            for arg in args
        )
        mutating_off_limits = deleting or any(
            arg in {"-m", "-M", "--move"}
            or (
                arg.startswith("-")
                and not arg.startswith("--")
                and "m" in arg[1:].casefold()
            )
            for arg in args
        )
        targets = [arg for arg in args if arg != "--" and not arg.startswith("-")]
        if deleting and any(_protected_ref(target) for target in targets):
            return "Deleting main/master/egorribun refs is prohibited."
        if mutating_off_limits and any(
            _ref_matches_set(target, OFF_LIMITS_BRANCHES) for target in targets
        ):
            return "followups/next-batch branches are off limits."
    return None


def _protected_gh_reason(tokens: list[str]) -> str | None:
    unwrapped = _unwrap_command(tokens)
    if not unwrapped or _program(unwrapped[0]) not in {"gh", "gh.exe"}:
        return None
    args = unwrapped[1:]
    if (
        len(args) >= 2
        and args[0].casefold() == "run"
        and args[1].casefold() == "cancel"
    ):
        return "Cancelling CI runs via gh run cancel is prohibited."
    if len(args) >= 2 and args[0].casefold() == "pr" and args[1].casefold() == "merge":
        merge_args = args[2:]
        lowered = [arg.casefold() for arg in merge_args]
        forbidden = {"--admin", "--auto", "--squash", "--rebase"}
        if any(arg in forbidden for arg in lowered):
            return "Merge only with --merge --match-head-commit; no --admin/--auto/--squash/--rebase."
        has_merge = "--merge" in lowered
        has_match_head = any(
            arg == "--match-head-commit" or arg.startswith("--match-head-commit=")
            for arg in lowered
        )
        if not (has_merge and has_match_head):
            return "gh pr merge requires --merge --match-head-commit <sha>."
    return None


def _tokens_mutate_target(tokens: list[str], matches_target: Any) -> bool:
    tokens = _unwrap_command(tokens)
    if not tokens or not any(
        matches_target(token.replace("\\", "/")) for token in tokens
    ):
        return False
    program = _program(tokens[0])
    if program in HOOK_MUTATORS:
        return True
    if program in {"sed", "perl"} and any(
        arg == "-i" or arg.startswith("-i") for arg in tokens[1:]
    ):
        return True
    inline_code_programs = {
        "python",
        "python3",
        "python.exe",
        "python3.exe",
        "node",
        "node.exe",
    }
    if program in inline_code_programs:
        code_flags = {"-c", "-e", "--eval"}
        has_code_flag = any(arg.casefold() in code_flags for arg in tokens[1:])
        if has_code_flag and INLINE_WRITE.search(" ".join(tokens[1:])):
            return True
    flags = {flag.casefold() for flag in SHELL_FLAGS.get(program, set())}
    if any(arg.casefold() in flags for arg in tokens[1:]) and INLINE_WRITE.search(
        " ".join(tokens[1:])
    ):
        return True
    if any(token in {">", ">>", "&>", "&>>", ">|", "&>|"} for token in tokens):
        return True
    parsed = _git_call(tokens)
    return parsed is not None and parsed[0] in {
        "apply",
        "checkout",
        "restore",
        "rm",
        "mv",
        "reset",
    }


def _mutates_hook(tokens: list[str]) -> bool:
    return _tokens_mutate_target(
        tokens, lambda normalized: bool(HOOK_PATH_TOKEN.search(normalized))
    )


def _mutates_byte_pinned(tokens: list[str]) -> bool:
    return _tokens_mutate_target(
        tokens,
        lambda normalized: any(
            pinned in normalized.casefold() for pinned in BYTE_PINNED_FILES
        ),
    )


def _nested_shell(tokens: list[str]) -> list[list[str]]:
    tokens = _unwrap_command(tokens)
    if not tokens:
        return []
    flags = {flag.casefold() for flag in SHELL_FLAGS.get(_program(tokens[0]), set())}
    for index, token in enumerate(tokens[1:], start=1):
        if token.casefold() in flags:
            payload = " ".join(tokens[index + 1 :])
            return _shell_segments(payload) if payload else []
    return []


def _pre_tool_command_policy(command: str) -> str | None:
    if FORBIDDEN_UE_LIVE_PATH.search(command):
        return "ue-live is never touched."
    try:
        segments = _shell_segments(command)
        for segment in segments:
            for tokens in [segment, *_nested_shell(segment)]:
                if _mutates_hook(tokens):
                    return "Modifying files under .agents/hooks or .agents/hooks.json is prohibited."
                if _mutates_byte_pinned(tokens):
                    return "Byte-pinned files and nightly-full-gate.yml are read-only."
                reason = _protected_git_reason(tokens)
                if reason is not None:
                    return reason
                gh_reason = _protected_gh_reason(tokens)
                if gh_reason is not None:
                    return gh_reason
    except ValueError:
        return "Unable to safely inspect malformed shell quoting; command denied."
    return None


def evaluate_run_command(cmd_line: str) -> dict[str, Any]:
    """Evaluate a shell command string for safety."""
    if not cmd_line or not cmd_line.strip():
        return {"decision": "allow", "reason": "Empty command."}

    cmd_normalized = cmd_line.strip()

    policy_reason = _pre_tool_command_policy(cmd_normalized)
    if policy_reason is not None:
        return {
            "decision": "deny",
            "reason": f"[PreToolUse Safety Block] {policy_reason} Command: {cmd_normalized[:80]}",
        }

    # Check DENY patterns
    for pattern, reason in DENY_COMMAND_PATTERNS:
        if pattern.search(cmd_normalized):
            return {
                "decision": "deny",
                "reason": f"[PreToolUse Safety Block] {reason} Command: {cmd_normalized[:80]}",
            }

    # Check FORCE_ASK patterns (cannot be bypassed by cached Always Allow)
    for pattern, reason in FORCE_ASK_COMMAND_PATTERNS:
        if pattern.search(cmd_normalized):
            return {
                "decision": "force_ask",
                "reason": f"[PreToolUse Safety Prompt] {reason} Command: {cmd_normalized[:80]}",
            }

    return {"decision": "allow", "reason": "Command passed safety inspection."}


def _is_permitted_antigravity_user_path(resolved_path: Path) -> str | None:
    """Return decision ('allow' or 'deny') for ~/.gemini paths, or None otherwise."""
    try:
        gemini_root = (Path.home() / ".gemini").resolve()
        rel_gemini = resolved_path.relative_to(gemini_root).as_posix().casefold()
    except (ValueError, OSError):
        return None
    if rel_gemini == "config/config.json":
        return "deny"
    if (
        rel_gemini.startswith("antigravity/brain/")
        or rel_gemini == "config/mcp_config.json"
        or rel_gemini.startswith("config/plugins/")
        or rel_gemini.startswith("config/skills/")
    ):
        return "allow"
    return None


def _git_head_text(resolved_repo: Path, rel_path: str) -> str | None:
    """Return tracked HEAD text ('' if new file), or None for ignored/non-git paths."""
    if not (resolved_repo / ".git").exists():
        return None
    ign_code, _, _ = run_process(
        ["git", "-C", str(resolved_repo), "check-ignore", "-q", rel_path],
        cwd=resolved_repo,
        timeout=5,
    )
    if ign_code == 0:
        return None
    show_code, stdout, _ = run_process(
        ["git", "-C", str(resolved_repo), "show", f"HEAD:{rel_path}"],
        cwd=resolved_repo,
        timeout=5,
    )
    return stdout if show_code == 0 else ""


def _extract_edit_texts(
    tool_name: str, args: dict[str, Any], resolved_path: Path
) -> tuple[str, str, str] | None:
    """Return (current, added, final) text if edit payload includes content."""
    current = ""
    try:
        if resolved_path.is_file():
            with resolved_path.open(
                "r", encoding="utf-8", errors="replace", newline=""
            ) as fh:
                current = fh.read()
    except OSError:
        current = ""

    if tool_name in {"write_file", "write_to_file"}:
        content = get_field(args, "Content", "CodeContent", "content")
        if not isinstance(content, str):
            return None
        if args.get("Append") is True:
            return current, content, current + content
        return current, content, content

    if tool_name in {"edit_file", "replace_file_content"}:
        edits = args.get("Edits")
        if isinstance(edits, list) and edits:
            final = current
            added_parts: list[str] = []
            for item in edits:
                if not isinstance(item, dict):
                    continue
                target = item.get("Target")
                replacement = item.get("Replacement")
                if not isinstance(target, str) or not isinstance(replacement, str):
                    continue
                if target and target not in final:
                    return None
                final = (
                    final.replace(target, replacement)
                    if target
                    else final + replacement
                )
                added_parts.append(replacement)
            if not added_parts:
                return None
            return current, "".join(added_parts), final

        target = get_field(args, "Target", "TargetContent")
        replacement = get_field(args, "Replacement", "ReplacementContent")
        if not isinstance(replacement, str):
            return None
        if isinstance(target, str) and target:
            if target not in current:
                return None
            final = current.replace(target, replacement)
        else:
            final = replacement
        return current, replacement, final

    return None


def _evaluate_content_guards(
    tool_name: str,
    args: dict[str, Any],
    resolved_repo: Path,
    resolved_path: Path,
    rel_path: str,
) -> str | None:
    """Apply LF, STATUS.md size, and suppression-marker guards when content is present."""
    extracted = _extract_edit_texts(tool_name, args, resolved_path)
    if extracted is None:
        return None
    current, added, final = extracted
    rel_lower = rel_path.casefold()
    if (
        "\r\n" in added
        and "\r\n" not in current
        and not rel_lower.endswith((".ps1", ".bat", ".cmd"))
    ):
        return "Repository files use LF line endings."
    if os.path.basename(rel_lower) == "status.md" and final.count("\n") > 150:
        return "STATUS.md must stay at 150 lines or fewer."
    baseline = _git_head_text(resolved_repo, rel_path)
    if baseline is None:
        return None
    grown = [
        pattern
        for pattern in SUPPRESSION_PATTERNS
        if len(re.findall(pattern, final)) > len(re.findall(pattern, baseline))
    ]
    if grown:
        return (
            "New suppression/skip/coverage-ignore markers are banned: "
            + ", ".join(grown)
            + "."
        )
    return None


def evaluate_file_modification(tool_name: str, args: dict[str, Any]) -> dict[str, Any]:
    """Evaluate file creation or replacement for safety."""
    target_file = get_field(
        args, "Path", "TargetFile", "target_file", "path", "file", default=""
    )
    if not target_file:
        return {"decision": "allow", "reason": "No target file specified."}

    # Resolve relative tool paths from the repository root and normalize
    # backslash separators before checking the final in-repository target.
    repo_root = find_repo_root()
    target_text = str(target_file)
    if FORBIDDEN_UE_LIVE_PATH.search(target_text):
        return {
            "decision": "deny",
            "reason": "[PreToolUse Safety Block] ue-live is never touched.",
        }
    if os.name != "nt":
        target_text = target_text.replace("\\", "/")
        if re.match(r"^[a-zA-Z]:/", target_text):
            return {
                "decision": "deny",
                "reason": f"[PreToolUse Safety Block] File modifications must stay inside the repository: '{target_file}'.",
            }
    target_path = Path(target_text)
    if not target_path.is_absolute():
        target_path = repo_root / target_path
    try:
        resolved_path = target_path.resolve()
        path_str = resolved_path.as_posix()
    except Exception:
        path_str = str(target_path).replace("\\", "/")

    # Check for system path traversal outside repository
    system_paths = [
        "/etc/",
        "/usr/",
        "/bin/",
        "/sbin/",
        "c:/windows/",
        "c:/program files/",
        "c:/program files (x86)/",
    ]
    path_lower = path_str.lower()
    raw_lower = target_text.replace("\\", "/").lower()
    for sys_path in system_paths:
        if (
            path_lower.startswith(sys_path)
            or sys_path in path_lower
            or raw_lower.startswith(sys_path)
            or sys_path in raw_lower
        ):
            return {
                "decision": "deny",
                "reason": f"[PreToolUse Safety Block] Modifications to system path '{target_file}' are prohibited.",
            }

    # Check critical protected files
    try:
        resolved_repo = repo_root.resolve()
        resolved_path = target_path.resolve()
        rel_path = resolved_path.relative_to(resolved_repo).as_posix()
        rel_path_key = rel_path.casefold()
        if (
            rel_path_key == ".agents/hooks"
            or rel_path_key == ".agents/hooks.json"
            or rel_path_key.startswith(".agents/hooks/")
        ):
            return {
                "decision": "deny",
                "reason": f"[PreToolUse Safety Block] Modifications to hook policy files are prohibited: '{rel_path}'.",
            }
        if rel_path_key in BYTE_PINNED_FILES:
            return {
                "decision": "deny",
                "reason": f"[PreToolUse Safety Block] Byte-pinned file '{rel_path}' is read-only.",
            }
        if rel_path_key in {path.casefold() for path in CRITICAL_PROTECTED_FILES}:
            return {
                "decision": "force_ask",
                "reason": f"[PreToolUse Safety Prompt] Target file '{rel_path}' is a critical security artifact. Overwrite requires confirmation.",
            }
        content_reason = _evaluate_content_guards(
            tool_name, args, resolved_repo, resolved_path, rel_path
        )
        if content_reason is not None:
            return {
                "decision": "deny",
                "reason": f"[PreToolUse Safety Block] {content_reason}",
            }
    except (ValueError, OSError):
        antigravity_decision = _is_permitted_antigravity_user_path(resolved_path)
        if antigravity_decision == "allow":
            return {
                "decision": "allow",
                "reason": "Permitted Antigravity user customization/artifact path.",
            }
        if antigravity_decision == "deny":
            return {
                "decision": "deny",
                "reason": "[PreToolUse Safety Block] Direct edits to ~/.gemini/config/config.json are prohibited; use Antigravity Settings UI.",
            }
        return {
            "decision": "deny",
            "reason": f"[PreToolUse Safety Block] File modifications must stay inside the repository: '{target_file}'.",
        }

    return {
        "decision": "allow",
        "reason": "File modification passed safety inspection.",
    }


def _has_conflicting_fields(data: dict[str, Any], *keys: str) -> bool:
    """Reject aliases that give different values for the same protocol field."""
    values = [data[key] for key in keys if key in data]
    return any(
        type(value) is not type(values[0]) or value != values[0] for value in values[1:]
    )


def evaluate_pre_tool(payload: dict[str, Any]) -> dict[str, Any]:
    """Main evaluation entry point for PreToolUse events."""
    if not isinstance(payload, dict) or _has_conflicting_fields(
        payload, "toolCall", "tool_call"
    ):
        return {"decision": "deny", "reason": "Malformed or ambiguous tool call."}
    tool_call = get_field(payload, "toolCall", "tool_call")
    if not isinstance(tool_call, dict):
        return {"decision": "deny", "reason": "Missing or malformed tool call."}

    if _has_conflicting_fields(
        tool_call, "name", "tool_name"
    ) or _has_conflicting_fields(tool_call, "args", "arguments"):
        return {"decision": "deny", "reason": "Ambiguous tool call fields."}

    tool_name = get_field(tool_call, "name", "tool_name")
    args = get_field(tool_call, "args", "arguments")
    if (
        not isinstance(tool_name, str)
        or not tool_name.strip()
        or not isinstance(args, dict)
    ):
        return {
            "decision": "deny",
            "reason": "Missing or malformed tool name or arguments.",
        }

    if tool_name in {"run_command", "shell_command", "exec_command", "terminal"}:
        command_keys = ("CommandLine", "commandLine", "command_line", "cmd")
        if _has_conflicting_fields(args, *command_keys):
            return {"decision": "deny", "reason": "Ambiguous command arguments."}
        cmd_line = get_field(args, *command_keys)
        if not isinstance(cmd_line, str) or not cmd_line.strip():
            return {"decision": "deny", "reason": "Missing or malformed command."}
        return evaluate_run_command(cmd_line)

    if tool_name in {
        "write_to_file",
        "replace_file_content",
        "write_file",
        "edit_file",
        "apply_patch",
    }:
        target_keys = ("Path", "TargetFile", "target_file", "path", "file")
        if _has_conflicting_fields(args, *target_keys):
            return {"decision": "deny", "reason": "Ambiguous target file arguments."}
        target = get_field(args, *target_keys)
        if not isinstance(target, str) or not target.strip():
            return {"decision": "deny", "reason": "Missing or malformed target file."}
        return evaluate_file_modification(tool_name, args)

    # Preserve the existing behavior for other, well-formed tool calls.
    return {"decision": "allow", "reason": f"Tool '{tool_name}' allowed by default."}
