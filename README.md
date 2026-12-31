# amp-central

One web page for all of your Ampersand hubs: who is connected to each one and who is
talking, live; dropping a node; moving nodes to a channel, alone or as a tagged group;
linking and unlinking nodes; and a log of who did what. It runs on its own server
(not on a hub). The hubs dial out to it, so no port has to be opened on any hub.

```
  browser ──https──▶ Caddy/nginx ──▶ amp-central ◀──wss── hub 506310
                                            ▲ ◀──wss── hub 506311
                                            └──────wss── hub 506317
```

## What it does

- **Hubs**: a card per hub, online or not, with every call: node (and its call sign,
  description and location from AllStarLink's node list), the talker ID, transceive or
  monitor, channel, address, how long it has been connected and when it last talked. A
  call that is talking lights up as it happens. A node that isn't heard says why (timed out, noise,
  DTMF, a broadcast), and the nodes behind each link can be opened.
- **Actions** (operators and admins): drop a node, move it to a channel, make a link 
  monitor or transceive, connect a node (optionally as a permanent link), see the
  permanent links. Admins can also run any `amp-hub-rx` command on a hub.
- **Channels**: who is in each channel on every hub (with shared channels between hubs,
  everyone in a channel hears everyone else in it), with a button to send a node back to
  the main channel.
- **Allow and deny lists**: kept here and the same on every hub. An entry added or
  removed goes to every hub at once; a hub that was offline gets the changes when it
  comes back. Each hub's own policies (nodes and apps: open or allowlist) are shown, and
  whether its lists match. To start, import a hub's existing lists (until then nothing is
  sent to the hubs).
- **Selection and tags**: tick nodes on any of the hubs and move them to a channel, back
  to the main channel, or drop them; save a selection as a tag ("net", "ARES") and act
  on the tag later. Each node is acted on at whichever hub it is connected to.
- **Archive**: each hub's recordings (amp-hub's `AMP_ARCHIVE`): whether it is
  recording, a button to turn it on or off (operators), and the list of recordings with
  their length and format. Operators download them from here (the hub sends the file
  over its connection, nothing is opened on the hub); admins can delete them. A hub with
  `AMP_CENTRAL_WRITE=OFF` doesn't send recordings.
- **Settings**: for each hub, what is turned on in its settings (noise check, DTMF mute, link
  telemetry and so on; these can only be changed on the hub), and what it does with single nodes: emphasis correction, noise reduction, 
  squelch trims, permanent links and stereo positions in the stream, with a button to take each
  one away and a form to add one. EchoLink, USRP and private nodes are there too on the hubs that have
  them. Noise reduction can also be turned on and off next to each call. This needs amp-hub v2026.12.40 or later. Emphasis
  correction needs v2026.12.48, and is a menu next to each call.
- **Log**: every change, with who made it, on which hub, and what the hub said
  (downloads of recordings too).

**Accessibility**: the pages are built to be used with a screen reader and the keyboard
alone. Every control says what it acts on ("Drop 2000 on Main hub"), tables have
captions and headers, results and errors are read out, hubs going on or offline are
announced, and "Announce who is talking" (at the top) reads out each new talker. Live
updates change only what changed and leave the keyboard focus where it was. Nothing is
shown by color alone, and text meets WCAG AA contrast in light and dark mode. The tests
check this in a real browser on every view.

Roles: **viewer** (looks), **operator** (the actions, permanent links and EchoLink; not hub settings like squelch
trims and noise reduction), **admin** (everything). Only admins see private nodes, because their addresses 
can have secrets in them; the secrets are left out of the log.

## Install

On Debian 12 or 13, or Ubuntu 22.04 or later:

```sh
curl -fsSL https://borris84.github.io/ampersand/install.sh | sudo bash
```

It installs amp-central as a service, adds your first (admin) user, and can set up
Caddy for HTTPS. See <https://borris84.github.io/ampersand/>. The same by hand:

### By hand (Debian 13, behind Caddy)

```sh
sudo apt install python3-aiohttp caddy git
sudo useradd --system --home /var/lib/amp-central --create-home amp-central
sudo git clone https://github.com/borris84/amp-central /opt/amp-central
sudo cp /opt/amp-central/etc/amp-central.toml.example /etc/amp-central.toml
sudo cp /opt/amp-central/etc/amp-central.service /etc/systemd/system/
sudo cp /opt/amp-central/etc/Caddyfile.example /etc/caddy/Caddyfile   # put your name in it
cd /opt/amp-central
sudo -u amp-central python3 -m amp_central useradd you --role admin
sudo systemctl daemon-reload
sudo systemctl enable --now amp-central
sudo systemctl reload caddy
```

Caddy gets the certificate from Let's Encrypt by itself. For nginx see
`etc/nginx.conf.example` (the WebSocket upgrade has to be passed on). Without a proxy,
amp-central can do TLS itself (`tls_cert`/`tls_key` in the config).

## Adding a hub

On the central server:

```sh
sudo -u amp-central python3 -m amp_central hubadd 506317 --name "Main hub"
```

It prints a token (only a hash of it is kept). On the hub, in `/etc/amp-hub.env`:

```
AMP_CENTRAL_URL=wss://central.example.com/hub
AMP_CENTRAL_TOKEN=<the token>
```

and restart the hub. It shows up on the page within a few seconds, and dials again
whenever the connection drops (a restart of either side, a network outage).
`AMP_CENTRAL_WRITE=OFF` on a hub lets the server look but not change anything there.
`hubtoken 506317` makes a new token (the old one stops working), `hubdel` removes a hub.

## Users

```sh
python3 -m amp_central useradd NAME --role viewer|operator|admin
python3 -m amp_central passwd NAME          # also ends the user's sessions
python3 -m amp_central role NAME ROLE
python3 -m amp_central userdel NAME
python3 -m amp_central users
```

(`-c /etc/amp-central.toml` is the default config file.) Passwords are kept as scrypt
hashes. Sessions last a week. Ten failed logins from one address in ten minutes stop
further tries for a while.

## How it works

The hub keeps a WebSocket to `/hub`, authenticated with `Authorization: Bearer <token>`
and `X-Amp-Node`. It sends its status (the same information as `amp-hub-rx calls`)
whenever it changes, at most every 100 ms, and runs the commands the server sends it,
which are ordinary `amp-hub-rx` commands; the server checks each one against the user's
role first. The page gets everything live over `/ws`. A recording is downloaded a part
at a time: the server asks the hub for each 256 KB part (`{"type": "fetch"}`), the hub
answers with a binary message (a JSON header line and the bytes), and the server passes
it on to the browser as it comes.

## Tests

`python3 -m unittest discover tests` (no network). The end-to-end test (`central` in
asl-parrot's `amp-core/scripts/e2e`) runs the server with a test CA and two hubs that
dial in over `wss://`, and drives the API with a user of each role.

## License

GPL v3 or later, like the rest of the Ampersand project.
