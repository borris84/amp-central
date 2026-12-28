# amp-central: the web server. Hubs connect to /hub (a WebSocket they dial out on),
# browsers use the pages, /api and /ws (live updates).
#
# Copyright (C) 2026, Ampersand project contributors
# Licensed under the GNU General Public License v3 or later (see LICENSE).

import asyncio
import json
import logging
import os
import re
import time
import urllib.request
from urllib.parse import urlparse

from aiohttp import web, WSMsgType

from . import commands
from .db import Db, valid_node, LIST_FAMILIES, lists_fingerprint

log = logging.getLogger("amp-central")

STATIC = os.path.join(os.path.dirname(__file__), "static")
COOKIE = "amp_session"
COMMAND_TIMEOUT = 8
# Archive downloads: the size of each part asked for, and how long to wait for it
FETCH_LEN = 256 * 1024
FETCH_TIMEOUT = 60
ARCHIVE_NAME = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,199}\.wav")
RANKS = {"viewer": 0, "operator": 1, "admin": 2}
LOGIN_FAILS_MAX = 10
LOGIN_FAILS_WINDOW = 600


class Hub:
    """A hub that is connected now."""

    def __init__(self, node, ws):
        self.node = node
        self.ws = ws
        self.hello = {}
        self.status = {}
        self.since = int(time.time())
        self.pending = {}
        self.fetches = {}           # id -> future of (header, bytes)
        self.next_id = 1


