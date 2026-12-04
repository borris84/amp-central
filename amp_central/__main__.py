# amp-central: the command line.
#
#   python3 -m amp_central [-c CONFIG] serve
#   python3 -m amp_central useradd NAME --role admin|operator|viewer
#   python3 -m amp_central passwd NAME | role NAME ROLE | userdel NAME | users
#   python3 -m amp_central hubadd NODE [--name NAME] | hubtoken NODE | hubdel NODE | hubs
#
# Copyright (C) 2026, Ampersand project contributors
# Licensed under the GNU General Public License v3 or later (see LICENSE).

import argparse
import getpass
import logging
import os
import sys
import time
try:
    import tomllib
except ImportError:
    # (Python 3.10, ex: Ubuntu 22.04: the python3-tomli package)
    import tomli as tomllib

from .db import Db, ROLES

DEFAULTS = {
    "listen": "127.0.0.1:8080",
    "data_dir": "/var/lib/amp-central",
    "astdb_url": "https://allmondb.allstarlink.org/",
    "trust_proxy": True,
}


def load_config(path):
    cfg = dict(DEFAULTS)
    if path and os.path.exists(path):
        with open(path, "rb") as f:
            cfg.update(tomllib.load(f))
    elif path and path != "/etc/amp-central.toml":
        sys.exit(f"No config file {path}")
    return cfg


def ask_password(prompt="Password: "):
    if not sys.stdin.isatty():
        return sys.stdin.readline().rstrip("\n")
    a = getpass.getpass(prompt)
    if getpass.getpass("Again: ") != a:
        sys.exit("They don't match")
    return a


def main():
    ap = argparse.ArgumentParser(prog="amp-central", description="Central management for Ampersand hubs")
    ap.add_argument("-c", "--config", default="/etc/amp-central.toml")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("serve")
    p = sub.add_parser("useradd"); p.add_argument("name"); p.add_argument("--role", default="viewer", choices=ROLES)
    p = sub.add_parser("passwd"); p.add_argument("name")
    p = sub.add_parser("role"); p.add_argument("name"); p.add_argument("role", choices=ROLES)
    p = sub.add_parser("userdel"); p.add_argument("name")
    sub.add_parser("users")
    p = sub.add_parser("hubadd"); p.add_argument("node"); p.add_argument("--name", default="")
    p = sub.add_parser("hubtoken"); p.add_argument("node")
    p = sub.add_parser("hubdel"); p.add_argument("node")
    sub.add_parser("hubs")
    a = ap.parse_args()

    cfg = load_config(a.config)
    os.makedirs(cfg["data_dir"], mode=0o700, exist_ok=True)
    db = Db(os.path.join(cfg["data_dir"], "central.db"))

    try:
        if a.cmd == "serve":
            logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
            from aiohttp import web
            from .server import make_app
            host, _, port = cfg["listen"].rpartition(":")
            ssl_ctx = None
            if cfg.get("tls_cert"):
                import ssl
                ssl_ctx = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
                ssl_ctx.load_cert_chain(cfg["tls_cert"], cfg.get("tls_key") or None)
            web.run_app(make_app(db, cfg), host=host.strip("[]") or None, port=int(port), ssl_context=ssl_ctx,
                        access_log=None, print=lambda *x: logging.info("Listening on %s", cfg["listen"]))
        elif a.cmd == "useradd":
            db.add_user(a.name, ask_password(), a.role)
            print(f"User {a.name} ({a.role}) added")
        elif a.cmd == "passwd":
            db.set_password(a.name, ask_password())
            print("Password changed (the user's sessions were ended)")
        elif a.cmd == "role":
            db.set_role(a.name, a.role)
            print(f"{a.name} is now {a.role}")
        elif a.cmd == "userdel":
            db.del_user(a.name)
            print(f"User {a.name} removed")
        elif a.cmd == "users":
            for u in db.users():
                print(f"{u['name']:20} {u['role']}")
        elif a.cmd == "hubadd":
            token = db.add_hub(a.node, a.name)
            print(f"Hub {a.node} added. Put these in the hub's /etc/amp-hub.env:\n")
            print(f"AMP_CENTRAL_URL=wss://<this server>/hub")
            print(f"AMP_CENTRAL_TOKEN={token}\n")
            print("(the token isn't kept here, only a hash of it; hubtoken makes a new one)")
        elif a.cmd == "hubtoken":
            print(f"AMP_CENTRAL_TOKEN={db.new_hub_token(a.node)}")
        elif a.cmd == "hubdel":
            db.del_hub(a.node)
            print(f"Hub {a.node} removed")
        elif a.cmd == "hubs":
            for h in db.hubs():
                seen = time.strftime("%Y-%m-%d %H:%M", time.localtime(h["last_seen"])) if h["last_seen"] else "never"
                print(f"{h['node']:12} {h['name']:24} last seen {seen}")
    except ValueError as e:
        sys.exit(str(e))
    except Exception as e:
        if "UNIQUE" in str(e):
            sys.exit("That already exists")
        raise


if __name__ == "__main__":
    main()
