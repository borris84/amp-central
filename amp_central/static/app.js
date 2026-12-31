// amp-central: the page. Everything is drawn from the state that the server
// pushes over /ws; actions go to /api.
//
// Accessibility: every control is labeled with what it acts on, results and
// errors are announced (live regions), hub and talker changes can be announced,
// and live updates change only the rows that changed, keeping the keyboard focus
// where it was.
"use strict";

let state = { hubs: [], tags: {} };
let me = { name: "", role: "viewer" };
const names = {};          // node -> {call, desc, loc} from AllStarLink's list
const selected = new Set(); // nodes
let clockSkew = 0;
let announceTalkers = localStorage.getItem("announceTalkers") === "1";

const $ = (s, el = document) => el.querySelector(s);
function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) e.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) if (k != null) e.append(k.nodeType ? k : document.createTextNode(String(k)));
  return e;
}
const sr = (text) => el("span", { class: "sr-only" }, text);
const RANK = { viewer: 0, operator: 1, admin: 2 };
const can = (role) => RANK[me.role] >= RANK[role];

async function api(path, body, method = "POST") {
  const r = await fetch(path, {
    method,
    headers: { "Content-Type": "application/json", "X-Requested-With": "amp-central" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (r.status === 401) { location.href = "/login"; throw new Error("not logged in"); }
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

// Messages: shown, and read out (the live regions are in the page from the start,
// so screen readers pick up what is put in them)
function toast(text, bad = false) {
  text = (text || "").trim();
  const t = $("#toast");
  t.classList.remove("hidden");
  t.classList.toggle("bad", bad);
  $("#toast-text").textContent = text;
  (bad ? $("#alert") : $("#status-live")).textContent = text;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add("hidden"), 12000);
}
function announce(text) {
  // (cleared first so that the same words twice are read twice)
  const a = $("#events-live");
  a.textContent = "";
  setTimeout(() => { a.textContent = text; }, 50);
}

async function command(hub, line) {
  try {
    const r = await api("/api/command", { hub, line });
    toast(r.text || "Done");
    return r.text;
  } catch (e) { toast(e.message, true); }
}

function ago(t) {
  if (!t) return "never";
  let s = Math.max(0, Math.round(Date.now() / 1000 - clockSkew - t));
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60); s = s % 60;
  return h ? `${h}h ${m}m` : m ? `${m}m ${s}s` : `${s}s`;
}
function nodeName(n) {
  const i = names[n];
  return i ? `${i.call} ${i.desc} ${i.loc}`.trim() : "";
}
const MODES = { T: "transceive", R: "monitor", C: "connecting" };
// The lists of nodes behind a link that are open ("hub/node")
const openBehind = new Set();
const hubName = (node) => (state.hubs.find((h) => h.node === node) || { name: node }).name;

// ----- the hubs

const cards = {};  // hub node -> {card, head, caption, tbody, rows: {node: {tr, key}}, ops, admin}

function drawHubs() {
  const box = $("#hubs");
  const order = state.hubs.map((h) => h.node);
  for (const n of Object.keys(cards)) if (!order.includes(n)) { cards[n].card.remove(); delete cards[n]; }
  state.hubs.forEach((h, i) => {
    if (!cards[h.node]) cards[h.node] = makeCard(h);
    updateCard(cards[h.node], h);
    // (only moved when it's out of place, so that focus isn't disturbed)
    if (box.children[i] !== cards[h.node].card) box.insertBefore(cards[h.node].card, box.children[i] || null);
  });
  $("#nohubs").classList.toggle("hidden", state.hubs.length > 0);
  drawSel();
}

// The parts of a hub's card that don't change (forms keep what is being typed)
function makeCard(h) {
  const id = `hub-${h.node}`;
  const c = {
    card: el("section", { class: "card hub", "aria-labelledby": id + "-title" }),
    head: el("h3", { id: id + "-title" }),
    caption: el("caption", { class: "sr-only" }),
    tbody: el("tbody"),
    rows: {},
    ops: el("div"),
    admin: el("div"),
  };
  const table = el("table", { class: "calls" }, c.caption,
    el("thead", {}, el("tr", {},
      el("th", { scope: "col" }, sr("Select")),
      ...["Node", "Name", "Mode", "Channel", "Peer", "Connected", "Last keyed"].map((x) => el("th", { scope: "col" }, x)),
      el("th", { scope: "col" }, sr("Actions")))),
    c.tbody);
  c.card.append(c.head, table, c.ops, c.admin);

  // Connect a node
  const f = el("form", { class: "row", "aria-label": `Connect a node to ${h.name}`, onsubmit: (e) => {
    e.preventDefault();
    const n = f.node.value.trim();
    if (!n) { f.node.focus(); return toast("Type the node to connect", true); }
    const fn = (f.mode.value === "R" ? 2 : 3) + (f.perm.checked ? 10 : 0);
    command(h.node, `rpt cmd ${h.node} ilink ${fn} ${n}`);
    f.node.value = "";
  } });
  f.append(
    el("label", {}, "Node to connect ", el("input", { name: "node", inputmode: "numeric", autocomplete: "off" })),
    el("label", {}, "Mode ", el("select", { name: "mode" },
      el("option", { value: "T" }, "transceive"), el("option", { value: "R" }, "monitor"))),
    el("label", {}, el("input", { type: "checkbox", name: "perm" }), " Permanent"),
    el("button", {}, "Connect"),
    el("button", { type: "button", onclick: async () => toast(await command(h.node, "links") || "") }, "Show permanent links"));
  c.ops.append(f);

  // Any command (admins)
  const out = el("pre", { class: "out hidden", tabindex: "0", "aria-label": `Command output from ${h.name}` });
  const g = el("form", { class: "row", "aria-label": `Run a command on ${h.name}`, onsubmit: async (e) => {
    e.preventDefault();
    const line = g.line.value.trim(); if (!line) return;
    try {
      const r = await api("/api/command", { hub: h.node, line });
      out.textContent = r.text; out.classList.remove("hidden");
      $("#status-live").textContent = r.text;
    } catch (err) { toast(err.message, true); }
  } });
  g.append(el("label", {}, "Command ", el("input", { name: "line", size: 36, autocomplete: "off" })), el("button", {}, "Run"));
  c.admin.append(g, out);
  return c;
}

function updateCard(c, h) {
  const st = h.status || {};
  const calls = st.calls || [];
  const talking = calls.filter((x) => x.keyed).map((x) => x.node);
  c.card.className = "card hub" + (h.online ? "" : " offline") + (talking.length ? " keyed" : "");
  c.ops.classList.toggle("hidden", !(can("operator") && h.online));
  c.admin.classList.toggle("hidden", !(can("admin") && h.online));
  c.head.replaceChildren(
    el("span", { class: "dot " + (h.online ? "up" : "down"), "aria-hidden": "true" }),
    `${h.name} `, h.name !== h.node ? el("span", { class: "muted" }, h.node) : null,
    el("span", { class: "state " + (h.online ? "up" : "down") }, h.online ? "online" : "offline"),
    talking.length ? el("span", { class: "talking-badge" }, `${talking.join(", ")} talking`) : null,
    st.archive && st.archive.recording ? el("span", { class: "state rec" }, "recording") :
      st.archive && st.archive.state === "on" ? el("span", { class: "state muted" }, "archive on") : null,
    el("span", { class: "muted right" }, h.online ? `up ${ago(h.since)}` + (h.allowChanges === false ? ", read only" : "")
      : `last seen ${h.lastSeen ? ago(h.lastSeen) + " ago" : "never"}`));
  c.caption.textContent = `Calls on ${h.name}: ${calls.length}` + (talking.length ? `, ${talking.join(", ")} talking` : "");

  // Only the rows that changed are rebuilt, in place
  const want = calls.map((x) => x.node);
  for (const n of Object.keys(c.rows)) if (!want.includes(n)) { c.rows[n].tr.remove(); delete c.rows[n]; }
  calls.forEach((call, i) => {
    const key = JSON.stringify([call, h.online, me.role, selected.has(call.node), names[call.node] || null,
      denoised(h, call.node), emphasisOf(h, call.node), trimOf(h, call.node)]);
    let r = c.rows[call.node];
    if (!r || r.key !== key) {
      const tr = callRow(h, call);
      if (r) replaceKeepingFocus(r.tr, tr);
      r = c.rows[call.node] = { tr, key };
    }
    if (c.tbody.children[i] !== r.tr) c.tbody.insertBefore(r.tr, c.tbody.children[i] || null);
  });
  $(".none", c.tbody)?.remove();
  if (!calls.length) c.tbody.append(el("tr", { class: "none" }, el("td", { colspan: 9, class: "muted" }, h.online ? "No calls." : "Offline.")));
}

// Swaps a row, and puts the focus back on the same control in the new one
function replaceKeepingFocus(oldEl, newEl) {
  const f = document.activeElement;
  const key = f && oldEl.contains(f) ? f.dataset.key : null;
  oldEl.replaceWith(newEl);
  if (key) $(`[data-key="${CSS.escape(key)}"]`, newEl)?.focus();
}

// Noise reduction (null: the hub doesn't say, it is older) and the squelch trim of a node
function denoised(h, node) {
  const d = (h.status || {}).denoise;
  return Array.isArray(d) ? d.includes(node) : null;
}
// The emphasis correction of a node: "deemph", "preemph" or "off" (null: the hub is older)
const EMPHASIS = { deemph: "de-emphasis", preemph: "pre-emphasis" };
function emphasisOf(h, node) {
  const e = (h.status || {}).emphasis;
  return e ? e[node] || "off" : null;
}
const trimOf = (h, node) => ((h.status || {}).trims || {})[node] || 0;
// "T2000,R2001" -> ["2000", "2001"]
const behind = (c) => (c.behind || "").split(",").map((x) => x.trim().slice(1)).filter(Boolean);
// Why a call isn't heard, or its mode
function modeText(c) {
  return c.bridging ? `bridging ${c.bridging} (warned)` : c.timedOut ? "timed out (muted)" :
    c.noiseMuted ? "noise (muted)" : c.dtmfMuted ? "DTMF (muted)" : c.broadcastMuted ? "broadcast (not heard)" :
    c.trunkChannel ? `trunk, channel ${c.trunkChannel}` : c.trunk ? "trunk" : (MODES[c.mode] || c.mode);
}
const isWarn = (c) => !!(c.bridging || c.timedOut || c.noiseMuted || c.dtmfMuted || c.broadcastMuted);

function callRow(h, c) {
  const who = `${c.node} on ${h.name}`;
  const sel = el("input", { type: "checkbox", "data-key": "sel", "aria-label": `Select ${c.node}`,
    checked: selected.has(c.node), onchange: (e) => {
      e.target.checked ? selected.add(c.node) : selected.delete(c.node); drawSel(); } });
  const actions = el("td", { class: "actions" });
  if (can("operator") && h.online && c.mode !== "C") {
    const ch = el("select", { "data-key": "ch", "aria-label": `Channel for ${who}`,
      onchange: (e) => command(h.node, `call channel ${c.node} ${e.target.value}`) },
      ...Array.from({ length: 10 }, (_, i) => el("option", { value: i, selected: i === c.channel }, i ? `channel ${i}` : "main")));
    actions.append(ch,
      el("button", { "data-key": "mode", "aria-label": `${c.mode === "R" ? "Transceive" : "Monitor"} ${who}`,
        title: c.mode === "R" ? "it hears the hub again" : "it hears nothing from the hub",
        onclick: () => command(h.node, `rpt cmd ${h.node} ilink ${c.mode === "R" ? 3 : 2} ${c.node}`) },
        c.mode === "R" ? "Transceive" : "Monitor"));
    const em = emphasisOf(h, c.node);
    if (can("admin") && em !== null && !c.trunk && h.allowChanges !== false)
      actions.append(el("select", { "data-key": "emphasis", "aria-label": `Emphasis correction for ${who}`,
        title: "for a node that sounds thin and sharp (de-emphasis) or muffled (pre-emphasis)",
        onchange: (e) => command(h.node, `emphasis ${c.node} ${e.target.value}`) },
        ...[["off", "emphasis as sent"], ...Object.entries(EMPHASIS)].map(([v, t]) => el("option", { value: v, selected: v === em }, t))));
    const dn = denoised(h, c.node);
    if (can("admin") && dn !== null && !c.trunk && h.allowChanges !== false)
      actions.append(el("button", { "data-key": "denoise", "aria-label": `Denoise ${dn ? "off" : "on"} for ${who}`,
        title: dn ? "it has noise reduction now" : "takes background noise out of its audio",
        onclick: () => command(h.node, `denoise ${c.node} ${dn ? "off" : "on"}`) }, dn ? "Denoise off" : "Denoise on"));
    actions.append(
      el("button", { "data-key": "drop", class: "danger", "aria-label": `Drop ${who}`,
        onclick: () => confirm(`Drop ${who}?`) &&
          command(h.node, c.permanent ? `rpt cmd ${h.node} ilink 1 ${c.node}` : `call drop ${c.node}`) }, "Drop"));
  }
  const talker = c.talker && c.talker !== c.node ? ` (${c.talker})` : "";
  const trim = trimOf(h, c.node), far = behind(c);
  return el("tr", { class: (c.keyed ? "keyed" : "") + (c.mode === "C" ? " connecting" : "") },
    el("td", {}, sel),
    el("th", { scope: "row", class: "node" }, c.node,
      c.permanent ? el("span", { class: "tag", title: "permanent link" }, el("span", { "aria-hidden": "true" }, "P"), sr(" permanent")) : null,
      EMPHASIS[emphasisOf(h, c.node)] ? el("span", { class: "tag plain" }, EMPHASIS[emphasisOf(h, c.node)]) : null,
      denoised(h, c.node) ? el("span", { class: "tag plain" }, "noise reduction") : null,
      trim ? el("span", { class: "tag plain" }, `trim ${trim} ms`) : null),
    el("td", {}, (nodeName(c.node) || (c.app ? "app" : "")) + talker,
      far.length ? el("details", { open: openBehind.has(`${h.node}/${c.node}`),
        ontoggle: (e) => openBehind[e.target.open ? "add" : "delete"](`${h.node}/${c.node}`) },
        el("summary", { "data-key": "behind" }, `${far.length} more behind ${c.node}`),
        far.join(", ")) : null),
    el("td", { class: isWarn(c) ? "warn" : "" }, modeText(c)),
    el("td", {}, c.channel ? String(c.channel) : "main"),
    el("td", { class: "muted peer" }, sr(c.outbound ? "we called, " : "it called, "),
      el("span", { "aria-hidden": "true" }, c.outbound ? "→ " : "← "), c.ip || ""),
    el("td", { "data-t": c.connectedAt }, ago(c.connectedAt)),
    el("td", { "data-t": c.keyed ? 0 : c.unkeyAt, "data-ago": 1, class: c.keyed ? "talking" : "" },
      c.keyed ? "talking" : c.unkeyAt ? ago(c.unkeyAt) + " ago" : "never"),
    actions);
}

function drawSel() {
  const show = selected.size > 0 && can("operator") && !$("#view-hubs").classList.contains("hidden");
  $("#selbar").classList.toggle("hidden", !show);
  $("#selcount").textContent = `${selected.size} selected: ${[...selected].join(", ")}`;
}

// ----- channels, network-wide

function drawChannels() {
  const box = $("#channels");
  if (box.contains(document.activeElement)) return;
  // Each hub's own members (every hub knows the others', so only "here" is used)
  const chans = new Map();
  for (const h of state.hubs) {
    if (!h.online) continue;
    for (const ch of (h.status.channels || []))
      for (const m of ch.members)
        if (m.here) {
          if (!chans.has(ch.channel)) chans.set(ch.channel, []);
          chans.get(ch.channel).push({ ...m, hubNode: h.node });
        }
  }
  const keys = [...chans.keys()].sort((a, b) => a - b);
  if (!keys.length) {
    box.replaceChildren(el("p", { class: "muted" }, "Nobody is in a channel, or channels are off on the hubs."));
    return;
  }
  box.replaceChildren(...keys.map((ch) => {
    const members = chans.get(ch);
    const title = ch ? `Channel ${ch}` : "Main channel";
    const hubs = new Set(members.map((m) => m.hubNode));
    return el("table", { class: "calls roster" },
      el("caption", {}, `${title}: ${members.length} node${members.length === 1 ? "" : "s"} on ${hubs.size} hub${hubs.size === 1 ? "" : "s"}`),
      el("thead", {}, el("tr", {}, ...["Node", "Name", "Hub", "Talker"].map((x) => el("th", { scope: "col" }, x)),
        el("th", { scope: "col" }, sr("Actions")))),
      el("tbody", {}, ...members.map((m) => el("tr", {},
        el("th", { scope: "row", class: "node" }, m.node),
        el("td", {}, nodeName(m.node)),
        el("td", {}, hubName(m.hubNode)),
        el("td", {}, m.talker && m.talker !== m.node ? m.talker : ""),
        el("td", { class: "actions" }, can("operator") && ch ? el("button", { type: "button",
          "aria-label": `Move ${m.node} on ${hubName(m.hubNode)} back to main`,
          onclick: () => command(m.hubNode, `call channel ${m.node} 0`) }, "Back to main") : null)))));
  }));
}

// ----- allow/deny lists, the same on every hub

let listsView = null;

async function loadLists() {
  try { listsView = await api("/api/lists", undefined, "GET"); drawLists(); } catch (e) { /* not logged in yet */ }
}

function drawLists() {
  const v = listsView;
  if (!v) return;
  const stateBox = $("#lists-state"), box = $("#lists");
  if (stateBox.contains(document.activeElement) || box.contains(document.activeElement)) return;
  const hubRows = Object.entries(v.hubs).map(([node, h]) => {
    const hub = state.hubs.find((x) => x.node === node);
    const readOnly = hub && hub.allowChanges === false;
    const st = !h.online ? "offline" : !v.managed ? "not kept here yet" : h.inSync ? "in sync" :
      readOnly ? "different: the hub is read only (AMP_CENTRAL_WRITE=OFF)" : "different (syncing)";
    return el("tr", {},
      el("th", { scope: "row", class: "node" }, hubName(node)),
      el("td", {}, h.nodePolicy || "?"), el("td", {}, h.appPolicy || "?"),
      el("td", { class: h.online && v.managed && !h.inSync ? "warn" : "" }, st),
      el("td", { class: "actions" }, can("admin") && h.online ? el("button", { type: "button",
        "aria-label": `Import the lists of ${hubName(node)}`,
        onclick: async () => {
          try { const r = await api("/api/lists/import", { hub: node }); listsView = r;
            toast(`Imported from ${hubName(node)}: ${r.added} new entr${r.added === 1 ? "y" : "ies"}. Every hub gets them now.`); drawLists();
          } catch (e) { toast(e.message, true); } } }, "Import") : null));
  });
  stateBox.replaceChildren(...[
    v.managed ? null : el("p", { class: "notice" }, "The lists aren't kept here yet, so nothing is sent to the hubs. " +
      "Import a hub's lists (admin) or add an entry to start; after that every hub gets the same lists."),
    el("table", { class: "calls roster" }, el("caption", {}, "Hubs: their policies and whether their lists are the same as these"),
      el("thead", {}, el("tr", {}, ...["Hub", "Nodes", "Apps", "Lists"].map((x) => el("th", { scope: "col" }, x)),
        el("th", { scope: "col" }, sr("Actions")))),
      el("tbody", {}, ...hubRows)),
    can("admin") && v.managed ? el("p", {}, el("button", { type: "button", onclick: async () => {
      try { listsView = await api("/api/lists/sync", {}); toast("Sent to every hub"); drawLists(); } catch (e) { toast(e.message, true); }
    } }, "Send to every hub again")) : null].filter(Boolean));

  const families = ["allowlist", "denylist", "bridgeignore"];
  box.replaceChildren(...families.map((f) => {
    const rows = v.rows.filter((r) => r.family === f);
    return el("table", { class: "calls roster" },
      el("caption", {}, `${f}: ${rows.length} entr${rows.length === 1 ? "y" : "ies"}`),
      el("thead", {}, el("tr", {}, ...["Entry", "Reason", "Added by"].map((x) => el("th", { scope: "col" }, x)),
        el("th", { scope: "col" }, sr("Actions")))),
      el("tbody", {}, ...(rows.length ? rows.map((r) => el("tr", {},
        el("th", { scope: "row", class: "node" }, r.entry),
        el("td", {}, r.reason), el("td", { class: "muted" }, r.added_by),
        el("td", { class: "actions" }, can("operator") ? el("button", { type: "button", class: "danger",
          "aria-label": `Remove ${r.entry} from the ${f}`,
          onclick: () => confirm(`Remove ${r.entry} from the ${f} on every hub?`) &&
            api("/api/lists", { family: f, entry: r.entry }, "DELETE")
              .then((x) => { listsView = x; toast(`${r.entry} removed from the ${f} on every hub`); drawLists(); })
              .catch((e) => toast(e.message, true)) }, "Remove") : null)))
        : [el("tr", {}, el("td", { colspan: 4, class: "muted" }, "Empty."))])));
  }));
}

// ----- archive

let archiveView = null;   // { hub, ...the hub's "archive json" }

function fmtBytes(n) {
  return n >= 1e9 ? (n / 1e9).toFixed(1) + " GB" : n >= 1e6 ? (n / 1e6).toFixed(1) + " MB" : Math.ceil(n / 1e3) + " KB";
}
function fmtSecs(s) {
  s = Math.round(s);
  return s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.floor(s % 3600 / 60)} min` : s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
}

function drawArchiveHubs() {
  const sel = $("#archive-hub");
  if (sel.contains(document.activeElement)) return;
  const was = sel.value;
  sel.replaceChildren(...state.hubs.map((h) => el("option", { value: h.node }, `${h.name}${h.online ? "" : " (offline)"}`)));
  if (state.hubs.some((h) => h.node === was)) sel.value = was;
  // (at first: a hub that is recording, if there is one)
  else {
    const rec = state.hubs.find((h) => h.online && ((h.status || {}).archive || {}).state === "on");
    if (rec) sel.value = rec.node;
  }
}

async function loadArchive() {
  drawArchiveHubs();
  const hub = $("#archive-hub").value;
  if (!hub) { $("#archive-state").replaceChildren(el("p", { class: "muted" }, "No hubs.")); return; }
  try {
    const r = await api("/api/command", { hub, line: "archive json 200" });
    const text = (r.text || "").trim();
    archiveView = text.startsWith("{") ? { hub, ...JSON.parse(text) } : { hub, error: text };
  } catch (e) { archiveView = { hub, error: e.message }; }
  drawArchive();
}

function drawArchive() {
  const v = archiveView, box = $("#archive"), stateBox = $("#archive-state");
  if (!v) return;
  const name = hubName(v.hub);
  if (v.error) {
    stateBox.replaceChildren(el("p", { class: "notice" }, /Unknown|not understood|Usage: rpt/i.test(v.error) ?
      `${name} has no archive (its amp-hub is older than this page).` : v.error));
    box.replaceChildren();
    return;
  }
  const hubState = state.hubs.find((h) => h.node === v.hub);
  const readOnly = hubState && hubState.allowChanges === false;
  const words = v.state === "never" ? "never (AMP_ARCHIVE=NEVER on the hub)" : v.state === "on" ?
    (v.recording ? "on, recording now" : "on") : "off";
  stateBox.replaceChildren(el("p", {},
    el("b", {}, `${name}: `), `archive ${words}. `,
    el("span", { class: "muted" }, `${v.mode === "continuous" ? "Continuous files" : "A file for each transmission"}, ` +
      `${v.format === "8k" ? "8 kHz" : v.format === "stereo" ? "stereo" : "mono"}; ${v.files} file(s), ${fmtBytes(v.bytes)}. `),
    can("operator") && v.state !== "never" && !readOnly ? el("button", { type: "button", onclick: async () => {
      await command(v.hub, `archive ${v.state === "on" ? "off" : "on"}`); loadArchive(); } },
      v.state === "on" ? "Turn the archive off" : "Turn the archive on") : null));
  box.replaceChildren(el("table", { class: "calls roster" },
    el("caption", {}, `Recordings on ${name}, newest first` + (v.list.length >= 200 ? " (the newest 200)" : "")),
    el("thead", {}, el("tr", {}, ...["Recording", "When", "Length", "Format", "Size"].map((x) => el("th", { scope: "col" }, x)),
      el("th", { scope: "col" }, sr("Actions")))),
    el("tbody", {}, ...(v.list.length ? v.list.map((f) => el("tr", {},
      el("th", { scope: "row", class: "node" }, f.name),
      el("td", {}, new Date(f.time * 1000).toLocaleString()),
      el("td", {}, fmtSecs(f.seconds)),
      el("td", {}, `${f.rate / 1000} kHz ${f.channels === 2 ? "stereo" : "mono"}`),
      el("td", {}, fmtBytes(f.bytes)),
      el("td", { class: "actions" },
        can("operator") && !readOnly ? el("a", { href: `/api/archive/${encodeURIComponent(v.hub)}/${encodeURIComponent(f.name)}`,
          download: `${v.hub}-${f.name}`, class: "button" }, "Download ", sr(f.name)) : null,
        can("admin") ? el("button", { type: "button", class: "danger", onclick: async () => {
          if (!confirm(`Delete ${f.name} on ${name}?`)) return;
          await command(v.hub, `archive delete ${f.name}`); loadArchive(); } }, "Delete ", sr(f.name)) : null)))
      : [el("tr", {}, el("td", { colspan: 6, class: "muted" }, "No recordings."))]))),
    readOnly ? el("p", { class: "muted" }, "This hub is read only (AMP_CENTRAL_WRITE=OFF): recordings can't be downloaded from it here.") : "");
}

// ----- settings: what a hub does with its nodes, and what is on

let settingsKey = null;   // what is drawn now
let settingsHub = "";
const settingsOut = {};   // hub -> {echolink, private}: the text that the hub gave

function drawSettings() {
  if ($("#view-settings").classList.contains("hidden")) return;
  const sel = $("#settings-hub"), box = $("#settings"), note = $("#settings-note");
  const options = state.hubs.map((h) => [h.node, `${h.name}${h.online ? "" : " (offline)"}`]);
  if (!sel.contains(document.activeElement) && JSON.stringify(options) !== sel.dataset.options) {
    const was = sel.value;
    sel.replaceChildren(...options.map(([v, n]) => el("option", { value: v }, n)));
    if (options.some((o) => o[0] === was)) sel.value = was;
    sel.dataset.options = JSON.stringify(options);
  }
  const h = state.hubs.find((x) => x.node === sel.value);
  if (!h) { settingsKey = null; box.replaceChildren(el("p", { class: "muted" }, "No hubs.")); return; }
  const st = h.status || {};
  const connected = (st.calls || []).filter((c) => c.mode !== "C").map((c) => c.node);
  const links = (st.links || []).map((l) => ({ ...l, up: connected.includes(l.node) }));
  const key = JSON.stringify([h.node, h.online, h.allowChanges, me.role, h.settings, h.features,
    st.emphasis, st.denoise, st.trims, links, st.positions, settingsOut[h.node]]);
  if (key === settingsKey) return;
  // What is being typed stays, unless it is another hub
  const typed = {};
  const f = document.activeElement;
  const focus = f && box.contains(f) ? f.dataset.key : null;
  if (settingsHub === h.node)
    box.querySelectorAll("input[data-key], select[data-key]").forEach((i) => { typed[i.dataset.key] = i.value; });
  settingsKey = key;
  settingsHub = h.node;

  const old = h.online && !h.settings;
  note.classList.toggle("hidden", h.online && !old && h.allowChanges !== false);
  note.textContent = !h.online ? `${h.name} is offline: this is how it was, and it can't be changed now.` :
    old ? `${h.name} has an older amp-hub, which doesn't say what is turned on. Update it to see everything here.` :
    `${h.name} is read only (AMP_CENTRAL_WRITE=OFF): nothing can be changed from here.`;
  const may = (role) => can(role) && h.online && h.allowChanges !== false;
  const run = (line) => command(h.node, line);

  // A part of the page: a table of nodes with a button for each, and a form to add one
  const part = (id, title, hint, heads, rows, form) => el("section", { class: "setting", "aria-labelledby": `set-${id}` },
    el("h3", { id: `set-${id}` }, title), el("p", { class: "hint" }, hint),
    rows.length ? el("table", { class: "calls" }, el("caption", { class: "sr-only" }, `${title} on ${h.name}`),
      el("thead", {}, el("tr", {}, ...heads.map((x) => el("th", { scope: "col" }, x)), el("th", { scope: "col" }, sr("Actions")))),
      el("tbody", {}, ...rows.map((r) => el("tr", {}, el("th", { scope: "row", class: "node" }, r.cells[0]),
        ...r.cells.slice(1).map((x) => el("td", {}, x)), el("td", { class: "actions" }, r.button || null)))))
      : el("p", { class: "muted" }, "None."),
    form || null);
  const button = (dataKey, label, text, line, ask) => el("button", { type: "button", class: "danger", "data-key": dataKey,
    "aria-label": label, onclick: () => (!ask || confirm(ask)) && run(line) }, text);
  const form = (id, label, inputs, text, line) => el("form", { class: "row", "aria-label": `${label} on ${h.name}`,
    onsubmit: async (e) => {
      e.preventDefault();
      const v = Object.fromEntries(new FormData(e.target));
      for (const k in v) v[k] = v[k].trim();
      // (cleared first: the page can be drawn again before the answer comes)
      e.target.querySelectorAll("input").forEach((i) => { i.value = ""; });
      const r = await run(line(v));
      if (id.startsWith("private") && r) loadSettingsText(h.node, "private", "private");
      if (id.startsWith("echolink") && r) loadSettingsText(h.node, "echolink", "echolink");
    } }, ...inputs.map(([name, l, attrs]) => el("label", {}, `${l} `,
      attrs.choices ? el("select", { name, "data-key": `${id}-${name}` },
        ...attrs.choices.map(([v, t]) => el("option", { value: v }, t))) :
      el("input", { name, required: true, autocomplete: "off", "data-key": `${id}-${name}`, ...attrs }))),
    el("button", { "data-key": `${id}-go` }, text));
  const NODE = ["node", "Node or call sign", { size: 12, maxlength: 15 }];
  const parts = [];

  if (h.settings) parts.push(el("section", { class: "setting", "aria-labelledby": "set-on" },
    el("h3", { id: "set-on" }, "What is turned on"),
    el("p", { class: "hint" }, "These are in the hub's /etc/amp-hub.env, and can only be changed there."),
    el("table", { class: "calls" }, el("caption", { class: "sr-only" }, `What is turned on at ${h.name}`),
      el("thead", {}, el("tr", {}, ...["Setting", "Now", "Name in the file"].map((x) => el("th", { scope: "col" }, x)))),
      el("tbody", {}, ...h.settings.map((s) => el("tr", {}, el("th", { scope: "row", class: "node" }, s.name),
        el("td", { class: s.on ? "" : "muted" }, s.value), el("td", { class: "muted" }, s.key)))))));

  if (st.emphasis) parts.push(part("emphasis", "Emphasis correction",
    "For nodes that aren't set up right: de-emphasis for one that sounds thin and sharp, pre-emphasis for one that sounds muffled.",
    ["Node", "Name", "Correction"],
    Object.entries(st.emphasis).map(([n, e]) => ({ cells: [n, nodeName(n), EMPHASIS[e] || e], button: may("admin") &&
      button(`emphasis-${n}`, `Turn off the emphasis correction for ${n}`, "Turn off", `emphasis ${n} off`) })),
    may("admin") && form("emphasis", "Correct the emphasis of a node",
      [NODE, ["kind", "Correction", { choices: Object.entries(EMPHASIS) }]], "Set", (v) => `emphasis ${v.node} ${v.kind}`)));

  if (Array.isArray(st.denoise)) parts.push(part("denoise", "Noise reduction",
    "Background noise is taken out of the audio of these nodes.", ["Node", "Name"],
    st.denoise.map((n) => ({ cells: [n, nodeName(n)], button: may("admin") &&
      button(`denoise-${n}`, `Turn off noise reduction for ${n}`, "Turn off", `denoise ${n} off`) })),
    may("admin") && form("denoise", "Turn on noise reduction", [NODE], "Turn on", (v) => `denoise ${v.node} on`)));

  if (st.trims) parts.push(part("trims", "Squelch trims",
    "This much is cut off the end of each transmission, for nodes with a long squelch tail.", ["Node", "Name", "Trim"],
    Object.entries(st.trims).map(([n, ms]) => ({ cells: [n, nodeName(n), `${ms} ms`], button: may("admin") &&
      button(`trim-${n}`, `Remove the squelch trim of ${n}`, "Remove", `squelch trim ${n} off`) })),
    may("admin") && form("trim", "Set a squelch trim", [NODE, ["ms", "Milliseconds (1 to 2000)", { type: "number", min: 1, max: 2000 }]],
      "Set", (v) => `squelch trim ${v.node} ${v.ms}`)));

  if (Array.isArray(st.links)) parts.push(part("links", "Permanent links",
    "The hub dials these again whenever they drop. Add one with Connect in the Hubs view.", ["Node", "Name", "Mode", "Now"],
    links.map((l) => ({ cells: [l.node, nodeName(l.node), l.trunk ? "trunk" : MODES[l.mode] || l.mode, l.up ? "connected" : "not connected"],
      button: may("operator") && button(`link-${l.node}`, `Remove the permanent link to ${l.node}`, "Remove",
        `rpt cmd ${h.node} ilink 11 ${l.node}`, `Remove the permanent link to ${l.node}, and disconnect it?`) }))));

  if (st.positions) parts.push(part("positions", "Stereo positions in the stream",
    "Where these nodes are heard, from -100 (left) to 100 (right). The others take the next free place.", ["Node", "Name", "Position"],
    Object.entries(st.positions).map(([n, p]) => ({ cells: [n, nodeName(n), String(p)], button: may("admin") &&
      button(`pos-${n}`, `Remove the stereo position of ${n}`, "Remove", `stream position ${n} off`) })),
    may("admin") && form("pos", "Set a stereo position", [NODE, ["pos", "Position (-100 to 100)", { type: "number", min: -100, max: 100 }]],
      "Set", (v) => `stream position ${v.node} ${v.pos}`)));

  // What the hub only has as text
  const text = (id, title, hint, what, ...forms) => {
    const t = (settingsOut[h.node] || {})[what];
    return el("section", { class: "setting", "aria-labelledby": `set-${id}` }, el("h3", { id: `set-${id}` }, title),
      el("p", { class: "hint" }, hint),
      t ? el("pre", { class: "out", tabindex: "0", "data-key": `${id}-out`, "aria-label": `${title} on ${h.name}` }, t) : null,
      h.online ? el("button", { type: "button", "data-key": `${id}-show`, onclick: () => loadSettingsText(h.node, what, what, true) },
        t ? "Refresh " : "Show ", sr(title)) : null, ...forms.filter(Boolean));
  };
  const features = h.features || [];
  if (features.includes("echolink")) {
    const STATION = ["station", "Station number or call sign", { size: 14 }];
    parts.push(text("echolink", "EchoLink", "The directory and the stations that are connected.", "echolink",
      may("operator") && form("echolink-connect", "Connect to an EchoLink station", [STATION], "Connect", (v) => `echolink connect ${v.station}`),
      may("operator") && form("echolink-drop", "Drop an EchoLink station", [STATION], "Drop", (v) => `echolink drop ${v.station}`),
      may("operator") && form("echolink-chat", "Send text to the EchoLink stations", [["text", "Text to the stations", { size: 30 }]],
        "Send", (v) => `echolink chat ${v.text}`)));
  }
  if (features.includes("usrp")) parts.push(text("usrp", "USRP", "The DVSwitch or other USRP partner of this node.", "usrp"));
  if (features.includes("private") && can("admin")) parts.push(text("private", "Private nodes",
    "Nodes that aren't in AllStarLink's directory, and where they are. All of the nodes of a hub share these.", "private",
    may("admin") && form("private", "Add a private node", [["node", "Node", { size: 10 }],
      ["uri", "Address (radio@192.0.2.5:4569/1999,NONE)", { size: 32 }]], "Add", (v) => `private put ${v.node} ${v.uri}`),
    may("admin") && form("private-del", "Remove a private node", [["node", "Node to remove", { size: 10 }]], "Remove",
      (v) => `private del ${v.node}`)));

  box.replaceChildren(...parts);
  for (const [k, v] of Object.entries(typed)) { const i = $(`[data-key="${CSS.escape(k)}"]`, box); if (i) i.value = v; }
  if (focus) ($(`[data-key="${CSS.escape(focus)}"]`, box) || $("#settings-title")).focus();
}

async function loadSettingsText(hub, what, line, say = false) {
  try {
    const r = await api("/api/command", { hub, line });
    (settingsOut[hub] ||= {})[what] = r.text.trim();
    drawSettings();
    if (say) $("#status-live").textContent = r.text;
  } catch (e) { toast(e.message, true); }
}

// ----- tags, log

function drawTags() {
  const box = $("#tags");
  // (not redrawn while the focus is in it, so that it doesn't jump)
  if (box.contains(document.activeElement)) return;
  box.replaceChildren();
  const list = el("ul", { class: "taglist" });
  for (const [name, nodes] of Object.entries(state.tags)) {
    const online = nodes.filter((n) => state.hubs.some((h) => h.online && (h.status.calls || []).some((c) => c.node === n)));
    const chId = `tagch-${name.replace(/\W/g, "_")}`;
    const ch = el("input", { type: "number", min: 0, max: 99, value: 1, class: "small", id: chId });
    list.append(el("li", { class: "tagrow" },
      el("h3", {}, name), el("span", { class: "muted" }, `${nodes.join(", ")} (${online.length} connected)`),
      can("operator") ? el("span", { class: "actions" },
        el("label", { for: chId }, "Channel for ", sr(name + " "), ""), ch,
        el("button", { type: "button", onclick: () => bulk("channel", nodes, +ch.value) }, "Move ", sr(name + " "), "to the channel"),
        el("button", { type: "button", onclick: () => bulk("channel", nodes, 0) }, "Move ", sr(name + " "), "back to main"),
        el("button", { type: "button", onclick: () => { selected.clear(); nodes.forEach((n) => selected.add(n)); drawHubs(); show("hubs", true); } }, "Select ", sr(name)),
        el("button", { type: "button", class: "danger", onclick: () => confirm(`Delete tag ${name}?`) &&
          api("/api/tags", { name }, "DELETE").then(() => toast(`Tag ${name} deleted`)).catch((e) => toast(e.message, true)) },
          "Delete ", sr(`tag ${name}`))) : null));
  }
  box.append(Object.keys(state.tags).length ? list : el("p", { class: "muted" }, "No tags yet."));
}

async function drawLog() {
  if (!can("operator")) return;
  try {
    const rows = await api("/api/audit", undefined, "GET");
    $("#log").replaceChildren(el("caption", { class: "sr-only" }, `The last ${rows.length} changes, newest first`),
      el("thead", {}, el("tr", {}, ...["When", "Who", "Hub", "What", "Result"].map((x) => el("th", { scope: "col" }, x)))),
      el("tbody", {}, ...rows.map((r) => el("tr", {}, el("td", {}, new Date(r.time * 1000).toLocaleString()), el("td", {}, r.user),
        el("td", {}, r.hub || ""), el("td", {}, r.action), el("td", { class: "muted" }, (r.result || "").trim())))));
  } catch (e) { toast(e.message, true); }
}

async function bulk(action, nodes, channel) {
  try {
    const r = await api("/api/bulk", { action, nodes, channel });
    toast(r.map((x) => `${x.node}${x.hub ? " on " + hubName(x.hub) : ""}: ${x.text.trim()}`).join("\n") || "Nothing to do");
  } catch (e) { toast(e.message, true); }
}

function show(view, focus = false) {
  for (const v of ["hubs", "channels", "tags", "lists", "archive", "settings", "log"]) $(`#view-${v}`).classList.toggle("hidden", v !== view);
  document.querySelectorAll("nav button").forEach((b) => {
    if (b.dataset.view === view) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
  });
  if (view === "log") drawLog();
  if (view === "lists") loadLists();
  if (view === "archive") loadArchive();
  if (view === "settings") { settingsKey = null; drawSettings(); }
  if (focus) $(`#view-${view} h2`)?.focus();
  drawSel();
}

async function lookupNames() {
  const want = new Set();
  for (const h of state.hubs) for (const c of (h.status.calls || [])) if (!(c.node in names)) want.add(c.node);
  if (!want.size) return;
  try {
    const r = await api("/api/nodeinfo?nodes=" + [...want].join(","), undefined, "GET");
    for (const n of want) names[n] = r[n] || null;
    drawHubs();
  } catch (e) { /* not important */ }
}

// ----- what is announced as it happens

function announceChanges(node, before, after) {
  if (!announceTalkers) return;
  const was = new Set((before.calls || []).filter((c) => c.keyed).map((c) => c.node));
  const started = (after.calls || []).filter((c) => c.keyed && !was.has(c.node)).map((c) => c.node);
  if (started.length) announce(`${started.join(", ")} talking on ${hubName(node)}`);
}

// ----- live updates

function setConn(up) {
  $("#conn").className = "dot " + (up ? "up" : "down");
  $("#conn-text").textContent = up ? "Live" : "Reconnecting";
}

function connect() {
  const ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws");
  ws.onopen = () => setConn(true);
  ws.onclose = () => {
    if ($("#conn-text").textContent === "Live") announce("Lost the connection to the server, reconnecting");
    setConn(false);
    setTimeout(connect, 2000);
  };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === "state") {
      state = m.state; me = m.me;
      clockSkew = Date.now() / 1000 - m.state.time;
      $("#me").textContent = `${me.name} (${me.role})`;
      document.body.classList.toggle("operator", can("operator"));
      drawHubs(); drawTags(); drawChannels(); drawSettings(); lookupNames();
    } else if (m.type === "hub") {
      const i = state.hubs.findIndex((h) => h.node === m.hub.node);
      const was = i >= 0 ? state.hubs[i].online : null;
      if (i >= 0) state.hubs[i] = m.hub; else state.hubs.push(m.hub);
      if (was !== null && was !== m.hub.online) announce(`${m.hub.name} is ${m.hub.online ? "online" : "offline"}`);
      drawHubs(); drawTags(); drawChannels(); drawSettings();
    } else if (m.type === "status") {
      const h = state.hubs.find((h) => h.node === m.node);
      if (h) {
        announceChanges(m.node, h.status || {}, m.status);
        h.status = m.status; drawHubs(); drawTags(); drawChannels(); drawSettings(); lookupNames();
      }
    } else if (m.type === "tags") {
      state.tags = m.tags; drawTags();
    } else if (m.type === "lists") {
      if (!$("#view-lists").classList.contains("hidden")) loadLists();
    } else if (m.type === "audit") {
      if (!$("#view-log").classList.contains("hidden")) drawLog();
    }
  };
}

