"""Guardrails against catastrophic backtracking in user-supplied regex patterns.

Two layers of defense:

1. ``validate_safe_regex`` — static structural analysis that rejects the known
   catastrophic-backtracking shapes *before* the pattern is ever run:
     * nested quantifiers — a quantified group whose body also contains an
       unbounded quantifier, e.g. ``(a+)+`` / ``(a*)*`` / ``(a+)*``;
     * quantified alternation with overlapping branches, e.g. ``(a|a)*`` /
       ``(a|ab)*`` / ``(.|a)*`` / ``(a|)*`` — the class the old nested-only
       guard missed (audit P2-12);
     * stacked quantifiers such as ``a**`` / ``a+*``;
     * adjacent unbounded quantifiers on overlapping atoms, e.g. ``a*a*b`` /
       ``\\d+\\w*`` — polynomial backtracking without any group.

2. ``safe_search`` — runs the match on the ``regex`` engine with its native
   ``timeout=`` (checked inside the matcher, so the match is actually aborted)
   and ``concurrent=True`` (releases the GIL so other requests keep running).
   Input is length-capped first.
"""

from __future__ import annotations

import re
from typing import Optional

import regex

MAX_REGEX_LENGTH = 200
# Cap the haystack a guardrail pattern runs against — bounds worst-case
# backtracking work even for a pattern that passes static analysis.
MAX_MATCH_INPUT_CHARS = 100_000
# Hard wall-clock budget for a single match.
REGEX_MATCH_TIMEOUT_SECONDS = 1.0

_UNBOUNDED_QUANTIFIER = ("*", "+")


class UnsafeRegexError(ValueError):
    """Raised when a pattern is structurally prone to catastrophic backtracking."""


def _split_top_level_alternation(body: str) -> list[str]:
    """Split ``body`` on ``|`` that sit at the group's top level (depth 0)."""
    parts: list[str] = []
    depth = 0
    current: list[str] = []
    i = 0
    while i < len(body):
        ch = body[i]
        if ch == "\\":
            current.append(body[i : i + 2])
            i += 2
            continue
        if ch == "[":
            # Consume a character class verbatim (| inside it is a literal).
            j = i + 1
            if j < len(body) and body[j] == "^":
                j += 1
            if j < len(body) and body[j] == "]":
                j += 1
            while j < len(body) and body[j] != "]":
                if body[j] == "\\":
                    j += 1
                j += 1
            current.append(body[i : j + 1])
            i = j + 1
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        if ch == "|" and depth == 0:
            parts.append("".join(current))
            current = []
            i += 1
            continue
        current.append(ch)
        i += 1
    parts.append("".join(current))
    return parts


# Analysis of an alternation branch's guaranteed leading tokens.
_QUANTIFIER_CHARS = "*+?{"


def _branch_profile(alt: str) -> tuple[str, bool, bool]:
    """Summarise an alternation branch for overlap analysis.

    Returns ``(literal_prefix, is_epsilon, starts_wildcard)``:
      * ``literal_prefix`` — the run of *guaranteed* leading literal characters
        (a literal followed by ``?``/``*`` is not guaranteed, so it is dropped);
      * ``is_epsilon`` — the branch can match the empty string;
      * ``starts_wildcard`` — the branch begins with ``.``/class/group/metaclass,
        so it can overlap essentially any other branch.
    """
    s = alt.strip()
    i = 0
    n = len(s)
    literal: list[str] = []
    # Skip a leading zero-width anchor.
    while i < n and (s[i] in "^$" or (s[i] == "\\" and i + 1 < n and s[i + 1] in "bBAZ")):
        i += 2 if s[i] == "\\" else 1
    if i >= n:
        return "", True, False
    while i < n:
        ch = s[i]
        if ch in ".[(":
            # Wildcard / class / group start.
            return "".join(literal), False, not literal
        if ch == "\\":
            if i + 1 < n and s[i + 1].isalpha():
                # Metaclass like \d, \w — wildcard-ish start.
                return "".join(literal), False, not literal
            # Escaped literal.
            lit = s[i + 1] if i + 1 < n else "\\"
            nxt = s[i + 2] if i + 2 < n else ""
            if nxt and nxt in _QUANTIFIER_CHARS:
                break
            literal.append(lit)
            i += 2
            continue
        if ch in _QUANTIFIER_CHARS:
            break
        nxt = s[i + 1] if i + 1 < n else ""
        if nxt in ("?", "*"):
            # This literal is optional/repeatable — not guaranteed; stop before it.
            break
        literal.append(ch)
        i += 1
    return "".join(literal), False, False


