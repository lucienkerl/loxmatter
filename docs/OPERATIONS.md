# Operations

[Back to the README](../README.md)

## Running the bridge

```bash
uv run loxmatter run --miniserver 192.168.1.10
```

The Miniserver's address is set in the web interface, under Settings →
Miniserver connection, and can be changed there at any time without a
restart. `--miniserver` (and `--port`) only seed an installation that has
none yet — an existing installation with a stored address ignores them, so
the example above matters mainly for a first start.

Connects permanently to matter-server and to the Miniserver and starts an
HTTP service (default port 8080, `--listen`) that serves two things at the
same time:

- `/cmd` and `/resync` for the Miniserver (virtual outputs).
- `/` and `/api/*` for a browser interface: commission devices, view them,
  filter and search them by room, name them, switch them, export templates,
  diagnostics.

**The "System" view** shows three streams continuously, instead of only at
the push of a button: log lines, the UDP capture and the command log. The
log lines are the same ones
`docker logs` shows — only without shell access to the host, from level INFO
upwards. A click on "Pause" pauses the display without stopping the running
capture; "Hide heartbeat and full-resend" filters only the display, not what
arrives. Details:
[live feed design](superpowers/specs/2026-09-03-diagnostics-live-feed-design.md).

## What a template contains

A device often delivers far more signals than anyone wants to have in
Loxone — a socket, for instance, more than a hundred of them, mostly Thread
radio counters, serial numbers and other administrative values. The export
therefore takes only the **functional** signals by default — the ones that
belong to the recognized device type (for a socket: on/off, voltage,
current, power, consumption). Everything else remains technically
exportable, but is not checked. In the WebUI's signal list these remaining
signals sit in the collapsed "Expert" section (with a count in its heading) —
each of them carries its own export checkbox and can be enabled there
individually, a Thread counter for troubleshooting, say. Rationale and
selection rule:
[signal selection design](superpowers/specs/2026-09-03-signal-selection-design.md).

## Project file sync

This runs via `POST /api/export/project-sync`, in the WebUI at the top under
"Export" — by now the recommended route, ahead of the template files below
it that have to be imported one by one. Instead of importing templates one
at a time, an existing Loxone project file can be uploaded — the tool
reconciles it against the stored devices and returns a patched version for
download. It updates virtual inputs/outputs that already exist, adds new
signals within devices that already exist, and creates completely new device
containers for devices the project does not have yet. If the project has
never had a virtual input or output of this kind (no
`VirtualInCaption`/`VirtualOutCaption` section), the sync creates that
section along with it — no manual preparation in Loxone Config.

Names you give inputs, outputs and device containers in Loxone Config stay.
The sync finds its objects by the key in `Check`/`CmdOn`, not by name, and
writes a title only when it creates an object. A device renamed in
loxmatter afterwards therefore keeps its old names in Loxone until you
rename them there too.

New containers used to be experimental and behind a checkbox in the WebUI.
Since 2026-09-11 they are part of every patched file: the ID scheme for new
objects is still derived from real project files rather than an official
Loxone document, but files patched this way have opened and worked in Loxone
Config in real use. Details:
[project file sync design](superpowers/specs/2026-09-03-project-file-sync-design.md).

## Updating when devices are already commissioned

**Take care when updating to this version if devices are already
commissioned.** The one-time migration of the database to this schema resets
the export checkbox of **every** already stored signal to the new default
value – even where it was flipped by hand beforehand. Anyone who, before
this update, deliberately enabled Thread counters or switched a signal off
loses that selection on the first start afterwards, without warning, and has
to set it again in the signal list. A template already imported into Loxone
is unaffected by this – the runtime path sends regardless of the checkbox
anyway; what is affected is only a **newly** generated template after the
update.

## When an update goes wrong

