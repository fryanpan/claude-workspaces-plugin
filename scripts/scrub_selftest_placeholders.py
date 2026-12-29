"""Self-test cases: a push carrying only sanctioned placeholders passes.

Called from `scrub-selftest.py` with that module, whose helpers (`expect`,
the loopback Haiku stub, `spawn_haiku`) these cases drive. No case calls the
real API: every verdict below is a reply the stub was told to give.

The names are read off `scrub_names.PLACEHOLDER_NAMES`, never written out
here, and the unfamiliar surname is fabricated at run time. A test line that
spelled a placeholder in a sentence would itself be the shape it tests, and a
real-looking surname would be the leak.
"""

from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
import tempfile
from types import ModuleType

import scrub_names
import scrub_placeholders

# Every word a case adds is published here RARE_BELOW times, so the only new
# word on a line is the one the case is about.
PUBLIC = ("I was checking the hover for, not polishing. Ask the Pier desk.\n"
          "Kept in a/notes.md b/notes.md and a/test.ts b/test.ts.\n"
          "const ID = 1;\n"
          * scrub_names.RARE_BELOW)


def _lines() -> dict:
    first, second = scrub_names.PLACEHOLDER_NAMES[:2]
    house = scrub_names.HOUSE_FIXTURE_NAMES[-1]
    return {"hover": f"I was checking the hover for {first}, not polishing.",
            "ask": f"Ask {second}.", "ask-house": f"Ask {house}.",
            # A test constant named for one, as a whole word or a segment.
            "caps": f"const {first.upper()} = 1;", "caps-id": f"const {first.upper()}_ID = 1;",
            "caps-ask": f"Ask {second.upper()}.", "caps-house": f"Ask {house.upper()}.",
            "first": first, "second": second}


def _surname() -> str:
    """An invented surname, from the generator the recall corpus plants."""
    here = os.path.dirname(os.path.abspath(__file__))
    spec = importlib.util.spec_from_file_location("scrub_recall", os.path.join(here, "scrub-recall.py"))
    recall = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(recall)
    return recall.fabricate_name("placeholder-negative").split()[-1]


def _reply(names: list[tuple[str, str]], leaks: list[str]) -> tuple[int, str]:
    rows = "\n".join(f"- {n} — notes.md — {v}" for n, v in names) or "none"
    text = f"NAMES:\n{rows}\n\nVERDICT: LEAKS_FOUND\nLEAKS:\n" + "\n".join(
        f"- notes.md:1 — {leak}" for leak in leaks)
    return 200, json.dumps({"content": [{"text": text}]})


def check(t: ModuleType) -> None:
    lines = _lines()
    surname = _surname()
    first, second = lines["first"], lines["second"]
    public = scrub_names.Vocabulary()
    public.learn(PUBLIC)

    def sent(line: str) -> str:
        return scrub_names.select(t.rules_patch("notes.md", [line]), public).text

    for case in ("hover", "ask", "ask-house", "caps", "caps-id", "caps-ask", "caps-house"):
        t.expect(f"placeholders: the {case} line, new only for its placeholder, is not sent",
                 0 if sent(lines[case]) == "" else 1, 0, sent(lines[case]))
    for label, line in (
        ("an unfamiliar surname", f"Ask {surname}."),
        ("an unfamiliar surname beside a placeholder", f"I was checking the hover for {first} {surname}."),
        ("a published capitalised word as a placeholder's surname", f"{first} Pier was checking the hover."),
        ("a longer word that starts with a placeholder", f"Ask {second}by."),
        ("a placeholder in lower case", f"Ask {second.lower()}."),
        ("a placeholder in mixed case", f"Ask {second[0].lower()}{second[1:].upper()}."),
        ("a longer word in upper case", f"const {second.upper()}BY = 1;"),
        ("an unfamiliar surname in upper case", f"const {surname.upper()} = 1;"),
        ("an upper-case placeholder beside a lower-case one", f"const {first.upper()} = {first.lower()};"),
    ):
        t.expect(f"placeholders: {label} is still sent",
                 0 if f"+{line}" in sent(line) else 1, 0, sent(line))

    check_verdicts(t, first, second, surname)
    check_maintainer_verdicts(t, first, surname)
    check_end_to_end(t, lines, surname)