def _alternation_branches_overlap(branches: list[str]) -> bool:
    profiles = [_branch_profile(b) for b in branches]
    wildcard_branches = 0
    prefixes: list[str] = []
    for literal, is_epsilon, starts_wildcard in profiles:
        if is_epsilon:
            # An epsilon branch under a quantifier is always dangerous.
            return True
        if starts_wildcard:
            wildcard_branches += 1
        prefixes.append(literal)
    # A wildcard-starting branch can overlap any sibling branch.
    if wildcard_branches and len(branches) > 1:
        return True
    # Two literal branches where one is a prefix of the other (incl. equal) are
    # ambiguous under a quantifier → catastrophic, e.g. (a|ab)* or (a|a)*.
    for idx, a in enumerate(prefixes):
        for b in prefixes[idx + 1 :]:
            if not a or not b:
                continue
            shorter, longer = (a, b) if len(a) <= len(b) else (b, a)
            if longer.startswith(shorter):
                return True
    return False


def _body_has_unbounded_quantifier(body: str) -> bool:
    i = 0
    n = len(body)
    while i < n:
        ch = body[i]
        if ch == "\\":
            i += 2
            continue
        if ch in _UNBOUNDED_QUANTIFIER:
            return True
        if ch == "{":
            close = body.find("}", i)
            if close != -1 and "," in body[i:close] and body[i + 1 : close].endswith(","):
                # {n,} — unbounded upper limit.
                return True
        i += 1
    return False


def _iter_quantified_groups(pattern: str):
    """Yield the inner body of every group immediately followed by an unbounded
    quantifier (``*``, ``+``, or ``{n,}``)."""
    i = 0
    n = len(pattern)
    while i < n:
        ch = pattern[i]
        if ch == "\\":
            i += 2
            continue
        if ch == "(":
            depth = 1
            j = i + 1
            while j < n and depth:
                cj = pattern[j]
                if cj == "\\":
                    j += 2
                    continue
                if cj == "(":
                    depth += 1
                elif cj == ")":
                    depth -= 1
                j += 1
            # pattern[i+1 : j-1] is the group body; pattern[j:] is what follows.
            body = pattern[i + 1 : j - 1]
            follow = pattern[j] if j < n else ""
            quantified = follow in _UNBOUNDED_QUANTIFIER
            if follow == "{":
                close = pattern.find("}", j)
                if close != -1 and pattern[j + 1 : close].rstrip().endswith(","):
                    quantified = True
            yield body, quantified
            i = j
            continue
        i += 1


_ZERO_WIDTH_ESCAPES = "bBAZz"
_OVERLAP_SAMPLE = [chr(c) for c in range(128)] + ["\u00a0", "\u00e9", "\u0660", "\u2028", "\u4e2d"]


def _atoms_overlap(a: str, b: str, flags: int) -> bool:
    """Whether two single-character atoms can match a common character."""
    try:
        ra, rb = re.compile(a, flags), re.compile(b, flags)
    except re.error:
        return False
    literals = set(a + b)
    sample = _OVERLAP_SAMPLE + sorted(literals | {c.swapcase() for c in literals})
    return any(ra.fullmatch(ch) and rb.fullmatch(ch) for ch in sample if len(ch) == 1)


def _escape_end(pattern: str, i: int) -> int:
    """Index just past the escape sequence starting at ``pattern[i] == '\\'``."""
    n = len(pattern)
    nxt = pattern[i + 1] if i + 1 < n else ""
    if nxt == "x":
        return min(i + 4, n)
    if nxt == "u":
        return min(i + 6, n)
    if nxt == "U":
        return min(i + 10, n)
    if nxt == "N" and i + 2 < n and pattern[i + 2] == "{":
        close = pattern.find("}", i)
        return close + 1 if close != -1 else n
    if nxt.isdigit():
        j = i + 2
        while j < n and j < i + 4 and pattern[j].isdigit():
            j += 1
        return j
    return min(i + 2, n)