// ----- wiring

document.querySelectorAll("nav button").forEach((b) => b.addEventListener("click", () => show(b.dataset.view, true)));
$("#logout").addEventListener("click", async () => { await api("/api/logout", {}); location.href = "/login"; });
$("#selmove").addEventListener("click", () => bulk("channel", [...selected], +$("#selch").value));
$("#selmain").addEventListener("click", () => bulk("channel", [...selected], 0));
$("#seldrop").addEventListener("click", () => confirm(`Drop ${selected.size} node(s)?`) && bulk("drop", [...selected]));
$("#selclear").addEventListener("click", () => { selected.clear(); drawHubs(); toast("Selection cleared"); });
$("#selsave").addEventListener("click", async () => {
  const name = $("#seltag").value.trim();
  if (!name) { $("#seltag").focus(); return toast("Give the tag a name", true); }
  try { await api("/api/tags", { name, nodes: [...selected] }); toast(`Tag ${name} saved`); } catch (e) { toast(e.message, true); }
});
$("#tagform").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  const name = f.tagname.value.trim();
  try {
    await api("/api/tags", { name, nodes: f.nodes.value.split(/[\s,]+/).filter(Boolean) });
    toast(`Tag ${name} saved`);
    f.reset();
  } catch (err) { toast(err.message, true); }
});
$("#listform").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  const entry = f.entry.value.trim();
  try {
    listsView = await api("/api/lists", { family: f.family.value, entry, reason: f.reason.value.trim() });
    toast(`${entry} added to the ${f.family.value} on every hub`);
    f.entry.value = ""; f.reason.value = "";
    drawLists();
  } catch (err) { toast(err.message, true); }
});
$("#toast-close").addEventListener("click", () => $("#toast").classList.add("hidden"));
$("#archive-hub").addEventListener("change", loadArchive);
$("#archive-refresh").addEventListener("click", loadArchive);
$("#settings-hub").addEventListener("change", () => { settingsKey = null; drawSettings(); });
const at = $("#announce-talkers");
at.checked = announceTalkers;
at.addEventListener("change", () => {
  announceTalkers = at.checked;
  localStorage.setItem("announceTalkers", announceTalkers ? "1" : "0");
});
// The times count up between updates (they aren't live regions: not read out)
setInterval(() => {
  document.querySelectorAll("[data-t]").forEach((td) => {
    const t = +td.dataset.t;
    if (t) td.textContent = ago(t) + (td.dataset.ago ? " ago" : "");
  });
}, 1000);
show("hubs");
connect();