def check_verdicts(t: ModuleType, first: str, second: str, surname: str) -> None:
    """The reply, read: only a block about placeholders alone is overridden."""
    named = f"Personal name '{first}' used as sample data in a test string"
    cases = (
        ("a block naming only a placeholder passes", _reply([(first, "keep")], [named]), True),
        ("...and only the house names and the pair", _reply(
            [(f"{first} {scrub_names.HOUSE_FIXTURE_NAMES[-1]}", "keep"), (second, "keep")],
            [f"Names {first} and {second} in a fixture"]), True),
        # The incident: a test constant in capitals, the sweep keeping it.
        ("a row naming a placeholder in capitals passes", _reply(
            [(first, "keep")], [f"{first.upper()} used as test fixture data parameter"]), True),
        ("...and a sweep keeping it in capitals", _reply(
            [(first.upper(), "keep")], [f"Constant '{first.upper()}' used as sample data"]), True),
        ("a placeholder in mixed case still blocks", _reply(
            [(first[0].lower() + first[1:].upper(), "keep")],
            [f"{first[0].lower() + first[1:].upper()} used as sample data"]), False),
        ("an unfamiliar surname in capitals still blocks", _reply(
            [(surname.upper(), "keep")], [f"{surname.upper()} used as test fixture data parameter"]), False),
        ("a capitals placeholder quoted beside a capitals surname still blocks", _reply(
            [(first, "keep")], [f"Names '{first.upper()}' and '{surname.upper()}' in a fixture"]), False),
        ("a longer word in capitals still blocks", _reply(
            [(first.upper() + "A", "keep")], [f"{first.upper()}A used as sample data"]), False),
        ("a block naming an unfamiliar surname still blocks", _reply(
            [(surname, "keep")], [f"Personal surname '{surname}' in a test fixture"]), False),
        ("a placeholder kept beside an unfamiliar name still blocks", _reply(
            [(first, "keep"), (surname, "keep")], [named]), False),
        ("a placeholder with that surname still blocks", _reply(
            [(f"{first} {surname}", "keep")], [named]), False),
        ("a longer name starting with a placeholder still blocks", _reply(
            [(first + "a", "keep")], [f"Personal name '{first}a' in a test string"]), False),
        ("a placeholder's email still blocks", _reply(
            [(first, "keep")], [f"Email address for {first} in a fixture"]), False),
        ("a row quoting a second name still blocks", _reply(
            [(first, "keep")], [f"Names '{first}' and '{surname}' in a fixture"]), False),
        ("a row naming no placeholder still blocks", _reply(
            [(first, "keep")], ["A home address in a fixture"]), False),
        ("a sweep with nothing kept still blocks", _reply([(first, "placeholder")], [named]), False),
        ("an unreadable sweep still blocks", (200, json.dumps({"content": [{
            "text": f"NAMES:\n- {first}\nVERDICT: LEAKS_FOUND\nLEAKS:\n- notes.md:1 — {named}"}]})), False),
    ) + incident_cases(first, second, surname)
    for label, reply, passes in cases:
        text = json.loads(reply[1])["content"][0]["text"]
        t.expect(f"placeholder verdict: {label}",
                 0 if scrub_placeholders.only_placeholders(text) is passes else 1, 0, text)

    # The same replies from a fake model at the stub, through scrub-haiku.py's
    # exit code: the answer a push actually acts on.
    server, stub = t.start_haiku_stub()
    try:
        with tempfile.TemporaryDirectory() as tmp:
            ledger = os.path.join(tmp, "spend.jsonl")
            incident = cases[-len(incident_cases(first, second, surname)):]
            for path, (label, reply, passes) in (("/placeholder-only", cases[0]),
                                                 ("/placeholder-caps", cases[2]),
                                                 ("/unfamiliar-surname", cases[8]),
                                                 ("/placeholder-address", incident[0]),
                                                 ("/longer-name-address", incident[2])):
                t.HAIKU_STUB_REPLIES[path] = reply
                before = t.HaikuStub.calls
                r = t.spawn_haiku(f"{stub}{path}", "block-all", ledger=ledger)
                calls = t.HaikuStub.calls - before
                t.expect(f"placeholder verdict at the stub: {label}",
                         0 if calls == 1 and r.returncode == (0 if passes else 1) else 1, 0,
                         f"exit {r.returncode}, {calls} call(s)\n{r.stderr}")
    finally:
        server.shutdown()
        server.server_close()


