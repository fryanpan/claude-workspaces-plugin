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

A maintainer's own published name (`scrub_git.maintainer_names`) counts the same
way, because the prompt already calls it never a leak and Haiku still blocks on
it: on 29 Dec it refused a push over a maintainer's first name on an unchanged
line that has long been public. A placeholder has no private life and a
maintainer does, so a row naming one must also say it is about a name, in the
few words `_ABOUT_A_NAME` lists and no others.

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

# The only words a row naming a maintainer may use besides the name: what says
# that it is a name and what kind of text it sits in. A list of words for a
# private life would always miss one, so any word not here blocks.
_ABOUT_A_NAME = frozenset(
    "a an and appears as author code comment committer data doc docs documentation example "
    "field first fixture full given human id in is kind known last line maintainer name named "
    "names of on payload person personal prose quoted real sample sentence string test text "
    "the used value".split())
# Stands in for a maintainer's name while the reply is read.
_STAND_IN = scrub_names.PLACEHOLDER_NAMES[0]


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


def _maintainer_pattern(maintainers: Iterable[str]) -> Optional[re.Pattern]:
    """Each name whole and as written, longest first; never part of an
    address, a path, a domain or a longer word."""
    names = sorted({n.strip() for n in maintainers if n.strip()}, key=len, reverse=True)
    if not names:
        return None
    return re.compile(r"(?<![\w.@/~+-])(?:" + "|".join(map(re.escape, names))
                      + r")(?![\w@/+-]|\.\w)")


def _only_about_the_name(said: str, maintainers: Iterable[str]) -> bool:
    """A row naming a maintainer says so and says nothing else about them.
    `said` has the stand-in where the name was; an id may hold it in lower case."""
    allowed = _ABOUT_A_NAME | {_STAND_IN.lower()} | {n.strip().lower() for n in maintainers}
    words = re.findall(r"\w+", re.sub(r"['’]s\b", "", said))
    return (any(w.lower() in ("name", "names") for w in words)
            and all(w.lower() in allowed or w in scrub_names.PLACEHOLDER_SPELLINGS for w in words))


def only_placeholders(reply: str, maintainers: Iterable[str] = ()) -> bool:
    """True when a LEAKS_FOUND reply blocks over sanctioned placeholders, or
    the names of this repository's published maintainers, alone."""
    names = list(maintainers)
    pattern = _maintainer_pattern(names)

    def stand_in(text: str) -> str:
        return pattern.sub(_STAND_IN, text) if pattern else text

    sweep = _sweep(reply)
    leaks = _section(reply, "LEAKS")
    if not sweep or not leaks:
        return False
    kept = [name for name, verdict in sweep if verdict == "keep"]
    if not kept or not all(_only_placeholders(stand_in(name)) for name in kept):
        return False
    for row in leaks:
        # "<file>:<line> — <description>": the path may say "project" or
        # "repo" without the finding being about one, so only the words judge.
        written = _SPLIT.split(row, maxsplit=1)[-1].strip()
        said = stand_in(written)
        if said != written and not _only_about_the_name(said, names):
            return False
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
