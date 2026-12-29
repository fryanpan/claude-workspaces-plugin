"""A Haiku block whose only names are sanctioned placeholders is a pass.

The prompt tells Haiku that Alice, Bob and the house fixture names are
placeholders, and it still blocks on them: a planning-voice line asking Bob,
and a sentence about checking the hover for Alice, were both refused, the
second after Haiku's own sweep had marked the name `keep`. Each refusal costs
the owner a look at a push that leaks nothing. So the reply is read, not only
its verdict word, and a block is overridden only when the reply proves it is
about those names and nothing else:

- the NAMES sweep lists at least one name marked `keep`, and every `keep`
  name is made only of `scrub_names.PLACEHOLDER_NAMES`, whole, as written or
  in capitals (`scrub_names.PLACEHOLDER_SPELLINGS`); and
- every LEAKS row names one of them and carries nothing else a leak can be: no
  email, handle, number, amount or key (`scrub_names._marks`), and none of the
  words a non-name leak is described with. A capitalised word the row quotes
  must be a placeholder too, so a row naming a second person still blocks.
  The one email allowed is a placeholder's fixture address: every word of it
  a placeholder in lower case and the domain ending `.example`, the reserved
  name no mailbox exists under (`alice@harborlight.example`). The 16 Dec
  block was Haiku quoting that address in its row.

A maintainer's name (`scrub_git.maintainer_names`, the committer once published)
gets a second, stricter reading, `_only_maintainers_named`. The prompt calls
that name never a leak and Haiku still blocks on it: on 29 Dec it refused a
push over a first name on an unchanged, long-public line. A placeholder has no
private life and a maintainer does, so every line of the reply has to fit, and
a row may say only that it is a name and what kind of text it sits in. What
this cannot see is a fact Haiku left out of its reply, another person known by
exactly the maintainer's name, or a person it swept as `not-a-person`.

Anything the reply does not prove keeps the block. A malformed sweep, an
empty LEAKS list, a row about an email, or any other name marked `keep` all
block exactly as before.
"""

from __future__ import annotations

import re
from typing import Iterable, List, Optional, Tuple

import scrub_names

_VERDICTS = ("keep", "maintainer", "placeholder", "not-a-person")
_SPLIT = re.compile(r"\s+[—–]\s+|\s+-{1,2}\s+")
# The words a reply uses for a leak that is not a name. A row carrying one is
# about more than a placeholder, so it blocks whoever else it names.
_NOT_A_NAME = re.compile(
    r"\b(?:e-?mail|phone|address|account|salary|medical|health|diagnos\w*|"
    r"credential|password|secret|token|key|path|username|handle|number|amount|"
    r"financial|ssn|birth|internal|private|client|customer|project|repo\w*|url)\b",
    re.IGNORECASE,
)
_QUOTED = re.compile(r"'([^']+)'|\"([^\"]+)\"|`([^`]+)`|“([^”]+)”|‘([^’]+)’")


# The only words a row over a maintainer's name may use besides the name and
# the placeholders. A list of words for a private life would always miss one,
# so any word not here blocks. `personal` is allowed before `name` alone.
_ABOUT_A_NAME = frozenset(
    "a an added and appears as author code comment committer doc docs documentation example "
    "first fixture full given human id in is kind known last line maintainer name named "
    "names of on payload person prose quoted real sample sentence string test text the used "
    "value".split())
# A file in the repository, or one and its line: never an absolute path, whose
# folders may name a person, nor a bare number.
_WHERE = re.compile(r"(?=.*[A-Za-z])[\w.-][\w./-]*(?:\.[A-Za-z]\w*|:\d+)$")
_PLAIN = re.compile(r"[\w\s'\"`“”‘’{}():;,.-]*$")


def _section(text: str, head: str) -> Optional[List[str]]:
    """The `- ` rows under `head:`, or None when the reply has no such heading."""
    lines = text.split("\n")
    for i, line in enumerate(lines):
        if line.strip().upper().startswith(head + ":"):
            rows = []
            for row in lines[i + 1:]:
                stripped = row.strip()
                if stripped.startswith("- "):
                    rows.append(stripped[2:])
                elif stripped and not stripped.startswith("("):
                    break
            return rows
    return None


def _sweep(text: str) -> Optional[List[Tuple[str, str]]]:
    """(name, verdict) per NAMES row; None if any row cannot be read."""
    rows = _section(text, "NAMES")
    if rows is None:
        return None
    out = []
    for row in rows:
        parts = _SPLIT.split(row)
        verdict = parts[-1].strip().strip("`*").lower()
        if len(parts) < 2 or verdict not in _VERDICTS:
            return None
        out.append((parts[0].strip().strip("`'\"*"), verdict))
    return out


def _only_placeholders(name: str) -> bool:
    words = re.findall(r"[^\W\d_]+", re.sub(r"['’]s\b", "", name))
    return bool(words) and all(w in scrub_names.PLACEHOLDER_SPELLINGS for w in words)


def _names_a_placeholder(row: str) -> bool:
    return any(re.search(rf"(?<![^\W_]){re.escape(n)}(?![^\W_])", row)
               for n in scrub_names.PLACEHOLDER_SPELLINGS)