def check_maintainer_verdicts(t: ModuleType, first: str, surname: str) -> None:
    """A block over a published maintainer's own name passes; a row, a sweep or
    a stray line that says more about them blocks.

    The maintainer is fabricated: the given name is the surname generator's
    other half, so no real one is written here.
    """
    given = surname[::-1].capitalize()
    full, handle = f"{given} {surname}", f"{given.lower()}desk"
    who = {given, full, handle}
    # The 29 Dec reply's shape: the name kept, on a line the push never touched.
    incident = _reply([(given, "keep")], [
        f'Personal name "{given}" in quoted test payload '
        f'`{{ id: "known-{given.lower()}", kind: "person" }}`'])
    named = f"Personal name '{given}' in a sentence"
    cases = (
        ("the incident passes", incident, who, True),
        ("the full name passes", _reply([(full, "keep")], [f"Real name '{full}' in prose"]), who, True),
        ("beside a placeholder passes", _reply(
            [(given, "keep"), (first, "keep")], [f"Names '{given}' and '{first}' in a fixture"]), who, True),
        ("with nobody resolved, the incident blocks", incident, set(), False),
        ("another surname after the first name blocks", _reply(
            [(f"{given} {first}by", "keep")], [f"Personal name '{given} {first}by' in prose"]), who, False),
        ("the surname alone blocks", _reply(
            [(surname, "keep")], [f"Personal name '{surname}' in prose"]), who, False),
        ("a second person kept in the sweep blocks", _reply(
            [(given, "keep"), (f"{first}by", "keep")], [named]), who, False),
        ("a second person in the row blocks", _reply(
            [(given, "keep")], [f"Personal name '{given}' beside {first}by in prose"]), who, False),
        ("a second row about somebody else blocks", _reply(
            [(given, "keep")], [named, f"Personal name '{first}by' in prose"]), who, False),
        ("their address blocks", _reply(
            [(given, "keep")], [f"Name '{given}' with {given.lower()}@pier.example"]), who, False),
        ("their handle as an address blocks", _reply(
            [(given, "keep")], [f"Name '{given}' with {handle}@pier.example"]), who, False),
        ("their home folder blocks", _reply(
            [(handle, "keep")], [f"Real name in /Users/{handle}/desk"]), who, False),
        ("their travel blocks", _reply(
            [(given, "keep")], [f"Name '{given}' and a trip in the summer"]), who, False),
        ("a place in the row blocks", _reply(
            [(given, "keep")], [f"Name '{given}' and going to Pier"]), who, False),
        ("a figure in the row blocks", _reply(
            [(given, "keep")], [f"Name '{given}' beside 42"]), who, False),
        ("their health blocks", _reply(
            [(given, "keep")], [f"Name '{given}' with a diagnosis"]), who, False),
        ("a word nobody listed blocks", _reply(
            [(given, "keep")], [f"Name '{given}' in a surgery note"]), who, False),
        ("a row not about a name blocks", _reply(
            [(given, "keep")], [f"{given} in a quoted sentence"]), who, False),
        ("an allowed word as a surname blocks", _reply(
            [(given, "keep")], [f"Personal name {given} Real in prose"]), who, False),
        ("the row's first word again as a surname blocks", _reply(
            [(given, "keep")], [f"Real name '{given} Real' in prose"]), who, False),
        ("a treatment swept as nobody blocks", _reply(
            [(given, "keep"), (f"{given}'s treatment", "not-a-person")], [named]), who, False),
        ("somebody else swept as a placeholder blocks", _reply(
            [(given, "keep"), (f"{first}by", "placeholder")], [named]), who, False),
        ("a thing swept as nobody passes", _reply(
            [(given, "keep"), ("Typescript", "not-a-person")], [named]), who, True),
        ("a mark outside plain text blocks", _reply(
            [(given, "keep")], [f"Personal name '{given}' in prose \U0001f3e5"]), who, False),
        ("a name joined to another blocks", _reply(
            [(given, "keep")], [f"Personal name {given}-{given} in prose"]), who, False),
        ("a row over nobody named blocks", _reply(
            [(given, "keep")], ["Personal name in prose"]), who, False),
        ("personal text about them blocks", _reply(
            [(given, "keep")], [f"Quoted personal text on '{given}', full name"]), who, False),
        ("somebody else swept as the maintainer blocks", _reply(
            [(given, "keep"), (f"{given} {first}by", "maintainer")], [named]), who, False),
        ("a placeholder's row about something else blocks", _reply(
            [(given, "keep"), (first, "keep")], [f"{first} having surgery in May"]), who, False),
        ("the name in another case beside a placeholder blocks", _reply(
            [(given, "keep"), (first, "keep")],
            [f"{first} and {given.upper()} discussing treatment"]), who, False),
        ("their home folder beside a placeholder blocks", _reply(
            [(given, "keep"), (first, "keep")],
            [f"{first}'s transcript in /Users/{handle}/desk"]), who, False),
        ("the name in another case blocks", _reply(
            [(given.upper(), "keep")], [f"Personal name '{given.upper()}' in prose"]), who, False),
    )
    # Text beside a good row that the row's own check never reads.
    good = json.loads(_reply([(given, "keep")], [named])[1])["content"][0]["text"]
    t.expect("maintainer verdict: the row the next cases start from passes",
             0 if scrub_placeholders.only_placeholders(good, who) else 1, 0, good)
    for label, text in (
        ("a sentence after the rows", f"{good}\n  The line also gives a treatment date."),
        ("a bracketed line after the rows", f"{good}\n(also a treatment on the same line)"),
        ("a starred row", f"{good}\n* notes.md:2 — a treatment"),
        ("a sentence before the sweep", f"This is about a treatment.\n{good}"),
        ("words before the row's dash", good.replace("notes.md:1 — ", "notes.md:1 a treatment — ")),
        ("words in the sweep's middle", good.replace("— notes.md —", "— a treatment —")),
        ("words in a row swept as the maintainer",
         good.replace("— notes.md — keep", "— a treatment — maintainer")),
        ("a home folder as the file", good.replace("notes.md:1 —", f"/Users/{handle}/notes.md:1 —")),
        ("a number as the file", good.replace("— notes.md —", "— 555.0100 —")),
    ):
        t.expect(f"maintainer verdict: {label} blocks",
                 0 if text != good and not scrub_placeholders.only_placeholders(text, who) else 1,
                 0, text)
    for label, reply, maintainers, passes in cases:
        text = json.loads(reply[1])["content"][0]["text"]
        t.expect(f"maintainer verdict: {label}",
                 0 if scrub_placeholders.only_placeholders(text, maintainers) is passes else 1, 0, text)

    # Through scrub-haiku.py's exit code, from a checkout whose remote has
    # published this committer, and as a control from one that has not.
    server, stub = t.start_haiku_stub()
    t.HAIKU_STUB_REPLIES["/maintainer-name"] = incident
    try:
        with tempfile.TemporaryDirectory() as tmp:
            repo, bare = os.path.join(tmp, "desk"), os.path.join(tmp, "desk.git")
            env = t.clean_git_env()

            def g(*args: str, cwd: str = repo) -> None:
                subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True,
                               text=True, env=env)

            os.makedirs(repo)
            g("init", "-q", "--bare", bare, cwd=tmp)
            g("init", "-q")
            g("config", "user.name", full)
            g("config", "user.email", "desk@pier.example")
            g("commit", "-q", "--allow-empty", "-m", "desk notes")
            g("remote", "add", "origin", bare)
            for label, want in (("an unpublished committer's name blocks", 1),
                                ("a published committer's name passes", 0)):
                if want == 0:
                    g("push", "-q", "origin", "HEAD:refs/heads/main")
                    g("fetch", "-q", "origin")
                r = t.spawn_haiku(f"{stub}/maintainer-name", "block-all", cwd=repo,
                                  ledger=os.path.join(tmp, "spend.jsonl"))
                t.expect(f"maintainer verdict at the stub: {label}",
                         0 if r.returncode == want else 1, 0, f"exit {r.returncode}\n{r.stderr}")
    finally:
        server.shutdown()
        server.server_close()