An update installed through the web UI (`loxmatter-updater`, see the
README's [Updating](../README.md#updating) section) rolls itself back once
if the new version does not report healthy within
`LOXMATTER_HEALTH_TIMEOUT` seconds (120 by default, see
[`deploy/testhost/docker-compose.yml`](../deploy/testhost/docker-compose.yml)).
Details and rationale:
[webui-updates design, section 8](superpowers/specs/2026-09-08-webui-updates-design.md#8-the-updater-flow).

**`LETZTER-FEHLSCHLAG.txt`** ("last failure" — the German name is a fixed
identifier, not a translation gap) is written whenever an update ends in
failure — **including when the rollback itself succeeded** and the old
version is running again; it is written just as much on that outcome as on
one where even the rollback did not come up healthy. It lives at
`/data/update/LETZTER-FEHLSCHLAG.txt` **inside** the container — the same
named volume (`loxmatter-store`) that `loxmatter` mounts at `/data` and
`loxmatter-updater` mounts at `/data` too, so either container can read it:

```bash
docker exec loxmatter cat /data/update/LETZTER-FEHLSCHLAG.txt
```

It names the version that was attempted, the version now running, whether
the rollback made it healthy, the backup path, and — copy-pasteable, for
running from the host shell, not from inside a container — the commands to
inspect the log, retry the update, or restore the backup by hand. It is
removed at the start of the next update attempt, successful or not, so an
old copy never lingers to be mistaken for a fresh failure.

**Backups** are plain `tar` archives of the signal database, taken right
before every attempt, at `/data/backups/store-<UTC timestamp>.tgz` — also
inside the shared volume, not a host path, so reach them the same way:

```bash
docker exec loxmatter-updater ls -la /data/backups/
```

The ten most recent are kept; older ones are pruned automatically after
each successful update.

**Old images** go after each successful update as well. Every version of
the bridge image but the one now running is removed, and so are untagged
(dangling) images no container uses. A stable update downloads about
1 GB, and without this the previous versions stayed on the SD card until
someone cleaned up by hand. Nothing is removed after a failed update: the
rollback needs the previous image. An older release can always be
downloaded again.

**The database is deliberately not rolled back together with the image.**
An older loxmatter binary starts up fine on a newer database schema — it
simply does not read or write whatever the newer version added — so
restoring the pre-update backup on a rollback would trade a smaller problem
(some new columns sit unused) for a bigger one (every signal value, room
assignment and export checkbox change made since that backup was taken is
gone). Concretely: if the release that failed to come up healthy also
raised the schema, a rollback leaves that raised schema in place under the
old binary that is now running again. Nothing breaks — the old binary
ignores what it does not know about — but nothing added by that schema
change is populated either, until a later update actually completes.
Restoring the database backup instead is a call only a human should make,
with the tradeoff above in view; the exact command for it is in
`LETZTER-FEHLSCHLAG.txt` itself, generated fresh for that specific failure.

**Falling back to the console** works regardless of what state the updater
left things in — it is the same path an installation without
`loxmatter-updater` uses for every update:

```bash
cd ~/loxmatter && git pull && ./scripts/update.sh
```

This is also the answer if the web UI itself is unreachable: the console
path only needs a host shell, not a running bridge.

## Keeping the updater sidecar itself current

`loxmatter-updater` installs updates for the bridge; it does not install
updates for itself. An earlier design had it try — pull its own pinned
image after a successful update and `docker compose up -d` to recreate its
own container — and that was removed after being measured to fail on the
maintainer's own Raspberry Pi: a container cannot correctly replace
itself with `docker compose up` run from inside it, because the process
that must carry out the remaining steps of that command is one of the
things the command stops. The reproduction left `loxmatter-updater`
Exited (0) and a second, stray container (`<hash>_loxmatter-updater`)
Created but never started — no running updater, and a half-created
container next to it, recoverable only from the console. `restart:
unless-stopped` did not help: the container had been explicitly stopped,
not crashed.

So the sidecar's own image only ever changes when told to, the same as
any other service in the compose file. It writes its own version into
`state.json` (`updater_version`); **System → Version** in the web UI
compares that against the running bridge's own version and, only when
the two disagree, shows which command brings the updater back in step:

```bash
cd ~/loxmatter/deploy/testhost && docker compose pull loxmatter-updater && docker compose up -d --no-deps loxmatter-updater
```

A sidecar built before this field existed reports no version at all —
the card says nothing in that case rather than guess, since an unknown
version is not the same fact as a stale one.

`./scripts/update.sh` (the console path above) does **not** do this by
itself: it runs `docker compose up -d --no-deps loxmatter-updater` with
no preceding `pull` and no `--force-recreate`, deliberately, only to
bring the sidecar into existence on an installation that predates it —
an already-running sidecar on an older image is left exactly as it was,
since Compose's default pull policy never asks the registry for an image
it already has locally. The two-command block above is the only thing
that actually refreshes an already-present sidecar's image.

## The two channels install differently

**Stable** downloads a published image, the way this bridge has always
updated. **Development** does not: it builds the image on the device from
the commit it just checked out.

That is worth knowing before you watch one happen, because two things
look wrong otherwise and are not:

- **Nothing is downloaded.** The card says "Building the image" and the
  network stays quiet. On a Raspberry Pi 4 the build takes about twenty
  seconds when only the source changed and about thirty when the
  dependencies did — faster than the download it replaces, and without
  the wait for the release pipeline to produce an image at all. That
  wait was the whole cost of following this channel.
- **The image has a name no registry serves.** A locally built image is
  tagged `local-<commit>`, and `LOXMATTER_IMAGE_TAG` in `.env` names it.
  Nothing on GHCR is called that, on purpose: a later `docker compose
  pull` cannot silently replace a local build, and `docker images` is
  never ambiguous about where a layer came from.

The two newest locally built images are kept, the running one and its
predecessor, and older ones removed. Unlike a published version, a local
build cannot be downloaded again. Without this an SD card would fill one
update at a time.

Going back to **Stable** downloads a published version again and is a
normal update — the release you land on may be *older* than the
development build you were running, and the card says so before you
press anything.

## Access control

The service binds to `0.0.0.0` by default (`--host`) so that the Miniserver
reaches it — the same reachability applies to the rest of the network.
**The `/api` routes therefore require a login.** On the first visit to
`http://<Host>:8080/` the interface shows an initial setup: pick a password,
done. After that you log in with this password, and the interface holds the
login in a session cookie (`loxmatter_session`, valid for 30 days, extended
on a sliding basis). **Until the password has been set, no `/api` route
delivers anything at all** — every request ends in 401, and the interface
shows nothing but the setup screen. That is a deliberate break with the
earlier behavior (a service without a token used to keep running openly,
with only a log warning): the open state no longer exists. The initial setup
demands no further proof — first come, first to set the password. That is a
deliberate trade-off (trust on first use), so that the service can be set up
without shell access to the host; the price is a window between the start of
the service and the first login in which anyone on the network can take over
the bridge — it should therefore last minutes, not days. A forgotten
password is reset in the reference deployment (see
[`deploy/testhost/`](../deploy/testhost/)) with `docker exec -it loxmatter
loxmatter set-password`, which runs **inside the running container** and
works from any directory; for an installation from source, correspondingly
`uv run loxmatter set-password` on the host. Both log out all open sessions
in the process. The login screen shows both commands under "Forgot
password?". A password you still know is changed in the WebUI instead,
under Settings → Password; that change leaves every open session signed
in. **Important for a
containerized installation:** the database there typically lives in a named
Docker volume and is reachable via `LOXMATTER_STORE` only *inside* the
container — `set-password` on the host would hit a different, empty database
there and would falsely report success without unlocking the actual bridge;
since that finding, the command therefore aborts with a clear error instead
of creating a new database. Details and rationale:
[supplementary spec](superpowers/specs/2026-09-03-webui-login-design.md).

`/cmd` and `/resync` remain *always* untouched by this — the Miniserver
cannot send a header or a cookie, and that is a deliberate limit: whoever
reaches the port can still switch a device, but can no longer commission
one, remove one, or download the fabric backup. "Whoever reaches the port"
is to be understood more broadly than it sounds: `/cmd/{key}/{value}` is a
GET without an origin check, and any web page that someone on this network
opens in their browser can trigger it too
(`<img src="http://…/cmd/…">`) — a foot in the LAN is not needed for that.

**`LOXMATTER_API_TOKEN` still exists — but only for scripts and `curl`, no
longer for the browser.** Set via `--api-token` or the environment variable,
`build_api_guard` still accepts it as `Authorization: Bearer <token>` and,
for the WebSocket handshake of `/api/live`, as a subprotocol
(`Sec-WebSocket-Protocol: bearer, <token>`) — from which follows the same
requirement for the token as before: **no spaces, no comma, no non-ASCII**;
`openssl rand -hex 32` yields only `[0-9a-f]` and is the recommended way to
get one. A token that consists only of whitespace (an accidental line break
in a `.env`) counts as "not set". The browser interface itself no longer
sets an `Authorization` header and no longer puts a secret in
`localStorage` — the session cookie takes over that role. Existing
automation against `LOXMATTER_API_TOKEN` does not break with this update,
not even before the password has been set: the token path in the guard
exists independently of the password status.

**No TLS.** The service still speaks HTTP without encryption; both the token
and the password travel across the network in the clear on every
transmission. Use a password that is used nowhere else — and a **randomly
generated** one at that, not one you made up. Since the 403 branch was
dropped, the fabric backup lies behind the login too, and eight characters
carry its protection only as long as they cannot be guessed (see
[section 11 of the design](superpowers/specs/2026-09-03-webui-login-design.md)).

The fabric backup (`GET /api/diagnostics/fabric-backup`) is no longer an
exception today — it used to be one: without a configured token, this one
route answered with 403, while all the other `/api` routes stayed open
without a token. That special case is gone, because the rule it was an
exception to has itself gone away: **all** `/api` routes — the fabric backup
included — now equally require a valid session or a valid token, otherwise
401.

A working example is in
[`deploy/testhost/docker-compose.yml`](../deploy/testhost/docker-compose.yml);
`deploy/testhost/README.md` lists `LOXMATTER_API_TOKEN` among the variables
that can optionally be set during setup.

## Language

The interface is in English by default, but can be switched to German at any
time — the same, shared setting applies to the CLI, the WebUI and the texts
in newly generated export templates alike:

- **In the web interface:** the "Settings" tab → two buttons, English/German;
  the page then reloads itself automatically.
- **Via the CLI:** `uv run loxmatter set-language de` (or `en`) — like
  `set-password` it requires an already existing database and otherwise
  aborts with a clear error; the same restriction applies accordingly for a
  containerized installation, see [Access control](#access-control) above.
- **For a single invocation, without changing the stored setting:** the
  environment variable `LOXMATTER_LANG` (e.g. `LOXMATTER_LANG=de uv run
  loxmatter run --miniserver 192.168.1.10` — the flag is only shown for a
  complete command line and, as above, only seeds an installation that has
  no address yet) — takes precedence over the stored setting, for this one
  process only.

**Careful:** a language change affects only **newly** generated export
templates — the same property as the update note on signal selection above.
A template already imported into Loxone Config stays unchanged, in the
language it was originally exported in.