def _quotes_only_placeholders(row: str) -> bool:
    quoted = " ".join("".join(m) for m in _QUOTED.findall(row))
    return all(w in scrub_names.PLACEHOLDER_SPELLINGS
               for w in re.findall(r"\b[A-Z][^\W\d_]+", quoted))


def _fixture_address(address: str) -> bool:
    """An email, as written, made only of placeholder names on the reserved `.example`."""
    local, _, domain = address.partition("@")
    labels = domain.split(".")
    if len(labels) < 2 or labels[-1] != "example":
        return False
    names = {n.lower() for n in scrub_names.PLACEHOLDER_NAMES}
    return all(label in names for label in labels[:-1]) and local in names


def _only_says_a_name(text: str, whole: "re.Pattern[str]", names: Iterable[str]) -> bool:
    """`text` holds nothing but allowed names and `_ABOUT_A_NAME`'s words."""
    lowered = {n.lower() for n in names}
    left = re.sub(r"\b[Pp]ersonal (?=names?\b)", "", whole.sub(" ", text))
    left = re.sub(r"['’]s\b", "", left)
    # Only the row's first word may be capitalised: "Real" after a first name
    # is a surname, not the word "real".
    if not whole.match(text):
        left = re.sub(r"^\s*[A-Z]\w*", lambda m: m.group(0).lower()
                      if m.group(0).strip().lower() in _ABOUT_A_NAME else m.group(0), left)
    return bool(_PLAIN.match(text)) and all(
        w in _ABOUT_A_NAME or w in lowered or w in scrub_names.PLACEHOLDER_SPELLINGS
        for w in re.findall(r"\w+", left))


def _only_maintainers_named(reply: str, maintainers: Iterable[str]) -> bool:
    """True when every line of the reply is about nothing but a maintainer's
    name, beside placeholders or alone. One line that does not fit blocks."""
    names = {n.strip() for n in maintainers if n.strip()}
    lines = [line.strip() for line in reply.split("\n") if line.strip()]
    if not names or "VERDICT: LEAKS_FOUND" not in lines or lines[0] != "NAMES:":
        return False
    cut = lines.index("VERDICT: LEAKS_FOUND")
    sweep, leaks = lines[1:cut], lines[cut + 2:]
    if not sweep or not leaks or lines[cut + 1] != "LEAKS:":
        return False
    # Whole and as written: never part of an address, a path or a longer word.
    whole = re.compile(r"(?<![\w.@/~+-])(?:"
                       + "|".join(re.escape(n) for n in sorted(names, key=len, reverse=True))
                       + r")(?![\w@/+-]|\.\w)")
    for row in sweep:
        parts = _SPLIT.split(row[2:]) if row.startswith("- ") else []
        if len(parts) != 3:
            return False
        name, where = parts[0].strip("`'\"* "), parts[1].strip()
        verdict = parts[2].strip().strip("`*").lower()
        sanctioned = name in names or _only_placeholders(name)
        if verdict not in _VERDICTS or not (
                _WHERE.match(where) or _only_says_a_name(where, whole, names)):
            return False
        # Something swept as nobody still may not say a thing about somebody.
        if whole.search(name) if verdict == "not-a-person" else not sanctioned:
            return False
    for row in leaks:
        parts = _SPLIT.split(row[2:], maxsplit=1) if row.startswith("- ") else []
        if len(parts) != 2 or not _WHERE.match(parts[0]):
            return False
        said = parts[1].strip()
        if (not (whole.search(said) or _names_a_placeholder(said))
                or not re.search(r"\bnames?\b", said, re.IGNORECASE)
                or not _only_says_a_name(said, whole, names)):
            return False
    return True


def only_placeholders(reply: str, maintainers: Iterable[str] = ()) -> bool:
    """True when a LEAKS_FOUND reply blocks over sanctioned placeholders alone,
    or over the names in `maintainers` under the stricter reading."""
    return _placeholders_alone(reply) or _only_maintainers_named(reply, maintainers)


def _placeholders_alone(reply: str) -> bool:
    """True when a LEAKS_FOUND reply blocks over sanctioned placeholders alone."""
    sweep = _sweep(reply)
    leaks = _section(reply, "LEAKS")
    if not sweep or not leaks:
        return False
    kept = [name for name, verdict in sweep if verdict == "keep"]
    if not kept or not all(_only_placeholders(name) for name in kept):
        return False
    for row in leaks:
        # "<file>:<line> — <description>": the path may say "project" or
        # "repo" without the finding being about one, so only the words judge.
        said = _SPLIT.split(row, maxsplit=1)[-1]
        # `_marks` lower-cases what it finds, so a fixture address is taken
        # out of the row as written, before it is read for marks.
        # The match must start the address: `_EMAIL` reads ASCII only, so in
        # `jöalice@…` or `x@alice@…` it starts part-way through a longer one.
        rest = scrub_names._EMAIL.sub(
            lambda m: " " if _fixture_address(m.group(0))
            and not re.match(r"[\w.@+%-]", said[m.start() - 1:m.start()]) else m.group(0), said)
        if (not _names_a_placeholder(said) or scrub_names._marks(rest)
                or _NOT_A_NAME.search(said) or not _quotes_only_placeholders(said)):
            return False
    return True
