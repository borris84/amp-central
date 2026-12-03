# amp-central: the database (SQLite): users, hubs, tags, sessions and the audit log.
#
# Copyright (C) 2026, Ampersand project contributors
# Licensed under the GNU General Public License v3 or later (see LICENSE).

import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import time

ROLES = ("viewer", "operator", "admin")

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    name TEXT PRIMARY KEY,
    pw_hash TEXT NOT NULL,
    role TEXT NOT NULL,
    created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS hubs (
    node TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    created INTEGER NOT NULL,
    last_seen INTEGER
);
CREATE TABLE IF NOT EXISTS tags (
    name TEXT PRIMARY KEY,
    nodes TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user TEXT NOT NULL,
    created INTEGER NOT NULL,
    expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS list_entries (
    family TEXT NOT NULL,
    entry TEXT NOT NULL COLLATE NOCASE,
    reason TEXT NOT NULL DEFAULT '',
    added_by TEXT NOT NULL DEFAULT '',
    added_at INTEGER NOT NULL,
    PRIMARY KEY (family, entry)
);
CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    time INTEGER NOT NULL,
    user TEXT NOT NULL,
    hub TEXT,
    action TEXT NOT NULL,
    result TEXT
);
"""

SESSION_SEC = 7 * 24 * 3600


def hash_password(password: str) -> str:
    salt = os.urandom(16)
    n, r, p = 2 ** 14, 8, 1
    h = hashlib.scrypt(password.encode(), salt=salt, n=n, r=r, p=p, dklen=32)
    return f"scrypt${n}${r}${p}${salt.hex()}${h.hex()}"


def check_password(password: str, stored: str) -> bool:
    try:
        kind, n, r, p, salt, h = stored.split("$")
        if kind != "scrypt":
            return False
        got = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=int(n), r=int(r),
                             p=int(p), dklen=len(bytes.fromhex(h)))
        return hmac.compare_digest(got.hex(), h)
    except (ValueError, TypeError):
        return False


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


LIST_FAMILIES = ("allowlist", "denylist", "bridgeignore")


def valid_entry(entry: str) -> bool:
    return 0 < len(entry) <= 32 and all(c.isalnum() or c in "-_/" for c in entry)


def lists_fingerprint(lists) -> str:
    """The same fingerprint as the hubs' (NodeLists::fingerprintOf): FNV-1a 64 over
    "family\tentry\treason\n", sorted by family then entry (byte order)."""
    h = 1469598103934665603
    for family in sorted(lists):
        for entry in sorted(lists[family]):
            for b in f"{family}\t{entry}\t{lists[family][entry]}\n".encode():
                h ^= b
                h = (h * 1099511628211) & 0xFFFFFFFFFFFFFFFF
    return f"{h:016x}"


def valid_node(node: str) -> bool:
    return 0 < len(node) <= 15 and all(c.isalnum() or c in "-_" for c in node)


class Db:
    def __init__(self, path: str):
        self.path = path
        self.c = sqlite3.connect(path, isolation_level=None, check_same_thread=False)
        self.c.row_factory = sqlite3.Row
        self.c.executescript(SCHEMA)
        os.chmod(path, 0o600)

    # ----- users
    def add_user(self, name: str, password: str, role: str):
        if role not in ROLES:
            raise ValueError("the role is one of " + ", ".join(ROLES))
        if not name or len(name) > 64 or not all(c.isalnum() or c in "-_.@" for c in name):
            raise ValueError("a user name is letters, digits and - _ . @")
        if len(password) < 8:
            raise ValueError("the password needs at least 8 characters")
        self.c.execute("INSERT INTO users VALUES (?, ?, ?, ?)",
                       (name, hash_password(password), role, int(time.time())))

    def set_password(self, name: str, password: str):
        if len(password) < 8:
            raise ValueError("the password needs at least 8 characters")
        if self.c.execute("UPDATE users SET pw_hash = ? WHERE name = ?",
                          (hash_password(password), name)).rowcount == 0:
            raise ValueError("no such user")
        self.c.execute("DELETE FROM sessions WHERE user = ?", (name,))

    def set_role(self, name: str, role: str):
        if role not in ROLES:
            raise ValueError("the role is one of " + ", ".join(ROLES))
        if self.c.execute("UPDATE users SET role = ? WHERE name = ?", (role, name)).rowcount == 0:
            raise ValueError("no such user")

    def del_user(self, name: str):
        if self.c.execute("DELETE FROM users WHERE name = ?", (name,)).rowcount == 0:
            raise ValueError("no such user")
        self.c.execute("DELETE FROM sessions WHERE user = ?", (name,))

    def users(self):
        return [dict(r) for r in self.c.execute("SELECT name, role, created FROM users ORDER BY name")]

    def login(self, name: str, password: str):
        """@returns (session token, role) or None."""
        row = self.c.execute("SELECT pw_hash, role FROM users WHERE name = ?", (name,)).fetchone()
        if not row:
            # The same work as a real check, so that the time doesn't say whether the user exists
            check_password(password, "scrypt$16384$8$00$00")
            return None
        if not check_password(password, row["pw_hash"]):
            return None
        token = secrets.token_urlsafe(32)
        now = int(time.time())
        self.c.execute("DELETE FROM sessions WHERE expires < ?", (now,))
        self.c.execute("INSERT INTO sessions VALUES (?, ?, ?, ?)",
                       (token_hash(token), name, now, now + SESSION_SEC))
        return token, row["role"]

    def session(self, token: str):
        """@returns {"name", "role"} or None."""
        if not token:
            return None
        row = self.c.execute(
            "SELECT u.name, u.role FROM sessions s JOIN users u ON u.name = s.user "
            "WHERE s.token_hash = ? AND s.expires > ?", (token_hash(token), int(time.time()))).fetchone()
        return dict(row) if row else None

    def logout(self, token: str):
        self.c.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash(token),))

    # ----- hubs
    def add_hub(self, node: str, name: str = "") -> str:
        """@returns The token for the hub (shown once)."""
        if not valid_node(node):
            raise ValueError("a node is a number (or letters, digits, - and _)")
        token = secrets.token_urlsafe(32)
        self.c.execute("INSERT INTO hubs VALUES (?, ?, ?, ?, NULL)",
                       (node, name or node, token_hash(token), int(time.time())))
        return token

    def new_hub_token(self, node: str) -> str:
        token = secrets.token_urlsafe(32)
        if self.c.execute("UPDATE hubs SET token_hash = ? WHERE node = ?",
                          (token_hash(token), node)).rowcount == 0:
            raise ValueError("no such hub")
        return token

    def del_hub(self, node: str):
        if self.c.execute("DELETE FROM hubs WHERE node = ?", (node,)).rowcount == 0:
            raise ValueError("no such hub")

    def hubs(self):
        return [dict(r) for r in self.c.execute(
            "SELECT node, name, created, last_seen FROM hubs ORDER BY node")]

    def hub_auth(self, node: str, token: str) -> bool:
        row = self.c.execute("SELECT token_hash FROM hubs WHERE node = ?", (node,)).fetchone()
        return bool(row) and hmac.compare_digest(row["token_hash"], token_hash(token))

    def hub_seen(self, node: str):
        self.c.execute("UPDATE hubs SET last_seen = ? WHERE node = ?", (int(time.time()), node))

    # ----- tags (named groups of nodes)
    def set_tag(self, name: str, nodes):
        if not name or len(name) > 40:
            raise ValueError("a tag name is 1 to 40 characters")
        nodes = sorted(set(str(n).strip() for n in nodes if str(n).strip()))
        for n in nodes:
            if not valid_node(n):
                raise ValueError(f'"{n}" isn\'t a node')
        self.c.execute("INSERT OR REPLACE INTO tags VALUES (?, ?)", (name, json.dumps(nodes)))

    def del_tag(self, name: str):
        self.c.execute("DELETE FROM tags WHERE name = ?", (name,))

    def tags(self):
        return {r["name"]: json.loads(r["nodes"]) for r in self.c.execute("SELECT * FROM tags ORDER BY name")}

    # ----- allow/deny lists (kept the same on every hub)
    def lists(self):
        out = {}
        for r in self.c.execute("SELECT family, entry, reason FROM list_entries ORDER BY family, entry"):
            out.setdefault(r["family"], {})[r["entry"]] = r["reason"]
        return out

    def list_rows(self):
        return [dict(r) for r in self.c.execute("SELECT * FROM list_entries ORDER BY family, entry")]

    def put_entry(self, family, entry, reason, user):
        if family not in LIST_FAMILIES:
            raise ValueError("the list is one of " + ", ".join(LIST_FAMILIES))
        entry = entry.strip()
        if not valid_entry(entry):
            raise ValueError(f'"{entry}" isn\'t a node number or call sign')
        self.c.execute("INSERT OR REPLACE INTO list_entries VALUES (?, ?, ?, ?, ?)",
                       (family, entry, (reason or "")[:200], user, int(time.time())))
        self.set_setting("lists_managed", "1")

    def del_entry(self, family, entry):
        n = self.c.execute("DELETE FROM list_entries WHERE family = ? AND entry = ?",
                           (family, entry)).rowcount
        self.set_setting("lists_managed", "1")
        return n > 0

    def merge_lists(self, lists, user):
        """Adds what isn't there yet (what is there keeps its reason)."""
        n = 0
        for family, entries in lists.items():
            if family not in LIST_FAMILIES or not isinstance(entries, dict):
                continue
            for entry, reason in entries.items():
                if valid_entry(entry):
                    n += self.c.execute("INSERT OR IGNORE INTO list_entries VALUES (?, ?, ?, ?, ?)",
                                        (family, entry, str(reason or "")[:200], user, int(time.time()))).rowcount
        self.set_setting("lists_managed", "1")
        return n

    def lists_managed(self):
        return self.setting("lists_managed") == "1"

    def setting(self, key, default=None):
        r = self.c.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
        return r["value"] if r else default

    def set_setting(self, key, value):
        self.c.execute("INSERT OR REPLACE INTO settings VALUES (?, ?)", (key, value))

    # ----- audit log
    def audit(self, user: str, hub, action: str, result: str = ""):
        self.c.execute("INSERT INTO audit (time, user, hub, action, result) VALUES (?, ?, ?, ?, ?)",
                       (int(time.time()), user, hub, action, (result or "")[:2000]))

    def audit_log(self, limit: int = 200):
        return [dict(r) for r in self.c.execute(
            "SELECT * FROM audit ORDER BY id DESC LIMIT ?", (limit,))]
