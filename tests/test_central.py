# Unit tests for amp-central (no network): python3 -m unittest discover tests
import os
import sys
import tempfile
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from amp_central import commands  # noqa: E402
from amp_central.db import Db, check_password, hash_password  # noqa: E402


class TestPasswords(unittest.TestCase):
    def test_hash(self):
        h = hash_password("correct horse")
        self.assertTrue(h.startswith("scrypt$"))
        self.assertTrue(check_password("correct horse", h))
        self.assertFalse(check_password("wrong", h))
        self.assertFalse(check_password("x", "garbage"))
        self.assertNotEqual(h, hash_password("correct horse"))


class TestDb(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.db = Db(os.path.join(self.dir, "c.db"))

    def test_users_and_sessions(self):
        self.db.add_user("net", "password1", "operator")
        with self.assertRaises(ValueError):
            self.db.add_user("x", "short", "viewer")
        with self.assertRaises(ValueError):
            self.db.add_user("y", "password1", "king")
        with self.assertRaises(ValueError):
            self.db.add_user("bad name", "password1", "viewer")
        self.assertIsNone(self.db.login("net", "nope"))
        self.assertIsNone(self.db.login("nobody", "password1"))
        token, role = self.db.login("net", "password1")
        self.assertEqual(role, "operator")
        self.assertEqual(self.db.session(token), {"name": "net", "role": "operator"})
        self.db.set_role("net", "admin")
        self.assertEqual(self.db.session(token)["role"], "admin")
        # A new password ends the sessions
        self.db.set_password("net", "password2")
        self.assertIsNone(self.db.session(token))
        token, _ = self.db.login("net", "password2")
        self.db.logout(token)
        self.assertIsNone(self.db.session(token))
        self.assertIsNone(self.db.session(""))
        self.db.del_user("net")
        self.assertEqual(self.db.users(), [])
        self.assertEqual(oct(os.stat(self.db.path).st_mode & 0o777), "0o600")

    def test_hubs(self):
        token = self.db.add_hub("506317", "Main hub")
        self.assertTrue(self.db.hub_auth("506317", token))
        self.assertFalse(self.db.hub_auth("506317", token + "x"))
        self.assertFalse(self.db.hub_auth("506310", token))
        new = self.db.new_hub_token("506317")
        self.assertFalse(self.db.hub_auth("506317", token))
        self.assertTrue(self.db.hub_auth("506317", new))
        with self.assertRaises(ValueError):
            self.db.add_hub("bad node!")
        self.db.hub_seen("506317")
        self.assertAlmostEqual(self.db.hubs()[0]["last_seen"], time.time(), delta=2)
        self.db.del_hub("506317")
        self.assertEqual(self.db.hubs(), [])

    def test_tags_and_audit(self):
        self.db.set_tag("net", ["2000", " 1999", "2000", ""])
        self.assertEqual(self.db.tags(), {"net": ["1999", "2000"]})
        with self.assertRaises(ValueError):
            self.db.set_tag("bad", ["no way"])
        self.db.del_tag("net")
        self.assertEqual(self.db.tags(), {})
        self.db.audit("net", "506317", "call drop 2000", "Dropped 2000.\n")
        self.db.audit("net", None, "tag x")
        log = self.db.audit_log()
        self.assertEqual([r["action"] for r in log], ["tag x", "call drop 2000"])


class TestCommands(unittest.TestCase):
    def test_roles(self):
        read = ["calls", "links", "rpt stats 506317", "playback", "squelch trim", "core show uptime seconds",
                "archive", "archive list", "archive json 200", "channels", "rpt links", "denoise", "denoise 2000",
                "emphasis", "emphasis 2000", "rpt emphasis",
                "stream positions", "echolink", "echolink status", "echolink find W1AW", "usrp"]
        operate = ["call drop 2000", "rpt call channel 2000 3", "rpt cmd 506317 ilink 3 2000",
                   "rpt cmd 506317 ilink 6 0", "rpt fun 506317 *32000", "playback 506317 -h id", "playback stop",
                   "archive on", "archive off", "rpt cmd 506317 ilink 11 2000", "echolink connect W1AW-L",
                   "echolink drop 12345", "echolink chat hello all"]
        admin = ["emphasis 2000 deemph", "emphasis 2000 off", "rpt emphasis 2000 preemph", "emphasis reload",
                 "denoise 2000 on", "denoise 2000 off", "denoise reload", "stream position 2000 -50",
                 "private", "private show", "private put 1999 radio@192.0.2.5/1999,NONE", "private del 1999",
                 "squelch trim 2000 300", "squelch trim reload", "anything at all",
                 "archive delete 2026-01-01-00-00-00-2000.wav"]
        for line in read:
            self.assertTrue(commands.allowed("viewer", line), line)
            self.assertTrue(commands.allowed("operator", line), line)
            self.assertFalse(commands.changes(line), line)
        for line in operate:
            self.assertFalse(commands.allowed("viewer", line), line)
            self.assertTrue(commands.allowed("operator", line), line)
            self.assertTrue(commands.changes(line), line)
        for line in admin:
            self.assertFalse(commands.allowed("operator", line), line)
            self.assertTrue(commands.allowed("admin", line), line)
        # Private nodes' secrets: only an admin sees them, and they don't go in the log
        self.assertFalse(commands.changes("private show"))
        self.assertTrue(commands.changes("private put 1999 x"))
        for secret, clean in (
                ("private put 1999 radio@192.0.2.5:4569/1999,s3cret", "private put 1999 radio@192.0.2.5:4569/1999,***"),
                ("rpt cmd 1 ilink 13 iax:u@h/2000,s3cret", "rpt cmd 1 ilink 13 iax:u@h/2000,***"),
                ("at radio@h/1999,s3cret (address not known)", "at radio@h/1999,*** (address not known)"),
                ("iax:radio@h/1999,NONE", "iax:radio@h/1999,NONE"), ("call drop 2000", "call drop 2000")):
            self.assertEqual(commands.redact(secret), clean)
        self.assertFalse(commands.allowed("admin", ""))
        self.assertFalse(commands.allowed("nobody", "calls"))
        # Spaces don't matter, other words do
        self.assertTrue(commands.allowed("operator", "  call   drop  2000 "))
        self.assertFalse(commands.allowed("operator", "call drop 2000; squelch trim 1 2"))


if __name__ == "__main__":
    unittest.main()