class Central:
    def __init__(self, db: Db, config: dict):
        self.db = db
        self.config = config
        self.hubs = {}              # node -> Hub
        self.last_status = {}       # node -> the last status (kept after a hub goes away)
        self.browsers = set()
        self.login_fails = {}       # ip -> [times]
        self.astdb = {}             # node -> {"call", "desc", "loc"}

    # ----- helpers

    def client_ip(self, request):
        if self.config.get("trust_proxy", True):
            fwd = request.headers.get("X-Forwarded-For", "")
            if fwd:
                return fwd.split(",")[0].strip()
        return request.remote or ""

    def user(self, request):
        return self.db.session(request.cookies.get(COOKIE, ""))

    def need(self, request, role=None):
        u = self.user(request)
        if not u:
            raise web.HTTPUnauthorized(text="Log in first")
        # Changes come from our own page only: a JSON body and this header,
        # which a form on another site can't send
        if request.method != "GET" and request.headers.get("X-Requested-With") != "amp-central":
            raise web.HTTPForbidden(text="Missing X-Requested-With")
        if role == "admin" and u["role"] != "admin":
            raise web.HTTPForbidden(text="Only an admin can do that")
        return u

    def hub_view(self, node):
        info = next((h for h in self.db.hubs() if h["node"] == node), None) or {"node": node, "name": node}
        hub = self.hubs.get(node)
        return {
            "node": node,
            "name": info.get("name", node),
            "online": hub is not None,
            "since": hub.since if hub else None,
            "lastSeen": info.get("last_seen"),
            "version": hub.hello.get("version") if hub else None,
            "allowChanges": hub.hello.get("allowChanges", True) if hub else None,
            "status": self.last_status.get(node, {}),
            # (from amp-hub v2026.12.40 on; None from an older one)
            "settings": hub.hello.get("settings") if hub else None,
            "features": hub.hello.get("features") if hub else None,
        }

    def state(self):
        return {
            "hubs": [self.hub_view(h["node"]) for h in self.db.hubs()],
            "tags": self.db.tags(),
            "time": int(time.time()),
        }

    async def broadcast(self, msg):
        text = json.dumps(msg)
        for ws in list(self.browsers):
            try:
                await ws.send_str(text)
            except Exception:
                self.browsers.discard(ws)

    async def run_command(self, node, line, user):
        """Sends a command to a hub and waits for its answer."""
        hub = self.hubs.get(node)
        if not hub:
            raise web.HTTPConflict(text=f"Hub {node} isn't connected")
        cid = hub.next_id
        hub.next_id += 1
        fut = asyncio.get_running_loop().create_future()
        hub.pending[cid] = fut
        try:
            await hub.ws.send_str(json.dumps({"type": "cmd", "id": cid, "line": line}))
            text = await asyncio.wait_for(fut, COMMAND_TIMEOUT)
        except asyncio.TimeoutError:
            text = "The hub didn't answer in time."
        finally:
            hub.pending.pop(cid, None)
        if commands.changes(line):
            what, result = commands.redact(line), commands.redact(text)
            self.db.audit(user["name"], node, what, result)
            log.info("%s on %s: %s -> %s", user["name"], node, what, result.strip().replace("\n", " | ")[:200])
            await self.broadcast({"type": "audit"})
        return text

    # ----- archive downloads (the hub sends the file a part at a time)

    async def fetch_part(self, node, file, offset):
        """One part of an archive file from a hub: (header, bytes)."""
        hub = self.hubs.get(node)
        if not hub:
            raise ConnectionError(f"Hub {node} isn't connected")
        fid = hub.next_id
        hub.next_id += 1
        fut = asyncio.get_running_loop().create_future()
        hub.fetches[fid] = fut
        try:
            await hub.ws.send_str(json.dumps({"type": "fetch", "id": fid, "file": file,
                                              "offset": offset, "len": FETCH_LEN}))
            return await asyncio.wait_for(fut, FETCH_TIMEOUT)
        finally:
            hub.fetches.pop(fid, None)

    async def api_archive(self, request):
        u = self.need(request)
        if RANKS.get(u["role"], 0) < RANKS["operator"]:
            raise web.HTTPForbidden(text="Only an operator or an admin can download recordings")
        node, file = request.match_info["node"], request.match_info["file"]
        if not valid_node(node) or not ARCHIVE_NAME.fullmatch(file) or ".." in file:
            raise web.HTTPNotFound(text="No such recording")
        try:
            h, data = await self.fetch_part(node, file, 0)
        except (ConnectionError, asyncio.TimeoutError) as e:
            raise web.HTTPConflict(text=str(e) or f"Hub {node} didn't answer")
        if h.get("error"):
            raise web.HTTPNotFound(text=h["error"])
        size = int(h.get("size", 0))
        resp = web.StreamResponse(headers={
            "Content-Type": "audio/wav",
            "Content-Disposition": f'attachment; filename="{node}-{file}"',
            "Content-Length": str(size),
            "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "DENY",
            "Referrer-Policy": "same-origin",
        })
        await resp.prepare(request)
        self.db.audit(u["name"], node, f"archive download {file}", f"{size} bytes")
        log.info("%s downloads %s from %s (%d bytes)", u["name"], file, node, size)
        await self.broadcast({"type": "audit"})
        sent = 0
        while True:
            await resp.write(data)
            sent += len(data)
            if h.get("eof") or not data or sent >= size:
                break
            try:
                h, data = await self.fetch_part(node, file, sent)
            except (ConnectionError, asyncio.TimeoutError):
                # (the download ends short: the browser sees it didn't finish)
                log.warning("Download of %s from %s cut off at %d of %d bytes", file, node, sent, size)
                break
            if h.get("error"):
                break
        await resp.write_eof()
        return resp

    # ----- allow/deny lists: the same on every hub

    async def hub_command(self, node, line):
        """A command of our own (not a user's) to a hub; its answer."""
        hub = self.hubs.get(node)
        if not hub:
            return None
        cid = hub.next_id
        hub.next_id += 1
        fut = asyncio.get_running_loop().create_future()
        hub.pending[cid] = fut
        try:
            await hub.ws.send_str(json.dumps({"type": "cmd", "id": cid, "line": line}))
            return await asyncio.wait_for(fut, COMMAND_TIMEOUT)
        except (asyncio.TimeoutError, ConnectionError):
            return None
        finally:
            hub.pending.pop(cid, None)

    async def sync_lists(self, node):
        """Makes a hub's lists the same as ours (only once the lists are kept here)."""
        if not self.db.lists_managed() or node not in self.hubs:
            return
        lists = self.db.lists()
        for family in LIST_FAMILIES:
            text = await self.hub_command(node, f"database sync {family}/{node} " +
                                          json.dumps(lists.get(family, {}), separators=(",", ":")))
            if text is None or "now has" not in text:
                log.warning("Lists not synced to %s (%s): %s", node, family, (text or "no answer").strip())
                return
        log.info("Lists synced to %s", node)

    async def sync_all_lists(self):
        await asyncio.gather(*(self.sync_lists(n) for n in list(self.hubs)))
        await self.broadcast({"type": "lists"})

    def lists_view(self):
        lists = self.db.lists()
        fp = lists_fingerprint(lists)
        hubs = {}
        for h in self.db.hubs():
            st = self.last_status.get(h["node"], {}).get("lists")
            hubs[h["node"]] = {
                "online": h["node"] in self.hubs,
                "nodePolicy": st.get("nodePolicy") if st else None,
                "appPolicy": st.get("appPolicy") if st else None,
                "inSync": bool(st) and st.get("fingerprint") == fp,
            }
        return {"managed": self.db.lists_managed(), "rows": self.db.list_rows(),
                "fingerprint": fp, "hubs": hubs}

    def where(self, node):
        """The hubs where a node is connected now."""
        return [h for h, st in self.last_status.items()
                if h in self.hubs and any(c.get("node") == node for c in st.get("calls", []))]

    # ----- hubs

    async def hub_ws(self, request):
        node = request.headers.get("X-Amp-Node", "")
        auth = request.headers.get("Authorization", "")
        token = auth[7:] if auth.startswith("Bearer ") else ""
        if not valid_node(node) or not self.db.hub_auth(node, token):
            log.warning("Hub refused: node %r from %s", node, self.client_ip(request))
            raise web.HTTPUnauthorized(text="Unknown hub or wrong token")
        ws = web.WebSocketResponse(heartbeat=30, max_msg_size=1 << 20)
        await ws.prepare(request)
        old = self.hubs.get(node)
        if old:
            await old.ws.close()
        hub = Hub(node, ws)
        self.hubs[node] = hub
        self.db.hub_seen(node)
        log.info("Hub %s connected from %s", node, self.client_ip(request))
        await self.broadcast({"type": "hub", "hub": self.hub_view(node)})
        try:
            async for msg in ws:
                if msg.type == WSMsgType.BINARY:
                    # Part of a file: a JSON line, then the bytes
                    head, _, data = msg.data.partition(b"\n")
                    try:
                        h = json.loads(head)
                    except ValueError:
                        continue
                    fut = hub.fetches.get(h.get("id"))
                    if fut and not fut.done():
                        fut.set_result((h, data))
                    continue
                if msg.type != WSMsgType.TEXT:
                    continue
                try:
                    m = json.loads(msg.data)
                except ValueError:
                    continue
                t = m.get("type")
                if t == "hello":
                    hub.hello = m
                    await self.broadcast({"type": "hub", "hub": self.hub_view(node)})
                    # A hub that comes (back) is brought up to date
                    asyncio.create_task(self.sync_lists(node))
                elif t == "status":
                    before = (self.last_status.get(node) or {}).get("lists")
                    self.last_status[node] = m
                    if m.get("lists") != before:
                        await self.broadcast({"type": "lists"})
                    await self.broadcast({"type": "status", "node": node, "status": m})
                elif t == "result":
                    fut = hub.pending.get(m.get("id"))
                    if fut and not fut.done():
                        fut.set_result(str(m.get("text", "")))
                elif t == "ping":
                    await ws.send_str('{"type":"pong"}')
                    self.db.hub_seen(node)
        finally:
            if self.hubs.get(node) is hub:
                del self.hubs[node]
                self.db.hub_seen(node)
                log.info("Hub %s disconnected", node)
                await self.broadcast({"type": "hub", "hub": self.hub_view(node)})
        return ws

    # ----- browsers

    async def index(self, request):
        if not self.user(request):
            raise web.HTTPFound("/login")
        return web.FileResponse(os.path.join(STATIC, "index.html"))

    async def login_page(self, request):
        return web.FileResponse(os.path.join(STATIC, "login.html"))

    async def api_login(self, request):
        ip = self.client_ip(request)
        now = time.time()
        fails = [t for t in self.login_fails.get(ip, []) if now - t < LOGIN_FAILS_WINDOW]
        self.login_fails[ip] = fails
        if len(fails) >= LOGIN_FAILS_MAX:
            raise web.HTTPTooManyRequests(text="Too many tries, wait a few minutes")
        if request.headers.get("X-Requested-With") != "amp-central":
            raise web.HTTPForbidden(text="Missing X-Requested-With")
        body = await request.json()
        r = self.db.login(str(body.get("user", "")), str(body.get("password", "")))
        if not r:
            fails.append(now)
            log.warning("Login failed for %r from %s", body.get("user"), ip)
            raise web.HTTPUnauthorized(text="Wrong user or password")
        token, role = r
        self.login_fails.pop(ip, None)
        log.info("%s logged in from %s", body.get("user"), ip)
        resp = web.json_response({"user": body.get("user"), "role": role})
        secure = request.secure or request.headers.get("X-Forwarded-Proto") == "https"
        resp.set_cookie(COOKIE, token, httponly=True, samesite="Strict", secure=secure,
                        max_age=7 * 24 * 3600, path="/")
        return resp

    async def api_logout(self, request):
        self.db.logout(request.cookies.get(COOKIE, ""))
        resp = web.json_response({})
        resp.del_cookie(COOKIE, path="/")
        return resp

    async def api_me(self, request):
        return web.json_response(self.need(request))

    async def api_state(self, request):
        self.need(request)
        return web.json_response(self.state())

    async def api_nodeinfo(self, request):
        self.need(request)
        nodes = request.query.get("nodes", "").split(",")
        return web.json_response({n: self.astdb[n] for n in nodes if n in self.astdb})

    async def api_command(self, request):
        u = self.need(request)
        body = await request.json()
        node, line = str(body.get("hub", "")), " ".join(str(body.get("line", "")).split())
        if not commands.allowed(u["role"], line):
            raise web.HTTPForbidden(text=f"A {u['role']} can't send \"{line}\"")
        return web.json_response({"text": await self.run_command(node, line, u)})

    async def api_tags(self, request):
        u = self.need(request)
        if request.method == "GET":
            return web.json_response(self.db.tags())
        if u["role"] == "viewer":
            raise web.HTTPForbidden(text="A viewer can't change tags")
        body = await request.json()
        try:
            if request.method == "DELETE":
                self.db.del_tag(str(body.get("name", "")))
                self.db.audit(u["name"], None, f"delete tag {body.get('name')}")
            else:
                self.db.set_tag(str(body.get("name", "")), body.get("nodes", []))
                self.db.audit(u["name"], None, f"tag {body.get('name')} = {','.join(body.get('nodes', []))}")
        except ValueError as e:
            raise web.HTTPBadRequest(text=str(e))
        await self.broadcast({"type": "tags", "tags": self.db.tags()})
        return web.json_response(self.db.tags())

    async def api_bulk(self, request):
        """The same action for a set of nodes, on whichever hubs they are on:
        {"action": "channel", "channel": 2, "nodes": [...]} or {"action": "drop", "nodes": [...]}"""
        u = self.need(request)
        body = await request.json()
        action = body.get("action")
        nodes = [str(n) for n in body.get("nodes", []) if valid_node(str(n))]
        results = []
        for n in nodes:
            hubs = self.where(n)
            if not hubs:
                results.append({"node": n, "hub": None, "text": "Not connected to any hub."})
            for h in hubs:
                if action == "channel":
                    line = f"call channel {n} {int(body.get('channel', 0))}"
                elif action == "drop":
                    line = f"call drop {n}"
                else:
                    raise web.HTTPBadRequest(text="action is channel or drop")
                if not commands.allowed(u["role"], line):
                    raise web.HTTPForbidden(text=f"A {u['role']} can't do that")
                results.append({"node": n, "hub": h, "text": await self.run_command(h, line, u)})
        return web.json_response(results)

    async def api_lists(self, request):
        u = self.need(request)
        if request.method == "GET":
            return web.json_response(self.lists_view())
        if u["role"] == "viewer":
            raise web.HTTPForbidden(text="A viewer can't change the lists")
        body = await request.json()
        family, entry = str(body.get("family", "")), str(body.get("entry", "")).strip()
        try:
            if request.method == "DELETE":
                if not self.db.del_entry(family, entry):
                    raise web.HTTPNotFound(text=f"{entry} isn't on the {family}")
                self.db.audit(u["name"], None, f"remove {entry} from the {family}")
            else:
                self.db.put_entry(family, entry, str(body.get("reason", "")), u["name"])
                self.db.audit(u["name"], None, f"add {entry} to the {family}" +
                              (f" ({body.get('reason')})" if body.get("reason") else ""))
        except ValueError as e:
            raise web.HTTPBadRequest(text=str(e))
        log.info("%s changed the lists: %s %s %s", u["name"], request.method, family, entry)
        await self.sync_all_lists()
        await self.broadcast({"type": "audit"})
        return web.json_response(self.lists_view())

    async def api_lists_import(self, request):
        """Takes a hub's lists as they are (the first time, so nothing is lost)."""
        u = self.need(request, "admin")
        body = await request.json()
        node = str(body.get("hub", ""))
        text = await self.hub_command(node, "lists json")
        if text is None:
            raise web.HTTPConflict(text=f"Hub {node} isn't connected")
        try:
            hub_lists = json.loads(text).get("lists", {})
        except ValueError:
            raise web.HTTPBadGateway(text=f"Hub {node} didn't send its lists: {text.strip()[:200]}")
        added = self.db.merge_lists(hub_lists, u["name"])
        self.db.audit(u["name"], node, f"import the lists ({added} new)")
        await self.sync_all_lists()
        await self.broadcast({"type": "audit"})
        return web.json_response({"added": added, **self.lists_view()})

    async def api_lists_sync(self, request):
        u = self.need(request, "admin")
        if not self.db.lists_managed():
            raise web.HTTPConflict(text="The lists aren't kept here yet: add an entry or import a hub's lists first")
        await self.sync_all_lists()
        self.db.audit(u["name"], None, "sync the lists to every hub")
        return web.json_response(self.lists_view())

    async def api_audit(self, request):
        u = self.need(request)
        if u["role"] == "viewer":
            raise web.HTTPForbidden(text="A viewer can't see the log")
        return web.json_response(self.db.audit_log(int(request.query.get("limit", "200"))))

    async def browser_ws(self, request):
        u = self.user(request)
        if not u:
            raise web.HTTPUnauthorized()
        # Only our own pages (another site can't open it with the user's cookie)
        origin = request.headers.get("Origin", "")
        if origin and urlparse(origin).netloc != request.host:
            raise web.HTTPForbidden(text="Wrong origin")
        ws = web.WebSocketResponse(heartbeat=30)
        await ws.prepare(request)
        self.browsers.add(ws)
        try:
            await ws.send_str(json.dumps({"type": "state", "state": self.state(), "me": u}))
            async for _ in ws:
                pass
        finally:
            self.browsers.discard(ws)
        return ws

    # ----- node names from AllStarLink's list (allmon's astdb)

    async def astdb_loop(self):
        url = self.config.get("astdb_url", "")
        path = os.path.join(self.config["data_dir"], "astdb.txt")
        if os.path.exists(path):
            self.load_astdb(path)
        if not url:
            return
        while True:
            try:
                data = await asyncio.get_running_loop().run_in_executor(None, self.fetch, url)
                with open(path + ".tmp", "wb") as f:
                    f.write(data)
                os.replace(path + ".tmp", path)
                self.load_astdb(path)
                log.info("Node list: %d nodes", len(self.astdb))
            except Exception as e:
                log.warning("Node list not updated from %s: %s", url, e)
            await asyncio.sleep(24 * 3600)

    @staticmethod
    def fetch(url):
        req = urllib.request.Request(url, headers={"User-Agent": "amp-central"})
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.read(50 * 1024 * 1024)

    def load_astdb(self, path):
        db = {}
        with open(path, encoding="utf-8", errors="replace") as f:
            for line in f:
                p = line.rstrip("\n").split("|")
                if len(p) >= 4 and p[0].strip():
                    db[p[0].strip()] = {"call": p[1].strip(), "desc": p[2].strip(), "loc": p[3].strip()}
        self.astdb = db