def _has_adjacent_overlapping_quantifiers(pattern: str) -> bool:
    """Detect ``a*a*`` / ``\\w+\\d*`` — two consecutive unbounded-quantified atoms
    that can match the same character, which backtracks polynomially."""
    try:
        flags = re.compile(pattern).flags
    except re.error:
        flags = 0
    # Scoped inline flags (e.g. ``(?s:...)``) may widen any atom.
    for scoped in re.findall(r"\(\?([aiLmsux]*)(?:-[imsx]*)?:", pattern):
        if "i" in scoped:
            flags |= re.IGNORECASE
        if "s" in scoped:
            flags |= re.DOTALL
    prev: Optional[str] = None
    i = 0
    n = len(pattern)
    while i < n:
        ch = pattern[i]
        if ch == "\\":
            if i + 1 < n and pattern[i + 1] in _ZERO_WIDTH_ESCAPES:
                i += 2
                continue
            end = _escape_end(pattern, i)
            atom = pattern[i:end]
            i = end
        elif ch == "[":
            j = i + 1
            if j < n and pattern[j] == "^":
                j += 1
            if j < n and pattern[j] == "]":
                j += 1
            while j < n and pattern[j] != "]":
                if pattern[j] == "\\":
                    j += 1
                j += 1
            atom = pattern[i : j + 1]
            i = j + 1
        elif ch in "()|^$" or ch in _QUANTIFIER_CHARS:
            prev = None
            i += 1
            continue
        else:
            atom = ch
            i += 1
        unbounded = False
        if i < n and pattern[i] in _UNBOUNDED_QUANTIFIER:
            unbounded = True
            i += 1
        elif i < n and pattern[i] == "{":
            close = pattern.find("}", i)
            if close != -1:
                unbounded = pattern[i + 1 : close].rstrip().endswith(",")
                i = close + 1
        elif i < n and pattern[i] == "?":
            i += 1
        if i < n and pattern[i] == "?":
            i += 1  # lazy suffix
        if not unbounded:
            prev = None
            continue
        if prev is not None and _atoms_overlap(prev, atom, flags):
            return True
        prev = atom
    return False


def _has_catastrophic_structure(pattern: str) -> bool:
    # Stacked quantifiers: a*, a+ immediately followed by another quantifier.
    if re.search(r"[*+?}][*+]", pattern):
        return True
    if _has_adjacent_overlapping_quantifiers(pattern):
        return True
    for body, quantified in _iter_quantified_groups(pattern):
        if not quantified:
            continue
        # Nested quantifier: (…+…)+ / (…*…)*
        if _body_has_unbounded_quantifier(body):
            return True
        # Quantified alternation with overlapping / epsilon branches: (a|a)*
        branches = _split_top_level_alternation(body)
        if len(branches) > 1 and _alternation_branches_overlap(branches):
            return True
    return False


def validate_safe_regex(pattern: str) -> None:
    stripped = (pattern or "").strip()
    if not stripped:
        raise ValueError("Regex pattern is empty")
    if len(stripped) > MAX_REGEX_LENGTH:
        raise ValueError(f"Regex pattern exceeds {MAX_REGEX_LENGTH} characters")
    if _has_catastrophic_structure(stripped):
        raise UnsafeRegexError(
            "Regex pattern is prone to catastrophic backtracking "
            "(nested or overlapping quantifiers are not allowed)"
        )
    re.compile(stripped)


def safe_search(pattern: str, text: str) -> Optional[regex.Match]:
    """Search ``text`` for ``pattern`` under a length cap and a hard timeout.

    Assumes ``validate_safe_regex(pattern)`` already passed. The ``regex``
    engine aborts the match itself once the budget is spent, and releases the
    GIL while matching, so a shape the static analysis misses fails closed with
    ``UnsafeRegexError`` instead of stalling the process.
    """
    haystack = text if len(text) <= MAX_MATCH_INPUT_CHARS else text[:MAX_MATCH_INPUT_CHARS]
    try:
        return regex.search(
            pattern, haystack, timeout=REGEX_MATCH_TIMEOUT_SECONDS, concurrent=True
        )
    except TimeoutError as exc:
        raise UnsafeRegexError(
            "Regex match exceeded the time budget (possible catastrophic backtracking)"
        ) from exc
    except regex.error as exc:
        raise ValueError(f"Invalid regex pattern: {exc}") from exc
