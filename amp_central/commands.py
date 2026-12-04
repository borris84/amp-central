# amp-central: which hub commands each role may send.
#
# Copyright (C) 2026, Ampersand project contributors
# Licensed under the GNU General Public License v3 or later (see LICENSE).

import re

# Commands that only look
READ = [
    r"calls", r"links", r"help",
    r"rpt (stats|lstats|nodes|show variables) \S+",
    r"(rpt )?playback( status)?",
    r"(rpt )?squelch trim( (?!reload\b)\S+)?",
    r"core show (version|uptime( seconds)?)",
    r"(rpt )?lists( json)?",
    r"database (show|get)( \S+){0,2}",
    r"(rpt )?archive( (list|json)( \d{1,4})?)?",
]

# Commands that an operator (a net control) may also send
OPERATE = [
    r"(rpt )?call (drop \S+|channel \S+ \d{1,3})",
    r"rpt cmd \S+ ilink \d{1,2}( \S+)?",
    r"rpt fun \S+ \*?[0-9*#]{1,20}",
    r"(rpt )?playback \S+ .+",
    r"(rpt )?playback stop",
    r"(rpt )?archive (on|off)",
]


def _matches(patterns, line):
    return any(re.fullmatch(p, line) for p in patterns)


def allowed(role: str, line: str) -> bool:
    line = " ".join(line.split())
    if not line or len(line) > 500:
        return False
    if role == "admin":
        return True
    if role == "operator":
        return _matches(READ, line) or _matches(OPERATE, line)
    if role == "viewer":
        return _matches(READ, line)
    return False


def changes(line: str) -> bool:
    """Whether a command changes something (these go in the audit log)."""
    return not _matches(READ, " ".join(line.split()))