def make_app(db: Db, config: dict) -> web.Application:
    c = Central(db, config)
    app = web.Application()
    app["central"] = c
    app.add_routes([
        web.get("/", c.index),
        web.get("/login", c.login_page),
        web.get("/favicon.ico", lambda r: web.FileResponse(os.path.join(STATIC, "favicon.svg"),
                                                            headers={"Content-Type": "image/svg+xml"})),
        web.get("/hub", c.hub_ws),
        web.get("/ws", c.browser_ws),
        web.post("/api/login", c.api_login),
        web.post("/api/logout", c.api_logout),
        web.get("/api/me", c.api_me),
        web.get("/api/state", c.api_state),
        web.get("/api/nodeinfo", c.api_nodeinfo),
        web.post("/api/command", c.api_command),
        web.get("/api/archive/{node}/{file}", c.api_archive),
        web.post("/api/bulk", c.api_bulk),
        web.get("/api/tags", c.api_tags),
        web.post("/api/tags", c.api_tags),
        web.delete("/api/tags", c.api_tags),
        web.get("/api/audit", c.api_audit),
        web.get("/api/lists", c.api_lists),
        web.post("/api/lists", c.api_lists),
        web.delete("/api/lists", c.api_lists),
        web.post("/api/lists/import", c.api_lists_import),
        web.post("/api/lists/sync", c.api_lists_sync),
        web.static("/static", STATIC),
    ])

    async def start_bg(app):
        app["astdb"] = asyncio.create_task(c.astdb_loop())

    async def stop_bg(app):
        app["astdb"].cancel()
        for h in list(c.hubs.values()):
            await h.ws.close()
        for b in list(c.browsers):
            await b.close()

    app.on_startup.append(start_bg)
    app.on_shutdown.append(stop_bg)

    @web.middleware
    async def headers(request, handler):
        resp = await handler(request)
        resp.headers.setdefault("X-Frame-Options", "DENY")
        resp.headers.setdefault("X-Content-Type-Options", "nosniff")
        resp.headers.setdefault("Referrer-Policy", "same-origin")
        resp.headers.setdefault("Content-Security-Policy",
                                "default-src 'self'; connect-src 'self' ws: wss:; style-src 'self'")
        return resp

    app.middlewares.append(headers)
    return app