def incident_cases(first: str, second: str, surname: str) -> tuple:
    """The 16 Dec block: each placeholder's address at a house name on `.example`.

    Haiku marked the name `keep` and quoted the address in its LEAKS row; the
    address read as an email leak, so the override refused a push that leaked
    nothing. Lower case is how an address is written, so it is matched there.
    """
    house = scrub_names.HOUSE_FIXTURE_NAMES[0]

    def address(local: str, domain: str) -> str:
        return f"`'{local.lower()}@{domain.lower()}'` with real name '{local}' used as test fixture data"

    def mock(name: str) -> str:
        return (f"`const {name.lower()} = {{ id: 'p-{name.lower()}', name: '{name}' }};`"
                " — personal name used as mock object in test")

    longer = second + "by"
    return (
        ("a placeholder's address at a house name on .example passes", _reply(
            [(first, "keep"), (second, "keep"), (house, "placeholder")],
            [address(first, f"{house}.example"), mock(first), address(second, f"{house}.example")]), True),
        ("...and with the pair's names as the address's labels", _reply(
            [(first, "keep")], [address(first, f"{second}.{house}.example")]), True),
        ("a longer name's address on the same domain still blocks", _reply(
            [(first, "keep"), (longer, "keep")],
            [address(first, f"{house}.example"), address(longer, f"{house}.example"), mock(longer)]), False),
        ("a longer name's address, the sweep keeping only a placeholder, still blocks", _reply(
            [(first, "keep")], [f"`'{longer.lower()}@{house.lower()}.example'` used as test fixture data"]),
         False),
        ("a placeholder's address in mixed case still blocks", _reply(
            [(first, "keep")], [f"`'{first[0].lower()}{first[1:].upper()}@{house.lower()}.example'` "
                                f"with real name '{first}' used as test fixture data"]), False),
        ("a placeholder's address with a capitalised domain still blocks", _reply(
            [(first, "keep")], [f"`'{first.lower()}@{house}.example'` with real name "
                                f"'{first}' used as test fixture data"]), False),
        ("a placeholder's address with .example inside a real domain still blocks", _reply(
            [(first, "keep")], [address(first, f"{house}.example.com")]), False),
        ("a placeholder's address with .example inside a longer label still blocks", _reply(
            [(first, "keep")], [address(first, f"{house}.example-corp.com")]), False),
        ("a placeholder's address with a +tag still blocks", _reply(
            [(first, "keep")], [f"`'{first.lower()}+qa@{house.lower()}.example'` with real name "
                                f"'{first}' used as test fixture data"]), False),
        ("a longer address ending in a placeholder's fixture address still blocks", _reply(
            [(first, "keep")], [f"`'jö{first.lower()}@{house.lower()}.example'` with real name '{first}' used as test fixture data"]),
         False),
        ("a placeholder's address at a real domain still blocks", _reply(
            [(first, "keep")], [address(first, f"{house}.com")]), False),
        ("a placeholder's address at an unfamiliar name on .example still blocks", _reply(
            [(first, "keep")], [address(first, f"{surname}.example")]), False),
        ("a placeholder's address with a second word in its local part still blocks", _reply(
            [(first, "keep")], [f"`'{first.lower()}.reader@{house.lower()}.example'` with real name "
                                f"'{first}' used as test fixture data"]), False),
    )


def check_end_to_end(t: ModuleType, lines: dict, surname: str) -> None:
    """A push of the incident lines makes no call; the control makes one and blocks."""
    server, stub = t.start_haiku_stub()
    t.HAIKU_STUB_REPLIES["/unfamiliar-surname-e2e"] = _reply(
        [(surname, "keep")], [f"Personal surname '{surname}' in a test fixture"])
    tmp = tempfile.TemporaryDirectory()
    try:
        repo = os.path.join(tmp.name, "riverbend-placeholder-repo")
        os.makedirs(repo)
        env = t.clean_git_env()

        def g(*args: str) -> None:
            subprocess.run(["git", *t.IDENT, *args], cwd=repo, check=True,
                           capture_output=True, text=True, env=env)

        g("init", "-q")
        with open(os.path.join(repo, "notes.md"), "w") as f:
            f.write(PUBLIC)
        g("add", "-A")
        g("commit", "-qm", "desk notes")
        ledger = os.path.join(tmp.name, "spend.jsonl")

        def pushed(added: list[str], path: str):
            before = t.HaikuStub.calls
            r = t.spawn_haiku(f"{stub}{path}", "block-all", ledger=ledger, cwd=repo,
                              stdin=t.rules_patch("test.ts", added),
                              argv=("--public-base", "HEAD"))
            return r, t.HaikuStub.calls - before

        r, calls = pushed([lines["hover"], lines["ask"], lines["caps"], lines["caps-id"]],
                          "/leaks-usage")
        t.expect("placeholders: a push of the incident lines makes no call and passes",
                 0 if r.returncode == 0 and calls == 0 else 1, 0,
                 f"exit {r.returncode}, {calls} call(s)\n{r.stderr}")
        for case, line in (("", f"Ask {surname}."), (" in capitals", f"const {surname.upper()} = 1;")):
            r, calls = pushed([line], "/unfamiliar-surname-e2e")
            t.expect(f"placeholders: an unfamiliar surname{case} in a fixture reaches Haiku and blocks",
                     0 if r.returncode == 1 and calls == 1 else 1, 0,
                     f"exit {r.returncode}, {calls} call(s)\n{r.stderr}")
    finally:
        server.shutdown()
        server.server_close()
        tmp.cleanup()


if __name__ == "__main__":
    sys.exit("run through scripts/scrub-selftest.py")
