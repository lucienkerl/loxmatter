/*
 * loxmatter - connects Matter devices to a Loxone Miniserver.
 * Copyright (C) 2026 Lucien Kerl
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

// State and behavior of the loxmatter UI.
//
// Identifiers are English, like the rest of this project's code - only
// text that actually reaches a person on screen or in an error case is
// German (see the task statement: "German in the UI, in prose and error
// messages, English in identifiers - in JavaScript too").
//
// No classes, no module system, no bundler: a single `app()` function
// that Alpine.js calls via `x-data="app()"` in `index.html`, whose
// returned object carries the entire state. That fits the rest of this
// file - a flat, easily readable structure instead of a class hierarchy
// for a single page.

// Time span between two reconnection attempts of the live WebSocket,
// doubled after a drop up to this maximum (Spec 8.3: a lost connection
// must recover on its own, without flooding the line with attempts every
// second).
const RECONNECT_DELAY_INITIAL_MS = 1000;

// How often a tile whose removal goes on in the background (`DELETE`
// answered 202) asks the bridge whether its device is gone yet.
const DEVICE_REMOVAL_POLL_MS = 2000;
const RECONNECT_DELAY_MAX_MS = 15000;

// After how many unsuccessful attempts of the VERY FIRST connection
// (before the first ever successful one) the header switches from the
// neutral "Connecting…" wording to a clearer text (Review-Fix Minor #4,
// 2026-09-02). Without this, the header would stay on "Connecting…"
// indefinitely for a bridge that is unreachable from the start, while it
// keeps quietly retrying in the background - no data risk (there are no
// live values yet that could falsely look current), but a weaker
// diagnostic signal than the case of the LOST connection, which already
// gets a red banner and "Connection lost".
const INITIAL_CONNECT_FAILURES_BEFORE_GIVING_UP_ON_SILENCE = 3;

// The bridge's heartbeat key (see loxone/runtime.py, HEARTBEAT_KEY). It
// does not belong to any device and arrives even when nothing on any
// device changes - which makes it the only reliable sign of life this UI
// has.
const HEARTBEAT_KEY = "bridge_alive";

// How long a freshly arrived value stays highlighted. A bit more than two
// seconds: `nowTick` runs on a one-second cadence, so the threshold is
// accurate to within one second anyway, and anything shorter than two
// ticks would risk missing the highlight if you happen to be looking
// elsewhere.
const VALUE_FRESH_MS = 2500;

// The value history behind each value cell (design 2026-11-11): every real
// change a signal goes through while this tab is open, so a motion sensor's
// triggers can be counted without writing a statistic in Loxone. Kept in the
// tab's memory only - a reload starts it over, and nothing reaches the server.
// The cap bounds a long session the same way `DIAGNOSTICS_LINE_LIMIT` does: a
// power meter reporting every few seconds would otherwise grow without end.
// The oldest entries go first.
const VALUE_HISTORY_LIMIT = 200;

// The span the strip at the top of the history window covers, ending now.
// An hour is long enough to see a motion sensor's rhythm and short enough
// that a two-second trigger still shows as a visible mark on a 250px bar.
const VALUE_HISTORY_WINDOW_MS = 60 * 60 * 1000;

// How long the pointer must rest on a value before its history opens, and
// how long the window stays after the pointer leaves. The first keeps a
// pointer crossing a tile from flashing windows open; the second lets the
// pointer travel from the value into the window to scroll its list.
const VALUE_HISTORY_OPEN_DELAY_MS = 250;
const VALUE_HISTORY_CLOSE_DELAY_MS = 200;

// How long `applyUpdate()` keeps polling after a successful POST before it
// gives up on ever seeing the sidecar collect the request - see
// `updateAwaitingPickup()`/`updateNeverCollected()` and the comment on
// `applyUpdate()` itself for the full reasoning. Derived from the sidecar's
// own loop (deploy/updater/entrypoint.sh): a fresh request.json can be
// written just after a pass has already checked for one and found nothing
// (that pass then runs to completion - near-instant when idle, since
// update-once.sh's very first move on no request is `exit 0`) - so the
// worst case is roughly one full loop period (worker time, negligible when
// idle, plus the 2s `sleep`) before the NEXT pass reads it and writes
// `phase: queued`. Call that ~4s to allow for a slow pass. Five times that
// - 20s - is generous enough to absorb scheduling jitter on constrained Pi
// hardware while still being a bounded wait, not the "poll forever" this
// fix explicitly must not become (a two-second poll is real load for a
// value that changes maybe ten times a year, see `updateTimer`'s own
// comment).
const UPDATE_APPLY_GRACE_MS = 20000;

// The same reasoning as `UPDATE_APPLY_GRACE_MS` above, for the radios job's
// own sidecar loop (deploy/updater/entrypoint.sh runs both `update-once.sh`
// and `radios-once.sh` from the same 2s-cadence loop) - see
// `radiosAwaitingPickup()`/`radiosNeverCollected()`.
const RADIOS_APPLY_GRACE_MS = 20000;

// How long the sidecar may look silent DURING a running radios job before
// the card calls that job abandoned. A stall is now reported only if it
// PERSISTS across this window, not on the first stale poll.
//
// The root cause it guards against was in the sidecar itself and is fixed
// there (`refresh_heartbeat()` in deploy/updater/radios-once.sh): while a
// radios job applied, nothing refreshed `updater_seen_at` - entrypoint.sh
// runs `update-once.sh` and `radios-once.sh` sequentially in one loop - so
// 30 seconds (`_MAX_SILENT_SECONDS`, src/loxmatter/update.py) into the
// flagship one-to-two-minute stick switch, a healthy job reported itself
// abandoned, stopped polling and lost the step list.
//
// This constant is the second, independent protection: the same reasoning
// as `UPDATE_APPLY_GRACE_MS` above, applied to the OTHER stall case. A
// heartbeat can legitimately arrive late - a loaded Pi, a pass that took
// longer than usual - and a single late poll is not evidence that anything
// died, only that nothing was heard in that instant. Twenty seconds on top
// of the sidecar's own 30-second window means roughly fifty seconds of
// genuine silence before the user is told anything is wrong, which is
// still far inside the "something is actually broken" range and no longer
// inside the "this is just taking a while" one.
const RADIOS_STALL_GRACE_MS = 20000;

// --- The Zigbee row on the radios card (design 2026-09-12, section 3.2) ---
//
// How often the row asks `GET /api/zigbee/radio` again. Two cadences,
// because the connection states fall into two kinds (see
// `zigbeeRadioPollInterval()`):
//
// - While an attempt is RUNNING (`applying`, `loading_quirks`,
//   `opening_radio`) the states change within seconds - a 9-15 s quirks
//   warm-up on a Pi, then `startup()` - and the user is watching for
//   exactly that change. Once a second is what keeps the text from lagging
//   a whole state behind. Unlike the radios job, nothing here is a file a
//   sidecar picks up every two seconds: the answer is the bridge's own
//   memory, so a fast poll has nothing slower to wait for.
// - While the attempt has FAILED the supervisor is still retrying
//   underneath, on its own 1 s -> 60 s backoff, forever
//   (`sources/supervisor.py`). A card that stopped polling there would
//   freeze on the first failure and never show the stick coming back when
//   it is plugged in again; one that kept the fast cadence would ask once a
//   second about something that changes at most once a minute.
// - While the stick is CONNECTED nothing is expected to change - but it
//   can: a stick pulled out at rest, or a link zigpy reports lost, turns
//   `connected` into `failed` with nobody pressing anything, and a card
//   that did not ask again kept saying "Connected" until Rescan or a
//   reload. Fifteen seconds is inside the time a user who has just
//   unplugged something spends looking at the card for the result, and
//   far enough apart that a Settings tab left open for an afternoon costs
//   the Pi one `/dev` and `/sys` walk a quarter-minute rather than one a
//   second. (Loss is reported by the radio library the moment it happens,
//   so a faster poll would only shorten the wait for the screen, not for
//   the bridge.)
const ZIGBEE_WORKING_POLL_MS = 1000;
const ZIGBEE_FAILED_POLL_MS = 5000;
const ZIGBEE_CONNECTED_POLL_MS = 15000;

// What the Advanced disclosure starts from for a stick the fingerprint
// table does not know: `fingerprints.DEFAULT_UNKNOWN`
// (src/loxmatter/radios/fingerprints.py) - EZSP at 115200, "an editable
// starting point the user can correct, never a detection". A copy, because
// `GET /api/zigbee/radio` reports an unknown stick's fingerprint as `null`;
// `test_the_unknown_stick_defaults_are_the_servers_own` keeps it equal to
// the Python value.
const ZIGBEE_UNKNOWN_FINGERPRINT = { name: "", radio_type: "ezsp", baudrate: 115200, flow_control: "software" };

// The radio types the Advanced disclosure offers - `fingerprints.RadioType`,
// the literal `PUT /api/zigbee/radio` validates against. A value outside it
// would be a 422 from the schema, so the page offers exactly these.
const ZIGBEE_RADIO_TYPES = ["ezsp", "znp", "deconz"];

// The connection states in which an attempt is still under way. `applying`
// is not a duplicate of the other two: it is the window of a radio swap in
// which there is no `ZigbeeSource` at all (`ZigbeeRuntime.progress()`), and
// without it the card read `idle` - "nothing is configured" - for that
// whole window and never started polling.
const ZIGBEE_WORKING_STATES = ["applying", "loading_quirks", "opening_radio"];

// --- The Zigbee tab of the commissioning card (design 2026-09-12, 3.1) ---
//
// How long Start and "Keep open longer" open the network for:
// `PERMIT_MAX_SECONDS` in src/loxmatter/zigbee/source.py, the protocol
// maximum zigpy asserts and the bound `ZigbeePermitIn` puts on the request.
// A copy, because this file cannot import it;
// `test_the_window_is_not_open_before_the_user_asks` compares what the
// button sends against the Python constant, so the two cannot drift.
const ZIGBEE_PERMIT_MAX_SECONDS = 254;

// How often the tab asks `GET /api/zigbee/pairing` again while it is on
// screen. Fast while something is expected to move within seconds - a join
// window is open, or a device is joining, being interviewed, being set up,
// or stuck and waiting for its button to be pressed. Slow otherwise, and
// not stopped: a device waiting to wake can finish on its own at any time,
// and a Stop pressed on a phone closes the window this page is counting
// down.
const ZIGBEE_PAIRING_FAST_POLL_MS = 2000;
const ZIGBEE_PAIRING_SLOW_POLL_MS = 10000;

// The seven row states of design 3.1, as `GET /api/zigbee/pairing` spells
// them in `state`. Four are stored on the source's row; `configuring` and
// `waiting_wake` are overlaid by the route, and `stuck` is an age.
const ZIGBEE_ROW_STATES = ["joined", "interviewing", "configuring", "ready", "failed", "stuck", "waiting_wake"];

// The rows nothing is expected to change on within seconds - see
// `ZIGBEE_PAIRING_FAST_POLL_MS`.
const ZIGBEE_SETTLED_ROW_STATES = ["ready", "waiting_wake", "failed"];

// The displayed states a name and a room may be saved on. All three are
// STORED as `ready` (`PairingRow.state`), which is what the route's 409
// actually checks: a sleeping sensor can show `waiting_wake` for days, and
// refusing its name for that long would be absurd.
const ZIGBEE_NAMEABLE_ROW_STATES = ["ready", "configuring", "waiting_wake"];

// The room `<select>`'s own value for "+ New room…", behind which a text
// field for the new name opens. Shared by the commissioning card and the
// Zigbee rows (`resolveRoomChoice()`); it cannot collide with a real room,
// whose names come from `roomSelectOptions()`.
const NEW_ROOM_CHOICE = "__new__";

// The tracker phases a running commissioning card names on its chip
// (`web.commissioning.phase_<phase>`). The tracker also reports `done` and
// `failed`, which the card's own state already says - those, like no phase
// yet, read "Commissioning …".
const COMMISSION_CHIP_PHASES = ["searching", "found", "connected", "joined"];

// The firmware states in which an install is still running - the same set
// as `ACTIVE_JOB_STATES` in `firmware/states.py`. The tile pill, the
// dialog's step list and its "Check again" lock all read this one list.
const FIRMWARE_ACTIVE_STATES = ["transferring", "applying", "stalled"];

// --- Live diagnostics (Spec 10.5) -------------------------------------------
//
// Upper bound on the lines kept per stream (logs, UDP capture, command
// log). Without it each of the three rings would keep growing without
// bound during a long session - unlike the server (whose three rings have
// a fixed size from the start, see DATAGRAM_LOG_SIZE, COMMAND_LOG_SIZE,
// LOG_BUFFER_SIZE), the browser tab would otherwise keep every line since
// the view was opened in memory. The same value as the server-side
// snapshot limit per stream would be too tight (SNAPSHOT_LIMIT = 50 only
// applies to the ONE-TIME burst on connect) - 500 instead matches the
// full ring size per stream and is thus enough for a longer session
// without letting the tab grow without bound.
const DIAGNOSTICS_LINE_LIMIT = 500;

// What marks a datagram as "noise" for `hideNoise` to hide: `message.forced`
// (`api/diagnostics_live.py`, filled from `DatagramLogEntry.forced`, see
// there) - NO LONGER the arrival rate in the browser (changed on
// 2026-09-03). The earlier heuristic here assumed "no device in this
// project regularly changes several signals within the same millisecond" -
// `Runtime.on_event` (`loxone/runtime.py`) itself disproves that: a pulse
// and its counter go out there back to back with no delay in between, a
// few microseconds apart, and were therefore ALWAYS flagged as a burst.
// The server, by contrast, already knows reliably why a datagram was
// sent - `force=True` stands for EXACTLY two callers, `Runtime.resend_all()`
// (full resend) and the heartbeat, never for a real value change. Taking
// over that information instead of guessing it in the browser from the
// time gap is the actual fix - an arrival rate cannot structurally tell
// two real, closely spaced changes apart from a burst.

// Order of the Python log levels as `logging` knows them - for the
// comparison against `logLevel` below ("show from level X up"). An entry
// with a level unknown here is NOT filtered out (see
// `visibleDiagnosticsLogs`): better to show an unexpected level than to
// silently swallow a line that might matter.
const LOG_LEVEL_ORDER = ["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"];

// Running number for toast messages. Module-wide instead of in the
// state, because it only needs to tell the messages apart and no one
// else cares about it.
let toastCounter = 0;

/** Whether two values a signal reported are the same value. Most are
 * numbers, booleans or strings; a list or a struct arrives as a fresh
 * object every time and is compared by its content. */
function sameHistoryValue(a, b) {
  if (a === b) {
    return true;
  }
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

/** How long a value held, in the shape the hold-time chip already uses:
 * "42 s", "3:08 min", and "1:05 h" once it passes an hour. */
function historyDuration(ms) {
  const whole = Math.max(0, Math.round(ms / 1000));
  if (whole < 60) {
    return `${whole} s`;
  }
  const minutes = Math.floor(whole / 60);
  if (minutes < 60) {
    return `${minutes}:${String(whole % 60).padStart(2, "0")} min`;
  }
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")} h`;
}

/**
 * Error for a call without a valid session - its own class so the UI can
 * tell this case apart from any other failure without checking a message
 * text.
 */
class UnauthorizedError extends Error {
  constructor() {
    super(t("web.auth.session_expired"));
    this.name = "UnauthorizedError";
  }
}

/**
 * Reads the error text from a FastAPI error response (`{"detail": "..."}"`)
 * - or returns a generic text if the response was not JSON (e.g. a network
 * error with no response from the server at all).
 */
async function readErrorDetail(response) {
  return (await readError(response)).message;
}

/** `readErrorDetail`, plus the machine-readable `offer` an error body may
 * carry next to its `detail` - `"forget_only"` on the 503 of removing a
 * device whose technology has no configured source. */
async function readError(response) {
  try {
    const body = await response.json();
    if (body && typeof body.detail === "string") {
      return { message: body.detail, offer: typeof body.offer === "string" ? body.offer : null };
    }
  } catch {
    // Response was not JSON - the generic text below is then enough.
  }
  return { message: t("web.errors.http_status", { status: response.status }), offer: null };
}

/**
 * Calls a JSON endpoint and, on an error response, throws an `Error` whose
 * message is the backend's `detail` text - the same message a server log
 * would also see, not just "HTTP 400". A diagnostics UI that swallows or
 * waters down a failure would be exactly the opposite of its purpose
 * (Spec 8.1).
 */
async function requestJson(method, path, body) {
  let response;
  try {
    response = await fetch(path, {
      method,
      // The session cookie instead of a token in the header: `same-origin`
      // sends it only to the exact origin this page was loaded from, and
      // to no other. An `Authorization` header is no longer set here - the
      // token-based path still exists, but for scripts, not for this
      // browser (see api/auth.py).
      credentials: "same-origin",
      headers: body !== undefined ? { "Content-Type": "application/json" } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    // `fetch()` itself only throws on a network-level error - connection
    // refused, bridge process down, network unreachable - never on an
    // error response from the server (that is caught by `readErrorDetail`
    // above, further down in this function). Without this `catch`, the raw
    // browser text for it ("Failed to fetch" or similar) would pass
    // through unchanged all the way into the UI - English and browser
    // jargon, in a tool whose very purpose is to show a failure honestly
    // AND understandably (Spec 8.1). Review-Fix Important #2, 2026-09-02.
    throw new Error(t("web.errors.bridge_unreachable"));
  }
  if (response.status === 401 && !path.startsWith("/auth/")) {
    // Not the raw server text: a 401 mid-operation means the session has
    // expired, and the dedicated error class routes the UI back to the
    // login screen (see `noteAuthError` below). This does NOT apply to
    // `/auth/` paths themselves: there, a 401 simply means "wrong
    // password", and that exact server text should reach the login
    // screen, not the message pre-formulated here about an expired
    // session, which did not exist yet on the very first attempt.
    throw new UnauthorizedError();
  }
  if (!response.ok) {
    const { message, offer } = await readError(response);
    const error = new Error(message);
    // `status` is attached here, not just the text: `submitPassword`
    // below needs to be able to tell a 409 on `/auth/setup` apart from
    // any other failure, and the message text for that is not a reliable
    // anchor (it could change independently of the status code).
    error.status = response.status;
    error.offer = offer;
    throw error;
  }
  if (response.status === 204) {
    return null;
  }
  return response.json();
}

/**
 * Copies `text` to the clipboard and says whether that worked.
 *
 * `navigator.clipboard` exists only in a secure context - HTTPS or
 * `localhost` - and this service speaks plain HTTP on the LAN, so on
 * `http://<pi>:8080/` the property is `undefined`. The fallback is the old
 * way: a temporary, invisible `<textarea>`, selected, and
 * `document.execCommand("copy")`. Deprecated, but it is the only path a
 * page on plain HTTP has. If both fail, the caller says so, and the
 * command stays selectable with one click (`user-select: all`).
 */
async function copyToClipboard(text) {
  if (window.isSecureContext && navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Permission denied or similar - fall through to the old path.
    }
  }
  // Selecting the textarea takes the focus away from the copy button;
  // it goes back afterwards, or a keyboard user lands on `<body>`.
  const previousFocus = document.activeElement;
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  // `select()` alone selects nothing in a readonly textarea on iOS Safari -
  // exactly the phone on plain HTTP this fallback exists for.
  area.setSelectionRange(0, text.length);
  let copied = false;
  try {
    copied = document.execCommand("copy");
  } catch {
    copied = false;
  }
  area.remove();
  if (previousFocus instanceof HTMLElement) {
    previousFocus.focus({ preventScroll: true });
  }
  return copied;
}

/**
 * Downloads a file from `/api`. Via `fetch` and not via an `<a href>`,
 * because a 401 would otherwise land as raw error text in the browser
 * window instead of in the UI - and because the blob download can set
 * the file name this way.
 */
async function requestDownload(path, filename) {
  let response;
  try {
    response = await fetch(path, { credentials: "same-origin" });
  } catch {
    throw new Error(t("web.errors.bridge_unreachable"));
  }
  if (response.status === 401) {
    throw new UnauthorizedError();
  }
  if (!response.ok) {
    throw new Error(await readErrorDetail(response));
  }
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  link.click();
  // Without this release, the browser keeps the complete blob in memory
  // until the page is left - for a Fabric backup or an export ZIP that is
  // not pocket change. But NOT immediately: some browsers only start the
  // download of an object URL after the current call stack, and an
  // already-released URL then makes the download silently fail. The
  // `setTimeout` releases it one round later - unnecessary for Chrome, not
  // for Firefox (Review-Fix Minor #3, 2026-09-03).
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
}

// Module-global, deliberately NOT on the app() object, because `t()` must
// be callable globally - every
// function in this file can reach it, including requestJson/
// requestDownload/requestUpload, which have no access to the Alpine
// component's `this`. Not reactive, because it does not need to be: a
// language change reloads the whole page.
let translationStrings = {};

/** Translation helper - returns the text for `key` in the current
 * language, with {placeholder} replaced from values. If the key is
 * missing (e.g. a page not yet reloaded after a deployment with new
 * keys), t() returns the key itself instead of crashing - visibly wrong
 * instead of a broken page, the same stance as everywhere else in this
 * project ("a click that does nothing must arrive as a clear refusal"). */
function t(key, values = {}) {
  const template = translationStrings[key];
  if (template === undefined) {
    return key;
  }
  return template.replace(/\{(\w+)\}/g, (match, name) =>
    Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : match
  );
}

/**
 * Room keys in the order every room list in this UI uses: named rooms
 * alphabetically, "" ("No room") last. One rule for the room chips and the
 * group dialog's member picker - two lists a user sees on the same screen,
 * which would otherwise be free to disagree about where a room sits.
 */
function sortRoomKeys(keys) {
  const named = keys.filter((key) => key !== "").sort((a, b) => a.localeCompare(b));
  return keys.includes("") ? [...named, ""] : named;
}

/**
 * Uploads a file via multipart/form-data and expects JSON back - a
 * dedicated function instead of `requestJson`, because a file upload is
 * not a `JSON.stringify` body and `Content-Type` must be left to the
 * browser (it sets the multipart boundary itself, including the
 * separator sequence that `JSON.stringify` does not know at all).
 */
async function requestUpload(path, formData) {
  let response;
  try {
    response = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      body: formData,
    });
  } catch {
    throw new Error(t("web.errors.bridge_unreachable"));
  }
  if (response.status === 401) {
    throw new UnauthorizedError();
  }
  if (!response.ok) {
    const error = new Error(await readErrorDetail(response));
    error.status = response.status;
    throw error;
  }
  return response.json();
}

/**
 * Decodes a base64 string into a blob - for downloading the patched
 * project file from the JSON response of `/api/export/project-sync` (the
 * file arrives embedded in the plan response, not via a dedicated
 * download call, see `downloadPatchedProject` below).
 */
function blobFromBase64(base64, mimeType) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

// ---------------------------------------------------------------------------
// Navigation via the address bar
// ---------------------------------------------------------------------------
//
// Every view has its own fragment: `#/devices`, `#/export`, `#/system`,
// `#/settings`. The tab bar in `index.html` therefore consists of real
// `<a href="#/...">` links instead of buttons - the selected tab thus
// survives a page reload (the reason for this change: reloading on
// "Settings" used to land back on the device dashboard), can be
// bookmarked and shared, and the back button leads to the previous tab
// instead of out of the application.
//
// A fragment and not a path (`/settings`): the server serves exactly one
// file under `/` (see loxone/server.py); a path would need a catch-all
// route there that falls back to `index.html` for every unknown path.
// The fragment never reaches the server anyway.

// --- Pairing code (design of 2026-09-07) ----------------------------------
//
// On the device the numeric code appears grouped: `1234-567-8901`. That is
// exactly how everyone types it - so the field accepts it the same way and
// writes the hyphens itself while typing.

// The rule exists TWICE: here and as `_strip_separators` in
// `api/models.py`. That is deliberate - the UI formats, the backend
// normalizes for EVERY caller of the route. Whoever changes one of the two
// versions changes the other.

// Anything except digits, whitespace, and a hyphen makes the value a
// QR payload. The check thus kicks in at the first typed `M` of `MT:`,
// not only at the colon: a rule that waits for `MT:` would treat the
// two characters before it as digit input and discard them.
const PAIRING_QR_PAYLOAD = /[^0-9\s-]/;

// The documented spelling only exists for the eleven digits. There is
// none for the 21-digit code - a made-up grouping would look different
// from what is printed, so the field would format the code AWAY from the
// original instead of toward it. From the twelfth digit on it therefore
// stays ungrouped.
const PAIRING_GROUPS = [4, 7, 11];

function isPairingQrCode(raw) {
  return PAIRING_QR_PAYLOAD.test(raw);
}

function formatPairingCode(raw) {
  if (isPairingQrCode(raw)) {
    return raw;
  }
  const digits = raw.replace(/\D/g, "");
  const parts = [];
  let start = 0;
  for (let i = 0; i < PAIRING_GROUPS.length; i++) {
    const end = PAIRING_GROUPS[i];
    if (digits.length <= start) {
      break;
    }
    // For the last group: include all remaining digits,
    // from the twelfth digit on there is no further grouping.
    const sliceEnd = i === PAIRING_GROUPS.length - 1 ? digits.length : end;
    parts.push(digits.slice(start, sliceEnd));
    start = end;
  }
  return parts.join("-");
}

function normalizePairingCode(raw) {
  const text = raw.trim();
  // Must match `_COMMISSION_CODE_SEPARATORS` in api/models.py: there
  // `re.compile(r"[\s-]")` is used to remove whitespace and hyphens.
  // This here is the counterpart - not /\D/, but exactly
  // these characters. Until one of the QR checks is changed
  // independently, both versions produce the same normalization for every
  // reachable input, but that equality was previously only inferred via a
  // silent invariant.
  return isPairingQrCode(text) ? text : text.replace(/[\s-]/g, "");
}

// Pairing-code decoding (design 2026-09-22, section 4). Only the
// discriminator is read; the passcode is never decoded. The page no longer
// calls it - the bridge decodes codes itself since the commissioning queue
// (`matter/setup_payload.py`) - but it stays as the reference the Python
// decoder is checked against (`tests/matter/test_setup_payload_decoding.py`
// and the decoding tests in `tests/api/test_web.py`).
const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6], [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8], [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2], [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4], [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2], [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0], [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5], [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];
const BASE38_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-.";

function verhoeffValid(digits) {
  let check = 0;
  const reversed = digits.split("").reverse();
  for (let i = 0; i < reversed.length; i++) {
    check = VERHOEFF_D[check][VERHOEFF_P[i % 8][Number(reversed[i])]];
  }
  return check === 0;
}

function base38Bytes(text) {
  const bytes = [];
  for (let i = 0; i < text.length; i += 5) {
    const chunk = text.slice(i, i + 5);
    const count = { 5: 3, 4: 2, 2: 1 }[chunk.length];
    if (count === undefined) return null;
    let value = 0;
    for (let j = chunk.length - 1; j >= 0; j--) {
      const digit = BASE38_ALPHABET.indexOf(chunk[j]);
      if (digit < 0) return null;
      value = value * 38 + digit;
    }
    for (let k = 0; k < count; k++) {
      bytes.push(value & 0xff);
      value = Math.floor(value / 256);
    }
  }
  return bytes;
}

function bitsAt(bytes, start, length) {
  let value = 0;
  for (let i = 0; i < length; i++) {
    const bit = start + i;
    if ((bytes[bit >> 3] >> (bit & 7)) & 1) value |= 1 << i;
  }
  return value;
}

function decodePairingCode(raw) {
  const text = String(raw ?? "").trim();
  if (/^MT:/i.test(text)) {
    // version 3, vendor 16, product 16, flow 2, capabilities 8,
    // discriminator 12 bits from bit 45 on.
    const bytes = base38Bytes(text.slice(3).toUpperCase());
    if (!bytes || bytes.length < 11) return { kind: "unknown" };
    return { kind: "long", discriminator: bitsAt(bytes, 45, 12) };
  }
  const digits = text.replace(/[\s-]/g, "");
  if (!/^\d+$/.test(digits) || (digits.length !== 11 && digits.length !== 21)) {
    return { kind: "unknown" };
  }
  if (!verhoeffValid(digits)) return { kind: "typo" };
  const chunk1 = Number(digits[0]);
  const chunk2 = Number(digits.slice(1, 6));
  if (((chunk1 >> 2) & 1) !== (digits.length === 21 ? 1 : 0)) return { kind: "unknown" };
  return { kind: "short", discriminator: ((chunk1 & 0x3) << 2) | (chunk2 >> 14) };
}

// What the chip in the field says. Returns a key instead of text, so
// this function stays testable without a loaded string table -
// translation happens only when displayed.
//
// The chip DESCRIBES, it does not forbid: even with `bad` the commission
// button stays operable and the value goes to the route unchanged.
// The same stance as the validator in the backend - the bridge says what
// it sees, and lets the Matter stack decide.
function describePairingCode(raw) {
  const text = raw.trim();
  if (!text) {
    return { key: "", values: {}, tone: "idle" };
  }
  if (isPairingQrCode(text)) {
    return /^MT:/i.test(text)
      ? { key: "web.devices.code_detect_qr", values: {}, tone: "ok" }
      : { key: "web.devices.code_detect_invalid", values: {}, tone: "bad" };
  }
  const count = text.replace(/\D/g, "").length;
  if (count === 11) {
    return { key: "web.devices.code_detect_manual", values: {}, tone: "ok" };
  }
  if (count === 21) {
    return { key: "web.devices.code_detect_manual_long", values: {}, tone: "ok" };
  }
  if (count > 21) {
    return { key: "web.devices.code_detect_too_long", values: {}, tone: "bad" };
  }
  // Counted against the next valid length - first 11, then 21.
  const missing = count < 11 ? 11 - count : 21 - count;
  return missing === 1
    ? { key: "web.devices.code_detect_remaining_one", values: {}, tone: "warn" }
    : { key: "web.devices.code_detect_remaining_many", values: { n: missing }, tone: "warn" };
}

const VIEWS = ["devices", "export", "system", "settings"];
const DEFAULT_VIEW = "devices";

/** The fragment that belongs to a view. */
function hashForView(view) {
  return `#/${view}`;
}

/**
 * The view from the current fragment - `null` if nothing valid is there:
 * on a call without a fragment, after a bookmark to a view that has since
 * been removed (`#/signals`, see `openSignalsModal`), or after a typo in
 * the address bar. Callers then fall back to `DEFAULT_VIEW` or the
 * currently shown view instead of showing a blank page.
 */
function viewFromHash() {
  const name = window.location.hash.replace(/^#\/?/, "");
  return VIEWS.includes(name) ? name : null;
}

/**
 * Writes the view into the address bar.
 *
 * If a valid view was already there, the change is an ordinary history
 * entry - the back button then leads to the previous tab. If nothing
 * valid was there (the most common case: the first call with no
 * fragment), the entry replaces the existing one: otherwise the back
 * button would lead to the same page without a fragment, which would
 * immediately add the fragment back on - a button that visibly does
 * nothing.
 *
 * Only sets `location.hash` on an actual change: an identical value would
 * not trigger a `hashchange`, but `replaceState` would write a history
 * entry for nothing.
 */
function writeHash(view) {
  const target = hashForView(view);
  if (window.location.hash === target) {
    return;
  }
  if (viewFromHash() === null) {
    window.history.replaceState(null, "", target);
  } else {
    window.location.hash = target;
  }
}

// Where the commissioning card's tab choice survives a reload: this browser
// tab's `sessionStorage`, which a reload keeps and which no other tab, and
// no phone, shares. It holds:
//
// - `tab`, the tab last selected, so a reload lands on the same tab;
// - `tabChosen`, whether the user picked a tab by hand while the current
//   window was open (`peekZigbeePairing()` then leaves their choice alone);
// - `openedUntil`, the END TIME of the join window this page opened, so a
//   window opened here and then reloaded is still closed when the user
//   leaves it for good.
//
// The end time is sent with the Stop on leaving, and the SERVER closes the
// window only while it still ends then (`POST /api/zigbee/permit` with
// `only_if_until`): a window a phone opened after this one was stopped, or
// after it ran out, ends at another second and stays open. Only the server
// knows the current window at the moment of the Stop, so the page does not
// compare anything itself. A duplicated tab copies `sessionStorage` and with
// it the end time; left, it closes that same window, which is still the
// window this page's user opened.
const COMMISSION_MEMORY_KEY = "loxmatter.commission";

/** The remembered commission state, or the defaults. Every failure is the
 * defaults: storage can be switched off, full, or - in a test outside a
 * browser - not there at all, and none of that is worth an error. */
function recallCommission() {
  const defaults = { tab: "matter", tabChosen: false, openedUntil: null };
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(COMMISSION_MEMORY_KEY) ?? "null");
    return {
      tab: stored?.tab === "zigbee" ? "zigbee" : "matter",
      tabChosen: stored?.tabChosen === true,
      openedUntil: typeof stored?.openedUntil === "string" ? stored.openedUntil : null,
    };
  } catch {
    return defaults;
  }
}

function storeCommission(memory) {
  try {
    window.sessionStorage.setItem(COMMISSION_MEMORY_KEY, JSON.stringify(memory));
  } catch {
    // Not remembered: a reload then opens on the Matter tab and the next
    // pairing GET still shows an open window (`peekZigbeePairing()`).
  }
}

/** Seconds as `m:ss` - "4:14", "0:09", "0:00". A countdown read in plain
 * seconds ("254 s") has to be divided in the reader's head before it says
 * whether there is time to walk to the lamp. */
function formatMinutesSeconds(seconds) {
  const whole = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

// Control kinds ("none", "percent", "kelvin", "hue_sat") for which
// the control modal builds its own control - everything outside
// this list (including "unknown" itself, and any future value that
// `profiles/clusters.yaml` might one day carry) falls back to the plain
// number field. ONE place for this list instead of a comparison
// against the literal wording "unknown" alone (finding I-2, closing
// review 2026-09-08): otherwise a new `control` value unknown to the UI
// vanishes without a trace, even though `hasAdjustableControls` already
// shows the "Control" button. The counterpart is in `profiles/table.py`,
// `command_control` - and `tests/profiles/test_table.py` makes sure that
// no entry of the table carries a value outside this list.
const KNOWN_CONTROL_KINDS = ["none", "percent", "kelvin", "hue_sat", "setting"];

// Control kind (`command.control`) -> field(s) in `controlDrafts`
// that hold its last SENT value. ONE place for this mapping instead of
// its own case distinction at every slider binding
// (finding I-1, closing review 2026-09-08): the control kind decides
// here exactly as with `controlsByKind`, never `command.slug`.
// `hue_sat` carries two fields, because the color area delivers hue AND
// saturation in one click - see `recordControlDraft` below.
const CONTROL_DRAFT_FIELDS = {
  percent: ["percent"],
  kelvin: ["kelvin"],
  hue_sat: ["hue", "saturation"],
};

function app() {
  return {
    // --- View --------------------------------------------------------------
    // The initial value only holds until `init()` has read the address
    // bar's fragment (see `viewFromHash` above).
    view: DEFAULT_VIEW,

    // --- Access -------------------------------------------------------------
    // `authReady` prevents a flash of the wrong screen: until `/auth-info`
    // has answered, the page does not know whether it must show setup,
    // login, or the app, and therefore shows none of them.
    authReady: false,
    passwordSet: false,
    authenticated: false,
    passwordDraft: "",
    passwordRepeatDraft: "",
    authBusy: false,
    authError: null,
    // The two recovery commands on the login screen ("Forgot password?").
    // Not in strings.yaml: they are commands, not prose, and the same in
    // every language. The same command stands in five places - here, in
    // `api.auth.fail_already_set_up` and `cli.set_password.fail_db_not_found`
    // (strings.yaml), in docs/OPERATIONS.md and in deploy/testhost/README.md.
    // Keep them in step.
    resetCommandDocker: "docker exec -it loxmatter loxmatter set-password",
    resetCommandSource: "uv run loxmatter set-password",

    // --- Translation ---------------------------------------------------------
    // Same pattern as authReady: until GET /api/i18n has answered, the
    // page shows nothing - see stringsReady in both auth-screen templates
    // in index.html. The actual table lives NOT here but in the
    // module-global translationStrings (see t() above) - this field only
    // exists for x-if="stringsReady && ...".
    stringsReady: false,
    language: "en",

    // --- Devices -------------------------------------------------------------
    devices: [],
    devicesError: null,
    // Device id -> true while this tab removes it or watches a removal the
    // bridge reports (`removing`); the tile shows "Removing…" and offers no
    // second removal.
    deviceRemovals: {},
    // Devices this tab has seen removed. A list request answered before the
    // removal ended can arrive after it, and used to put the tile back until
    // the next reload; ids are never reused (Spec 6.2), so this only grows.
    removedDeviceIds: [],
    // Controls by SUBJECT, not only by device: a device's subject is its
    // numeric id, a group's is the string "g3" (see `groupSubject`). One
    // map rather than two, because the two kinds of key cannot collide (a
    // number against a "g..." string) and because every reader below - the
    // tile's command bar, the control modal - asks both the same question.
    // That mirrors the server, where a group's command key (`g3_on`) lives
    // in the same namespace as a device's (`d12_1_on`) and is sent through
    // the very same `POST /api/commands/{key}` (design 2026-09-10,
    // section 5).
    controlsBySubject: {},
    commandValueDrafts: {},
    commandBusyKey: null,
    // Draft storage for the sliders in the control modal: filled
    // once on open from `readStartValues`, see there.
    controlDrafts: {},
    // The control modal's active tab. Set on open from the device's
    // `colormode` signal (0 = hue/sat, 2 = mired, checked against the
    // SDK) - so the modal does not guess the mode, it reads it.
    controlTab: "white",
    // Short messages as an overlay instead of in the text flow
    // (2026-09-03): a line faded in within the flow shifts everything
    // below it, and whoever is about to click a second command misses
    // it.
    toasts: [],
    // When a key last came in over the live connection. Makes the
    // difference visible between "nothing is changing" and "nothing is
    // arriving" - for a plug socket with no load, both look the same.
    liveSeenAt: {},
    // When something last arrived from a device, by device id. The
    // per-signal `liveSeenAt` above cannot answer this: asking "when did
    // I last hear from this DEVICE" would mean scanning every one of its
    // ~170 signal keys on every redraw, once a second, per tile.
    //
    // Never reset, exactly like `liveSeenAt` - a reconnect of the live
    // socket does not unmake the fact that something arrived earlier.
    deviceHeardAt: {},
    lastHeartbeatAt: null,
    // Ticks every second so the "... ago" labels keep up. Without this
    // field, Alpine would see no reason to redraw them.
    nowTick: Date.now(),
    // Per signal key, the values it went through while this tab was open,
    // oldest first: `{ at, value, initial }`. `initial` marks the value the
    // signal list carried when it loaded - the starting point, not a change.
    // See `recordValueHistory` and VALUE_HISTORY_LIMIT.
    valueHistory: {},
    // VALUE_HISTORY_LIMIT, for the window's footer to name.
    valueHistoryLimit: VALUE_HISTORY_LIMIT,
    // The one open history window, or null: `{ signal, top, bottom, left,
    // arrowX, above, pinned }`. One window for the whole page, not one per
    // cell - see `openHistory` for where it is placed and why it moves.
    historyOpen: null,
    historyOpenTimer: null,
    historyCloseTimer: null,
    labelDrafts: {},
    deviceActionError: null,
    // A removal the server could not route to a radio - the device's
    // technology has no configured source - and offered to forget locally
    // instead: `{ id, label, reason }`, shown on that device's tile
    // (`deviceForgetOfferFor()`), or null.
    deviceForgetOffer: null,
    deviceForgetBusy: false,

    // --- Groups (design 2026-09-10, section 6) -----------------------------
    //
    // A separate list, deliberately NOT mixed into `devices`: a group is a
    // named sender without a node, so every field the device tile reads
    // from a node (online, last heard, signals) is absent on it, and one
    // merged list would need a guard at each of them. The tile markup in
    // index.html is copied for the same reason - it shows the few things a
    // group has and none of the things only a node has.
    //
    // BEWARE of a name collision in this file: `deviceGroups()` further
    // down has nothing to do with these groups - it is the older helper
    // that buckets the device TILES by room. `groups`/`visibleGroups()` is
    // always a device group, `deviceGroups()` is always a room section.
    groups: [],
    groupsError: null,
    groupLabelDrafts: {},
    groupActionError: null,
    // The create/edit dialog. `id` is null while a group is being created
    // and the group's id while its member list is being edited - one
    // dialog for both, because the member list is the bulk of it either
    // way. `roomTouched` keeps the room prefill from overwriting a name
    // the user typed (design 6: prefilled when the members agree, the
    // user's decision from then on).
    groupDraft: { id: null, label: "", room: "", memberIds: [], roomTouched: false },
    groupDialogError: null,
    groupDialogBusy: false,
    // Like `signalsModalBackdropMousedown`, only for the group dialog - see
    // the comment on the `<dialog>` in index.html.
    groupDialogBackdropMousedown: false,

    // --- Rooms, filter, search (device tab design, 2026-09-05) -------------
    //
    // THREE states, not two, and the difference between the last two is
    // the reason for this encoding:
    //   null  = "All"
    //   ""    = "No room" (the devices whose `device.room` is NULL)
    //   "Bad" = this one room
    // "No room" is a real selection and must stay distinguishable from
    // "All" - using `null` for both would have been the obvious and wrong
    // way to go, because `device.room` itself is `null`. The empty string
    // cannot collide with any real room: `set_room` trims and turns an
    // empty name into NULL, so a room named "" can never come into
    // existence. It is also exactly the value the API expects for
    // "remove room" - the same encoding on both sides, not two.
    //
    // Deliberately not remembered persistently in the browser (no web
    // storage): a remembered filter would otherwise create the moment
    // where, two weeks later, three out of twelve devices show up and no
    // one remembers why. After a reload the view is back on "All".
    roomFilter: null,
    deviceSearch: "",
    // Which tile currently shows the text field for a new room name
    // (device id or null). A single global scalar, not a set per tile:
    // that means only ONE text field can ever be open. Choosing
    // "+ New room ..." in a second tile's menu therefore closes the first
    // one too - intentional, two simultaneously open text fields would be
    // confusing anyway.
    newRoomFor: null,
    newRoomDraft: "",
    // Which room is currently being renamed inline (room name or null).
    renamingRoom: null,
    renameDraft: "",

    // The commissioning dialog (design 2026-10-02, section 4).
    // `commissioning` is the last `GET /api/commissioning` answer - the
    // bridge's whole session view - or null before the first one;
    // `commissioningTimer` the poll that fetches the next one
    // (`scheduleCommissioningPoll()`).
    commissioning: null,
    commissioningTimer: null,
    commissionDialogOpen: false,
    commissionDialogBackdropMousedown: false,
    // The last name `confirmName()` sent ({ id, name }), so the `change`
    // the same Enter fires does not PATCH it again (`changeCardName()`).
    commissionNameSent: null,
    // The code field. A handheld scanner types into it and ends with Enter,
    // which sends the code and empties the field for the next one.
    commissionCode: "",
    // "Room for new cards": the room each code takes along, "" for none,
    // `NEW_ROOM_CHOICE` for the name typed into `commissionDefaultNewRoom`.
    commissionDefaultRoom: "",
    commissionDefaultNewRoom: "",
    // The card whose room select shows "+ New room…", and the name typed
    // for it. One at a time, like the tile menu's `newRoomFor`; page state
    // rather than the card's, because the poll replaces the cards.
    commissionNewRoomFor: null,
    commissionNewRoomDraft: "",
    // A code POST under way: a second Enter meanwhile sends nothing.
    commissionCodeSending: false,
    // Whether this opening of the dialog has asked for its automatic scan -
    // once, on the Matter tab, whether it opened there or was switched to.
    commissionAutoScanned: false,
    // "Different Thread network": what is typed into the text area. Emptied
    // once the bridge has taken it - the page keeps no network key around;
    // `commissioning.thread_dataset_set` says whether one is set.
    commissionThreadDataset: "",
    commissionThreadError: null,
    // The last refused action, in the bridge's own words.
    commissioningError: null,
    // The tile whose device blinks after its kebab menu's Identify, or
    // null. Local: the bridge runs a tile's blink 30 s without renewal and
    // never reports it, so the page lets the mark lapse after the same
    // 30 s (`deviceBlinkTimer`).
    deviceBlinking: null,
    deviceBlinkTimer: null,
    // Devices a card named that this page has loaded the list for
    // (`adoptCommissionedDevices()`).
    commissionAdoptedIds: [],

    // The commissioning card's two tabs (design 2026-09-12, section 3.1).
    // "matter" or "zigbee"; `commissionTabShown()` is what the card shows,
    // because a Zigbee tab left selected when the stick is taken away must
    // not leave the card empty.
    commissionTab: "matter",
    // The last `GET /api/zigbee/pairing` body - `{ permit_until, rows }` -
    // or null before the first answer.
    zigbeePairing: null,
    // That GET's failure, as the API's own detail. A 503 is shown INSIDE
    // the tab and never takes the tab away: the route answers 503 for the
    // whole window of a radio swap too (`api.zigbee.radio_changing`), and
    // the tab's gate reads the stored setting, not this.
    zigbeePairingError: null,
    // Whether that failure was a 503 - no source at all, so Start cannot
    // work either and is disabled until the next answer.
    zigbeePairingUnavailable: false,
    // When the join window closes, as the server's ISO timestamp, or null
    // while none is open. `zigbeeCountdown()` counts down to it locally;
    // every GET overwrites it, because the GET is the truth and a POST body
    // can be a losing request's stale answer.
    zigbeePermitUntil: null,
    zigbeePermitBusy: false,
    // A failed Start, Keep open or Stop, in a field no poll clears.
    zigbeePermitError: null,
    // The end time of the window THIS page opened (Start or Keep open
    // succeeded here), exactly as the server spelled it, or null. Leaving the
    // tab or the view sends it with the Stop, and the server closes the
    // window only while it still ends then (`closeZigbeeWindow()`): a window
    // a phone opened, which this page merely sees through its poll, belongs
    // to whoever is holding the phone. Cleared by a Stop and by a GET that
    // shows no window.
    zigbeeOpenedUntil: null,
    // Whether the user picked a commissioning tab by hand while a window was
    // open. Entering Devices selects the Zigbee tab once per open window
    // (`peekZigbeePairing()`), never against a choice made during it; a GET
    // that shows no window ends the choice with the window it was made in.
    zigbeeTabChosen: false,
    // Whether `zigbeePermitError` is a refused Stop ("may still be open"),
    // which stops being true the moment a list shows no window - unlike a
    // refused Start, whose reason is still the reason nothing is open.
    zigbeePermitErrorIsStop: false,
    // A Stop sent on leaving that the radio refused. Shown in a banner above
    // the main navigation - where the user now IS - rather than inside the
    // pane they just left, because it is the one message saying the network
    // may still be open.
    zigbeeLeaveCloseError: null,
    // Per IEEE: true for a row "Add" was pressed on in this page. It stays
    // among the open rows, so the line saying where the device went is seen,
    // instead of vanishing into the collapsed "already added" group the
    // moment the button is pressed.
    zigbeeAddedHere: {},
    // Whether the collapsed group of rows already added is open.
    zigbeeAddedExpanded: false,
    zigbeePairingTimer: null,
    // Incremented by every GET and by every permit request, so an answer
    // that was already under way when the window changed cannot put the
    // old window back on screen.
    zigbeePairingSequence: 0,
    // Per IEEE: what the row's name and room controls show. `nameDirty` and
    // `roomDirty` are set by the user's own input and cleared only by a
    // save of that same value - a poll never overwrites a field someone is
    // typing in, or a choice not saved yet.
    zigbeeRowDrafts: {},
    // Per IEEE: the last failed action on that row (save, retry, remove),
    // shown on the row itself, 409 included.
    zigbeeRowErrors: {},
    // Per IEEE: the action currently running on that row, if any.
    zigbeeRowBusy: {},
    // Per IEEE: true once a blur has saved the name or room, until the
    // next edit - the only sign a save on blur gives that it happened.
    zigbeeRowSaved: {},

    // --- Signals (shared with the device view: the same list serves
    // there as the short list of functional signals) ------------------------
    signalsByDevice: {},
    signalsError: null,
    titleDrafts: {},
    rawWriteDrafts: {},
    rawWriteBusyKey: null,
    rawWriteMessages: {},
    // Which signal row has its disclosure open, or null.
    //
    // Unlike the tile menu and the signal groups, this state lives in
    // Alpine instead of in the DOM, and the difference has a reason:
    // there is an open/closed state PER ELEMENT, here exactly ONE value
    // for the whole modal. At most one section is open - with 173 rows,
    // several open disclosures would again be the wall this rework
    // abolishes. This field is reset on the `@close` of the `<dialog>`
    // in index.html, together with `signalsModalDevice` (finding 3 of the
    // 2026-09-07 follow-up review) - otherwise the disclosure would
    // immediately be open again the next time the same device is opened.
    expandedSignalKey: null,
    // The signal modal holds the device ID, NOT the device object:
    // `loadDevices` replaces `devices` entirely, a held-onto
    // object would afterward be a corpse with a stale name and room.
    // `signalsModalDeviceObject()` resolves the ID against the current
    // list each time. This field is reset at EXACTLY ONE place, the
    // `@close` of the `<dialog>` in index.html - see the comment there.
    signalsModalDevice: null,
    // The "Outputs" part (design 2026-09-24, 4.5), keyed "d<id>" / "g<id>"
    // because a device and a group counter both start at 1.
    outputsBySubject: {},
    outputsError: null,
    // Pure presentation bookkeeping for the modal's backdrop click, NOT
    // modal state like `signalsModalDevice` above - see the
    // `@mousedown.self`/`@click.self` comment on the `<dialog>` in
    // index.html.
    signalsModalBackdropMousedown: false,

    // Like `signalsModalDevice`: only the ID, not the object - see the
    // comment there and `controlModalDeviceObject()`. This field is
    // reset by the same rule at EXACTLY ONE place, the `@close`
    // of the control modal in index.html.
    //
    // Since groups it holds a SUBJECT (see `controlsBySubject`): a number
    // for a device, "g3" for a group. One modal for both, because a group's
    // controls answer in the device shape and are sent with the same call
    // (design 5) - a second dialog would have been the same 140 lines of
    // markup with its own slow drift.
    controlModalDevice: null,
    // Like `signalsModalBackdropMousedown`, only for the control modal.
    controlModalBackdropMousedown: false,

    // Like `signalsModalDevice`/`signalsModalBackdropMousedown`, only for
    // the expert settings modal (design 2026-09-13). `expertData` and
    // `expertError` are per-open-modal state, not page-wide like
    // `signalsError` - the modal is read-only and fetched fresh on every
    // open, so there is no other view competing for the same field.
    expertModalDevice: null,
    expertModalBackdropMousedown: false,
    expertData: null,
    expertError: null,

    // The configuration dialog (design 2026-11-08, section 6): the values a
    // device brings along, such as a motion sensor's keep time. Same
    // open/close mechanics as the expert modal. `configDrafts` holds what a
    // number field shows while it is being typed in, per option key;
    // `configBusy` the keys whose value is on its way.
    configModalDevice: null,
    configModalBackdropMousedown: false,
    configData: null,
    configError: null,
    configDrafts: {},
    configBusy: {},
    configPollTimer: null,

    // Firmware updates (design 2026-09-30). `firmware` is the last
    // `GET /api/firmware`; `firmwareModalDevice` the device whose dialog is
    // open. Polled every 5 s while a check or an install runs, else every 60 s.
    // `firmwareDoneVersion` is the version an install in the open dialog
    // ended on, so the dialog can say so instead of silently falling back
    // to "No update found".
    firmware: null,
    firmwareTimer: null,
    firmwareModalDevice: null,
    firmwareModalBackdropMousedown: false,
    firmwareBusy: false,
    firmwareCheckBusy: false,
    firmwareError: null,
    firmwareFilter: "all",
    firmwareDoneVersion: null,
    // The update queue's checklist dialog (design 2026-10-01, 5.2):
    // `firmwareQueueSelection` the ticked device ids. `firmwareQueueModalOpen`
    // mirrors the dialog's `open`, which Alpine cannot watch, so the card's
    // error banner can stay quiet while the dialog shows the error itself.
    firmwareQueueSelection: [],
    firmwareQueueModalOpen: false,
    firmwareQueueModalBackdropMousedown: false,
    firmwareQueueBusy: false,

    // --- Settings ---------------------------------------------------
    // `bridgeSettings` is the state last loaded from the server (also read
    // elsewhere in this file); `settingsDraft` are the four input fields
    // on this tab, adopted only after "Save".
    bridgeSettings: {
      bridge_ip: null,
      udp_port: 7000,
      listen_port: 8080,
      miniserver_ip: null,
      miniserver_check: null,
      saved_at: null,
    },
    settingsDraft: { miniserver_ip: "", bridge_ip: "", udp_port: 7000, listen_port: 8080 },
    settingsBusy: false,
    settingsError: null,

    // --- First-run assistant (design 2026-11-07) -------------------------
    // `setup` is the last `GET /api/setup` body. While it says the setup is
    // not completed, the assistant replaces the whole app below the header
    // (`setupActive()`), and every step is written back with
    // `PATCH /api/setup` so a reload lands on the same screen.
    setup: null,
    setupBusy: false,
    setupError: null,
    // The Home Assistant half. `ha` mirrors `GET /api/homeassistant`;
    // `haInventory` is the device list, `haSelected` the ticked boxes by
    // Home Assistant device id. `haZigbeeMode` mirrors `setup.zigbee`, the answer to
    // "where should the Zigbee network run": move | own | skip.
    ha: null,
    haUrl: "http://homeassistant.local:8123",
    haToken: "",
    // What is running against Home Assistant, by name: one flag for all of
    // it let a device list that finished first re-enable the "pause ZHA"
    // button while the pause was still running (7 November 2026).
    haWorking: {},
    get haBusy() {
      return Object.keys(this.haWorking).length > 0;
    },
    setupZigbeeTimer: null,
    haError: null,
    haInventory: null,
    haSelected: {},
    haZigbeeMode: "move",
    haThreadResult: null,
    haJob: null,
    haJobTimer: null,
    haZigbee: null,
    haZigbeeConfirmPause: false,
    haOverwriteIeee: true,
    haCleanupMatter: true,
    haCleanupZha: false,
    haCleanupResult: null,
    // The code Home Assistant's sign-in page sent the browser back with,
    // read from the address bar in `init()` and handed to the bridge once
    // the session is known.
    haCallback: null,

    // The radios card (design "Radios in the Web UI", 2026-09-11, section
    // 8). `radios` is the last GET /api/radios body; `radiosDraft` what the
    // selects show. `radiosDirty` keeps a poll from overwriting a choice the
    // user has made but not applied yet.
    radios: null,
    radiosDraft: { threadDevice: "", bluetoothAdapter: 0 },
    radiosDirty: false,
    radiosConfirming: false,
    radiosError: null,
    radiosBusy: false,
    radiosTimer: null,
    // The id POST /api/radios returned, until GET shows that job - the
    // sidecar picks a request up within about 2 s, so the first poll after
    // POST can still show the PREVIOUS job's terminal phase.
    radiosPendingJobId: null,
    // The other half of the same race, mirroring `updateApplyDeadline` -
    // `radiosPendingJobId` alone cannot tell "still within the sidecar's
    // pickup window" from "given up waiting", see `radiosAwaitingPickup()`.
    radiosPendingDeadline: null,
    // Sticky, like `updateApplyMissed`: the one write, at the exact poll
    // where `radiosPendingDeadline` passes with no id match, that
    // `radiosNeverCollected()`'s `x-show` needs to react to.
    radiosPendingMissed: false,
    // Sticky flag for the OTHER stall case (Review-Fix Critical #2a): a job
    // that WAS running and then the sidecar went quiet mid-step, per
    // `radiosStalled()`. Once set, `radiosJobRunning()` reads `false` for
    // this job - review finding "re-enable the controls" - so the form
    // does not stay disabled and the Apply button hidden forever behind a
    // phase nothing will ever advance again. Reset at the start of a fresh
    // `confirmApplyRadios()` attempt, the same way `applyUpdate()` resets
    // `updateApplyMissed`.
    radiosJobAbandoned: false,
    // When the sidecar was FIRST seen silent during the current job, or
    // `null` whenever the last poll saw it answering. `radiosJobAbandoned`
    // is only set once this has stood for `RADIOS_STALL_GRACE_MS` - see
    // that constant, and `loadRadios()` for the two writes.
    radiosStallSince: null,
    // The error from a failed POST /api/radios, kept apart from
    // `radiosError` (which `loadRadios()` clears as its own first
    // statement on every poll, twice a second while a job runs). See
    // `confirmApplyRadios()` for the case that proved one field could not
    // carry both.
    radiosApplyError: null,

    // The Zigbee row of the same card (design 2026-09-12, section 3.2). It
    // shares nothing with the fields above on purpose: the stick is a
    // bridge setting applied in this process through its own endpoint
    // (`GET`/`PUT /api/zigbee/radio`), not a sidecar job - so it has its own
    // draft, its own busy flag, its own errors and its own timer.
    // `zigbee` is the last GET body; `zigbeeDraft` what the controls show;
    // `zigbeeDirty` keeps a poll from overwriting a choice not applied yet.
    zigbee: null,
    zigbeeDraft: {
      path: "",
      radioType: ZIGBEE_UNKNOWN_FINGERPRINT.radio_type,
      baudrate: ZIGBEE_UNKNOWN_FINGERPRINT.baudrate,
    },
    zigbeeDirty: false,
    // Whether the Advanced disclosure is open, mirrored from the native
    // `<details>` through its `toggle` event. Held here so the row can close
    // it when the selection moves to a stick that has no Advanced values -
    // otherwise returning to an unrecognised stick would find it already
    // open, on fields the user never chose to look at.
    zigbeeAdvancedOpen: false,
    // Whether the user has typed into the Advanced fields. Only then is an
    // Advanced value a CHANGE worth an Apply, and only then does picking
    // another unrecognised stick keep what was typed instead of the defaults.
    zigbeeAdvancedEdited: false,
    zigbeeBusy: false,
    // The failure of the GET itself - cleared by every successful load.
    zigbeeError: null,
    // The failure of a PUT, in a field no poll touches. The radios card
    // above learned why the hard way (`radiosApplyError`): a loader that
    // clears the one error field as its first statement erases an Apply
    // failure before Alpine has rendered it.
    zigbeeApplyError: null,
    zigbeeTimer: null,
    // What the row's screen-reader status says, written only when it
    // CHANGES (`noteZigbeeAnnouncement()`). The visible progress line
    // carries an attempt counter that moves on every retry; a live region
    // bound to it re-read a long failure sentence every few seconds.
    zigbeeAnnouncement: "",
    // Incremented by every load, so a slow response that arrives after a
    // newer one (a poll in flight when Apply is pressed) cannot put the
    // older state back on screen.
    zigbeeLoadSequence: 0,

    resendInterval: { interval_seconds: 300 },
    resendIntervalDraft: 300,
    resendIntervalBusy: false,
    resendIntervalError: null,

    // --- Password change (Settings) -------------------------------------
    // Separate from `passwordDraft`/`passwordRepeatDraft` of the setup and
    // login screens: those are cleared on every login attempt, and the two
    // forms must not share a half-typed value.
    newPasswordDraft: "",
    newPasswordRepeatDraft: "",
    passwordChangeBusy: false,
    passwordChangeError: null,

    // --- Export --------------------------------------------------------
    exportIncludeSystem: false,
    exportOnlyPending: false,
    exportPreview: null,
    exportStatusByDevice: {},
    // A group's counterpart (final fix pass, review finding Important
    // #1): `GET /api/export/status` answers with one list carrying both
    // shapes (`device_id` entries and `group_id` entries - see
    // `api/export.py`, `status`), so `loadExportStatus` below splits it
    // into two maps instead of one, the same way the two ids never
    // collide server-side despite both counters starting at 1.
    exportStatusByGroup: {},
    exportBusy: false,
    exportError: null,
    // The export overview by room (design 2026-11-07, section 3):
    // `GET /api/export/overview`, plus what the user narrowed it to. Which
    // rooms and member lists are open lives here, keyed by room name ("" is
    // "no room") and group id - a room the user never touched follows
    // `exportRoomOpen`'s default.
    exportOverview: null,
    exportOverviewError: null,
    exportSearch: "",
    exportChangedOnly: false,
    exportOpenRooms: {},
    exportOpenMembers: {},
    exportModeBusy: {},

    // --- System ----------------------------------------------------------
    // Build identity (GET /api/version). `null` as long as the System tab
    // hasn't been opened - the card then shows nothing instead of "undefined".
    versionInfo: null,
    // The update state, exactly as the sidecar writes it to state.json -
    // see api/update.py's `_status()` for the exact shape. `null` until
    // the first `GET /api/update/status` answers.
    updateStatus: null,
    // `GET /api/update/check`'s answer - `target: null` means "up to
    // date" or "checking is disabled" (the two are told apart by
    // `updateStatus.check_enabled`, not by this object's `error` text).
    updateAvailable: null,
    updateConfirming: false,
    updateError: null,
    // The timer runs ONLY while a job is in progress (see
    // `updateRunning()`). Polling continuously would mean a request every
    // two seconds on a Pi for a value that changes maybe ten times a
    // year - the rest of the System tab already gets its live data from
    // the diagnostics socket instead, and this follows the same
    // restraint. Cleared both when the job ends (`loadUpdateStatus`) and
    // when the System tab itself is left (`selectView`) - a timer that
    // only stopped on the first path would keep polling from a tab
    // nobody is looking at.
    updateTimer: null,
    // Set together, by `applyUpdate()` alone, the moment its POST
    // succeeds; cleared together, by `loadUpdateStatus()`, the instant
    // `state.json`'s own `id` finally matches `updateApplyJobId` (see
    // `UPDATE_APPLY_GRACE_MS` for why a match can take a few seconds) -
    // or, if `updateApplyDeadline` passes without a match, by that same
    // function's own deadline check, which is also where `updateApplyMissed`
    // below gets set. `null` means "no apply is currently awaiting pickup":
    // either none was ever made, or the last one was already resolved one
    // way or the other.
    updateApplyJobId: null,

    // The job whose RESULT this page is entitled to announce. Set when
    // this page starts an update, and when a poll first catches one
    // already in flight; compared against `state.json`'s own id before
    // the green "now running" banner renders.
    //
    // Deliberately page-local and deliberately NOT persisted. Nothing
    // ever returns `phase` to `idle` after `done` - the sidecar has no
    // reason to, the file is its record of what last happened - so a
    // banner keyed on the phase alone stands on the System tab forever,
    // across reloads and reboots, until the next update. That is a
    // notice about something that just happened, still being shown
    // weeks later to someone who did not do it.
    //
    // A reload clears this and the banner goes with it, which is the
    // whole point. A socket reconnect does NOT (the bridge restarting
    // mid-update is exactly when the banner must survive), because the
    // page itself never went away.
    //
    // Only the success banner is gated this way. A FAILURE is a standing
    // condition someone still has to deal with, and should still be
    // there after a reload; a success is transient news.
    updateWatchedJobId: null,
    updateApplyDeadline: null,
    // The reactive half of `updateNeverCollected()` (see that method's own
    // comment for why a plain `Date.now()` comparison cannot drive an
    // `x-show` on its own). Written exactly once, by `loadUpdateStatus()`,
    // the instant it notices `updateApplyDeadline` has passed with the job
    // still unclaimed - and cleared by `applyUpdate()` at the start of the
    // NEXT attempt, so a retry does not inherit the previous attempt's
    // banner before its own outcome is known.
    updateApplyMissed: false,
    systemChecks: [],
    systemError: null,
    diagnosticsBusy: false,
    backupError: null,
    // The resync button locks itself while it runs: `resend_all` sends a
    // whole batch of datagrams for many devices, and a second click next
    // to it just triggered a second batch, without the UI showing
    // anything different.
    resyncBusy: false,
    resyncError: null,

    // --- Project file sync ------------------------------------------------
    // `plan` carries the complete response from `/api/export/project-sync`
    // unchanged (entries AND the patched file as base64) -
    // `downloadPatchedProject` reads from it instead of making a second
    // call to the bridge. As long as `plan` is `null`, there was no
    // response to see yet - and exactly that is what the download button
    // in `index.html` (`x-show="projectSync.plan"`) hangs on: nothing to
    // download before the plan has been seen.
    projectSync: {
      // The actual `File` object, not just its name (user request after
      // the review: a selection field instead of typing an IP by hand) -
      // this lets `confirmProjectSyncMiniserver` upload the same file a
      // second time once the user has chosen the Miniserver, with no
      // repeated file dialog.
      file: null,
      plan: null,
      busy: false,
      error: "",
      // If the file carries more than one Miniserver, `/api/export/
      // project-sync` responds to the first attempt (without
      // `miniserver_ip`) with `needs_miniserver_selection=true` instead of
      // a plan - `index.html` then shows this selection field instead of
      // the plan view.
      needsMiniserverSelection: false,
      availableMiniservers: [],
      selectedMiniserverIp: "",
      // Set once the two-way sync was carried out (design 2026-11-08):
      // the plan shown below is then the comparison of the file just
      // downloaded, and the page says so.
      done: false,
    },

    // The two-way sync's steps (design 2026-11-08, section 6): one card
    // per difference, then the clean-up, then the summary. `choices` maps
    // `room:<owner>`/`name:<owner>` to "loxone", "loxmatter" or "skip";
    // `deletes` maps an orphan prefix (`d8`) to whether it goes.
    syncWizard: {
      step: "differences",
      index: 0,
      choices: {},
      sameForRest: false,
      deletes: {},
      busy: false,
      error: "",
    },

    // --- Live diagnostics (Spec 10.5) ---------------------------------------
    // Three streams, filled by exactly ONE WebSocket
    // (`/api/diagnostics/live`) instead of a one-time GET as before - see
    // `connectDiagnosticsLive`. `datagrams` and `commandLog` were already
    // named this before (previously filled once by `loadSystem()`); the
    // new third kind (`kind: "log"`) is added with this task.
    datagrams: [],
    commandLog: [],
    diagnosticsLogs: [],
    diagnosticsSocket: null,
    diagnosticsConnected: false,
    // Only holds the APPENDING of new lines - not the connection itself
    // (see `handleDiagnosticsMessage`). Deliberately NOT a display filter
    // like `hideNoise`/`logLevel` (design 4 applies to those two, not to
    // this pause): lines arriving during the pause are not caught up on
    // afterwards, like a paused `tail -f`.
    diagnosticsPaused: false,
    diagnosticsReconnectDelayMs: RECONNECT_DELAY_INITIAL_MS,
    diagnosticsReconnectTimer: null,
    // Display filters (design 4): only affect what these two `visible...`
    // functions return - the held lines themselves (`datagrams`,
    // `diagnosticsLogs`) stay unchanged. Turning the filter off therefore
    // shows the existing lines immediately, instead of waiting for new
    // ones.
    hideNoise: true,
    logLevel: "INFO",

    // --- Live connection (Spec 8.3) -----------------------------------------
    liveValues: {},
    socket: null,
    socketConnected: false,
    socketEverConnected: false,
    // Counts unsuccessful attempts of the VERY FIRST connection - stays
    // unused from the first successful connection onward (Review-Fix
    // Minor #4, see `INITIAL_CONNECT_FAILURES_BEFORE_GIVING_UP_ON_SILENCE`
    // above).
    initialConnectFailures: 0,
    reconnectDelayMs: RECONNECT_DELAY_INITIAL_MS,
    reconnectTimer: null,

    // Has Alpine call this exactly ONCE on its own, as soon as
    // `x-data="app()"` is evaluated. `index.html` therefore deliberately
    // carries no `x-init="init()"` (Review-Fix Fix 2, 2026-09-03) - that
    // called the method a second time, and with it (after a logged-in
    // session) `startApp()`: every open tab then held two live
    // connections, of which only the most recently opened one landed in
    // `this.socket`. The other stayed invisible and kept running until
    // the tab was closed.
    async init() {
      // The one-second heartbeat display tick lives here and NOT in
      // `startApp()`: `startApp()` also runs again after a re-login, and
      // a second `setInterval` afterwards could no longer be stopped by
      // anything - exactly the trap this project has already fallen into
      // twice with duplicate live connections. `init()` is guaranteed to
      // call Alpine exactly once. The tick costs nothing as long as no
      // one is logged in: it writes to a field that only the app's header
      // reads.
      //
      // Correction (final review, 2026-09-09): the last sentence is no
      // longer true. Since the "Last heard ..." line, `nowTick` is read
      // by every device tile as well, once a second (`lastHeardText` ->
      // `sinceTextCoarse`). The conclusion holds anyway, for a different
      // reason than the one given: `sinceTextCoarse` returns the SAME
      // string for a whole minute, so Alpine re-evaluates the expression
      // but rewrites no text - which is precisely why that helper exists
      // (see its docstring). The cheap part is no longer "nobody reads
      // it", it is "nothing changes".
      window.setInterval(() => {
        this.nowTick = Date.now();
      }, 1000);
      // The view lives in the address bar - read BEFORE the first load, so
      // `startApp()` below builds the right view straight away instead of
      // first the dashboard and then the desired one.
      this.view = viewFromHash() ?? DEFAULT_VIEW;
      // From here on, every path to a different view goes through the
      // fragment: clicking a tab, the back button, hand-editing the
      // address bar. Alpine calls `init()` exactly once, so the listener
      // is also attached to the window exactly once.
      window.addEventListener("hashchange", () => {
        this.applyHash();
      });
      // A history window is placed against the value it belongs to
      // (`openHistory`); once anything scrolls, that value moves and the
      // window would point at the wrong row. Capture, because a scroll
      // does not bubble and the signal list scrolls inside its own
      // container, not the window. The window's own list is the one
      // scroll that must not close it.
      window.addEventListener(
        "scroll",
        (event) => {
          if (this.historyOpen && !event.target.closest?.(".history-pop")) {
            this.closeHistory();
          }
        },
        { capture: true, passive: true },
      );
      // The commissioning tab and the end time of the window this tab
      // opened survive a reload (`recallCommission()`). A reload does NOT
      // close the window: the page counts down to the server's own end
      // time, so a reloaded page shows the truth, and a Stop on unload would
      // also close a window another tab or a phone is watching (design 3.1).
      this.restoreCommission();
      // Home Assistant's sign-in page sends the browser back here with
      // `?ha_auth=1&code=…&state=…` (see `homeassistant/client.py`). Read
      // once and taken out of the address bar at once, so a reload does
      // not hand the same one-time code over a second time.
      const query = new URLSearchParams(window.location.search);
      if (query.get("ha_auth") === "1") {
        this.haCallback = { code: query.get("code"), state: query.get("state") };
        window.history.replaceState(null, "", window.location.pathname + window.location.hash);
      }
      await Promise.all([this.loadI18n(), this.loadAuthInfo()]);
      if (this.authenticated) {
        await this.startApp();
      }
    },

    // ---------------------------------------------------------------------
    // Access
    // ---------------------------------------------------------------------

    /**
     * The only path this UI takes to `/api`. Passes `requestJson` through
     * unchanged and, along the way, only remembers the one case every
     * caller would otherwise have to handle individually: a 401. It then
     * sets the note above and opens up the input field, instead of
     * burdening the user with fifteen different error messages that all
     * mean the same thing.
     */
    async request(method, path, body) {
      try {
        return await requestJson(method, path, body);
      } catch (error) {
        this.noteAuthError(error);
        throw error;
      }
    },

    /** Like `request`, but for the two file downloads. */
    async download(path, filename) {
      try {
        await requestDownload(path, filename);
      } catch (error) {
        this.noteAuthError(error);
        throw error;
      }
    },

    /** Like `request`, but for the file upload (project file sync). */
    async upload(path, formData) {
      try {
        return await requestUpload(path, formData);
      } catch (error) {
        this.noteAuthError(error);
        throw error;
      }
    },

    /**
     * A 401 mid-operation means: the session has expired or was ended
     * elsewhere. Then back to the login screen - an error message that
     * points at an input field that no longer exists would be worse than
     * none at all.
     */
    noteAuthError(error) {
      if (error instanceof UnauthorizedError) {
        this.authenticated = false;
        // The firmware poll would otherwise keep asking with no session.
        clearTimeout(this.firmwareTimer);
        this.firmwareTimer = null;
        this.authError = error.message;
        // This 401 can come from a modal action (saveTitle, toggleExported,
        // toggleResend, writeRaw). Without this call the signal modal
        // would stay open while Alpine switches behind it to the login
        // screen - everything outside the <dialog> would then be inert
        // and neither the password field nor the error banner would be
        // reachable.
        this.closeSignalsModal();
        // Same for the firmware dialog.
        const firmwareDialog = this.$refs.firmwareModal;
        if (firmwareDialog?.open) firmwareDialog.close();
        // And for the update queue's checklist.
        const firmwareQueueDialog = this.$refs.firmwareQueueModal;
        if (firmwareQueueDialog?.open) firmwareQueueDialog.close();
        // And for the commissioning dialog.
        const commissionDialog = this.$refs.commissionDialog;
        if (commissionDialog?.open) commissionDialog.close();
      }
    },

    /** Queries the access state - the first call on every page. */
    async loadAuthInfo() {
      try {
        const info = await requestJson("GET", "/auth-info");
        this.passwordSet = info.password_set;
        this.authenticated = info.authenticated;
        if (!this.authenticated) {
          // If the session drops out here (e.g. a bridge restart while
          // `handleLiveDisconnect` calls this function again), Alpine
          // immediately switches the app to the login screen - but the
          // <dialog> lives outside <template x-if="... && authenticated">
          // (see there) and therefore stays open unless we close it
          // ourselves. An open dialog in front of the login screen makes
          // the password field and error banner unreachable, because
          // everything outside it is inert. closeSignalsModal() is
          // harmless here even when no modal is open at all: close() on
          // an already-closed <dialog> is a no-op.
          this.closeSignalsModal();
        }
        // Clears an older error banner ("The bridge is unreachable" or
        // similar) on success - this function used to run only once per
        // page build, but since `handleLiveDisconnect` it runs again on
        // EVERY connection drop: without this line, a banner from a brief
        // network outage would stay up even after the next request had
        // long since succeeded again (review finding, 2026-09-03).
        this.authError = null;
      } catch (error) {
        this.authError = error.message;
      } finally {
        this.authReady = true;
      }
    },

    /** Loads the current language and the web.* translation table - the
     * first call on every page, like loadAuthInfo(), but independent of
     * it (see init(), which starts both in parallel): GET /api/i18n is
     * unprotected, since the initial-setup/login page needs these texts
     * before anyone has logged in. */
    async loadI18n() {
      try {
        const info = await requestJson("GET", "/api/i18n");
        this.language = info.language;
        translationStrings = info.strings;
        document.documentElement.lang = info.language;
      } catch (error) {
        // The one deliberate exception to "no console.* calls in this
        // file" (see the header comment): there is no UI slot for
        // "Translations could not be loaded" the way there is for
        // authError - without this log, a failure here would be
        // completely invisible. stringsReady is still set regardless (see
        // finally): t() itself falls back to the raw key text for any
        // not-yet-loaded key, instead of blocking the page forever.
        console.error("Translations could not be loaded:", error);
      } finally {
        this.stringsReady = true;
      }
    },

    /**
     * Everything that requires a logged-in session. Separate from `init`,
     * because it has to run a second time after login - then without
     * reloading the page.
     */
    async startApp() {
      // Clear caches and error messages BEFORE anything is reloaded. This
      // method does not only run on the initial build, but also after a
      // re-login - and at that point these fields still hold the state
      // from before the session ended.
      //
      // The per-device caches are the tricky part here (finding from
      // Phase 6, adopted here): on a 401, `loadControls`/`loadSignals`
      // create no entry at all - the cache stays empty, and an empty
      // entry cannot be told apart from "this device has no commands"
      // (see `controlsLoaded`). Without this clearing, a tile would keep
      // showing "no known commands" permanently after a re-login, even
      // though the device does have some, and only reloading the page
      // helped. Exactly the kind of silently wrong state Spec 8.1 wants
      // to rule out.
      this.backupError = null;
      this.resyncError = null;
      this.exportError = null;
      this.deviceActionError = null;
      this.signalsError = null;
      this.settingsError = null;
      this.controlsBySubject = {};
      this.signalsByDevice = {};
      this.groupsError = null;
      this.groupActionError = null;
      // The assistant first: an installation that has not finished it shows
      // the assistant instead of the dashboard, and the rest below loads in
      // the background for the moment it is done.
      await this.loadSetup();
      // Groups before the fan-out below, because the group controls are
      // loaded per group and that list has to exist first. Sequential with
      // the device list for no deeper reason than that both are cheap.
      await this.loadDevices();
      await this.loadGroups();
      // Not awaited: the update overview is a pill on some tiles, never
      // something the dashboard waits for. It schedules its own next poll.
      this.loadFirmware();
      // Every card shows values and controls immediately, with no click
      // needed (device dashboard design, section 3) - that is why
      // startApp() loads both for EVERY device, not just for one after an
      // expand (which no longer exists since this design).
      await Promise.all([
        ...this.devices.map((device) => this.loadControls(device.id)),
        ...this.devices.map((device) => this.loadSignals(device.id)),
        // A group has no signals to load - it has no node to get them
        // from (design 2). Only its commands.
        ...this.groups.map((group) => this.loadGroupControls(group)),
        this.loadExportStatus(),
        this.loadSettings(),
        this.loadResendInterval(),
      ]);
      this.connectLive();
      await this.selectView(this.view);
    },

    async submitSetup() {
      if (this.passwordDraft !== this.passwordRepeatDraft) {
        this.authError = t("web.auth.password_mismatch");
        return;
      }
      await this.submitPassword("/auth/setup");
    },

    async submitLogin() {
      await this.submitPassword("/auth/login");
    },

    /**
     * The shared part of setup and login: submit, show errors, start the
     * app on success. The server sets the cookie, this page never touches
     * it (it is `HttpOnly`).
     *
     * Calls `requestJson` directly, not `this.request`: its 401 case is
     * meant for the currently-logged-in session expiring, not for a
     * failed login itself - `requestJson` knows this (see its path check)
     * and throws the server text ("Wrong password.") here unchanged as an
     * ordinary `Error`.
     */
    async submitPassword(path) {
      this.authBusy = true;
      this.authError = null;
      try {
        await requestJson("POST", path, { password: this.passwordDraft });
      } catch (error) {
        this.authError = error.message;
        if (path === "/auth/setup" && error.status === 409) {
          // This bridge already has a password long since - the screen
          // showed setup anyway, typically because `/auth-info` failed to
          // load and `passwordSet` therefore stayed `false` (see
          // `loadAuthInfo`). Without this switch the page would stay on
          // the setup screen with its takeover warning, and an operator
          // who clicks "Set password" there repeatedly would lock
          // themselves out of LOGIN too via the shared `LoginThrottle` -
          // without ever having entered a wrong password (review finding,
          // 2026-09-03; the second part of the fix is the 409 branch in
          // `api/auth.py`, which since then no longer books a failed
          // attempt for this).
          this.passwordSet = true;
        }
        return;
      } finally {
        this.authBusy = false;
        // In every case: a password does not stay in the page's memory,
        // not even after a failed attempt.
        this.passwordDraft = "";
        this.passwordRepeatDraft = "";
      }
      this.passwordSet = true;
      this.authenticated = true;
      await this.startApp();
    },

    async logout() {
      try {
        await requestJson("POST", "/auth/logout");
      } catch {
        // A failed logout should still log out: the reload below discards
        // any loaded state, and without a valid session the page only
        // gets as far as the login screen anyway.
      }
      window.location.reload();
    },

    async copyCommand(text) {
      const copied = await copyToClipboard(text);
      this.showToast(copied ? t("web.auth.copied_toast") : t("web.auth.copy_failed_toast"), !copied);
    },

    // ---------------------------------------------------------------------
    // Navigation
    // ---------------------------------------------------------------------

    /**
     * The way back from the address bar into the application: attached to
     * `hashchange` (see `init`), and thus runs on every tab click, every
     * back button, and every hand-edited address.
     */
    async applyHash() {
      const view = viewFromHash();
      if (view === null) {
        // Nothing valid in the address bar: the shown view stays put and
        // is only added back in, instead of silently jumping to the
        // dashboard.
        writeHash(this.view);
        return;
      }
      if (!this.authenticated) {
        // There is nothing to load before login - every request would run
        // into a 401. Just remember the view; `startApp()` builds it after
        // login.
        this.view = view;
        return;
      }
      if (view === this.view) {
        // `selectView` writes the fragment itself; the `hashchange` it
        // triggers lands here and must not load the view a second time.
        return;
      }
      await this.selectView(view);
    },

    async selectView(view) {
      this.view = view;
      writeHash(view);
      // Exactly ONE diagnostics connection, open only while "System" is
      // actually the active view: it opens on switching
      // TO "system" and closes on every other value - the same pattern as
      // `connectLive()`/its cleanup for the value channel, just tied to
      // the view instead of the login.
      if (view === "system") {
        this.connectDiagnosticsLive();
      } else {
        this.disconnectDiagnosticsLive();
        // Same reasoning as the diagnostics socket right above: a job in
        // progress is followed only while "System" is the open tab. Without
        // this, leaving the tab mid-update would keep polling every two
        // seconds from a card nobody can see - the exact leak this task's
        // self-review calls out. Re-entering the tab restarts it, since
        // `loadSystem()` (below) calls `loadUpdateStatus()` again.
        this.stopUpdateTimer();
      }
      // Review-Fix Important #3: `loadRadios()`'s own timer is only ever
      // armed while "Settings" is the visible view (see the `view ===
      // "settings"` branch below) - the same leak `stopUpdateTimer()`
      // above exists to close for the System tab's update timer.
      // Unconditional and idempotent (`stopRadiosTimer()` is a no-op when
      // nothing is running), so it is safe to call even when the timer
      // was never armed in the first place.
      if (view !== "settings") {
        this.stopRadiosTimer();
        this.stopZigbeeTimer();
      }
      // The pairing list is polled only while the Zigbee tab is on screen,
      // and leaving the Devices view is leaving that tab: the poll stops,
      // and a join window this page opened is closed rather than left
      // running behind a view nobody is looking at.
      //
      // Not awaited: the view the user asked for loads now, and a radio slow
      // to answer the Stop (up to the 10 s bound) does not hold it up. A
      // refused Stop still reaches the page-wide banner when it answers.
      if (view !== "devices") {
        this.stopZigbeePairingTimer();
        void this.closeZigbeeWindow();
      }
      if (view === "devices") {
        // The tab's gate is the STORED Zigbee setting, which the radios
        // card loads only in Settings. Loaded once per visit, without the
        // card's poll: a stick chosen or cleared in Settings reaches this
        // view the next time it is entered, and a pairing list that starts
        // answering 503 asks again (`loadZigbeePairing()`).
        await this.loadZigbeeRadio({ poll: false });
        if (this.zigbeeTabVisible()) await this.peekZigbeePairing();
        // One look at the commissioning session: while it still has work
        // (a queue running in the background), the page keeps polling it
        // every five seconds (`scheduleCommissioningPoll()`).
        await this.loadCommissioning();
      } else if (view === "export") {
        await Promise.all([this.loadExportStatus(), this.loadExportOverview()]);
      } else if (view === "system") {
        await this.loadSystem();
      } else if (view === "settings") {
        await this.loadSettings();
        await this.loadRadios();
        await this.loadZigbeeRadio();
      }
    },

    // ---------------------------------------------------------------------
    // Devices
    // ---------------------------------------------------------------------

    async loadDevices() {
      this.devicesError = null;
      let devices;
      try {
        devices = await this.request("GET", "/api/devices");
      } catch (error) {
        this.devicesError = t("web.devices.list_load_error", { message: error.message });
        return;
      }
      if (!Array.isArray(devices)) {
        this.devices = devices;
        return;
      }
      this.devices = devices.filter((device) => !this.removedDeviceIds.includes(device.id));
      // A removal the bridge still runs - started before a reload, or in
      // another tab: watched here too, so the tile goes when it ends.
      for (const device of this.devices) {
        if (device.removing && !this.deviceRemovals[device.id]) {
          this.watchDeviceRemoval(device);
        }
      }
    },

    // Online status preferably from the live WebSocket (its value may
    // have changed since the list was last loaded, see Spec 8.3) - if it
    // is missing (no message for this device has arrived yet), the state
    // most recently loaded from `GET /api/devices` applies.
    // NO `hasOwnProperty` here (2026-09-03). Alpine's reactivity only
    // captures a dependency on a genuine property ACCESS;
    // `Object.prototype.hasOwnProperty.call(obj, key)` bypasses that.
    // Consequence in the shipped version: the first message for a key
    // `liveValues` did not yet know did NOT change the display - only a
    // later redraw for some other reason caught it up. From the outside
    // this looked as if nothing was arriving over the live connection,
    // even though the value had long since been in the state. A direct
    // access with `=== undefined`, by contrast, is captured.
    isOnline(device) {
      const liveKey = `d${device.id}_online`;
      const live = this.liveValues[liveKey];
      if (live !== undefined) {
        return Boolean(live);
      }
      return device.online;
    },

    async loadControls(deviceId) {
      try {
        this.controlsBySubject[deviceId] = await this.request(
          "GET",
          `/api/devices/${deviceId}/controls`,
        );
      } catch (error) {
        this.deviceActionError = t("web.devices.controls_load_error", { message: error.message });
      }
    },

    // --- Groups: loading ----------------------------------------------------

    /** A group's key into `controlsBySubject`. Deliberately the very
     * prefix the server builds its group command keys from (`g3_on`,
     * design 4.1), so the two never need translating into each other -
     * and so it can never be mistaken for a device id, which is a
     * number. */
    groupSubject(group) {
      return `g${group.id}`;
    },

    async loadGroups() {
      this.groupsError = null;
      try {
        this.groups = await this.request("GET", "/api/groups");
      } catch (error) {
        this.groupsError = t("web.groups.list_load_error", { message: error.message });
      }
    },

    /** Reloaded after every membership change, not only on startup: the
     * command list of a group is computed from its members' commands -
     * a light command when ANY member carries it, every other command
     * only when ALL members do (design 2026-09-13, 3.1) - and recomputed
     * server-side on every change, so a tile that kept the old list would
     * offer a command the group no longer has - and that key now answers
     * 404. */
    async loadGroupControls(group) {
      try {
        this.controlsBySubject[this.groupSubject(group)] = await this.request(
          "GET",
          `/api/groups/${group.id}/controls`,
        );
      } catch (error) {
        this.groupActionError = t("web.devices.controls_load_error", { message: error.message });
      }
    },

    async loadAllGroupControls() {
      await Promise.all(this.groups.map((group) => this.loadGroupControls(group)));
    },

    // --- Reading controls, for a device and for a group alike ---------------
    //
    // Every helper from here down to `hasColourTabs` takes a SUBJECT, not
    // a device: a numeric device id, or a group's `"g3"` (see
    // `groupSubject`). None of them had to change for groups - they only
    // ever read `commands`, `hidden_raw_commands` and `control`, and
    // `GET /api/groups/{id}/controls` answers with exactly the shape
    // `GET /api/devices/{id}/controls` does (design 5). A second set of
    // group-only copies would have been two lists of command kinds to keep
    // in step.

    controlsFor(subject) {
      return this.controlsBySubject[subject] || null;
    },

    /**
     * Whether this subject's controls could be loaded at all. Without this
     * distinction the UI renders a failed (or still running) fetch as
     * "no known commands" - a statement about the device, when what is
     * really due is one about the connection (Spec 8.1: a failure must
     * not appear as a harmless state). `index.html` uses this to tell
     * "not loaded yet/failed" (`web.devices.controls_loading`) apart from
     * "loaded, but genuinely no commands"
     * (`web.devices.no_known_commands`) - the error text itself still
     * runs via `deviceActionError` (see `loadControls`); this is only
     * about avoiding the wrong tile display.
     */
    controlsLoaded(subject) {
      // Direct access, no `hasOwnProperty` - see `isOnline`.
      return this.controlsBySubject[subject] !== undefined;
    },

    // The following three helpers exist solely so `index.html` does not
    // need an optional chaining operator (`?.`) in an Alpine expression to
    // handle an entry that has not been loaded yet - an ordinary function
    // is more readable here than an expression with a built-in existence
    // check in the middle of the markup.
    commandsFor(subject) {
      const controls = this.controlsBySubject[subject];
      return controls ? controls.commands : [];
    },

    hiddenRawCommandsFor(subject) {
      const controls = this.controlsBySubject[subject];
      return controls ? controls.hidden_raw_commands : 0;
    },

    /** All commands of a device or group with exactly this control kind
     * (`CommandOut.control`: "none", "percent", "kelvin", "hue_sat",
     * "unknown"). Decides WHICH control gets built - see the design
     * rule for that in the control modal in index.html: `command.slug`
     * only serves as a label there, never as a case distinction. */
    controlsByKind(subject, kind) {
      return this.commandsFor(subject).filter((command) => command.control === kind);
    },

    /** Commands for which the shipped UI knows NO control of its
     * own - the fallback to the plain number field in the modal. Catches
     * not only the literal wording "unknown" (that was the bug in
     * finding I-2), but every `control` value outside
     * `KNOWN_CONTROL_KINDS`: if someone later enters e.g. `control: xy` in
     * `clusters.yaml`, the API passes `control: "xy"` through unchanged,
     * and without this catch-all the command in the modal would simply
     * not be drawn at all - no slider, no number field, no
     * hint. */
    unhandledControls(subject) {
      return this.commandsFor(subject).filter(
        (command) => !KNOWN_CONTROL_KINDS.includes(command.control),
      );
    },

    /** Whether this device or group can do anything value-carrying at all
     * - only then does the tile get the "Control" button to the control
     * modal. */
    hasAdjustableControls(subject) {
      return this.commandsFor(subject).some((command) => command.control !== "none");
    },

    /** Tabs only if the subject can do BOTH paths. A CCT light thereby
     * gets no tab bar - without a single check on device type or
     * model (design 2026-09-07, section 6.3). */
    hasColourTabs(subject) {
      return (
        this.controlsByKind(subject, "kelvin").length > 0 &&
        this.controlsByKind(subject, "hue_sat").length > 0
      );
    },

    exportedAtFor(deviceId) {
      const status = this.exportStatusFor(deviceId);
      return status ? status.exported_at : null;
    },

    // Since 2026-11-08 the tile's pill compares with the project file read
    // in on the export screen, not with `exported_at` - see
    // `exportPlanChangedOwners`. Before a file is read: no pill.
    changedSinceExport(deviceId) {
      return this.exportOwnerChanged("d", deviceId);
    },

    // Group counterparts of the two above (final fix pass, review finding
    // Important #1) - used by the export tab's group table, never by the
    // group tile in the devices grid: that tile deliberately shows no
    // export footer at all (see the group-tile markup comment in
    // `index.html`), so the export tab's group table (`index.html`) is
    // where a group's own "changed since export" pill lives instead -
    // the tile has none to keep in sync with this.
    groupExportedAtFor(groupId) {
      const status = this.groupExportStatusFor(groupId);
      return status ? status.exported_at : null;
    },

    groupChangedSinceExport(groupId) {
      return this.exportOwnerChanged("g", groupId);
    },

    // The tile's export line names the project file read in on the export
    // screen, never a ZIP download (2026-11-08): nothing before a file is
    // read, "matches" when the device's entries are all unchanged, and
    // nothing when they differ - the pill beside it says that.
    exportHintFor(deviceId) {
      if (!this.exportCompared() || this.changedSinceExport(deviceId)) {
        return "";
      }
      return t("web.devices.export_matches_file");
    },

    // Classes for the tile's color stripe (style.css, `.device-card`) - a
    // function instead of an inline expression in index.html, because two
    // conditions (online AND changed) come together here.
    deviceCardClass(device) {
      return {
        "is-offline": !this.isOnline(device),
        "is-changed": this.isOnline(device) && this.changedSinceExport(device.id),
        "is-removing": this.isRemoving(device),
      };
    },

    // The badge on a tile's category icon (design 2026-09-11, section 5.3).
    // `null` hides it: a device whose transport is unknown gets no badge
    // rather than a guessed one. Zigbee joined the map with the Zigbee
    // source design (2026-09-12, section 3.3). The map is the only place a
    // transport meets its symbol - index.html just renders what this returns.
    transportBadge(device) {
      const symbols = { thread: "i-transport-thread", ip: "i-transport-ip", zigbee: "i-transport-zigbee" };
      const symbol = symbols[device.transport];
      if (!symbol) return null;
      return { symbol, label: t("web.devices.transport_" + device.transport) };
    },

    // Short list for the device view: only the functional signals
    // (`signal.functional`, from `profiles.relevance.is_functional`),
    // and only the first few of those - the full tree (including
    // the expert block) lives in the signal modal. The cap still applies
    // even though the functional set is small for the two devices known
    // so far (5 and 17 respectively): a device with more functional
    // signals than fit here is not excluded by this rule.
    //
    // These three helpers used to be called `exportableSignalsFor`/
    // `firstSignalsFor`/`remainingSignalCount`, filtered on `exportable`
    // instead of `functional`, with the heading next to it reading
    // "Signals (start of the list)" (Review-Fix Fix 9, 2026-09-03):
    // `exportable` only answers whether a value TECHNICALLY fits a Loxone
    // input, not whether anyone WANTS it - a plug socket has 110
    // exportable signals, including network and device details, but only
    // 5 functional ones. Since `signal.functional` answers that directly
    // (instead of a guessed order), the short list can be honestly named
    // again.
    FUNCTIONAL_PREVIEW_LIMIT: 6,

    functionalSignalsFor(deviceId) {
      const signals = this.signalsByDevice[deviceId];
      return signals ? signals.filter((signal) => signal.functional) : [];
    },

    // The cluster by which the tile recognizes the battery level. The
    // number stands here instead of a title check: the title can be
    // freely renamed by the user ("Battery", "Juice"), the cluster cannot.
    POWER_SOURCE_CLUSTER: 47,

    // The device's battery level, or null. Since the cluster rank list
    // (design 2026-09-07, section 6) it gets its own footer line: with
    // rank 90 it sits behind all sixteen other functional signals of the
    // button and would thereby drop out of the six preview rows - it
    // would no longer be visible on the tile at all. That is the price of
    // the rank list, and this is the offsetting entry.
    //
    // With several PowerSource signals (a composite device, or a bridge
    // with two batteries under one record), `.find()` deliberately
    // returns only ONE - the top-ranked one, deterministically, because
    // the list arrives sorted. The tile shows only one footer line
    // anyway, more would be no gain there. `previewSignalsFor` does NOT
    // rely on this one signal for that, though, but excludes the whole
    // cluster - otherwise a second PowerSource signal would sneak back
    // into the value grid through the back door.
    batterySignalFor(deviceId) {
      const signals = this.signalsByDevice[deviceId];
      if (!signals) {
        return null;
      }
      return (
        signals.find(
          (signal) => signal.functional && signal.cluster_id === this.POWER_SOURCE_CLUSTER,
        ) || null
      );
    },

    // The functional signals WITHOUT the battery level - the set from
    // which the preview rows and the "+ N more" counter are built.
    //
    // **The reasoning changed during the merge, the rule did not.**
    // Originally this filter kept the battery out of the PRIMARY SIGNAL
    // (design 2026-09-07): with rank 90 it stood at the front in the
    // header line, even though a button is not named after its battery
    // level. The primary signal no longer exists since the design
    // "device tile without a primary signal" - all signals sit at equal
    // rank in the value grid. The filter is nonetheless still needed, for
    // the opposite reason: the rank list pushes the battery to the END,
    // and on a device with more than six functional signals (the button
    // has seventeen) it thereby drops out of the preview rows. Without
    // its own footer line the battery level would no longer be visible on
    // the tile at all - on a device that dies on exactly that.
    //
    // That the preview and the counter come from the SAME set remains
    // the trick: the counter can never count the battery twice (it is
    // missing from both terms). A special rule in two places would be the
    // same statement twice - and in the first design one of them was
    // forgotten ("+ 11 more" on a tile that showed seven of 17 signals).
    //
    // Filtering happens by cluster, not by the key from
    // `batterySignalFor`: with two PowerSource signals that returns only
    // the first, a key comparison would leave the second in the value
    // grid - and at its very start, because the rank list ranks both the
    // same.
    previewSignalsFor(deviceId) {
      return this.functionalSignalsFor(deviceId).filter(
        (signal) => signal.cluster_id !== this.POWER_SOURCE_CLUSTER,
      );
    },

    firstSignalsFor(deviceId) {
      return this.previewSignalsFor(deviceId).slice(0, this.FUNCTIONAL_PREVIEW_LIMIT);
    },

    remainingSignalCount(deviceId) {
      return Math.max(
        0,
        this.previewSignalsFor(deviceId).length - this.FUNCTIONAL_PREVIEW_LIMIT,
      );
    },

    // --- Category, rooms, sorting --------------------------------------------

    // The translated name of the category. The API only returns the
    // identifier ("socket"), so the search below can compare against the
    // text the operator actually sees - in German "Steckdose", in English
    // "socket".
    //
    // Serves a GROUP unchanged: a group carries `category` under the same
    // name and with the same vocabulary (`profiles.categories`), because
    // its category is the one its first member fixed (design 2).
    categoryLabel(device) {
      return t("web.devices.category." + (device.category || "other"));
    },

    // A device's room in the encoding of `roomFilter`: "" instead of
    // null/undefined. One place, so the conversion does not live
    // separately in four helpers, one of which might eventually do it
    // differently.
    //
    // Serves a GROUP unchanged too, and that is not a coincidence worth
    // papering over with a second helper: a group's room is its OWN
    // column, free text with NULL for "no room", exactly like a device's
    // (design 4.1). It is deliberately NOT derived from the members - a
    // derived room would move a group on its own the moment one lamp is
    // re-roomed, and nobody would learn why (design 6).
    roomKeyOf(device) {
      return device.room || "";
    },

    // All rooms with their count, "No room" right at the end. `key` is the
    // value `roomFilter` takes on ("" for no room), `label` the displayed
    // text.
    //
    // Groups count towards a chip just as devices do: the grid below shows
    // both, and a chip whose number disagreed with what appears under it
    // would be worse than no number at all.
    roomChips() {
      const counts = new Map();
      for (const subject of [...this.devices, ...this.groups]) {
        const key = this.roomKeyOf(subject);
        counts.set(key, (counts.get(key) || 0) + 1);
      }
      return sortRoomKeys([...counts.keys()]).map((key) => ({
        key,
        label: key === "" ? t("web.devices.room_none") : key,
        count: counts.get(key),
      }));
    },

    // The named rooms a room `<select>` offers between its "No room" and
    // "+ New room…" options, in the order every room list uses. One list
    // for the commissioning card and for every Zigbee row, so a room
    // created in one place is offered in the other on the next render.
    roomSelectOptions() {
      return this.roomChips()
        .filter((chip) => chip.key !== "")
        .map((chip) => chip.key);
    },

    // What a room `<select>` and its new-room field amount to, in the
    // encoding the API expects: a room name, or "" for no room.
    // `NEW_ROOM_CHOICE` stands for whatever was typed into the field
    // behind it - "" while nothing has been.
    resolveRoomChoice(choice, typed) {
      return choice === NEW_ROOM_CHOICE ? String(typed ?? "").trim() : String(choice ?? "").trim();
    },

    // The bar does not show at all as long as not a single device or group
    // carries a room: with three devices and no room it would be a line of
    // noise above a list that fits in one glance anyway.
    hasAnyRoom() {
      return [...this.devices, ...this.groups].some((subject) => Boolean(subject.room));
    },

    // Does the search term match this device? Compared against name,
    // translated category name, and room name. A GROUP goes through here
    // unchanged - it carries all three fields under the same names, which
    // is exactly why `visibleGroups()` below does not reimplement the
    // predicate (design 6: same search as the device tile).
    matchesSearch(device) {
      const needle = this.deviceSearch.trim().toLocaleLowerCase();
      if (!needle) {
        return true;
      }
      const haystack = [device.label, this.categoryLabel(device), this.roomKeyOf(device)]
        .join(" ")
        .toLocaleLowerCase();
      return haystack.includes(needle);
    },

    // The visible devices: room chip and search field act TOGETHER (AND).
    // A search therefore only applies within the selected room - the case
    // of "no match here, but next door" is caught by `hitsOutsideRoom()`
    // below.
    visibleDevices() {
      return this.devices.filter(
        (device) =>
          (this.roomFilter === null || this.roomKeyOf(device) === this.roomFilter) &&
          this.matchesSearch(device),
      );
    },

    // The visible groups: the SAME predicate as `visibleDevices()`, on the
    // other list. Deliberately not a second implementation of it - the two
    // halves of one grid must not start filtering differently, and
    // `roomKeyOf`/`matchesSearch` already serve a group unchanged (see
    // their comments).
    visibleGroups() {
      return this.groups.filter(
        (group) =>
          (this.roomFilter === null || this.roomKeyOf(group) === this.roomFilter) &&
          this.matchesSearch(group),
      );
    },

    // How many devices AND groups the search term matches OUTSIDE the
    // selected room. Only relevant when nothing is left within the room
    // itself - otherwise the note would be a distraction. Groups belong in
    // this count for the same reason they belong in the chip count: the
    // "show all rooms" link it offers reveals both.
    hitsOutsideRoom() {
      if (this.roomFilter === null || !this.deviceSearch.trim()) {
        return 0;
      }
      return [...this.devices, ...this.groups].filter(
        (subject) => this.roomKeyOf(subject) !== this.roomFilter && this.matchesSearch(subject),
      ).length;
    },

    clearRoomFilter() {
      this.roomFilter = null;
    },

    // Finding 2 (2026-09-05): falls back to "All" if the room currently
    // being filtered on has disappeared through a write - the last device
    // of a room moved to another room via the tile menu, or the room
    // renamed/merged. Without this, `roomFilter` stayed on a name
    // `roomChips()` no longer returns: no tile visible anymore, no chip
    // active anymore, and the rename pencil (which only hangs off
    // `roomFilter`) still there but pointing at nothing (404 on click).
    //
    // For "All" (`null`) there is nothing to do - nothing is filtered
    // there anyway, `roomChips()` knows no chip at all for this value
    // (see there), so the `some(...)` call below would never find a match
    // and would just harmlessly set `null` again.
    //
    // "No room" (`""`) MUST run through the rest of the method (finding
    // 2, re-review 2026-09-05, tightens the original version of this fix):
    // that is the filter in which someone assigns one unsorted device
    // after another to a room, and that is exactly what makes the
    // "No room" chip disappear from `roomChips()` once the last
    // device-without-a-room has been given one - `counts.has("")` then
    // becomes false (see there). Without this fix, `roomFilter` stayed on
    // `""`: no chip active anymore, no tile visible anymore, a misleading
    // empty-state note, no way out link. The `roomChips().some(...)`
    // comparison below already handles `""` correctly, with no special
    // case at all - it simply returns `false` for `""` once no device is
    // left without a room.
    //
    // One place instead of at each write site individually (`saveRoom`,
    // `commitRenameRoom`) - both call this instead of duplicating the
    // check.
    reconcileRoomFilter() {
      if (this.roomFilter === null) {
        return;
      }
      if (!this.roomChips().some((chip) => chip.key === this.roomFilter)) {
        this.roomFilter = null;
      }
    },

    // The devices, grouped by room and sorted within a room: first by
    // category rank (all plug sockets together, then all pushbuttons),
    // then alphabetically by name within that.
    //
    // NOT related to the device GROUPS of the 2026-09-10 design, despite
    // the name: a "group" here is a room section of the device grid, and
    // the `group` in the `x-for` over this function in index.html is one
    // of those. The device groups live in `groups`/`visibleGroups()` and
    // render as tiles of their own. The two names met by accident; this
    // one is the older, and renaming it would touch every room test.
    //
    // `localeCompare` instead of `<`: otherwise "Émile" would land
    // behind "Zurich", because the code point of "É" comes after that of
    // "Z".
    //
    // With a selected room, exactly one group results, and its `title`
    // stays empty - there is nothing to distinguish, and a heading above
    // the single group would duplicate the chip bar.
    deviceGroups() {
      const byRoom = new Map();
      for (const device of this.visibleDevices()) {
        const key = this.roomKeyOf(device);
        if (!byRoom.has(key)) {
          byRoom.set(key, []);
        }
        byRoom.get(key).push(device);
      }
      const sortDevices = (devices) =>
        [...devices].sort(
          (a, b) =>
            (a.category_rank ?? 99) - (b.category_rank ?? 99) ||
            a.label.localeCompare(b.label),
        );
      const groups = [...byRoom.keys()]
        .filter((key) => key !== "")
        .sort((a, b) => a.localeCompare(b))
        .map((key) => ({ key, title: key, devices: sortDevices(byRoom.get(key)) }));
      if (byRoom.has("")) {
        groups.push({
          key: "",
          title: t("web.devices.room_none"),
          devices: sortDevices(byRoom.get("")),
        });
      }
      // With a selected room there is only one group - its heading would
      // duplicate the active chip right above it.
      if (this.roomFilter !== null) {
        return groups.map((group) => ({ ...group, title: "" }));
      }
      return groups;
    },

    // --- Change a device's room ---------------------------------------

    // Sends ONLY the room. A `label` sent along with it would run
    // `rename_device` and set `updated_at` - the device would afterwards
    // show as "changed since export" even though the room does not end up
    // in any template (design 3.3).
    //
    // `value` is already in the same encoding as `roomFilter`: "" means
    // "no room", and that is exactly what the API also expects for
    // "remove room". No conversion at this point.
    //
    // Shared with `saveGroupRoom` - the two used to be near-verbatim
    // copies (collection segment, error field, that is genuinely all that
    // differs), and the copy had already drifted once: `saveGroupRoom`
    // re-added its OWN `finally { reconcileRoomFilter() }` instead of
    // reusing this one (review finding, 2026-09-11). One implementation
    // means the next fix to this write path only has to be made here.
    // `collection` is the URL segment ("devices" or "groups"), `errorField`
    // the state property a failure is shown through (`deviceActionError`
    // or `groupActionError`) - both callers pass their own literal
    // strings, not a value computed from `entity`, so this stays a
    // two-line diff to read at each call site.
    async saveEntityRoom(entity, collection, value, errorField) {
      this[errorField] = null;
      try {
        const updated = await this.request("PATCH", `/api/${collection}/${entity.id}`, {
          room: value,
        });
        Object.assign(entity, updated);
      } catch (error) {
        this[errorField] = t("web.devices.room_save_error", { message: error.message });
      } finally {
        // Even on failure: if a failed write leaves a room empty, the
        // filter must not stay stuck on a room that no longer exists.
        // Applies to both kinds of tile - `roomChips()` counts groups too.
        this.reconcileRoomFilter();
      }
    },

    async saveRoom(device, value) {
      await this.saveEntityRoom(device, "devices", value, "deviceActionError");
    },

    // Finding 3 (review from 2026-09-05): a native `<details>` does not
    // return focus when closing - the entry the user just activated
    // disappears from the rendered tree along with its focus (only the
    // content behind `<summary>` gets hidden, see index.html), and Tab
    // afterwards starts over again at the very top of the document. `el`
    // is any element WITHIN the menu - an entry, the input field, or the
    // `<details>` itself for the outside-click/Escape guards -
    // `closest("details")` finds the same element in every case.
    // `<summary>` always stays rendered when closing, so it is always a
    // valid focus target. One function instead of a separate focus call
    // at each of the five close handlers in index.html - exactly the
    // repetition finding 1 already got wrong once for `newRoomFor`.
    //
    // Finding 1 (re-review 2026-09-05): the unconditional focus call above
    // hit not only the actual close paths, but also Alpine's `outside`
    // listener, which sits on `document` in the bubble phase - i.e. AFTER
    // the browser has already focused the clicked outside entry point on
    // mousedown. Measured in a real browser: with the tile menu open,
    // clicked into the search field, `document.activeElement` was
    // afterwards `SUMMARY` instead of the search field - the keyboard went
    // to a `<summary>` somewhere in the device grid, and the user would
    // have had to click a second time. The same applies to `.window`
    // Escape: pressing Escape while typing in a completely unrelated field
    // yanks focus to an open kebab elsewhere, and because `focus()`
    // scrolls its target node into view, the page even jumps back to that
    // tile. `hadFocus` records whether focus was even inside the menu
    // BEFORE closing (keyboard operation: an entry activated, Escape in
    // the field/menu) - only then may `closeTileMenu` redirect it. On an
    // outside click it is never inside the menu, the call is skipped, and
    // the browser leaves the targeted element alone. `preventScroll`
    // additionally prevents the jump-back for the remaining, genuinely
    // legitimate case. Do NOT simplify this guard - without it the
    // regression case (click/Escape outside) is back.
    //
    // Finding 4 (re-review 2026-09-05): `closest("details")` returns
    // `null` if `el` (contrary to the assumption above) is ever OUTSIDE a
    // `<details>` - every call today upholds this assumption, but a
    // `TypeError` on dereferencing would silently swallow the rest of the
    // inline expression that `closeTileMenu` sits in. In two places in
    // index.html, `saveRoom(...)` follows in the SAME line - a throw here
    // would discard the user's room assignment without a trace, instead of
    // just missing the (otherwise superfluous) focus call. `?.` makes the
    // failure harmless instead of dragging the sibling call down with it.
    closeTileMenu(el) {
      const menu = el.closest("details");
      const hadFocus = menu?.contains(document.activeElement);
      if (menu) menu.open = false;
      if (hadFocus) menu.querySelector("summary").focus({ preventScroll: true });
    },

    // Shared with `beginNewGroupRoom`/`commitNewGroupRoom`: `key` is a
    // device id for a device tile, a group's SUBJECT string ("g3") for a
    // group tile (see `beginNewGroupRoom`'s own comment for why a bare
    // group id would not do - `newRoomFor` is the one field both kinds of
    // tile share).
    beginNewRoomAt(key) {
      this.newRoomFor = key;
      this.newRoomDraft = "";
    },

    beginNewRoom(device) {
      this.beginNewRoomAt(device.id);
    },

    // Shared with `commitNewGroupRoom`: reads the typed name and closes
    // the field immediately either way, then saves through whichever of
    // `saveRoom`/`saveGroupRoom` the caller binds as `save` - so this
    // function does not itself need to know which kind of tile it runs
    // for.
    async commitNewRoomWith(save) {
      const name = this.newRoomDraft.trim();
      this.newRoomFor = null;
      this.newRoomDraft = "";
      if (name) {
        await save(name);
      }
    },

    async commitNewRoom(device) {
      await this.commitNewRoomWith((name) => this.saveRoom(device, name));
    },

    // Renaming happens INLINE, like every other edit in this UI (device
    // name, signal title): the pencil turns the heading into an input
    // field. A `window.prompt` would have been less markup, but would
    // look different in every browser and would be the only dialog in a
    // view that otherwise does without.
    beginRenameRoom(room) {
      this.renamingRoom = room;
      this.renameDraft = room;
    },

    cancelRenameRoom() {
      this.renamingRoom = null;
      this.renameDraft = "";
    },

    // The confirmation before merging, by contrast, stays a native
    // dialog - the one deliberate difference from renaming itself.
    // Merging is rare and irreversible: afterwards no one knows anymore
    // which device used to be in which of the two rooms. A modal dialog
    // is the honest brake for exactly this kind of action; a banner you
    // can dismiss without having read it would not be.
    //
    // Whether the target name is already taken is decided by the UI, not
    // the server: it already has the device list, a second request just
    // for this piece of information would be superfluous.
    async commitRenameRoom() {
      const room = this.renamingRoom;
      if (room === null) {
        // Enter already saved and closed the field; the subsequent `blur`
        // lands here and has nothing left to do.
        return;
      }
      const name = this.renameDraft.trim();
      if (!name || name === room) {
        this.cancelRenameRoom();
        return;
      }
      // A group is as much a room carrier as a device (design 6, `roomChips()`
      // above) - checking `this.devices` alone missed a target name that
      // exists only on a group and renamed INTO it without ever asking:
      // exactly the merge the confirmation below exists to catch (review
      // finding, final fix pass).
      const exists = [...this.devices, ...this.groups].some((subject) => subject.room === name);
      if (exists && !window.confirm(t("web.devices.room_rename_merge_confirm"))) {
        // Field stays open: declining the confirmation means "not like
        // this", not "forget what I typed".
        return;
      }
      this.cancelRenameRoom();
      this.deviceActionError = null;
      try {
        await this.request("POST", "/api/rooms/rename", { from: room, to: name });
        if (this.roomFilter === room) {
          this.roomFilter = name;
        }
        await this.loadDevices();
        // `Store.rename_room` now writes `device_group.room` too (final
        // fix pass) - without this reload the chip bar and every group
        // tile would keep showing the OLD room name until the next full
        // refresh, out of step with what the server just committed.
        await this.loadGroups();
        // Normally a no-op (thanks to the line above, the filter already
        // points at `name`) - but kicks in if a merge resulted in no
        // device carrying `name` at all in the end (see
        // `reconcileRoomFilter`, finding 2).
        this.reconcileRoomFilter();
      } catch (error) {
        this.deviceActionError = t("web.devices.room_rename_error", { message: error.message });
      }
    },

    // ---------------------------------------------------------------------
    // Groups: renaming, room, deleting, and the create/edit dialog
    // (design 2026-09-10, section 6)
    // ---------------------------------------------------------------------

    /** Renamed INLINE through the tile's name field, exactly like a
     * device's (`saveLabel`) - no kebab entry and no dialog for it. The
     * group tile is the device tile, and an edit that works one way on one
     * tile and another way on its neighbour would be the gratuitous
     * difference the design warns against. Thin wrapper around the shared
     * `saveEntityLabel` (see there, next to `saveLabel`) - the group and
     * device paths differ only in the draft map, the collection segment,
     * and which field carries a failure. */
    async saveGroupLabel(group) {
      await this.saveEntityLabel(group, this.groupLabelDrafts, "groups", "groupActionError");
    },

    /** The group's own room, same encoding as a device's: "" is the value
     * the API takes for "remove the room" (design 4.1). Thin wrapper around
     * the shared `saveEntityRoom` (see there, next to `saveRoom`). */
    async saveGroupRoom(group, value) {
      await this.saveEntityRoom(group, "groups", value, "groupActionError");
    },

    /** `newRoomFor` holds a device id for a device tile and a group's
     * SUBJECT string ("g3") for a group tile - never a bare group id. Both
     * kinds of tile share the one field (only one new-room text box may be
     * open at a time, see index.html), and a group id and a device id are
     * both small integers: with bare ids, opening the box on group 4 would
     * open it on device 4 as well. The subject string cannot collide,
     * because every comparison in the markup uses `===`. Thin wrapper
     * around the shared `beginNewRoomAt` (see there, next to
     * `beginNewRoom`). */
    beginNewGroupRoom(group) {
      this.beginNewRoomAt(this.groupSubject(group));
    },

    /** Thin wrapper around the shared `commitNewRoomWith` (see there, next
     * to `commitNewRoom`), bound to `saveGroupRoom` instead of `saveRoom`. */
    async commitNewGroupRoom(group) {
      await this.commitNewRoomWith((name) => this.saveGroupRoom(group, name));
    },

    /** The confirmation names what stops resolving afterwards: the group's
     * keys go with it, so a virtual output in an already patched Loxone
     * project points at a key that answers 404 from then on (design 4.3).
     * Same stance as `removeDevice` - the text names the key prefix and the
     * template file up to the id, not the full file name, whose second
     * half comes from a normalisation rule that lives in Python
     * (`export.documents.filename_for`) and must not be reimplemented
     * here. */
    async removeGroup(group) {
      const confirmed = window.confirm(
        t("web.groups.delete_confirm", { label: group.label, id: group.id }),
      );
      if (!confirmed) {
        return;
      }
      this.groupActionError = null;
      try {
        await this.request("DELETE", `/api/groups/${group.id}`);
        this.groups = this.groups.filter((entry) => entry.id !== group.id);
        delete this.controlsBySubject[this.groupSubject(group)];
        // A control modal standing open over the group that just went away
        // would become an empty box behind the `x-if` guard - the same
        // reasoning as in `removeDevice`, and checked against this group so
        // a modal over a DIFFERENT subject does not close with it.
        if (this.controlModalDevice === this.groupSubject(group)) {
          this.closeControlModal();
        }
        this.reconcileRoomFilter();
      } catch (error) {
        // NOT `web.devices.remove_error` ("Could not remove device") - that
        // text was a copy-paste leftover from `removeDevice` and told the
        // user a DEVICE could not be removed on a failed GROUP delete, in
        // both languages (review finding, 2026-09-11).
        this.groupActionError = t("web.groups.delete_error", { message: error.message });
      }
    },

    // --- The create/edit dialog ---------------------------------------------

    openGroupCreate() {
      this.groupDraft = { id: null, label: "", room: "", memberIds: [], roomTouched: false };
      this.groupDialogError = null;
      // `$nextTick` for the same reason as in `openSignalsModal`:
      // `showModal()` puts the initial focus on the first focusable
      // element IN the dialog, and with `x-if` content that element does
      // not exist until Alpine has built it.
      this.$nextTick(() => this.$refs.groupDialog.showModal());
    },

    /** Editing touches the MEMBERS only. Name and room are edited on the
     * tile itself (the name field, the kebab's room list), so the dialog
     * does not offer a second way to do the same thing. */
    openGroupMembers(group) {
      this.groupDraft = {
        id: group.id,
        label: group.label,
        room: group.room || "",
        memberIds: [...group.member_ids],
        roomTouched: true,
      };
      this.groupDialogError = null;
      this.loadOutputs(this.outputSubject("g", group.id));
      this.$nextTick(() => this.$refs.groupDialog.showModal());
    },

    /** Closes via `close()`, so the `@close` handler in index.html stays
     * the one place that resets the draft - the same rule the two modals
     * above follow. */
    closeGroupDialog() {
      this.$refs.groupDialog.close();
    },

    /** Every device, by name, regardless of the room filter and the search
     * term: a group may well span two rooms, and a candidate list that
     * silently obeyed the filter behind the dialog would hide exactly the
     * lamp someone opened the dialog to add. */
    groupCandidates() {
      return [...this.devices].sort((a, b) => a.label.localeCompare(b.label));
    },

    /** The candidates by room, in the room chips' order (`sortRoomKeys`), so
     * a lamp is found where it hangs. Every candidate sits in exactly one
     * section, in label order.
     *
     * Deliberately NOT filtered by the draft's kind. Once the first pick
     * fixes it, devices of another kind stay in their room, greyed out and
     * unpickable (`groupCandidateState`) - decided on the design canvas,
     * because a list that removed them would hide the one thing that had
     * just happened. */
    groupCandidateSections() {
      const byRoom = new Map();
      for (const device of this.groupCandidates()) {
        const key = this.roomKeyOf(device);
        if (!byRoom.has(key)) {
          byRoom.set(key, []);
        }
        byRoom.get(key).push(device);
      }
      return sortRoomKeys([...byRoom.keys()]).map((key) => ({
        key,
        label: key === "" ? t("web.devices.room_none") : key,
        devices: byRoom.get(key),
      }));
    },

    /** The pill above the list: the kind the draft is locked to and how many
     * devices are picked. Empty while a NEW group has no kind yet; an emptied
     * EXISTING group still names its stored kind (`groupDraftCategory`). */
    groupKindSummary() {
      const category = this.groupDraftCategory();
      if (category === null) {
        return "";
      }
      return t("web.groups.kind_selected", {
        category: this.categoryLabel({ category }),
        count: this.groupDraft.memberIds.length,
      });
    },

    /** Empties the selection. For a new group that also lifts the kind lock,
     * which only ever came from the first pick; an existing group keeps its
     * stored kind, because the server refuses a foreign member for an
     * emptied group too (design 2). The room follows the same rule as a
     * pick: a prefilled room follows the members, a typed one stays. */
    clearGroupMembers() {
      this.groupDraft.memberIds = [];
      if (!this.groupDraft.roomTouched) {
        this.groupDraft.room = this.groupRoomSuggestion();
      }
    },

    /** Why the save button is disabled, or "" when it is not. The button's
     * `disabled` reads this same helper, so the sentence beside it and the
     * state cannot disagree - a disabled button that says nothing is the
     * silent failure Spec 8.1 is about. Editing an existing group may save
     * any member list, including an empty one, so there is never a reason
     * there. */
    groupDialogBlockedReason() {
      if (this.groupDraft.id !== null) {
        return "";
      }
      const hasLabel = this.groupDraft.label.trim() !== "";
      const hasMember = this.groupDraft.memberIds.length > 0;
      if (!hasLabel && !hasMember) {
        return t("web.groups.blocked_name_and_member");
      }
      if (!hasLabel) {
        return t("web.groups.blocked_name");
      }
      if (!hasMember) {
        return t("web.groups.blocked_member");
      }
      return "";
    },

    /**
     * The category the draft is locked to, or null while it is still open.
     *
     * When EDITING, that is the group's own stored category, not the first
     * member's: the category is stored precisely so that an empty group
     * still knows what it accepts (design 2), and the server refuses a
     * foreign member for an emptied group just as it does for a full one.
     * Reading the first draft member instead would unlock every category
     * the moment someone unticks all of them, and the refusal would then
     * arrive as a 400 from the server instead of as a greyed-out entry.
     */
    groupDraftCategory() {
      if (this.groupDraft.id !== null) {
        const group = this.groups.find((entry) => entry.id === this.groupDraft.id);
        if (group) {
          return group.category;
        }
      }
      const first = this.devices.find((device) => device.id === this.groupDraft.memberIds[0]);
      return first ? first.category : null;
    },

    /** Whether this device can be ticked, and if not, why. The first pick
     * fixes the category; everything of another kind is then disabled WITH
     * the reason on the entry, never silently (design 6) - a tick that does
     * nothing and says nothing is the failure Spec 8.1 is about. */
    groupCandidateState(device) {
      const category = this.groupDraftCategory();
      if (category === null || category === device.category) {
        return { disabled: false, reason: "" };
      }
      return {
        disabled: true,
        reason: t("web.groups.other_category", { category: this.categoryLabel(device) }),
      };
    },

    toggleGroupMember(device) {
      if (this.groupCandidateState(device).disabled) {
        return;
      }
      const ids = this.groupDraft.memberIds;
      this.groupDraft.memberIds = ids.includes(device.id)
        ? ids.filter((id) => id !== device.id)
        : [...ids, device.id];
      // Prefilled from the members while they agree on a room, and the
      // user's from the first keystroke in the field on (design 6).
      if (!this.groupDraft.roomTouched) {
        this.groupDraft.room = this.groupRoomSuggestion();
      }
    },

    /** The members' room, if they all carry the same one - otherwise
     * nothing. Guessing a majority room would put the group somewhere none
     * of its members is, and the field is right there to be filled in. */
    groupRoomSuggestion() {
      const rooms = new Set(
        this.groupDraft.memberIds
          .map((id) => this.devices.find((device) => device.id === id))
          .filter(Boolean)
          .map((device) => this.roomKeyOf(device)),
      );
      return rooms.size === 1 ? [...rooms][0] : "";
    },

    /** Create, or replace the member list of an existing group.
     *
     * The member list goes out as a WHOLE (`PUT`), not as add/remove per
     * device: the command list is recomputed after every change
     * anyway, and two single removals would pass through an intermediate
     * state nobody asked for, including keys that briefly vanish and come
     * back (design 5).
     */
    async saveGroupDialog() {
      this.groupDialogError = null;
      this.groupDialogBusy = true;
      try {
        let groupId = this.groupDraft.id;
        if (groupId === null) {
          const created = await this.request("POST", "/api/groups", {
            label: this.groupDraft.label.trim(),
            room: this.groupDraft.room.trim(),
            member_ids: this.groupDraft.memberIds,
          });
          groupId = created.id;
        } else {
          await this.request("PUT", `/api/groups/${groupId}/members`, {
            member_ids: this.groupDraft.memberIds,
          });
        }
        await this.loadGroups();
        // The command list has changed - see `loadGroupControls`. Reloaded
        // for ALL groups, not only this one: a device that just joined here
        // may have been removed from another group's list in the same
        // breath, and on creation there is no new id at hand anyway.
        await this.loadAllGroupControls();
        // A membership change can add or remove `g{id}_lumitech`, which
        // moves other rows between the functional and expert groups
        // (design 4.2) - reload so the dialog's own Outputs part reflects
        // that without having to be closed and reopened first.
        await this.loadOutputs(this.outputSubject("g", groupId));
        this.closeGroupDialog();
      } catch (error) {
        // The server's `detail` verbatim: it already names the offending
        // device and both categories ("device 4 is a socket, the group
        // takes light"). A generic sentence in its place would throw away
        // the only part that says what to do next (Spec 8.1).
        this.groupDialogError = error.message;
      } finally {
        this.groupDialogBusy = false;
      }
    },

    // Signal modal: "Functional" shows immediately what `is_functional`
    // classifies as intentional; "Expert" stays collapsed until the user
    // expands the `<details>` in the modal (until 2026-09-05 a global
    // toggle did this for all devices at once)
    // - the same data basis as above, just unfiltered on the respective
    // opposite condition. Neither list reimplements the relevance rule
    // itself: both only read `signal.functional`, which the API already
    // delivers ready-made (`api.devices._signal_out`).
    expertSignalsFor(deviceId) {
      const signals = this.signalsByDevice[deviceId];
      return signals ? signals.filter((signal) => !signal.functional) : [];
    },

    // All groups of the signals view as one list (review fix 6,
    // phase 6 follow-up): before this, the signal row template in
    // index.html appeared twice, byte-identical except for
    // `functionalSignalsFor` versus `expertSignalsFor` - 51 duplicated
    // lines that had to be touched twice on every change, with nothing
    // to notice if they drifted apart. In the template, `collapsible` now
    // only controls the `<details>`'s initial state (endpoint groups
    // open, expert closed, see `x-init` in index.html) - the rest (row
    // markup) is identical for all groups. The first sentence above
    // has applied twice over since the modal rework: there, all groups
    // even share the same `<details>` markup, not just the same row
    // template.
    //
    // The groups of the signal modal: one per endpoint, then the
    // expert block (design 2026-09-07, section 7.4).
    //
    // The order of the endpoint groups follows the cluster rank list,
    // without any sorting happening here: `functionalSignalsFor` already
    // arrives sorted, and this loop adopts the order of each endpoint's
    // FIRST occurrence. On the button, "Device" (battery only) therefore
    // comes last, even though it is endpoint 0.
    //
    // `group.key` stays stable across redraws ("ep1", "expert") -
    // that is a precondition for the `x-init="$el.open = !group.collapsible"`
    // in the markup: if the key were unstable, Alpine would rebuild the
    // node and silently collapse an open group again.
    signalGroupsFor(deviceId) {
      const groups = [];
      const byEndpoint = new Map();
      for (const signal of this.functionalSignalsFor(deviceId)) {
        let group = byEndpoint.get(signal.endpoint);
        if (!group) {
          group = {
            key: "ep" + signal.endpoint,
            title: signal.endpoint_label,
            subtitle: t("web.signals.group_endpoint_subtitle", { endpoint: signal.endpoint }),
            collapsible: false,
            signals: [],
          };
          byEndpoint.set(signal.endpoint, group);
          groups.push(group);
        }
        group.signals.push(signal);
      }
      // Stays ONE group: breaking 156 signals up across all endpoints
      // produced only more headings, not more overview.
      groups.push({
        key: "expert",
        title: t("web.signals.group_expert"),
        subtitle: "",
        collapsible: true,
        signals: this.expertSignalsFor(deviceId),
      });
      return groups;
    },

    // --- Occupancy hold time (design 2026-10-01) ----------------------------

    /** The `HoldTime` signal beside an `occupancy` signal - same device,
     * same endpoint - or `null`. The occupancy itself is `<ep>/1030/0`,
     * the hold time `<ep>/1030/3`, in seconds. */
    holdTimeSignalFor(deviceId, signal) {
      if (!signal || signal.path !== `${signal.endpoint}/1030/0`) {
        return null;
      }
      const signals = this.signalsByDevice[deviceId] || [];
      return signals.find((other) => other.path === `${signal.endpoint}/1030/3`) || null;
    },

    /** Milliseconds of hold time left, or `null` when there is no running
     * countdown: not occupied, no hold time, no known start, or run out.
     * The start is the LATER of the server's `reported_at` (right after a
     * page reload) and this tab's own `liveSeenAt` (right after a renewed
     * detection, which arrives as the same value 1 again). Reads
     * `nowTick`, so Alpine redraws it every second. */
    holdRemainingMs(deviceId, signal) {
      const holdSeconds = Number(this.liveValueOf(this.holdTimeSignalFor(deviceId, signal)));
      if (!(holdSeconds > 0) || !this.liveValueOf(signal)) {
        return null;
      }
      const served = signal.reported_at ? Date.parse(signal.reported_at) : NaN;
      const seen = this.liveSeenAt[signal.key];
      const startedAt = Math.max(
        Number.isNaN(served) ? -Infinity : served,
        seen === undefined ? -Infinity : seen,
      );
      if (!Number.isFinite(startedAt)) {
        return null;
      }
      const remaining = startedAt + holdSeconds * 1000 - this.nowTick;
      return remaining > 0 ? remaining : null;
    },

    holdChipRunning(deviceId, signal) {
      return this.holdRemainingMs(deviceId, signal) !== null;
    },

    /** "2:41 left" while counting down, otherwise the hold time itself -
     * also when the count ran out while occupancy is still 1: a Matter
     * sensor extends its hold without reporting, and the chip must not
     * claim "0:00" for a room that is still occupied. Empty where there is
     * no hold time to show. */
    holdChipText(deviceId, signal) {
      const holdSignal = this.holdTimeSignalFor(deviceId, signal);
      const holdSeconds = Number(this.liveValueOf(holdSignal));
      if (!holdSignal || !(holdSeconds > 0)) {
        return "";
      }
      const remaining = this.holdRemainingMs(deviceId, signal);
      if (remaining !== null) {
        const seconds = Math.ceil(remaining / 1000);
        const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
        return t("web.devices.hold_left", { time });
      }
      return t("web.devices.hold_time", { duration: this.holdDurationText(holdSeconds) });
    },

    /** 180 -> "3 min", 45 -> "45 s", 90 -> "1:30 min": the way the switch
     * on the sensor states it. Units read the same in both languages. */
    holdDurationText(seconds) {
      const whole = Math.round(seconds);
      if (whole < 60) {
        return `${whole} s`;
      }
      const minutes = Math.floor(whole / 60);
      const rest = whole % 60;
      return rest === 0 ? `${minutes} min` : `${minutes}:${String(rest).padStart(2, "0")} min`;
    },

    liveValueOf(signal) {
      // No signal, no value. `formatValue` turns this into the dash it
      // already shows for `undefined` anyway - the tile displays "-"
      // instead of the expression throwing. See `signalIsFresh` for why
      // `null` arrives here at all.
      if (!signal) {
        return undefined;
      }
      // Direct access, no `hasOwnProperty` - see `isOnline`. This is
      // exactly where the bug was most visible: the values did not move.
      const live = this.liveValues[signal.key];
      return live === undefined ? signal.value : live;
    },

    // Shared with `saveGroupLabel` - the two used to be near-verbatim
    // copies (collection segment, draft map, error field, that is all
    // that differs). `collection` is the URL segment ("devices" or
    // "groups"), `errorField` the state property a failure is shown
    // through (`deviceActionError` or `groupActionError`); both callers
    // pass their own literal strings, not a value computed from `entity`.
    //
    // `saveRoom`/`saveGroupRoom` hold a reference to exactly the entity
    // object passed in and only write into it after the `await`
    // (`Object.assign`, see the comment on `commissionDevice`'s
    // `existingIndex` branch for why that matters) - this function keeps
    // that guarantee.
    async saveEntityLabel(entity, drafts, collection, errorField) {
      const label = (drafts[entity.id] ?? entity.label).trim();
      if (!label || label === entity.label) {
        return;
      }
      this[errorField] = null;
      try {
        const updated = await this.request("PATCH", `/api/${collection}/${entity.id}`, { label });
        Object.assign(entity, updated);
      } catch (error) {
        this[errorField] = t("web.devices.label_save_error", { message: error.message });
      }
    },

    async saveLabel(device) {
      await this.saveEntityLabel(device, this.labelDrafts, "devices", "deviceActionError");
    },

    // The groups this device belongs to, computed BEFORE the confirmation
    // dialog below asks anything: `this.groups` already carries
    // `member_ids` (`GET /api/groups`, loaded at startup and refreshed
    // after every membership change), so this needs no extra request.
    memberOfGroups(device) {
      return this.groups.filter((group) => group.member_ids.includes(device.id));
    },

    // The confirmation names the objects that get orphaned (Spec 9, line
    // "device removed and re-commissioned"; Review-Fix Fix 10,
    // 2026-09-03). It names the key prefix and the two template files -
    // but only up to the device id (`VIU_d12_….xml`), not the full file
    // name: its second half comes from `export.documents.filename_for`,
    // which normalizes the label to ASCII (umlauts, special characters,
    // repeated underscores). Reproducing that rule here in JavaScript
    // would mean maintaining it a second time - exactly the duplication
    // Fix 8 just eliminated elsewhere. The prefix with the device id is
    // unique (see `filename_for`) and is enough to find the file again in
    // Loxone Config.
    async removeDevice(device) {
      // Removing a device is a membership change in every group it
      // belongs to (design 4.3, `register_group_commands`): if it was the
      // last member carrying a light command, that command drops out of
      // the group's command list and the matching "g{n}_…" key answers 404
      // from then on (design 2026-09-13, 3.1; removing one of several
      // members never takes a non-light command away) - a second orphan
      // the confirmation above did not use to mention at all, on top of the device's own "d{id}_" keys. Named
      // here, not silently discovered later in Loxone Config. Appended
      // rather than folded into `web.devices.remove_confirm` itself: a
      // device in no group at all (the common case) must see exactly the
      // careful wording that was already there, with no trailing "and
      // belongs to: " clause naming nothing.
      let confirmText = t("web.devices.remove_confirm", { label: device.label, id: device.id });
      const affectedGroups = this.memberOfGroups(device);
      if (affectedGroups.length > 0) {
        confirmText +=
          "\n\n" +
          t("web.devices.remove_confirm_groups_note", {
            groups: affectedGroups.map((group) => group.label).join(", "),
          });
      }
      if (this.isRemoving(device)) return;
      const confirmed = window.confirm(confirmText);
      if (!confirmed) {
        return;
      }
      this.deviceActionError = null;
      this.deviceForgetOffer = null;
      // Set before the request, not after: the tile says "Removing…" at
      // once and a second click cannot send a second DELETE.
      this.deviceRemovals[device.id] = true;
      let answer;
      try {
        answer = await this.request("DELETE", `/api/devices/${device.id}`);
      } catch (error) {
        delete this.deviceRemovals[device.id];
        if (error.status === 404) {
          // Removed meanwhile - by the removal of another tab, say. Gone is
          // what was asked for.
          await this.afterDeviceRemoved(device);
        } else if (error.status === 503 && error.offer === "forget_only") {
          this.deviceForgetOffer = { id: device.id, label: device.label, reason: error.message };
        } else {
          this.deviceActionError = t("web.devices.remove_error", { message: error.message });
        }
        return;
      }
      if (answer?.removing) {
        // 202: the device did not answer within the bridge's short wait
        // (offline, or a Thread device that needs a session first). The
        // bridge goes on removing it; the tile watches.
        await this.watchDeviceRemoval(device);
        return;
      }
      delete this.deviceRemovals[device.id];
      await this.afterDeviceRemoved(device);
    },

    /** Whether a removal of this device is under way: this tab's own, or one
     * the bridge reports (`removing`). */
    isRemoving(device) {
      return Boolean(this.deviceRemovals[device.id]) || Boolean(device.removing);
    },

    /** The line on a tile being removed. An offline device is the one that
     * takes long - the bridge keeps trying to reach it - and says so. */
    deviceRemovingText(device) {
      return this.isOnline(device) ? t("web.devices.removing") : t("web.devices.removing_offline");
    },

    /** Follows a removal the bridge runs in the background until the device
     * is gone (404) or the removal has ended without it (`removal_error`).
     * One watcher per device; a failed request - a bridge restart, a short
     * network drop - is only a reason to ask again. */
    async watchDeviceRemoval(device) {
      this.deviceRemovals[device.id] = true;
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, DEVICE_REMOVAL_POLL_MS));
        let current;
        try {
          current = await this.request("GET", `/api/devices/${device.id}`);
        } catch (error) {
          if (error.status === 404) {
            delete this.deviceRemovals[device.id];
            await this.afterDeviceRemoved(device);
            return;
          }
          if (error instanceof UnauthorizedError) {
            delete this.deviceRemovals[device.id];
            return;
          }
          continue;
        }
        if (!current.removing) {
          delete this.deviceRemovals[device.id];
          this.devices = this.devices.map((d) => (d.id === current.id ? current : d));
          if (current.removal_error) {
            this.deviceActionError = t("web.devices.remove_error", { message: current.removal_error });
          }
          return;
        }
      }
    },

    /** The second step of a removal the server offered to do without the
     * device's radio (`deviceForgetOffer`): the device leaves the store, the
     * export and Loxone's values, and is never told. The copy beside the
     * button says so. */
    async forgetDeviceLocally(device) {
      if (this.deviceForgetBusy) return;
      this.deviceForgetBusy = true;
      this.deviceActionError = null;
      try {
        await this.request("DELETE", `/api/devices/${device.id}?forget_only=true`);
      } catch (error) {
        this.deviceForgetOffer = null;
        this.deviceActionError = t("web.devices.remove_error", { message: error.message });
        return;
      } finally {
        this.deviceForgetBusy = false;
      }
      this.deviceForgetOffer = null;
      await this.afterDeviceRemoved(device);
    },

    /** Whether the forget-only offer belongs to this tile. */
    deviceForgetOfferFor(device) {
      return this.deviceForgetOffer !== null && this.deviceForgetOffer.id === device?.id;
    },

    deviceForgetOfferText() {
      const offer = this.deviceForgetOffer;
      return offer === null ? "" : t("web.devices.forget_only_offer", { reason: offer.reason, label: offer.label });
    },

    /** What the page does once a device is gone from the bridge, however it
     * was removed. */
    async afterDeviceRemoved(device) {
      try {
        if (!this.removedDeviceIds.includes(device.id)) {
          this.removedDeviceIds.push(device.id);
        }
        this.devices = this.devices.filter((d) => d.id !== device.id);
        delete this.controlsBySubject[device.id];
        delete this.signalsByDevice[device.id];
        // Without this, a dialog would stay open over a device that no
        // longer exists - and the `x-if` guard in the modal would turn it
        // into an empty box for no discernible reason. `close()` is a
        // no-op when the dialog is not even open; the check is there
        // anyway so a modal over a DIFFERENT device does not close along
        // with it.
        if (this.signalsModalDevice === device.id) {
          this.closeSignalsModal();
        }
        // Finding 1 (re-review 2026-09-05): deleting the last device of a
        // filtered room makes its chip disappear from `roomChips()`, but
        // without this call `roomFilter` would stay stuck on the name -
        // no tile visible anymore, no chip active anymore, and (if it was
        // the very last room) even the whole chip bar gone (`hasAnyRoom()`
        // then false, see index.html), so no "All" chip left to come back
        // to either. A plain reload was the only way out.
        // `reconcileRoomFilter` covers exactly that (see there) and is
        // called here for the same reason as in `saveRoom`/
        // `commitRenameRoom`: any write site that can make the filtered
        // room disappear calls it afterward.
        this.reconcileRoomFilter();
        // Removing a device is a membership change like any other (design
        // 4.3): the server drops its rows from every group it belonged to
        // and recomputes those groups' command lists. Without this
        // reload, such a group's tile would keep showing the old member
        // count and offer commands whose keys now answer 404.
        await this.loadGroups();
        await this.loadAllGroupControls();
      } catch (error) {
        this.deviceActionError = t("web.devices.remove_error", { message: error.message });
      }
    },

    /**
     * Sends one command. Unchanged for groups, and that is the whole point
     * of the shared key namespace: a group tile makes exactly the same
     * `POST /api/commands/{key}` call a device tile makes, with the same
     * 404/400/502 semantics, and there is deliberately no group control
     * route (design 5). `device` is only read for its `label` in the toast,
     * which a group carries too.
     */
    async executeCommand(device, command) {
      this.commandBusyKey = command.key;
      const value = command.takes_value ? this.commandValueDrafts[command.key] ?? "" : "1";
      try {
        await this.request("POST", `/api/commands/${command.key}`, { value: String(value) });
        this.showToast(t("web.devices.command_sent", { slug: command.slug, label: device.label }));
      } catch (error) {
        this.showToast(t("web.devices.command_failed", { slug: command.slug, message: error.message }), true);
      } finally {
        this.commandBusyKey = null;
      }
    },

    /**
     * Sends a slider value. Called on RELEASE (`change`), not
     * while dragging: one drag = one radio packet. Thread is slow,
     * and if a click is to prove something, the mapping between
     * input and reaction must stay unambiguous (design 2026-09-07,
     * section 6.5).
     */
    async sendControl(device, command, value) {
      this.commandBusyKey = command.key;
      try {
        await this.request("POST", `/api/commands/${command.key}`, { value: String(value) });
        this.showToast(t("web.devices.command_sent", { slug: command.slug, label: device.label }));
        return true;
      } catch (error) {
        this.showToast(
          t("web.devices.command_failed", { slug: command.slug, message: error.message }),
          true,
        );
        return false;
      } finally {
        this.commandBusyKey = null;
      }
    },

    /**
     * Carries the last SENT slider position forward into `controlDrafts`
     * - via `CONTROL_DRAFT_FIELDS`, keyed on `command.control`, not via a
     * case distinction at each individual binding (finding I-1,
     * closing review 2026-09-08).
     *
     * Without this carry-forward, the slider would show the start value
     * read on open again after the next redraw (e.g. triggered by a click
     * into the color area, which reassigns `controlDrafts` entirely) - a
     * slider position that contradicts the last sent command and is
     * therefore exactly the silent failure the design rules out.
     *
     * `values` carries one entry per field from
     * `CONTROL_DRAFT_FIELDS[command.control]`, in the same order
     * (one value for "percent"/"kelvin", two for "hue_sat"). A
     * control kind outside the mapping (see `unhandledControls`)
     * deliberately carries nothing forward - there is no slider for it
     * whose position could go stale.
     */
    /** What a `setting` control shows: the value set in this dialog, else
     * the one the device last reported. */
    settingValue(subject, command) {
      const draft = this.controlDrafts[command.key];
      if (draft !== undefined) return draft;
      const signal = (this.signalsByDevice[subject] || []).find(
        (entry) => entry.path === command.setting.path,
      );
      const value = signal ? this.liveValueOf(signal) : undefined;
      return value === null ? undefined : value;
    },

    settingValueText(subject, command) {
      const value = this.settingValue(subject, command);
      return value === undefined ? "" : `${Number(value)} ${command.setting.unit}`.trim();
    },

    /** Sends a `setting` value. One the device refuses must not stay on the
     * slider, so a failure falls back to the reported value. */
    async setSetting(subject, command, value) {
      const before = this.controlDrafts;
      this.controlDrafts = { ...before, [command.key]: value };
      if (!(await this.sendControl(this.controlModalDeviceObject(), command, value))) {
        const { [command.key]: _refused, ...rest } = this.controlDrafts;
        this.controlDrafts = rest;
      }
    },

    recordControlDraft(command, ...values) {
      const fields = CONTROL_DRAFT_FIELDS[command.control];
      if (!fields) {
        return;
      }
      const patch = {};
      fields.forEach((field, index) => {
        patch[field] = values[index];
      });
      this.controlDrafts = { ...this.controlDrafts, ...patch };
    },

    /**
     * Hue (degrees) and saturation (percent) into the packed Loxone
     * number that `POST /api/commands/{key}` expects.
     *
     * Why the detour via the Loxone encoding, instead of sending hue/sat
     * directly: the WebUI and Loxone use the same translator
     * (`commands/translate.py`, spec 4.2). A click here thus travels
     * exactly the path Loxone takes later - if it works here, the
     * Loxone path is proven. The price is quantization to whole
     * percent per channel (design 2026-09-07, section 9.1).
     *
     * Brightness is NOT contained in this number - it runs via
     * LevelControl. That is why the value component here is fixed at 1.
     */
    hueSatToLoxone(hue, saturation) {
      // Textbook HSV to RGB with v fixed at 1: brightness is NOT
      // contained in this number, it runs via LevelControl.
      const h = (((hue % 360) + 360) % 360) / 60;
      const s = Math.max(0, Math.min(100, saturation)) / 100;
      const c = s;                                   // chroma at v = 1
      const x = c * (1 - Math.abs((h % 2) - 1));
      const m = 1 - c;                               // white component
      const sectors = [
        [c, x, 0], [x, c, 0], [0, c, x],
        [0, x, c], [x, 0, c], [c, 0, x],
      ];
      const [r, g, b] = sectors[Math.floor(h) % 6].map((channel) =>
        Math.round((channel + m) * 100),
      );
      return r + g * 1000 + b * 1000000;
    },

    /** Converts a click on the color area into hue and saturation
     * and sends it. The area is horizontally hue (0-360°),
     * vertically saturation (100% at the top, 0% at the bottom). */
    /**
     * Where the marker sits on the color area and which color it carries.
     *
     * The inverse of `pickColour`: there a click position becomes a
     * hue/saturation pair, here the pair becomes a position again.
     * Both must use the same axis mapping - horizontally hue
     * 0-360 degrees, vertically full saturation at the top -, otherwise
     * the marker points somewhere other than the click that set it.
     *
     * The fill color is produced via `hsl()` with a fixed lightness of
     * 50%: that is the same assumption as in `hueSatToLoxone` (value
     * fixed at 1, brightness runs via LevelControl), so the dot matches
     * the area beneath it and not the lamp's brightness.
     */
    colourMarkerStyle() {
      const hue = this.controlDrafts.hue ?? 0;
      const saturation = this.controlDrafts.saturation ?? 0;
      const left = (((hue % 360) + 360) % 360) / 3.6;
      const top = 100 - Math.max(0, Math.min(100, saturation));
      return `left: ${left}%; top: ${top}%; background: hsl(${hue} ${saturation}% 50%)`;
    },

    pickColour(event, device, command) {
      const rect = event.currentTarget.getBoundingClientRect();
      const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
      const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
      const hue = x * 360;
      const saturation = (1 - y) * 100;
      this.recordControlDraft(command, hue, saturation);
      return this.sendControl(device, command, this.hueSatToLoxone(hue, saturation));
    },

    // ---------------------------------------------------------------------
    // Toasts (2026-09-03)
    // ---------------------------------------------------------------------

    /**
     * Shows a message as an overlay at the bottom edge. Deliberately NOT
     * in the text flow: the previous version faded a line in above the
     * device list, which made the whole page jump when toggling and sent
     * the next click astray.
     *
     * Errors stay up much longer than successes - a success message has
     * been seen as soon as the device reacts, an error message is meant
     * to be read.
     */
    showToast(text, isError = false) {
      const id = ++toastCounter;
      this.toasts.push({ id, text, isError });
      window.setTimeout(() => this.dismissToast(id), isError ? 12000 : 4000);
    },

    dismissToast(id) {
      this.toasts = this.toasts.filter((toast) => toast.id !== id);
    },

    // ---------------------------------------------------------------------
    // Sign of life (2026-09-03)
    // ---------------------------------------------------------------------

    /**
     * "3s ago", "12min ago" - or null if this key has never come in over
     * the live connection. Reads `nowTick`, so Alpine redraws the label
     * every second.
     */
    sinceText(timestamp) {
      if (!timestamp) {
        return null;
      }
      const seconds = Math.max(0, Math.round((this.nowTick - timestamp) / 1000));
      if (seconds < 60) {
        return t("web.header.time_ago_seconds", { seconds });
      }
      const minutes = Math.round(seconds / 60);
      if (minutes < 60) {
        return t("web.header.time_ago_minutes", { minutes });
      }
      return t("web.header.time_ago_hours", { hours: Math.round(minutes / 60) });
    },

    /**
     * Like `sinceText`, but never in seconds: "just now", "3m ago",
     * "2h ago".
     *
     * The difference is not cosmetic. `sinceText` feeds a `title`, where a
     * label that changes width every second costs nothing. This one sits
     * in the tile's text flow, and the tile has been here before: a
     * per-signal age used to stand next to the value and was moved into
     * the tooltip precisely because counting up from "7s ago" changes the
     * label's width and shoves the row back and forth, drawing the eye to
     * the motion instead of to the change that matters (see
     * `signalSeenText`).
     *
     * Under a minute this is therefore a fixed string; from there it
     * changes at most once a minute. Reads `nowTick`, so Alpine redraws
     * it on its own.
     *
     * Unlike `sinceText` it has a day branch (final review, A7). The
     * ceiling on both is the bridge's uptime - `last_heard` does not
     * survive a restart - but this label is the one place in the
     * interface built to show a LONG silence, and the incident that
     * prompted it is itself a five-day story: a button whose
     * subscription had been dead since 3 September. "120h ago" is a
     * number to convert before it is an answer.
     */
    sinceTextCoarse(timestamp) {
      if (!timestamp) {
        return null;
      }
      const seconds = Math.max(0, Math.round((this.nowTick - timestamp) / 1000));
      if (seconds < 60) {
        return t("web.header.time_ago_just_now");
      }
      const minutes = Math.round(seconds / 60);
      if (minutes < 60) {
        return t("web.header.time_ago_minutes", { minutes });
      }
      const hours = Math.round(minutes / 60);
      // Two full days, not one: "36h ago" still reads as a span someone
      // can place in their own day, "1d ago" throws that away.
      if (hours < 48) {
        return t("web.header.time_ago_hours", { hours });
      }
      return t("web.header.time_ago_days", { days: Math.round(hours / 24) });
    },

    /**
     * When this device was last heard from, in milliseconds - the LATER
     * of two sources, or `null` when neither has anything.
     *
     * `device.last_heard` comes from the server, once, with
     * `GET /api/devices`. On its own it would go stale in the tile while
     * values stream into that very tile: confidently wrong, which is
     * worse than saying nothing. `deviceHeardAt` carries the live side.
     *
     * The served value is therefore only the starting point, for the
     * window between page load and the first live message from this
     * device - which is precisely the gap it exists to fill, because the
     * live bookkeeping starts empty on every page load and the server's
     * does not.
     */
    lastHeardAt(device) {
      const live = this.deviceHeardAt[device.id];
      const served = device.last_heard ? Date.parse(device.last_heard) : NaN;
      const candidates = [];
      if (live !== undefined) {
        candidates.push(live);
      }
      if (!Number.isNaN(served)) {
        candidates.push(served);
      }
      return candidates.length ? Math.max(...candidates) : null;
    },

    /**
     * The tile's line. A fact, not a judgement.
     *
     * No threshold and no colour anywhere near this: a silent window
     * contact is normal, and so is a silent button or leak detector. Any
     * staleness rule would fire first and most often on exactly the
     * devices that prompted this line, and a warning that cries wolf on
     * healthy hardware gets the next real one ignored too.
     *
     * The `null` branch is the valuable one. "Nothing since the bridge
     * started" is unambiguous - not "offline", not "no data" - and it is
     * the sentence that would have shortened 8 September, when a window
     * contact that only reports on change looked exactly like a button
     * whose subscription had been dead for five days.
     */
    lastHeardText(device) {
      const at = this.lastHeardAt(device);
      if (at === null) {
        return t("web.devices.never_heard");
      }
      return t("web.devices.last_heard", { text: this.sinceTextCoarse(at) });
    },

    /** When ANYTHING last came in over the line - the heartbeat
     * included. This is the value that tells "nothing is changing" apart
     * from "nothing is arriving". */
    heartbeatText() {
      return this.sinceText(this.lastHeartbeatAt);
    },

    /** When this one signal last delivered a value. Now lives only in the
     * cell's `title`, no longer next to it in the text flow: a value like
     * "7s ago" that changes every second also changes its width along the
     * way and shifts the row back and forth. That drew the eye to the
     * motion instead of to the change that actually matters (2026-09-03). */
    signalSeenText(signal) {
      if (!signal) {
        return "";
      }
      return this.sinceText(this.liveSeenAt[signal.key]);
    },

    // ---------------------------------------------------------------------
    // Value history (design 2026-11-11)
    // ---------------------------------------------------------------------

    /** Appends one arrived value to its signal's history - but only a real
     * change. The bridge sends a value again without it having changed
     * (a full resend, a reconnect), and counting those would make a quiet
     * motion sensor look busy. The heartbeat belongs to no signal. */
    recordValueHistory(key, value, at) {
      if (key === HEARTBEAT_KEY) {
        return;
      }
      const entries = this.valueHistory[key] ?? (this.valueHistory[key] = []);
      const last = entries[entries.length - 1];
      if (last && sameHistoryValue(last.value, value)) {
        return;
      }
      entries.push({ at, value, initial: false });
      if (entries.length > VALUE_HISTORY_LIMIT) {
        entries.splice(0, entries.length - VALUE_HISTORY_LIMIT);
      }
    },

    /** Gives every signal of a freshly loaded list its starting point: the
     * value the server reported at load time. The live connection sends no
     * snapshot when it opens, only changes, so without this the first
     * change would have nothing to be a change FROM, and a resend of the
     * current value would count as one. A signal that already has a
     * history keeps it - `loadSignals` runs again for a device that gained
     * a signal, and that must not start the others over. */
    seedValueHistory(signals, at) {
      for (const signal of signals ?? []) {
        if (signal.value === undefined || this.valueHistory[signal.key]) {
          continue;
        }
        this.valueHistory[signal.key] = [{ at, value: signal.value, initial: true }];
      }
    },

    historyEntries(signal) {
      return (signal && this.valueHistory[signal.key]) || [];
    },

    /** The history newest first, each entry with how long it held: up to
     * the next change, or up to now for the newest one. */
    historyRows(signal) {
      const entries = this.historyEntries(signal);
      const rows = [];
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i];
        const next = entries[i + 1];
        const held = (next ? next.at : this.nowTick) - entry.at;
        rows.push({
          id: entry.at + ":" + i,
          time: this.historyTime(entry.at),
          value: entry.value,
          initial: entry.initial,
          duration: next
            ? historyDuration(held)
            : t("web.history.duration_running", { duration: historyDuration(held) }),
        });
      }
      return rows;
    },

    /** The chip in the window's head. For an on/off signal the number of
     * times it went on - the motion sensor question; for anything else the
     * number of changes. The starting value is not a change and does not
     * count. */
    historyCountText(signal) {
      const changes = this.historyEntries(signal).filter((entry) => !entry.initial);
      if (typeof this.liveValueOf(signal) === "boolean") {
        const on = changes.filter((entry) => entry.value === true).length;
        return t("web.history.count_on", { count: on, value: this.formatValue(true) });
      }
      return t("web.history.count_changes", { count: changes.length });
    },

    /** Clock time to the second; with the date in front once it is not
     * today, since a tab can stay open past midnight. */
    historyTime(at) {
      const locale = this.language === "de" ? "de-DE" : "en-GB";
      const date = new Date(at);
      const time = date.toLocaleTimeString(locale, {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      });
      if (date.toDateString() === new Date(this.nowTick).toDateString()) {
        return time;
      }
      return date.toLocaleDateString(locale, { day: "2-digit", month: "2-digit" }) + " " + time;
    },

    /** The strip above the list, over the last VALUE_HISTORY_WINDOW_MS.
     * On/off signals get the spans they were on; numbers get a step line
     * scaled to what the hour held. Anything else (text, lists) gets none -
     * it has no axis to draw on. The stretch before the tab started
     * listening is marked `unknown` rather than drawn as "off": the tab
     * does not know what happened there. Positions are percentages for the
     * bar and 0..250 x 0..36 for the line's viewBox. */
    historyStrip(signal) {
      const entries = this.historyEntries(signal);
      if (entries.length === 0) {
        return null;
      }
      const end = this.nowTick;
      const start = end - VALUE_HISTORY_WINDOW_MS;
      const position = (at) => (Math.min(Math.max(at, start), end) - start) / VALUE_HISTORY_WINDOW_MS;
      const ticks = [0, 1, 2, 3].map((quarter) =>
        new Date(start + (quarter * VALUE_HISTORY_WINDOW_MS) / 4).toLocaleTimeString(
          this.language === "de" ? "de-DE" : "en-GB",
          { hour: "2-digit", minute: "2-digit", hour12: false },
        ),
      );
      ticks.push(t("web.history.now"));
      const unknown = entries[0].at > start ? position(entries[0].at) * 100 : 0;
      const current = entries[entries.length - 1].value;
      if (typeof current === "boolean") {
        const spans = [];
        entries.forEach((entry, i) => {
          const until = i + 1 < entries.length ? entries[i + 1].at : end;
          if (entry.value === true && until > start) {
            const left = position(entry.at) * 100;
            spans.push({ id: entry.at + ":" + i, left, width: position(until) * 100 - left });
          }
        });
        return { kind: "bool", ticks, unknown, spans };
      }
      if (typeof current !== "number") {
        return null;
      }
      // Only the numbers the hour actually shows set the scale - the value
      // held when the window opened included, since the line starts there.
      const shown = entries.filter(
        (entry, i) =>
          typeof entry.value === "number" &&
          (i + 1 === entries.length || entries[i + 1].at > start),
      );
      const values = shown.map((entry) => entry.value);
      const min = Math.min(...values);
      const max = Math.max(...values);
      const y = (value) => (max === min ? 18 : 34 - ((value - min) / (max - min)) * 30);
      const points = [];
      shown.forEach((entry, i) => {
        const x = position(entry.at) * 250;
        if (i > 0) {
          points.push(`${x.toFixed(1)},${y(shown[i - 1].value).toFixed(1)}`);
        }
        points.push(`${x.toFixed(1)},${y(entry.value).toFixed(1)}`);
      });
      points.push(`250,${y(current).toFixed(1)}`);
      const line = points.join(" ");
      const firstX = points[0].split(",")[0];
      const unit = signal.unit ? " " + signal.unit : "";
      return {
        kind: "number",
        ticks,
        unknown,
        line,
        area: `${firstX},36 ${line} 250,36`,
        endY: y(current),
        min: this.formatValue(min) + unit,
        max: this.formatValue(max) + unit,
      };
    },

    /** Hovering a value: opens its history after a short rest, so a
     * pointer that only crosses the tile opens nothing. Hovering the open
     * value again only cancels a pending close. */
    hoverHistory(signal, element) {
      window.clearTimeout(this.historyCloseTimer);
      if (!signal) {
        return;
      }
      // `checkVisibility`, not only the state: a `<dialog>` closed by
      // code rather than by a click or Escape hides the window inside it
      // without passing through `closeHistory`, and the same value must
      // still open it again.
      const showing = this.$refs.historyPop?.checkVisibility?.() ?? true;
      if (this.historyOpen?.signal.key === signal.key && showing) {
        return;
      }
      window.clearTimeout(this.historyOpenTimer);
      this.historyOpenTimer = window.setTimeout(() => {
        this.openHistory(signal, element, false);
      }, VALUE_HISTORY_OPEN_DELAY_MS);
    },

    /** The pointer left the value or the window. A pinned window (opened by
     * a click or tap) stays until the next click elsewhere. */
    leaveHistory() {
      window.clearTimeout(this.historyOpenTimer);
      if (!this.historyOpen || this.historyOpen.pinned) {
        return;
      }
      this.historyCloseTimer = window.setTimeout(() => {
        this.closeHistory();
      }, VALUE_HISTORY_CLOSE_DELAY_MS);
    },

    /** A click or tap on a value. Touch screens have no hover, so this is
     * how a phone opens the window; on a desktop it keeps an open window
     * from closing when the pointer wanders off. A second click on the
     * same value closes it. */
    toggleHistory(signal, element) {
      window.clearTimeout(this.historyOpenTimer);
      if (!signal) {
        return;
      }
      if (this.historyOpen?.signal.key === signal.key && this.historyOpen.pinned) {
        this.closeHistory();
        return;
      }
      this.openHistory(signal, element, true);
    },

    /** Places the window against the value: below it and right-aligned,
     * above it when the space below is short, and always inside the
     * viewport. It is a manual popover, so it sits in the top layer above
     * the sticky header and the tile menus. Inside the open signal list it
     * has to move INTO that `<dialog>`: a modal dialog makes everything
     * outside itself inert, popovers included, and the pointer could not
     * reach the window's list to scroll it. */
    openHistory(signal, element, pinned) {
      const pop = this.$refs.historyPop;
      if (!pop || !element) {
        return;
      }
      const host = element.closest("dialog[open]") ?? document.body;
      if (pop.parentElement !== host) {
        if (pop.matches(":popover-open")) {
          pop.hidePopover();
        }
        host.appendChild(pop);
      }
      const rect = element.getBoundingClientRect();
      const width = Math.min(288, window.innerWidth - 16);
      const left = Math.min(
        Math.max(8, rect.right + 12 - width),
        window.innerWidth - width - 8,
      );
      const above = rect.bottom + 380 > window.innerHeight && rect.top > window.innerHeight / 2;
      this.historyOpen = {
        signal,
        pinned,
        above,
        left,
        top: above ? null : rect.bottom + 8,
        bottom: above ? window.innerHeight - rect.top + 8 : null,
        arrowX: Math.min(Math.max(12, rect.left + rect.width / 2 - left - 5), width - 22),
      };
      if (!pop.matches(":popover-open")) {
        pop.showPopover();
      }
    },

    closeHistory() {
      window.clearTimeout(this.historyOpenTimer);
      window.clearTimeout(this.historyCloseTimer);
      this.historyOpen = null;
      const pop = this.$refs.historyPop;
      if (pop?.matches(":popover-open")) {
        pop.hidePopover();
      }
    },

    /** Any click outside the window and outside a value closes a pinned
     * window - the value's own click is `toggleHistory`'s to handle. */
    historyClickAway(event) {
      if (!this.historyOpen) {
        return;
      }
      if (event.target.closest?.(".history-pop, .has-history")) {
        return;
      }
      this.closeHistory();
    },

    /** Whether this signal has just now received a value. Carries the
     * highlight that draws the eye to the right spot - without anything
     * in the row's layout moving at all. Reads `nowTick`, so Alpine drops
     * the class again once the time is up. */
    signalIsFresh(signal) {
      // `null` is a VALID argument here, not a programming error.
      // The caller that supplied it was `leadSignalFor` - for every
      // device whose signals were not yet loaded, i.e. between
      // `GET /api/devices` and `GET /api/devices/<id>/signals`, for
      // EVERY device, for at least one rendering pass (2026-09-06).
      //
      // This caller no longer exists since the primary signal was
      // dropped (design 2026-09-07): the value grid's `x-for` runs over
      // an empty list and evaluates nothing at all. The tolerance stays
      // in place nonetheless. Removing it because the one KNOWN caller is
      // gone would be the kind of cleanup that bites back at the next
      // caller - and the next one would rediscover the same bug, without
      // knowing the comment below.
      //
      // The `x-show` on the wrapper in `index.html` did NOT catch this: it
      // only sets `display`, it does not stop Alpine from evaluating the
      // children's expressions. A hidden element keeps computing anyway.
      // That is why the guard lives here, at the one place every caller
      // passes through - and not in three bindings in the markup.
      if (!signal) {
        return false;
      }
      const at = this.liveSeenAt[signal.key];
      return at !== undefined && this.nowTick - at < VALUE_FRESH_MS;
    },

    /** The tooltip of a value cell: when the value last arrived, or a
     * note that nothing has come in since the page was loaded. */
    signalAgeTitle(signal) {
      // With no signal there is nothing to date - an empty `title` omits
      // the tooltip, instead of writing the note from
      // `web.header.unchanged_since_load` over a cell that shows no value
      // at all. The key is deliberately used here instead of its German
      // text: `test_the_relative_time_and_header_helpers_are_translated`
      // locks exactly this literal in the body of the function, and a
      // guard against hardcoded translations should not be tripped up by
      // whether a comment quotes it.
      if (!signal) {
        return "";
      }
      const text = this.signalSeenText(signal);
      return text
        ? t("web.header.last_updated", { text })
        : t("web.header.unchanged_since_load");
    },

    // Writes the numeric code while typing exactly as it appears on the
    // device.
    //
    // `commissionCode` is EXPLICITLY carried forward here instead of
    // relying on x-model: both hang off the same `input` event, and
    // which listener runs first depends on the order of the
    // attributes in the markup. State that depends on attribute order
    // is a bug that only shows up when things get reordered.
    formatCommissionCode(input) {
      const before = input.value;
      const formatted = formatPairingCode(before);
      if (formatted !== before) {
        // Count digits to the LEFT of the cursor, not character
        // positions: otherwise every newly inserted hyphen would shift
        // the cursor by one.
        const caret = input.selectionStart ?? before.length;
        const digitsLeft = before.slice(0, caret).replace(/\D/g, "").length;
        input.value = formatted;
        let seen = 0;
        let position = 0;
        while (position < formatted.length && seen < digitsLeft) {
          if (/\d/.test(formatted[position])) {
            seen += 1;
          }
          position += 1;
        }
        input.setSelectionRange(position, position);
      }
      this.commissionCode = input.value;
    },

    // Backspace DIRECTLY behind a hyphen deletes the digit before it,
    // Delete DIRECTLY before one deletes the digit after it - removing
    // the separator along with it in each case.
    //
    // Without this special handling, the keypress only deletes the
    // separator, which `formatCommissionCode` immediately puts back
    // afterward: the value does not change, the cursor stays put, and the
    // key appears dead. That is the one point where a self-formatting
    // input usually fails - for both keys, not only backspace.
    //
    // Does NOT apply within QR content: there the hyphen carries meaning
    // (base38 alphabet), and this branch would otherwise silently delete
    // payload data along with it (see `isPairingQrCode`).
    commissionCodeKeydown(event) {
      const isBackspace = event.key === "Backspace";
      const isDelete = event.key === "Delete";
      if (!isBackspace && !isDelete) {
        return;
      }
      const input = event.target;
      if (input.selectionStart !== input.selectionEnd) {
        return;
      }
      if (isPairingQrCode(input.value)) {
        return;
      }
      const caret = input.selectionStart;
      let from;
      let to;
      if (isBackspace) {
        if (caret < 2 || input.value[caret - 1] !== "-") {
          return;
        }
        from = caret - 2;
        to = caret;
      } else {
        if (input.value[caret] !== "-") {
          return;
        }
        from = caret;
        to = caret + 2;
      }
      event.preventDefault();
      input.value = input.value.slice(0, from) + input.value.slice(to);
      input.setSelectionRange(from, from);
      this.formatCommissionCode(input);
    },

    // Text and color of the chip in the field.
    commissionCodeBadge() {
      const state = describePairingCode(this.commissionCode);
      return {
        text: state.key ? t(state.key, state.values) : "",
        tone: state.tone,
      };
    },

    // ---------------------------------------------------------------------
    // The commissioning dialog (design 2026-10-02, section 4)
    //
    // The bridge holds the session - cards, queue, naming line - and
    // `GET /api/commissioning` is its whole view; the page only keeps the
    // last answer in `commissioning` and polls for the next one. Every
    // action is a request followed by a fresh load, never a local edit of
    // a card: the worker changes cards on its own, and a card patched here
    // would disagree with the next poll for a second.
    // ---------------------------------------------------------------------

    /** Opens the dialog and, on the Matter tab, asks for a scan. The bridge
     * skips the automatic one if a scan ran in the last minute or a device
     * is being commissioned, so opening the dialog twice costs nothing.
     * Opened on the Zigbee tab, it scans nothing until the Matter tab is
     * chosen (`autoScanCommissioning()`). */
    openCommissionDialog() {
      this.commissionDialogOpen = true;
      this.commissionAutoScanned = false;
      this.$nextTick(() => {
        this.$refs.commissionDialog.showModal();
        this.$refs.commissionCode?.focus();
      });
      if (this.commissionTabShown() === "zigbee") {
        this.noteZigbeePaneShown();
        void this.loadZigbeePairing();
      }
      return this.loadCommissioning().then(() => {
        if (this.commissionTabShown() === "matter") this.autoScanCommissioning();
        // Opened over a device that waits for its name (the background
        // line's "Open dialog"): that name field, not the code field.
        const front = this.namingFocusTarget(null, this.commissioning);
        if (front !== null) this.focusCardName(front, { fromOpening: true });
      });
    },

    /** The automatic scan, once per opening of the dialog. */
    autoScanCommissioning() {
      if (this.commissionAutoScanned) return;
      this.commissionAutoScanned = true;
      this.request("POST", "/api/commissioning/scan", { automatic: true }).catch(() => {});
    },

    closeCommissionDialog() {
      this.$refs.commissionDialog.close();
    },

    /** Called from the dialog's `close` event - the one place every way
     * out (the close button, Escape, the backdrop) arrives. Leaving the
     * Zigbee tab this way closes the join window this page opened, as
     * switching to the Matter tab always did (`selectCommissionTab()`). */
    leaveCommissionDialogZigbee() {
      // Closing the dialog over an open window is a choice about that
      // window, like picking the Matter tab during it: entering Devices
      // again does not open the dialog for it a second time.
      if (this.zigbeeWindowOpen() && !this.zigbeeTabChosen) {
        this.zigbeeTabChosen = true;
        this.rememberCommission();
      }
      if (this.commissionTabShown() === "zigbee") {
        this.stopZigbeePairingTimer();
        void this.closeZigbeeWindow();
      }
    },

    async loadCommissioning() {
      try {
        const previous = this.commissioning;
        this.commissioning = await this.request("GET", "/api/commissioning");
        // A device that just became the front of the naming line blinks
        // (the bridge starts that); its name field takes the focus, so
        // the name can be typed right away and Enter confirms it (4.4).
        const target = this.namingFocusTarget(previous, this.commissioning);
        if (target !== null && this.commissionDialogOpen) this.focusCardName(target);
        await this.adoptCommissionedDevices();
      } catch {
        // Keep the last view; the next poll tries again.
      }
      this.scheduleCommissioningPoll();
    },

    /** The front of the naming line: the card that blinks and is asked for
     * its name. */
    isNamingFront(card) {
      return card.state === "naming" && (this.commissioning?.naming ?? [])[0] === card.id;
    },

    /** The card whose name field a poll should focus: the front of the
     * naming line, when it is a different card than before - a poll that
     * changes nothing must not pull the focus back every second. */
    namingFocusTarget(previous, current) {
      const before = previous?.naming?.[0] ?? null;
      const now = current?.naming?.[0] ?? null;
      return now !== null && now !== before ? now : null;
    },

    /** Focuses a card's name field once Alpine has rendered it - unless
     * the focus sits in a field that takes text (an input that is not a
     * checkbox, radio or button; a textarea; a select), empty or not. Above
     * all the code field: a handheld scanner types the next code plus Enter
     * into whatever has the focus, and in a name field that code would
     * become the device's name. The front card is found by its prompt and
     * its blink instead. The focus moves from nothing, the page or the
     * dialog itself, a control that takes no text, and - Enter's handover -
     * the name field of a card that has just left the naming line.
     * `fromOpening`: opening the dialog over a waiting device is the step
     * to that device, so the code field the dialog focused first hands
     * the focus on while it is still empty. */
    focusCardName(cardId, { fromOpening = false } = {}) {
      this.$nextTick(() => {
        const field = document.querySelector(`[data-card-name="${cardId}"]`);
        const active = document.activeElement;
        if (!field || active === field) return;
        const named = Number(active?.getAttribute?.("data-card-name") ?? NaN);
        const leftTheLine = !Number.isNaN(named) && !(this.commissioning?.naming ?? []).includes(named);
        const emptyCodeField = fromOpening && active === this.$refs.commissionCode && !active.value;
        if (this.takesText(active) && !leftTheLine && !emptyCodeField) return;
        field.focus();
      });
    },

    /** Whether a focused element is a field someone types into. */
    takesText(element) {
      if (!element) return false;
      if (["TEXTAREA", "SELECT"].includes(element.tagName) || element.isContentEditable) return true;
      const noText = ["checkbox", "radio", "button", "submit", "reset", "range", "color", "file", "image"];
      return element.tagName === "INPUT" && !noText.includes((element.type ?? "text").toLowerCase());
    },

    /** Whether Identify on this card (or, with `null`, on a tile) is held
     * back: while a new device waits for its name, its blink is how the
     * user finds it, and a click elsewhere would take the blink away
     * (only one device blinks at a time). The front card itself keeps
     * its button, to stop the blink. */
    identifyBlockedByNaming(cardId) {
      const naming = this.commissioning?.naming ?? [];
      return naming.length > 0 && naming[0] !== cardId;
    },

    /** The name, then the confirmation: the bridge renames the device on
     * confirm from the card's name, so the PATCH has to land first. A
     * refusal (no name: 422) shows the bridge's sentence. */
    async confirmName(card, name) {
      this.commissioningError = null;
      this.commissionNameSent = { id: card.id, name };
      try {
        await this.request("PATCH", `/api/commissioning/cards/${card.id}`, { name });
        await this.request("POST", `/api/commissioning/cards/${card.id}/confirm-name`);
      } catch (error) {
        this.commissioningError = error.message;
      }
      await this.loadCommissioning();
    },

    async skipName(card) {
      this.commissioningError = null;
      await this.request("POST", `/api/commissioning/cards/${card.id}/skip-name`).catch((error) => {
        this.commissioningError = error.message;
      });
      await this.loadCommissioning();
    },

    /** Identify from a card: stops the blink if this card's device is the
     * one blinking, starts it (30 s) otherwise. */
    async toggleCardIdentify(card) {
      this.commissioningError = null;
      const on = this.commissioning?.blinking_card !== card.id;
      await this.request("POST", `/api/commissioning/cards/${card.id}/identify`, { on }).catch(
        (error) => {
          this.commissioningError = error.message;
        }
      );
      await this.loadCommissioning();
    },

    /** Identify from a tile's kebab menu (design 9.3). A refusal - no
     * Identify cluster (409), device unreachable (502) - reaches the
     * devices page's action banner. */
    async toggleDeviceIdentify(device) {
      const on = this.deviceBlinking !== device.id;
      this.deviceActionError = null;
      try {
        await this.request("POST", `/api/devices/${device.id}/identify`, { on });
        this.deviceBlinking = on ? device.id : null;
        clearTimeout(this.deviceBlinkTimer);
        this.deviceBlinkTimer = null;
        if (on) {
          this.deviceBlinkTimer = setTimeout(() => {
            if (this.deviceBlinking === device.id) this.deviceBlinking = null;
          }, 30000);
        }
      } catch (error) {
        this.deviceActionError = error.message;
      }
    },

    /** A card that names a device this page does not list yet has just
     * been commissioned in the background: the device list is loaded again,
     * and the new tiles' signals and commands with it - what the old
     * single-code flow did after its POST returned. */
    async adoptCommissionedDevices() {
      const known = new Set(this.devices.map((device) => device.id));
      const fresh = (this.commissioning?.cards ?? [])
        .map((card) => card.device_id)
        .filter((id) => id != null && !known.has(id) && !this.commissionAdoptedIds.includes(id));
      if (fresh.length === 0) return;
      // Once per device: one removed from the list while its card still
      // reads "Commissioned" must not reload the list every second.
      this.commissionAdoptedIds.push(...fresh);
      await this.loadDevices();
      await Promise.all(
        fresh.flatMap((id) => [this.loadControls(id), this.loadSignals(id)])
      );
    },

    /** Every second while the dialog is open, every five on the devices
     * page while the session still has work (design, global constraints),
     * otherwise not at all. */
    scheduleCommissioningPoll() {
      clearTimeout(this.commissioningTimer);
      this.commissioningTimer = null;
      if (!this.authenticated) return;
      if (this.commissionDialogOpen) {
        this.commissioningTimer = setTimeout(() => this.loadCommissioning(), 1000);
      } else if (this.commissioningHasWork()) {
        this.commissioningTimer = setTimeout(() => this.loadCommissioning(), 5000);
      }
    },

    commissioningHasWork() {
      return (this.commissioning?.cards ?? []).some((card) =>
        ["queued", "running", "naming"].includes(card.state)
      );
    },

    /** Enter in the code field: a handheld scanner types the code and an
     * Enter, so the field is emptied and focused again for the next one.
     * A refused code stays in the field, with the bridge's reason above.
     *
     * One POST at a time: a second Enter while one is under way sends
     * nothing. And the field is emptied only if it still holds the code
     * that was sent - what was typed meanwhile is the next code. */
    async addCommissionCode() {
      const code = normalizePairingCode(this.commissionCode);
      if (!code || this.commissionCodeSending) return;
      this.commissionCodeSending = true;
      this.commissioningError = null;
      try {
        await this.request("POST", "/api/commissioning/codes", {
          code,
          room:
            this.resolveRoomChoice(this.commissionDefaultRoom, this.commissionDefaultNewRoom) ||
            null,
        });
        if (normalizePairingCode(this.commissionCode) === code) this.commissionCode = "";
      } catch (error) {
        this.commissioningError = error.message;
      } finally {
        this.commissionCodeSending = false;
      }
      this.$refs.commissionCode?.focus();
      await this.loadCommissioning();
    },

    /** A card's room select. "+ New room…" opens the name field under it
     * and sends nothing yet (`saveCardNewRoom()`); any other choice is
     * PATCHed at once. */
    async chooseCardRoom(card, choice) {
      if (choice === NEW_ROOM_CHOICE) {
        this.commissionNewRoomFor = card.id;
        this.commissionNewRoomDraft = "";
        return;
      }
      if (this.commissionNewRoomFor === card.id) this.commissionNewRoomFor = null;
      await this.patchCard(card, { room: choice || null });
    },

    /** Enter or leaving the new-room field: the typed name becomes the
     * card's room. Nothing typed sends nothing and closes the field - the
     * select falls back to the card's room. Enter and the blur it causes
     * reach here both; only the first one finds the field still open. */
    async saveCardNewRoom(card) {
      if (this.commissionNewRoomFor !== card.id) return;
      const room = this.resolveRoomChoice(NEW_ROOM_CHOICE, this.commissionNewRoomDraft);
      this.commissionNewRoomFor = null;
      this.commissionNewRoomDraft = "";
      if (room) await this.patchCard(card, { room });
    },

    cancelCardNewRoom() {
      this.commissionNewRoomFor = null;
      this.commissionNewRoomDraft = "";
    },

    /** "Different Thread network": hands the dataset to the bridge, which
     * checks it and uses it for every device commissioned from here on.
     * On success the field is emptied; a refusal keeps it, with the reason
     * (which never repeats the dataset). */
    async saveThreadDataset() {
      const dataset = this.commissionThreadDataset.trim();
      if (!dataset) return;
      this.commissionThreadError = null;
      try {
        await this.request("PUT", "/api/commissioning/thread-dataset", { dataset });
        this.commissionThreadDataset = "";
      } catch (error) {
        this.commissionThreadError = error.message;
      }
      await this.loadCommissioning();
    },

    async removeThreadDataset() {
      this.commissionThreadError = null;
      try {
        await this.request("PUT", "/api/commissioning/thread-dataset", { dataset: null });
      } catch (error) {
        this.commissionThreadError = error.message;
      }
      await this.loadCommissioning();
    },

    async rescanCommissioning() {
      this.commissioningError = null;
      try {
        await this.request("POST", "/api/commissioning/scan", { automatic: false });
      } catch (error) {
        this.commissioningError = error.message;
      }
      await this.loadCommissioning();
    },

    async startCommissioning() {
      this.commissioningError = null;
      await this.request("POST", "/api/commissioning/start").catch((error) => {
        this.commissioningError = error.message;
      });
      await this.loadCommissioning();
    },

    /** A name field's `change`. Enter on a naming card already sent the
     * name with its confirmation (`confirmName()`), and some browsers fire
     * `change` for the same Enter: that one is not sent twice. Leaving a
     * naming card's field without Enter still saves what was typed. */
    changeCardName(card, name) {
      const sent = this.commissionNameSent;
      if (card.state === "naming" && sent?.id === card.id && sent.name === name) return undefined;
      return this.patchCard(card, { name });
    },

    async patchCard(card, fields) {
      try {
        await this.request("PATCH", `/api/commissioning/cards/${card.id}`, fields);
      } catch (error) {
        this.commissioningError = error.message;
      }
      await this.loadCommissioning();
    },

    async removeCard(card) {
      await this.request("DELETE", `/api/commissioning/cards/${card.id}`).catch((error) => {
        this.commissioningError = error.message;
      });
      await this.loadCommissioning();
    },

    async forceCard(card) {
      await this.request("POST", `/api/commissioning/cards/${card.id}/force`).catch((error) => {
        this.commissioningError = error.message;
      });
      await this.loadCommissioning();
    },

    async clearCommissioning() {
      this.commissioningError = null;
      await this.request("POST", "/api/commissioning/clear").catch((error) => {
        this.commissioningError = error.message;
      });
      await this.loadCommissioning();
    },

    /** A card's room choices: every room the page knows, plus the card's
     * own when it is one no device carries yet - otherwise its `<select>`
     * would show "No room" for a room the bridge holds. */
    cardRoomOptions(card) {
      const rooms = this.roomSelectOptions();
      return card.room && !rooms.includes(card.room) ? [...rooms, card.room] : rooms;
    },

    readyCount() {
      return (this.commissioning?.cards ?? []).filter((card) => card.state === "ready").length;
    },

    /** The cards in the design's order (4.2): waiting for a name, running,
     * queued, ready, found, not nearby/failed, done; the naming line keeps
     * its own order, and within a group the older card comes first. Not
     * the stronger signal: that changes with every scan, and a card that
     * moved would move the field someone is typing a name into. */
    sortedCards() {
      const order = {
        naming: 0,
        running: 1,
        queued: 2,
        ready: 3,
        found: 4,
        not_nearby: 5,
        failed: 5,
        done: 6,
      };
      const naming = this.commissioning?.naming ?? [];
      // The queue's own order: a card queued again ("Try anyway", a
      // rescan) runs after the ones already waiting, whatever its id.
      const place = (card) => (card.state === "queued" ? card.queue_position ?? 0 : 0);
      return [...(this.commissioning?.cards ?? [])].sort(
        (a, b) =>
          (order[a.state] ?? 7) - (order[b.state] ?? 7) ||
          naming.indexOf(a.id) - naming.indexOf(b.id) ||
          place(a) - place(b) ||
          a.id - b.id
      );
    },

    /** The chip's text: a running card names the tracker's phase once it
     * has one with a chip (`COMMISSION_CHIP_PHASES`), a queued card its
     * place in the queue. */
    cardChip(card) {
      if (card.state === "running") {
        return COMMISSION_CHIP_PHASES.includes(card.phase)
          ? t("web.commissioning.phase_" + card.phase)
          : t("web.commissioning.state_running");
      }
      if (card.state === "queued") {
        return t("web.commissioning.state_queued", { position: card.queue_position });
      }
      return t("web.commissioning.state_" + card.state);
    },

    /** The chip's `status-pill` variant (style.css). */
    cardChipClass(card) {
      return {
        found: "off",
        ready: "ok",
        queued: "off",
        running: "update",
        naming: "blink",
        done: "ok",
        not_nearby: "warn",
        failed: "warn",
      }[card.state];
    },

    /** The scan panel's state (design 2026-10-16): a scan under way, none
     * while a device is commissioned, or the last result - devices in
     * pairing mode waiting for a code, or none. Empty before the first
     * answer. */
    scanPanelState() {
      const scan = this.commissioning?.scan;
      if (!scan) return "";
      if (scan.state === "scanning" || scan.state === "blocked") return scan.state;
      return this.foundCount() ? "found" : "none";
    },

    foundCount() {
      return (this.commissioning?.cards ?? []).filter((card) => card.state === "found").length;
    },

    /** The panel's heading. */
    scanLine() {
      const state = this.scanPanelState();
      if (!state) return "";
      if (state === "scanning") return t("web.commissioning.scan_running");
      if (state === "blocked") return t("web.commissioning.scan_paused");
      const found = this.foundCount();
      if (found === 1) return t("web.commissioning.scan_found_one");
      return t("web.commissioning.scan_found", { count: found });
    },

    /** The line under the heading. */
    scanHint() {
      return {
        scanning: t("web.commissioning.scan_running_hint"),
        blocked: t("web.commissioning.scan_blocked"),
        found: t("web.commissioning.scan_found_hint"),
        none: t("web.commissioning.scan_none_hint"),
      }[this.scanPanelState()] ?? "";
    },

    scanPanelIcon() {
      return { blocked: "#i-pause", found: "#i-check" }[this.scanPanelState()] ?? "#i-bluetooth";
    },

    /** The share of the running scan still to go, 1 at its start and 0 at
     * its end, from the poll's `last_scan_age` - the scan's age when the
     * bridge answered. A scan that overruns its length stays at 0. */
    scanRemaining() {
      const scan = this.commissioning?.scan;
      if (scan?.state !== "scanning" || !scan.seconds) return 0;
      const age = scan.last_scan_age ?? 0;
      return Math.min(1, Math.max(0, (scan.seconds - age) / scan.seconds));
    },

    /** Whole seconds left on the ring; never 0 while the scan still runs,
     * which would read as finished. */
    scanSecondsLeft() {
      const seconds = this.commissioning?.scan?.seconds ?? 0;
      return Math.max(1, Math.ceil(this.scanRemaining() * seconds));
    },

    /** The ring's `stroke-dashoffset`: the full circumference (2π · 27,
     * the circle in index.html) is an empty ring. */
    scanRingOffset() {
      return (2 * Math.PI * 27 * (1 - this.scanRemaining())).toFixed(1);
    },

    footLine() {
      const cards = this.commissioning?.cards ?? [];
      const working = cards.filter((card) => ["queued", "running"].includes(card.state)).length;
      const naming = (this.commissioning?.naming ?? []).length;
      const done = cards.filter((card) => card.state === "done").length;
      return [
        working ? t("web.commissioning.foot_working", { count: working }) : "",
        naming ? t("web.commissioning.foot_naming", { count: naming }) : "",
        done ? t("web.commissioning.foot_done", { count: done }) : "",
      ]
        .filter(Boolean)
        .join(" · ");
    },

    // ---------------------------------------------------------------------
    // The Zigbee tab of the commissioning card (design 2026-09-12, 3.1)
    // ---------------------------------------------------------------------

    /** Whether the card offers a Zigbee tab at all.
     *
     * The STORED setting (`configured_path` from `GET /api/zigbee/radio`),
     * never whether the pairing list answered: that route is a 503 for the
     * whole window of a radio swap as well as for a bridge with no stick,
     * and a tab gated on it would vanish under the user mid-swap. Nothing
     * loaded yet is no tab either - one that flickered into existence
     * between login and the first answer would be worse than one that
     * arrives a moment late. */
    zigbeeTabVisible() {
      return Boolean(this.zigbee?.configured_path);
    },

    /** The tab the card actually shows. A Zigbee tab that is selected but no
     * longer offered - the stick was cleared in another browser - shows the
     * Matter half rather than nothing. */
    commissionTabShown() {
      return this.commissionTab === "zigbee" && this.zigbeeTabVisible() ? "zigbee" : "matter";
    },

    /** The tab strip's click. Opening the Zigbee tab reads the list and does
     * nothing else - the join window opens on Start, never on arrival.
     * Leaving it for the Matter tab closes an open window this page opened.
     *
     * A click while a window is open is the user's choice for that window,
     * which entering Devices again must not overrule (`peekZigbeePairing()`).
     * A click while none is open chooses nothing about a window someone
     * opens later. Clicking the tab already selected reloads nothing. */
    async selectCommissionTab(tab) {
      const leaving = this.commissionTab;
      this.commissionTab = tab;
      if (this.zigbeeWindowOpen()) this.zigbeeTabChosen = true;
      this.rememberCommission();
      if (leaving === "zigbee" && tab !== "zigbee") {
        this.stopZigbeePairingTimer();
        await this.closeZigbeeWindow();
      }
      if (tab === "zigbee" && leaving !== "zigbee") {
        this.noteZigbeePaneShown();
        await this.loadZigbeePairing();
      }
      // A dialog opened on the Zigbee tab has not scanned yet.
      if (tab === "matter" && this.commissionDialogOpen) this.autoScanCommissioning();
    },

    /** Entering Devices with a stick configured: one look at the pairing
     * list whichever tab is selected. A window that is open - opened before
     * a reload, or by another tab or a phone - opens the commissioning
     * dialog on the Zigbee tab, so its countdown is on screen: an open
     * network is worth seeing. Opening it closes nothing, and scans for no
     * Matter device (`openCommissionDialog()`).
     *
     * Once per open window, not on every entry: a user who picked the Matter
     * tab by hand, or closed the dialog, while the window was open meant it,
     * and is not shown it again each time they return from another view. And
     * never over a dialog already open: switching its tab would hide what
     * the user is looking at. */
    async peekZigbeePairing() {
      if (this.zigbeePaneShown()) this.noteZigbeePaneShown();
      await this.loadZigbeePairing();
      if (this.view !== "devices" || this.commissionDialogOpen) return;
      if (!this.zigbeeWindowOpen() || this.zigbeeTabChosen) return;
      this.commissionTab = "zigbee";
      this.rememberCommission();
      await this.openCommissionDialog();
    },

    /** The Zigbee pane has just come on screen, by a click or by entering
     * Devices on it. A Stop refused on leaving moves from the page's banner
     * into the pane, beside the Stop button it is about - otherwise the
     * banner sat above the navigation while the pane's own error line, under
     * the user's eyes, was empty. */
    noteZigbeePaneShown() {
      if (!this.zigbeeLeaveCloseError) return;
      this.zigbeePermitError = this.zigbeeLeaveCloseError;
      this.zigbeePermitErrorIsStop = true;
      this.zigbeeLeaveCloseError = null;
    },

    /** What a reload kept (`recallCommission()`). */
    restoreCommission() {
      const memory = recallCommission();
      this.commissionTab = memory.tab;
      this.zigbeeTabChosen = memory.tabChosen;
      this.zigbeeOpenedUntil = memory.openedUntil;
    },

    /** Writes the commission state to `sessionStorage`. */
    rememberCommission() {
      storeCommission({
        tab: this.commissionTab,
        tabChosen: this.zigbeeTabChosen,
        openedUntil: this.zigbeeOpenedUntil,
      });
    },

    /** Whether the Zigbee pane is the one on screen, logged in or not: the
     * Zigbee tab of an open commissioning dialog on the devices page. */
    zigbeePaneShown() {
      return (
        this.view === "devices" &&
        this.commissionDialogOpen &&
        this.commissionTabShown() === "zigbee"
      );
    },

    setZigbeeOpenedUntil(until) {
      if (this.zigbeeOpenedUntil === until) return;
      this.zigbeeOpenedUntil = until;
      this.rememberCommission();
    },

    /** Whether the pairing list is on screen right now - the only time it
     * is polled. A session that has ended will not answer a poll either. */
    zigbeePairingOnScreen() {
      return this.authenticated && this.zigbeePaneShown();
    },

    /** Loads `GET /api/zigbee/pairing` and schedules the next load while
     * the tab is on screen (`zigbeePairingPollInterval()`).
     *
     * A failure is shown inside the tab as the API's own detail and keeps
     * the tab: a 503 is either a radio swap in flight or a stick that has
     * just been cleared, and only the second takes the tab away - which is
     * why a 503 also reloads the gate, once, without a poll of its own. */
    async loadZigbeePairing() {
      const sequence = ++this.zigbeePairingSequence;
      this.stopZigbeePairingTimer();
      let body;
      try {
        body = await this.request("GET", "/api/zigbee/pairing");
      } catch (error) {
        if (sequence !== this.zigbeePairingSequence) return;
        if (!this.authenticated) return;
        this.zigbeePairingError = error.message;
        this.zigbeePairingUnavailable = error.status === 503;
        if (error.status === 503) {
          this.noteZigbeeSourceGone();
          await this.loadZigbeeRadio({ poll: false });
        }
        this.scheduleZigbeePairingLoad(ZIGBEE_PAIRING_SLOW_POLL_MS);
        return;
      }
      if (sequence !== this.zigbeePairingSequence) return;
      this.zigbeePairingError = null;
      this.zigbeePairingUnavailable = false;
      this.syncZigbeeDrafts(body?.rows ?? []);
      this.zigbeePairing = body;
      this.zigbeePermitUntil = body?.permit_until ?? null;
      if (this.zigbeePermitUntil === null) this.noteZigbeeWindowGone();
      this.scheduleZigbeePairingLoad(this.zigbeePairingPollInterval());
    },

    /** No window open - closed by a Stop elsewhere, run out, or gone with the
     * radio. What was only true while one was open goes with it: this page's
     * claim on it, a refused Stop's "may still be open", in the banner and in
     * the pane, and the user's tab choice for that window. */
    noteZigbeeWindowGone() {
      this.setZigbeeOpenedUntil(null);
      this.zigbeeLeaveCloseError = null;
      if (this.zigbeePermitErrorIsStop) {
        this.zigbeePermitError = null;
        this.zigbeePermitErrorIsStop = false;
      }
      if (this.zigbeeTabChosen) {
        this.zigbeeTabChosen = false;
        this.rememberCommission();
      }
    },

    /** A 503 from any pairing route: there is no source right now - a radio
     * swap in flight, or the stick was cleared. No source means no window,
     * so nothing is counting down and nothing is left to close. The 503's
     * detail is shown once, in the list's own banner, which the next list
     * that answers clears - which is why a 503 from a button lands there too
     * rather than in a field no poll clears. */
    noteZigbeeSourceGone() {
      this.zigbeePermitUntil = null;
      this.noteZigbeeWindowGone();
    },

    /** A pairing route's failure on a button: a 503 goes to the list's banner
     * (`noteZigbeeSourceGone()`); anything else is the caller's to show.
     * Returns whether it was handled here. */
    noteZigbeeUnavailable(error) {
      if (error?.status !== 503) return false;
      this.zigbeePairingError = error.message;
      this.zigbeePairingUnavailable = true;
      this.noteZigbeeSourceGone();
      return true;
    },

    scheduleZigbeePairingLoad(delay) {
      this.stopZigbeePairingTimer();
      // The same guard `scheduleZigbeeLoad()` has for Settings: a load that
      // was in flight when the tab or the view was left must not arm a new
      // timer behind the user's back.
      if (!this.zigbeePairingOnScreen()) return;
      this.zigbeePairingTimer = setTimeout(() => {
        this.zigbeePairingTimer = null;
        if (this.zigbeePairingOnScreen()) this.loadZigbeePairing();
      }, delay);
    },

    stopZigbeePairingTimer() {
      if (this.zigbeePairingTimer !== null) {
        clearTimeout(this.zigbeePairingTimer);
        this.zigbeePairingTimer = null;
      }
    },

    zigbeePairingPollInterval() {
      const moving = (this.zigbeePairing?.rows ?? []).some(
        (row) => !ZIGBEE_SETTLED_ROW_STATES.includes(row.state),
      );
      return this.zigbeeWindowOpen() || moving ? ZIGBEE_PAIRING_FAST_POLL_MS : ZIGBEE_PAIRING_SLOW_POLL_MS;
    },

    /** Seconds until the join window closes, counted down to the SERVER's
     * end timestamp - so a reload, a second tab and a phone all show the
     * same truth. `null` (no window open) and a time already past are 0,
     * never `NaN` or a negative number.
     *
     * Reads `nowTick` so Alpine re-renders it every second; the arithmetic
     * uses the clock itself, which that tick may trail by up to a second. */
    zigbeeCountdown() {
      void this.nowTick;
      if (!this.zigbeePermitUntil) return 0;
      const end = Date.parse(this.zigbeePermitUntil);
      if (Number.isNaN(end)) return 0;
      return Math.max(0, Math.ceil((end - Date.now()) / 1000));
    },

    /** The countdown as the line shows it, `m:ss`. `zigbeeCountdown()` stays
     * in seconds: the window's arithmetic and its tests are in seconds. */
    zigbeeCountdownText() {
      return this.formatMinutesSeconds(this.zigbeeCountdown());
    },

    formatMinutesSeconds(seconds) {
      return formatMinutesSeconds(seconds);
    },

    zigbeeWindowOpen() {
      return this.zigbeeCountdown() > 0;
    },

    async startZigbeeSearch() {
      await this.sendZigbeePermit(ZIGBEE_PERMIT_MAX_SECONDS);
    },

    /** "Keep open longer" re-sends the maximum: the window then runs a full
     * 254 s from now. */
    async extendZigbeeSearch() {
      await this.sendZigbeePermit(ZIGBEE_PERMIT_MAX_SECONDS);
    },

    async stopZigbeeSearch() {
      await this.sendZigbeePermit(0);
    },

    /** One `POST /api/zigbee/permit`. Its answer is shown at once, and the
     * next GET - scheduled fast right behind it - overwrites it: two
     * overlapping requests (Keep open and Stop pressed together) are
     * serialised by the source, but the LOSING one can still carry an end
     * time in its body while the radio is already closed. The sequence bump
     * drops a GET that was under way before this request, for the same
     * reason in the other direction.
     *
     * `leaving` marks a Stop sent because the user left the tab or the view:
     * its refusal is shown where the user now is (`zigbeeLeaveCloseError`),
     * not inside the pane they left.
     *
     * A Start or Keep open that lands after the user has left is closed
     * again at once. Leaving while it was under way had no end time to send
     * - it arrives only with this answer - so the network would otherwise
     * stay open for 254 s behind a view showing nothing. The check is made
     * AFTER the await, on what is on screen at the moment the answer
     * arrives, so no earlier look can be out of date by the time it is
     * acted on; a user who left and came back while it was under way keeps
     * the window they are looking at.
     *
     * The sequence is bumped a second time once the answer is in: a GET
     * sent WHILE the request was under way was asked before the radio had
     * the new window, and landing after the answer it wrote "no window"
     * over it - the countdown fell to 0 and the claim went with it.
     *
     * A Stop ends this page's claim as it is sent, so a second leave while
     * it is on its way sends nothing more. A Stop the radio refuses gives the
     * claim back: the window may still be open, and it is still this page's. */
    async sendZigbeePermit(duration, { leaving = false, onlyIfUntil = null } = {}) {
      this.zigbeePairingSequence += 1;
      this.zigbeePermitBusy = true;
      if (!leaving) {
        this.zigbeePermitError = null;
        this.zigbeePermitErrorIsStop = false;
      }
      const claim = this.zigbeeOpenedUntil;
      if (duration === 0) this.setZigbeeOpenedUntil(null);
      const payload = onlyIfUntil === null ? { duration } : { duration, only_if_until: onlyIfUntil };
      let body;
      try {
        body = await this.request("POST", "/api/zigbee/permit", payload);
      } catch (error) {
        this.zigbeePermitBusy = false;
        if (!this.noteZigbeeUnavailable(error)) {
          if (duration === 0 && this.zigbeeOpenedUntil === null) this.setZigbeeOpenedUntil(claim);
          if (leaving) {
            this.zigbeeLeaveCloseError = error.message;
          } else {
            this.zigbeePermitError = error.message;
            this.zigbeePermitErrorIsStop = duration === 0;
          }
        }
        this.scheduleZigbeePairingLoad(ZIGBEE_PAIRING_FAST_POLL_MS);
        return;
      }
      this.zigbeePairingSequence += 1;
      this.zigbeePermitBusy = false;
      this.zigbeePermitUntil = body?.permit_until ?? null;
      if (duration > 0) this.setZigbeeOpenedUntil(this.zigbeePermitUntil);
      if (duration === 0) this.zigbeeLeaveCloseError = null;
      if (duration > 0 && !this.zigbeePaneShown()) {
        await this.closeZigbeeWindow();
        return;
      }
      this.scheduleZigbeePairingLoad(ZIGBEE_PAIRING_FAST_POLL_MS);
    },

    /** Leaving the tab for good closes the window this page opened - and
     * only while it is still that window, which the SERVER decides: the Stop
     * carries the end time this page was given (`only_if_until`), and a
     * window that ends at another second - a phone's, opened after this
     * page's was stopped or ran out - is left open. A Start still under way
     * has no end time yet, and `sendZigbeePermit()` closes its window when
     * its answer lands off screen.
     *
     * Nothing is sent without a claim, or once the claim's end has passed:
     * that window has closed on its own, and a Stop sent then would reach a
     * bridge that may have no source at all and come back as a 503 banner
     * for having done nothing wrong. */
    async closeZigbeeWindow() {
      const claim = this.zigbeeOpenedUntil;
      if (claim === null) return;
      if (!(Date.parse(claim) > Date.now())) {
        this.setZigbeeOpenedUntil(null);
        return;
      }
      await this.sendZigbeePermit(0, { leaving: true, onlyIfUntil: claim });
    },

    /** The banner's own Stop button, for a close on leaving that was
     * refused. */
    async retryZigbeeLeaveClose() {
      await this.sendZigbeePermit(0, { leaving: true });
    },

    /** Whether the page-wide "could not be closed" banner shows: a refused
     * Stop, and a window that - as far as this page last heard - has not
     * run out yet. Once the end time passes the network has closed on its
     * own, and so does the banner. */
    zigbeeLeaveCloseShown() {
      return Boolean(this.zigbeeLeaveCloseError) && this.zigbeeWindowOpen();
    },

    /** The rows in display order: devices not adopted yet first - the ones
     * the user is here for - newest first, then the ones already in the
     * device list. The route lists every device the radio has seen since
     * it came up, adopted ones included.
     *
     * A row added in this page keeps its place among the rows not added
     * yet. Sorted behind them the moment Add answered, Alpine moved its
     * element in the DOM - and a moved element loses the focus, so Enter in
     * the name field dropped the user at the top of the page. */
    zigbeeRows() {
      const rows = [...(this.zigbeePairing?.rows ?? [])];
      const adopted = (row) => (this.zigbeeRowAdopted(row) && !this.zigbeeAddedHere[row.ieee] ? 1 : 0);
      return rows.sort(
        (a, b) => adopted(a) - adopted(b) || String(b.changed_at).localeCompare(String(a.changed_at)),
      );
    },

    /** The rows in two groups: the ones still to be dealt with, open, and
     * the ones already in the device list, collapsed under a count. The
     * list holds every device the radio has seen since it came up, and on
     * a network of any size the adopted ones pushed the device tiles far
     * down the page. A row added in this page stays open, so the line
     * saying where it went is read rather than folded away as the button is
     * pressed. An empty group is left out. */
    zigbeeRowGroups() {
      const open = [];
      const added = [];
      for (const row of this.zigbeeRows()) {
        if (this.zigbeeRowAdopted(row) && !this.zigbeeAddedHere[row.ieee]) added.push(row);
        else open.push(row);
      }
      const groups = [];
      if (open.length > 0) groups.push({ key: "open", rows: open });
      if (added.length > 0) groups.push({ key: "added", rows: added });
      return groups;
    },

    /** The collapsed group's title, by the file's two-key plural rule
     * (`_one` / `_many`, as `web.devices.code_detect_remaining_*`). */
    zigbeeAddedSummary(count) {
      return count === 1 ? t("web.zigbee.added_group_one") : t("web.zigbee.added_group_many", { count });
    },

    zigbeeRow(ieee) {
      return (this.zigbeePairing?.rows ?? []).find((row) => row.ieee === ieee) ?? null;
    },

    /** What the row says, one sentence per state of design 3.1. `stuck` is
     * NOT the failed sentence: the usual cause is a battery device that
     * fell asleep, and a row that reads as broken is how a user comes to
     * remove a device that was about to finish.
     *
     * The interviewing sentence does not name the device: the row's title
     * already does (`suggested_name`), and "Signify Netherlands B.V. LCA001"
     * twice in two lines was noise. While manufacturer and model are not
     * known yet, the title is the IEEE and the row says what a joined one
     * says.
     *
     * A ready row not added yet does not say "Ready to use": in green, that
     * read as finished, and a user who left there never pressed Add - so the
     * device never reached the device list or Loxone. It says what is left
     * to do. */
    zigbeeRowState(row) {
      const state = ZIGBEE_ROW_STATES.includes(row?.state) ? row.state : "joined";
      if (state === "interviewing" && !row.manufacturer && !row.model) return t("web.zigbee.state_joined");
      if (state === "ready" && !this.zigbeeRowAdopted(row)) return t("web.zigbee.state_ready_to_add");
      return t("web.zigbee.state_" + state);
    },

    /** The row's colour: green once ready, red for a failed interview,
     * amber for the two that wait on the device itself - stuck and waiting
     * to wake - and the running colour for the rest. A ready row not added
     * yet keeps the green dot (the device works) but not the green sentence,
     * which is an instruction there, not a result. */
    zigbeeRowTone(row) {
      if (row.state === "ready" && !this.zigbeeRowAdopted(row)) return "add";
      if (row.state === "ready") return "ok";
      if (row.state === "failed") return "danger";
      if (row.state === "stuck" || row.state === "waiting_wake") return "warn";
      return "running";
    },

    /** The row's heading: the name it was given, else `<Manufacturer>
     * <Model>` (the route's `suggested_name`, which falls back to the IEEE
     * only while neither is known). */
    zigbeeRowTitle(row) {
      return row.name || row.suggested_name || row.ieee;
    },

    zigbeeRowNameable(row) {
      return ZIGBEE_NAMEABLE_ROW_STATES.includes(row?.state);
    },

    /** Which actions a row offers. Retry on the failed row and on the stuck
     * one - a stuck row keeps waiting AND keeps both of its ways out.
     * Remove on those two and on every row that has finished interviewing;
     * a device that is still joining or being read either finishes or turns
     * stuck within a minute and a half, and gets the button then. "Add" on
     * a nameable row the bridge has not adopted yet. */
    zigbeeRowOffers(row, action) {
      if (action === "retry") return row.state === "failed" || row.state === "stuck";
      if (action === "remove") {
        return row.state === "failed" || row.state === "stuck" || this.zigbeeRowNameable(row);
      }
      if (action === "adopt") return this.zigbeeRowNameable(row) && this.zigbeeRowAdopted(row) === false;
      return false;
    },

    zigbeeRowAdopted(row) {
      return row.device_id !== null && row.device_id !== undefined;
    },

    /** Whether a row's buttons are disabled: an action is already running
     * on it, or the list is answering 503 and every action would too - the
     * rows of a radio swap stay on screen, and a button on them that could
     * only fail is worse than one that waits.
     *
     * A boolean, never a lookup that can be `undefined`: Alpine binds an
     * `undefined` from a dotted expression as `""`, and a `:disabled` given
     * `""` disables. */
    zigbeeRowLocked(row) {
      return this.zigbeePairingUnavailable || Boolean(this.zigbeeRowBusy[row.ieee]);
    },

    zigbeeRowError(row) {
      return this.zigbeeRowErrors[row.ieee] ?? "";
    },

    zigbeeRowWasSaved(row) {
      return Boolean(this.zigbeeRowSaved[row.ieee]);
    },

    /** Brings the per-row drafts in line with a fresh list. A draft the user
     * has touched and not saved keeps its value: the poll runs every two
     * seconds, and one that wrote the stored name back into the field would
     * take the word being typed away mid-keystroke - the same bug as a poll
     * snapping a select back.
     *
     * What belongs to a device no longer listed goes: its draft, its error,
     * its "Saved." - removed from another tab, or gone with a radio swap.
     * Kept, they would come back on a row of the same IEEE paired again
     * later. A row still listed keeps its error, a 409 included, until an
     * action on it replaces it: the poll is not what fixed it. */
    syncZigbeeDrafts(rows) {
      const listed = new Set(rows.map((row) => row.ieee));
      const perRowMaps = [this.zigbeeRowDrafts, this.zigbeeRowErrors, this.zigbeeRowSaved, this.zigbeeAddedHere];
      for (const perRow of perRowMaps) {
        for (const ieee of Object.keys(perRow)) {
          if (!listed.has(ieee)) delete perRow[ieee];
        }
      }
      for (const row of rows) {
        const stored = { name: row.name || row.suggested_name || "", room: row.room ?? "" };
        const draft = this.zigbeeRowDrafts[row.ieee];
        if (!draft) {
          this.zigbeeRowDrafts[row.ieee] = {
            name: stored.name,
            room: stored.room,
            newRoom: "",
            nameDirty: false,
            roomDirty: false,
          };
          continue;
        }
        if (!draft.nameDirty) draft.name = stored.name;
        if (!draft.roomDirty) {
          draft.room = stored.room;
          draft.newRoom = "";
        }
      }
    },

    /** The `@input` of a row's name field, and the `@change`/`@input` of
     * its room controls: this draft now belongs to the user. */
    zigbeeRowEdited(ieee, field) {
      const draft = this.zigbeeRowDrafts[ieee];
      if (!draft) return;
      // The name field is a textarea, so a long name wraps where it can be
      // read; a name is still one line. A pasted line break becomes a space.
      if (field === "name" && /[\r\n]/.test(draft.name)) draft.name = draft.name.replace(/\s*[\r\n]+\s*/g, " ");
      draft[field + "Dirty"] = true;
      delete this.zigbeeRowSaved[ieee];
    },

    /** One `PATCH /api/zigbee/pairing/{ieee}`. The answer replaces the row -
     * it is the row as the route now sees it, `device_id` included. A
     * failure, 409 included, is shown on the row and nowhere else, and the
     * next GET shows why. */
    async patchZigbeeRow(ieee, patch) {
      delete this.zigbeeRowErrors[ieee];
      this.zigbeeRowBusy[ieee] = "save";
      try {
        const updated = await this.request("PATCH", `/api/zigbee/pairing/${encodeURIComponent(ieee)}`, patch);
        const row = this.zigbeeRow(ieee);
        if (row && updated) Object.assign(row, updated);
        return updated ?? row;
      } catch (error) {
        if (!this.noteZigbeeUnavailable(error)) this.zigbeeRowErrors[ieee] = error.message;
        return null;
      } finally {
        delete this.zigbeeRowBusy[ieee];
      }
    },

    /** "Add": names the device and, in doing so, makes it one of
     * the bridge's own (the route registers it). An explicit button rather
     * than a blur, because this is the step that puts the device into the
     * device list, the export and Loxone - and because the prefilled name
     * is often exactly right, so a user who agrees with it has no field to
     * leave. After it, name and room save on blur.
     *
     * Refused here, not only by the button's `:disabled`, while an action
     * is already running on the row or the list is answering 503: Enter in
     * the name field reaches this too, and two Enters sent two PATCHes
     * while the button looked disabled. */
    async adoptZigbeeDevice(ieee) {
      if (this.zigbeeRowBusy[ieee] || this.zigbeePairingUnavailable) return;
      const row = this.zigbeeRow(ieee);
      const draft = this.zigbeeRowDrafts[ieee];
      if (!row || !draft) return;
      const name = draft.name.trim() || row.suggested_name;
      const room = this.resolveRoomChoice(draft.room, draft.newRoom);
      const patch = { name };
      if (room) patch.room = room;
      // Marked BEFORE the request: the answer lands in the row with
      // `Object.assign`, which queues a render at once. Marked after it, that
      // render put the now-adopted row into the folded "already added" group
      // and the next one back into the open group - two rebuilds of the row,
      // and the focus lost from the field Enter was pressed in.
      this.zigbeeAddedHere[ieee] = true;
      const trigger = typeof document === "undefined" ? null : document.activeElement;
      const updated = await this.patchZigbeeRow(ieee, patch);
      if (!updated) {
        delete this.zigbeeAddedHere[ieee];
        return;
      }
      await this.refreshAdoptedZigbeeDevice(updated.device_id);
      this.settleZigbeeDraft(ieee, updated, { name, room });
      // Not "Saved.": right after adding, the row's line says where the
      // device went and that later edits save on their own - the one moment
      // that sentence is news.
      delete this.zigbeeRowSaved[ieee];
      this.keepZigbeeFocusAfterAdd(trigger);
    },

    /** Add pressed on the button: the button is gone once the row is added,
     * and the focus went with it, to the top of the page - a keyboard user
     * started over from the first link. It moves to the line that says
     * where the device went, which a screen reader then reads. Enter in the
     * name field keeps its focus, since that field stays. */
    keepZigbeeFocusAfterAdd(trigger) {
      const row = trigger?.closest?.(".zigbee-row");
      if (!row || typeof this.$nextTick !== "function") return;
      this.$nextTick(() => {
        if (trigger.isConnected && trigger.offsetParent !== null) return;
        row.querySelector(".zigbee-row-added-hint")?.focus();
      });
    },

    /** The name field's blur, on a device already adopted. Sent only when
     * the name actually changed; an emptied field goes back to the stored
     * name instead of saving a device with no name. */
    async saveZigbeeName(ieee) {
      const row = this.zigbeeRow(ieee);
      const draft = this.zigbeeRowDrafts[ieee];
      if (!row || !draft || !this.zigbeeRowAdopted(row) || !draft.nameDirty) return;
      const name = draft.name.trim();
      if (!name || name === row.name) {
        draft.name = row.name || row.suggested_name || "";
        draft.nameDirty = false;
        return;
      }
      const updated = await this.patchZigbeeRow(ieee, { name });
      if (!updated) return;
      await this.refreshAdoptedZigbeeDevice(updated.device_id);
      this.settleZigbeeDraft(ieee, updated, { name });
    },

    /** The room select's change and the new-room field's blur, on a device
     * already adopted. "+ New room…" with nothing typed yet is not a
     * choice, so it waits for the field. */
    async saveZigbeeRoom(ieee) {
      const row = this.zigbeeRow(ieee);
      const draft = this.zigbeeRowDrafts[ieee];
      if (!row || !draft || !this.zigbeeRowAdopted(row) || !draft.roomDirty) return;
      const room = this.resolveRoomChoice(draft.room, draft.newRoom);
      if (draft.room === NEW_ROOM_CHOICE && !room) return;
      if (room === (row.room ?? "")) {
        draft.room = row.room ?? "";
        draft.newRoom = "";
        draft.roomDirty = false;
        return;
      }
      const updated = await this.patchZigbeeRow(ieee, { room });
      if (!updated) return;
      await this.refreshAdoptedZigbeeDevice(updated.device_id);
      this.settleZigbeeDraft(ieee, updated, { room });
    },

    /** After a successful save: the draft takes the stored values again -
     * but only a field that still holds what was SENT. A user who went on
     * typing while the request was under way keeps what they typed. */
    settleZigbeeDraft(ieee, updated, sent) {
      const draft = this.zigbeeRowDrafts[ieee];
      if (!draft) return;
      if ("name" in sent && draft.name.trim() === sent.name) {
        draft.name = updated.name || draft.name;
        draft.nameDirty = false;
      }
      if ("room" in sent && this.resolveRoomChoice(draft.room, draft.newRoom) === sent.room) {
        draft.room = updated.room ?? "";
        draft.newRoom = "";
        draft.roomDirty = false;
      }
      this.zigbeeRowSaved[ieee] = true;
    },

    /** A Zigbee device the bridge has just adopted, renamed or moved has to
     * reach the device list, which reloads only on commissioning, removal
     * and a reconnect: without this the new tile appeared on the next page
     * load. Controls and signals are loaded for it the way
     * `commissionDevice()` loads them, so the tile does not sit on "Loading
     * signals…". */
    async refreshAdoptedZigbeeDevice(deviceId) {
      await this.loadDevices();
      if (deviceId !== null && deviceId !== undefined) {
        await Promise.all([this.loadControls(deviceId), this.loadSignals(deviceId)]);
      }
      this.reconcileRoomFilter();
    },

    async retryZigbeeDevice(ieee) {
      delete this.zigbeeRowErrors[ieee];
      this.zigbeeRowBusy[ieee] = "retry";
      try {
        const body = await this.request("POST", `/api/zigbee/pairing/${encodeURIComponent(ieee)}/retry`);
        const row = this.zigbeeRow(ieee);
        if (row && body?.state) row.state = body.state;
      } catch (error) {
        if (!this.noteZigbeeUnavailable(error)) this.zigbeeRowErrors[ieee] = error.message;
      } finally {
        delete this.zigbeeRowBusy[ieee];
      }
      this.scheduleZigbeePairingLoad(ZIGBEE_PAIRING_FAST_POLL_MS);
    },

    /** Removal, confirmed the way the device tile confirms one. The copy is
     * honest about what the route does: it asks the device to leave and
     * forgets it either way, and a device that was asleep never hears the
     * request - so it has to be factory-reset before it pairs anywhere
     * else. An adopted device leaves the device list too, and its Loxone
     * objects are orphaned exactly as a tile's removal says. */
    async removeZigbeeDevice(ieee) {
      const row = this.zigbeeRow(ieee);
      if (!row) return;
      // Trimmed before anything is appended: both sentences are YAML block
      // scalars and end in a newline, which the "\n\n" join turned into
      // three blank lines in the dialog.
      let confirmText = t("web.zigbee.remove_confirm", { name: this.zigbeeRowTitle(row) }).trimEnd();
      const deviceId = this.zigbeeRowAdopted(row) ? row.device_id : null;
      if (deviceId !== null) {
        confirmText += "\n\n" + t("web.zigbee.remove_confirm_adopted", { id: deviceId }).trimEnd();
        const affectedGroups = this.memberOfGroups({ id: deviceId });
        if (affectedGroups.length > 0) {
          confirmText +=
            "\n\n" +
            t("web.devices.remove_confirm_groups_note", {
              groups: affectedGroups.map((group) => group.label).join(", "),
            });
        }
      }
      if (!window.confirm(confirmText)) return;
      delete this.zigbeeRowErrors[ieee];
      this.zigbeeRowBusy[ieee] = "remove";
      try {
        await this.request("DELETE", `/api/zigbee/pairing/${encodeURIComponent(ieee)}`);
      } catch (error) {
        if (!this.noteZigbeeUnavailable(error)) this.zigbeeRowErrors[ieee] = error.message;
        delete this.zigbeeRowBusy[ieee];
        return;
      }
      // A list GET already under way was asked before the DELETE landed and
      // still carries the row: answered after this, it put the removed
      // device back on screen. The bump drops it - and since a dropped GET
      // arms no next poll, the next one is armed here.
      this.zigbeePairingSequence += 1;
      if (this.zigbeePairing) {
        this.zigbeePairing.rows = this.zigbeePairing.rows.filter((candidate) => candidate.ieee !== ieee);
      }
      delete this.zigbeeRowBusy[ieee];
      delete this.zigbeeRowDrafts[ieee];
      delete this.zigbeeRowSaved[ieee];
      delete this.zigbeeAddedHere[ieee];
      this.scheduleZigbeePairingLoad(this.zigbeePairingPollInterval());
      if (deviceId !== null) {
        if (this.signalsModalDevice === deviceId) this.closeSignalsModal();
        delete this.controlsBySubject[deviceId];
        delete this.signalsByDevice[deviceId];
        await this.loadDevices();
        this.reconcileRoomFilter();
        await this.loadGroups();
        await this.loadAllGroupControls();
      }
    },

    // ---------------------------------------------------------------------
    // Signals
    // ---------------------------------------------------------------------

    signalsModalDeviceObject() {
      return this.devices.find((device) => device.id === this.signalsModalDevice) || null;
    },

    /**
     * Opens the signal modal for a device.
     *
     * The `$nextTick` is mandatory, not a matter of style: `showModal()`
     * sets initial focus on the first focusable element IN the dialog,
     * and that does not exist until Alpine has built the `x-if` content.
     * Without this wait the dialog opens empty, focus stays on the
     * `<dialog>` itself, and the first Tab press starts over again at the
     * top of the document.
     *
     * `$refs` is safe here even though the comment on the tile menu
     * (index.html, finding 3) explicitly advises against it: that
     * objection applies to a registration that runs PER TILE and
     * overwrites itself. This `<dialog>` exists exactly once in the
     * document - the same situation as `pinLogListToTop`, which already
     * uses `this.$refs` today for the same reason.
     */
    openSignalsModal(device) {
      // `signalsError` is page-wide, but the modal is per device: without
      // this reset, another device's error (e.g. from the parallel load
      // in `startApp`, or from `saveTitle` after an Escape-triggered blur)
      // survives the device switch and hangs unnamed over a cleanly
      // loaded list. This is NOT a second reset of `signalsModalDevice` -
      // that rule applies exclusively to that one field, `signalsError`
      // is a state of its own.
      this.signalsError = null;
      this.signalsModalDevice = device.id;
      this.$nextTick(() => this.$refs.signalsModal.showModal());
      this.loadOutputs(this.outputSubject("d", device.id));
    },

    /**
     * Closes the modal via the native `close()` method instead of
     * clearing the state directly: `close()` fires the `close` event,
     * and its handler in index.html is the one place that resets
     * `signalsModalDevice` AND `expandedSignalKey` (finding 3 of the
     * 2026-09-07 follow-up review: without the second reset, the same
     * disclosure would immediately be open again the next time the same
     * device is opened, without the kebab menu having been clicked for
     * it). Writing `this.signalsModalDevice = null` here as well would
     * again mean two truths about the same state.
     */
    closeSignalsModal() {
      this.$refs.signalsModal.close();
    },

    // ---------------------------------------------------------------------
    // Expert settings
    // ---------------------------------------------------------------------

    expertModalDeviceObject() {
      return this.devices.find((device) => device.id === this.expertModalDevice) || null;
    },

    /** Opens the expert settings modal and loads its data. The `$nextTick`
     * before `showModal()` is needed for the same reason as in
     * `openSignalsModal`: the dialog's content is built by `x-if` and does
     * not exist yet on the tick this runs. */
    async openExpertModal(device) {
      this.expertError = null;
      this.expertData = null;
      this.expertModalDevice = device.id;
      this.$nextTick(() => this.$refs.expertModal.showModal());
      try {
        const data = await this.request("GET", `/api/devices/${device.id}/expert`);
        if (this.expertModalDevice === device.id) {
          this.expertData = data;
        }
      } catch (error) {
        if (this.expertModalDevice === device.id) {
          this.expertError = t("web.devices.expert_load_error", { message: error.message });
        }
      }
    },

    /** Closes via the native `close()` method, same as `closeSignalsModal`
     * - the `@close` handler on the `<dialog>` in index.html is the one
     * place that resets `expertModalDevice`/`expertData`/`expertError`. */
    closeExpertModal() {
      this.$refs.expertModal.close();
    },

    // ---------------------------------------------------------------------
    // Device configuration (design 2026-11-08, section 6)
    // ---------------------------------------------------------------------

    configModalDeviceObject() {
      return this.devices.find((device) => device.id === this.configModalDevice) || null;
    },

    async openConfigModal(device) {
      this.configError = null;
      this.configData = null;
      this.configDrafts = {};
      this.configBusy = {};
      this.configModalDevice = device.id;
      this.$nextTick(() => this.$refs.configModal.showModal());
      await this.loadConfig(device.id);
    },

    /** Loads the device's options. While a value waits for a sleeping
     * device, it asks again every 5 s, so "waiting for the device" turns
     * into the new value the moment the device takes it - without the
     * user reopening anything. */
    async loadConfig(deviceId) {
      clearTimeout(this.configPollTimer);
      this.configPollTimer = null;
      try {
        const data = await this.request("GET", `/api/devices/${deviceId}/options`);
        if (this.configModalDevice !== deviceId) return;
        this.configData = data;
        this.configError = null;
        if (data.options.some((option) => option.pending !== null)) {
          this.configPollTimer = setTimeout(() => this.loadConfig(deviceId), 5000);
        }
      } catch (error) {
        if (this.configModalDevice === deviceId) {
          this.configError = t("web.config.load_error", { message: error.message });
        }
      }
    },

    closeConfigModal() {
      this.$refs.configModal.close();
    },

    onConfigModalClosed() {
      clearTimeout(this.configPollTimer);
      this.configPollTimer = null;
      this.configModalDevice = null;
      this.configData = null;
      this.configError = null;
    },

    /** The value an option's control shows: the one still waiting for the
     * device, else the one the device reported. */
    configShownValue(option) {
      return option.pending !== null ? option.pending : option.value;
    },

    configValueText(option, value) {
      if (value === null || value === undefined) return t("web.config.value_unknown");
      if (option.kind === "switch") return value ? t("web.config.on") : t("web.config.off");
      if (option.kind === "enum") {
        const choice = option.choices.find((c) => c.value === value);
        return choice ? choice.label : String(value);
      }
      return option.unit ? `${value} ${option.unit}` : String(value);
    },

    async setConfigValue(option, value) {
      if (value === null || value === undefined || value === "") return;
      const deviceId = this.configModalDevice;
      this.configBusy = { ...this.configBusy, [option.key]: true };
      try {
        await this.request("POST", `/api/commands/${option.key}`, { value: String(value) });
        delete this.configDrafts[option.key];
        await this.loadConfig(deviceId);
      } catch (error) {
        this.configError = t("web.config.set_error", { title: option.title, message: error.message });
      } finally {
        const busy = { ...this.configBusy };
        delete busy[option.key];
        this.configBusy = busy;
      }
    },

    /** One checkbox for both directions: the output that sets the value
     * and the input that reports it go to Loxone together. */
    async toggleConfigExported(option) {
      const exported = !option.exported;
      try {
        await this.request("PATCH", `/api/commands/${option.key}`, { exported });
        if (option.signal_key) {
          await this.request("PATCH", `/api/signals/${option.signal_key}`, { exported });
        }
        option.exported = exported;
      } catch (error) {
        this.configError = t("web.config.export_error", { message: error.message });
      }
    },

    // ---------------------------------------------------------------------
    // Firmware updates (design 2026-09-30, 9.2)
    // ---------------------------------------------------------------------

    /** Loads the update overview and schedules the next load: every 5 s
     * while something runs, every 60 s otherwise. A `setTimeout` chain,
     * so a slow answer never stacks two polls. */
    async loadFirmware() {
      if (this.firmwareTimer) {
        clearTimeout(this.firmwareTimer);
        this.firmwareTimer = null;
      }
      const before = this.firmwareModalRow();
      try {
        this.firmware = await this.request("GET", "/api/firmware");
      } catch {
        // Keep the last known overview; the next poll tries again.
      }
      const after = this.firmwareModalRow();
      if (FIRMWARE_ACTIVE_STATES.includes(before?.state) && after && !FIRMWARE_ACTIVE_STATES.includes(after.state)) {
        // The install this dialog followed has ended. `failed` and
        // `interrupted` say so themselves; anything else is a success.
        this.firmwareDoneVersion = ["failed", "interrupted"].includes(after.state) ? null : after.installed;
      }
      if (!this.authenticated) return;
      const busy =
        this.firmware &&
        (this.firmware.check.running || this.firmware.updating_device_id !== null || this.firmware.queue.active);
      this.firmwareTimer = setTimeout(() => this.loadFirmware(), busy ? 5000 : 60000);
    },

    firmwareFor(deviceId) {
      return this.firmware?.devices.find((row) => row.device_id === deviceId) || null;
    },

    matterVersionText(value) {
      if (value === "<1.3") return t("web.firmware.matter_version_older");
      return value ?? "–";
    },

    firmwareStateText(row) {
      if (!row) return "";
      if (row.state === "transferring") {
        return row.progress === null
          ? t("web.firmware.state_transferring_no_progress")
          : t("web.firmware.state_transferring", { progress: row.progress });
      }
      // A queued device waits for its turn; a running one says how far it is.
      if (row.queue_position != null && !FIRMWARE_ACTIVE_STATES.includes(row.state)) {
        return t("web.firmware.state_queued", { position: row.queue_position });
      }
      return t("web.firmware.state_" + row.state);
    },

    /** Where an offer comes from, as a person reads it. The server sends
     * the library's value (`main-net-dcl`); the keys use underscores like
     * every other key in `strings.yaml`. An unknown source shows as sent. */
    firmwareSourceText(source) {
      const keys = {
        "main-net-dcl": "web.firmware.source_main_net_dcl",
        "test-net-dcl": "web.firmware.source_test_net_dcl",
        local: "web.firmware.source_local",
      };
      return keys[source] ? t(keys[source]) : source;
    },

    /** The pill on a device tile: an offer, a place in the update queue or
     * a running install. Empty when there is nothing to say - the tile
     * then shows no pill. */
    firmwarePillText(deviceId) {
      const row = this.firmwareFor(deviceId);
      if (!row) return "";
      if (row.queue_position != null && !FIRMWARE_ACTIVE_STATES.includes(row.state)) {
        return t("web.firmware.pill_queued");
      }
      if (row.state === "available" && row.offer) {
        return t("web.firmware.pill_available", { from: row.installed ?? "?", to: row.offer.version_string });
      }
      if (FIRMWARE_ACTIVE_STATES.includes(row.state)) {
        return this.firmwareStateText(row);
      }
      return "";
    },

    /** Whether an install is running on this row's device. */
    firmwareRunning(row) {
      return FIRMWARE_ACTIVE_STATES.includes(row?.state);
    },

    /** A stored offer can be installed again after a failed check or
     * install: the server accepts it while the device is reachable. */
    firmwareCanInstall(row) {
      if (!row) return false;
      if (row.state === "available") return true;
      return ["check_failed", "failed", "interrupted"].includes(row.state) && row.offer != null;
    },

    firmwareModalRow() {
      return this.firmwareModalDevice === null ? null : this.firmwareFor(this.firmwareModalDevice);
    },

    firmwareModalDeviceObject() {
      return this.devices.find((device) => device.id === this.firmwareModalDevice) || null;
    },

    /** Same `$nextTick` reason as `openExpertModal`: the content is built
     * by `x-if` and does not exist yet on this tick. */
    openFirmwareModal(device) {
      if (!device) return;
      this.firmwareError = null;
      this.firmwareDoneVersion = null;
      this.firmwareModalDevice = device.id;
      this.$nextTick(() => this.$refs.firmwareModal.showModal());
    },

    /** The `@close` handler on the `<dialog>` is the one place that resets
     * the dialog's state, like `closeExpertModal`. */
    closeFirmwareModal() {
      this.$refs.firmwareModal.close();
    },

    firmwareRows() {
      const rows = this.firmware?.devices ?? [];
      if (this.firmwareFilter === "available") return rows.filter((row) => row.state === "available");
      if (this.firmwareFilter === "no_source") return rows.filter((row) => row.state === "no_source");
      return rows;
    },

    firmwareCount(state) {
      return (this.firmware?.devices ?? []).filter((row) => row.state === state).length;
    },

    async checkFirmwareAll() {
      if (this.firmwareCheckBusy) return;
      this.firmwareError = null;
      this.firmwareCheckBusy = true;
      try {
        await this.request("POST", "/api/firmware/check");
      } catch (error) {
        this.firmwareError = t("web.firmware.action_error", { message: error.message });
      } finally {
        this.firmwareCheckBusy = false;
      }
      await this.loadFirmware();
    },

    async checkFirmwareOne() {
      const deviceId = this.firmwareModalDevice;
      this.firmwareError = null;
      this.firmwareDoneVersion = null;
      this.firmwareBusy = true;
      try {
        await this.request("POST", `/api/devices/${deviceId}/firmware/check`);
      } catch (error) {
        this.firmwareError = t("web.firmware.action_error", { message: error.message });
      } finally {
        this.firmwareBusy = false;
      }
      await this.loadFirmware();
    },

    async installFirmware() {
      const deviceId = this.firmwareModalDevice;
      const row = this.firmwareFor(deviceId);
      if (!row?.offer) return;
      this.firmwareError = null;
      this.firmwareDoneVersion = null;
      this.firmwareBusy = true;
      try {
        await this.request("POST", `/api/devices/${deviceId}/firmware/update`, {
          software_version: row.offer.version,
        });
      } catch (error) {
        this.firmwareError = t("web.firmware.action_error", { message: error.message });
      } finally {
        this.firmwareBusy = false;
      }
      await this.loadFirmware();
    },

    async setFirmwareDailyCheck(enabled, checkbox) {
      this.firmwareError = null;
      try {
        this.firmware = await this.request("PUT", "/api/firmware/settings", { daily_check_enabled: enabled });
      } catch (error) {
        this.firmwareError = t("web.firmware.action_error", { message: error.message });
        // The checkbox has already flipped; the server did not follow.
        if (checkbox) checkbox.checked = !enabled;
      }
    },

    // ---------------------------------------------------------------------
    // Firmware update queue (design 2026-10-01, 5.2): "Update all" opens a
    // checklist, the bridge installs the ticked devices one after another.
    // ---------------------------------------------------------------------

    /** The devices "Update all" offers: an offer, and not queued yet. */
    firmwareQueueCandidates() {
      return (this.firmware?.devices ?? []).filter(
        (row) => row.state === "available" && row.offer && row.queue_position === null,
      );
    },

    /** Every candidate starts ticked; the user unticks what should stay. */
    openFirmwareQueueModal() {
      this.firmwareError = null;
      this.firmwareQueueSelection = this.firmwareQueueCandidates().map((row) => row.device_id);
      this.firmwareQueueModalOpen = true;
      this.$nextTick(() => this.$refs.firmwareQueueModal.showModal());
    },

    /** As with the firmware dialog, `@close` resets the dialog's state. */
    closeFirmwareQueueModal() {
      this.$refs.firmwareQueueModal.close();
    },

    async startFirmwareQueue() {
      if (this.firmwareQueueBusy) return;
      this.firmwareError = null;
      this.firmwareQueueBusy = true;
      try {
        this.firmware = await this.request("POST", "/api/firmware/queue", {
          device_ids: this.firmwareQueueSelection,
        });
        this.closeFirmwareQueueModal();
      } catch (error) {
        // The dialog stays open and shows the error above its checklist.
        this.firmwareError = t("web.firmware.action_error", { message: error.message });
      } finally {
        this.firmwareQueueBusy = false;
      }
      await this.loadFirmware();
    },

    async resumeFirmwareQueue() {
      this.firmwareError = null;
      try {
        this.firmware = await this.request("POST", "/api/firmware/queue/resume");
      } catch (error) {
        this.firmwareError = t("web.firmware.action_error", { message: error.message });
      }
      await this.loadFirmware();
    },

    async clearFirmwareQueue() {
      this.firmwareError = null;
      try {
        this.firmware = await this.request("DELETE", "/api/firmware/queue");
      } catch (error) {
        this.firmwareError = t("web.firmware.action_error", { message: error.message });
      }
      await this.loadFirmware();
    },

    /** The running band: the device being updated and how far it is, or -
     * between two devices - only how many still wait. */
    firmwareQueueBusyText() {
      const queue = this.firmware?.queue;
      if (!queue) return "";
      const row = this.firmware.updating_device_id === null ? null : this.firmwareFor(this.firmware.updating_device_id);
      if (row && queue.device_ids.length === 0) {
        // The last device: "0 more queued" would read like a fault.
        return t("web.firmware.queue_running_last", { device: row.label, state: this.firmwareStateText(row) });
      }
      if (row) {
        return t("web.firmware.queue_running", {
          device: row.label,
          state: this.firmwareStateText(row),
          count: queue.device_ids.length,
        });
      }
      const waiting = queue.device_ids.length;
      return waiting === 1 ? t("web.firmware.queue_waiting_one") : t("web.firmware.queue_waiting_many", { count: waiting });
    },

    /** Label of the queue dialog's install button: singular for one device. */
    firmwareQueueInstallText() {
      const count = this.firmwareQueueSelection.length;
      return count === 1 ? t("web.firmware.queue_install_one") : t("web.firmware.queue_install_many", { count });
    },

    /** Step list of a running install, in the style of the bridge update
     * card: "done", "run" or "todo" per step. Transferring without a
     * progress yet means the device has not accepted the image so far. */
    firmwareSteps(row) {
      const order = ["accepted", "transfer", "restart", "confirmed"];
      const current = { transferring: row?.progress === null ? 0 : 1, stalled: 1, applying: 2 }[row?.state];
      return order.map((key, index) => ({
        key,
        status: current === undefined ? "todo" : index < current ? "done" : index === current ? "run" : "todo",
      }));
    },

    /**
     * Whether a mouse event lies on the modal's BACKDROP - and not on the
     * dialog itself.
     *
     * A `<dialog>` in `showModal()` state has a `::backdrop` pseudo
     * element over the entire window as its backdrop; mouse events on it
     * carry the `<dialog>` as their target. `event.target === el` alone
     * therefore does NOT distinguish the backdrop from the dialog - its
     * own scrollbar also belongs to the element and produces the same
     * target.
     *
     * The reliable difference is position: the dialog occupies exactly
     * its own rectangle, the backdrop everything outside it.
     *
     * An earlier attempt instead compared `offsetX` with `clientWidth`.
     * That only separates out a scrollbar that RESERVES SPACE; with an
     * overlay one (the macOS default, measures 0 px) it ran into nothing,
     * and neither a horizontal bar nor an RTL layout were covered. The
     * rectangle comparison needs none of these three case distinctions -
     * so it replaces them instead of retrofitting them one by one.
     */
    isBackdropEvent(event, el) {
      if (event.target !== el) {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      );
    },

    async loadSignals(deviceId) {
      this.signalsError = null;
      try {
        this.signalsByDevice[deviceId] = await this.request(
          "GET",
          `/api/devices/${deviceId}/signals`,
        );
        this.seedValueHistory(this.signalsByDevice[deviceId], Date.now());
      } catch (error) {
        this.signalsError = t("web.signals.load_error", { message: error.message });
      }
    },

    async saveTitle(signal) {
      const title = (this.titleDrafts[signal.key] ?? signal.title).trim();
      if (!title || title === signal.title) {
        return;
      }
      try {
        const updated = await this.request("PATCH", `/api/signals/${signal.key}`, { title });
        Object.assign(signal, updated);
      } catch (error) {
        this.signalsError = t("web.signals.title_save_error", { message: error.message });
      }
    },

    outputSubject(kind, id) {
      return id === null || id === undefined ? null : kind + id;
    },

    async loadOutputs(subject) {
      if (!subject) {
        return;
      }
      this.outputsError = null;
      const path = subject.startsWith("g")
        ? `/api/groups/${subject.slice(1)}/outputs`
        : `/api/devices/${subject.slice(1)}/outputs`;
      try {
        this.outputsBySubject[subject] = await this.request("GET", path);
      } catch (error) {
        this.outputsError = t("web.outputs.load_error", { message: error.message });
      }
    },

    // Two groups, placed by the server's `functional` - no copy of the
    // rule here. Stable keys for the same `x-init` reason as
    // `signalGroupsFor`.
    outputGroupsFor(subject) {
      const outputs = (subject && this.outputsBySubject[subject]) || [];
      return [
        {
          key: "functional",
          title: t("web.outputs.group_functional"),
          collapsible: false,
          outputs: outputs.filter((o) => o.functional),
        },
        {
          key: "expert",
          title: t("web.outputs.group_expert"),
          collapsible: true,
          outputs: outputs.filter((o) => !o.functional),
        },
      ].filter((group) => group.outputs.length > 0);
    },

    // The explanation names the lighting controller's actuator, so it is
    // shown only where there is a `lumitech` output to connect - a plug
    // has none.
    hasLumitechOutput(subject) {
      const outputs = (subject && this.outputsBySubject[subject]) || [];
      return outputs.some((o) => o.slug === "lumitech");
    },

    async toggleOutputExported(output) {
      try {
        const updated = await this.request("PATCH", `/api/commands/${output.key}`, {
          exported: !output.exported,
        });
        Object.assign(output, updated);
      } catch (error) {
        this.outputsError = t("web.outputs.export_flag_error", { message: error.message });
      }
    },

    async toggleExported(signal) {
      try {
        const updated = await this.request("PATCH", `/api/signals/${signal.key}`, {
          exported: !signal.exported,
        });
        Object.assign(signal, updated);
      } catch (error) {
        this.signalsError = t("web.signals.export_flag_error", { message: error.message });
      }
    },

    // How many signals of this device actually go to Loxone as an
    // input. `exported` alone is not enough: a signal whose value fits
    // no Loxone input (`exportable === false`) produces none -
    // the same distinction that `to_inputs` makes server-side.
    exportedSignalCount(deviceId) {
      const signals = this.signalsByDevice[deviceId];
      return signals ? signals.filter((s) => s.exported && s.exportable).length : 0;
    },

    signalCount(deviceId) {
      const signals = this.signalsByDevice[deviceId];
      return signals ? signals.length : 0;
    },

    // Only what is ON gets switched off. A `toggleExported` over all
    // signals would invert the selection instead of clearing it - but
    // the button is called "deselect all", not "invert".
    async deselectAllSignals(deviceId) {
      const signals = this.signalsByDevice[deviceId] || [];
      for (const signal of signals) {
        if (signal.exported) {
          await this.toggleExported(signal);
        }
      }
    },

    async toggleResend(signal) {
      try {
        const updated = await this.request("PATCH", `/api/signals/${signal.key}`, {
          resend: !signal.resend,
        });
        Object.assign(signal, updated);
      } catch (error) {
        this.signalsError = t("web.signals.resend_toggle_error", { message: error.message });
      }
    },

    async writeRaw(signal) {
      const value = this.rawWriteDrafts[signal.key];
      if (value === undefined || value === "") {
        return;
      }
      this.rawWriteBusyKey = signal.key;
      try {
        await this.request("POST", `/api/signals/${signal.key}/write`, { value: String(value) });
        this.rawWriteMessages[signal.key] = { text: t("web.signals.write_success"), isError: false };
      } catch (error) {
        this.rawWriteMessages[signal.key] = { text: error.message, isError: true };
      } finally {
        this.rawWriteBusyKey = null;
      }
    },

    rawWriteMessageClass(signal) {
      const message = this.rawWriteMessages[signal.key];
      return message && message.isError ? "hint danger-text" : "hint";
    },

    toggleSignalDetails(signal) {
      this.expandedSignalKey = this.expandedSignalKey === signal.key ? null : signal.key;
    },

    // The raw-value field only makes sense for attributes (an event has
    // no stored value that you could overwrite) - the origin note above
    // it, by contrast, applies to both signal kinds. As its own
    // helper instead of `signal.kind === 'attribute'` directly in the
    // markup, so the same condition does not appear twice in the source.
    isAttributeSignal(signal) {
      return signal.kind === "attribute";
    },

    /**
     * Formulates a signal's origin as a plain-text sentence for the
     * disclosure.
     *
     * `signal.path` already carries the same information as "1/59/1" -
     * that the THIRD segment in it is the element is knowledge about the
     * path format and therefore belongs in a named function, not as
     * `signal.path.split('/')[2]` right in the markup (the same reason as
     * with `commandsFor` further above: an ordinary function is more
     * readable than an expression with a built-in decomposition rule in
     * the markup - and if the path format changes, there is exactly one
     * place for that instead of a search through `index.html`).
     */
    signalOriginText(signal) {
      return t("web.signals.origin", {
        endpoint: signal.endpoint,
        cluster: signal.cluster_id,
        element: signal.path.split("/")[2],
      });
    },

    // ---------------------------------------------------------------------
    // Control modal: sliders instead of bare number fields for
    // value-carrying commands. Structure, opening, closing, and backdrop
    // click follow the signal modal above exactly - see its comments
    // for the rationale.
    // ---------------------------------------------------------------------

    /** The modal's subject, resolved against the CURRENT lists - the field
     * holds an id, not an object, for the reason given there. A string
     * subject is a group ("g3"), a number is a device id; the two cannot be
     * confused. */
    controlModalDeviceObject() {
      if (typeof this.controlModalDevice === "string") {
        return (
          this.groups.find((group) => this.groupSubject(group) === this.controlModalDevice) || null
        );
      }
      return this.devices.find((device) => device.id === this.controlModalDevice) || null;
    },

    /**
     * Whether this subject's controls must be blocked because it cannot be
     * reached. An OFFLINE DEVICE blocks: a command to it would be the
     * silent nothing Spec 8.1 exists to prevent.
     *
     * A GROUP never blocks. It has no online state of its own, and an
     * aggregate over six lamps would be exactly the invention design
     * section 2 rules out - "some of them are offline" is not a reason to
     * refuse the ones that are not. A fan-out with an unreachable member
     * answers 502 and names it (design 3.2), which is the honest place for
     * that information; the reachable lamps still switch.
     */
    subjectOffline(subject) {
      if (typeof subject === "string") {
        return false;
      }
      const device = this.devices.find((entry) => entry.id === subject);
      return device ? !this.isOnline(device) : false;
    },

    /** The member a group's slider positions were read from, or "" for a
     * device (whose controls carry no such field). The modal shows it under
     * every slider: a group has no state of its own, and naming the device
     * the number came from is the honest alternative both to hiding it and
     * to presenting it as the group's (design 5). */
    controlSeedLabel(subject) {
      const controls = this.controlsBySubject[subject];
      return controls && controls.seed_device_label ? controls.seed_device_label : "";
    },

    /**
     * Opens the control modal. The `$nextTick` is mandatory, not style -
     * the same reasoning as with `openSignalsModal`: `showModal()` sets
     * the initial focus on the first focusable element IN the dialog,
     * and that does not exist until Alpine has built the `x-if` content.
     */
    openControlModal(device) {
      this.deviceActionError = null;
      this.controlModalDevice = device.id;
      this.controlDrafts = this.readStartValues(device.id);
      this.controlTab = this.controlDrafts.colormode === 0 ? "colour" : "white";
      this.$nextTick(() => this.$refs.controlModal.showModal());
    },

    /**
     * The same modal for a group. The start values come from the SEED
     * member that `GET /api/groups/{id}/controls` names, not from the group
     * - a group has no state to read (design 2), and the lamp-controls
     * design ruled out a slider with no start value at all, because the
     * first nudge then yanks the light somewhere and proves nothing about
     * what it changed. `readStartValues` therefore runs against the seed
     * device's signals, which are already loaded like every other device's.
     *
     * An empty group has no seed: the drafts stay empty and every slider
     * falls back to the "start value unknown" note the device path already
     * shows, rather than to a made-up position.
     */
    openGroupControlModal(group) {
      this.groupActionError = null;
      const subject = this.groupSubject(group);
      const controls = this.controlsBySubject[subject];
      this.controlModalDevice = subject;
      this.controlDrafts =
        controls && controls.seed_device_id !== null && controls.seed_device_id !== undefined
          ? this.readStartValues(controls.seed_device_id)
          : {};
      this.controlTab = this.controlDrafts.colormode === 0 ? "colour" : "white";
      this.$nextTick(() => this.$refs.controlModal.showModal());
    },

    /** Closes via `close()`, so the `close` handler in index.html
     * stays the one place that resets `controlModalDevice` -
     * the same rule as with `closeSignalsModal`. */
    closeControlModal() {
      this.$refs.controlModal.close();
    },

    // The slugs under which a device's signals carry the start values.
    // `signalsByDevice` holds ALL signals, not only the
    // exported ones (see api/devices.py, `get_signals`), and their values
    // are already scaled (loxone/values.py, `to_loxone_value`) - level
    // and saturation in percent, hue in degrees. Only the color
    // temperature stays in mired, because Kelvin is a reciprocal that
    // `scale` cannot do.
    // Looked up by PATH, not by the slug in the key: if a key collides
    // within a device, `Store._assign_key` appends the element ID
    // (`d1_1_hue_0`), and a comparison against `_hue` would then come up
    // empty. `SignalOut.path` is "endpoint/cluster/element" and therefore
    // exact.
    signalValueByPath(deviceId, clusterId, elementId) {
      const signals = this.signalsByDevice[deviceId] || [];
      const signal = signals.find((entry) => entry.path.endsWith(`/${clusterId}/${elementId}`));
      return signal ? this.liveValueOf(signal) : undefined;
    },

    /**
     * Read once on open, then NOT kept in sync afterward (design
     * 2026-09-07, section 2). Without these start values, every slider
     * would sit at a made-up position, and the first nudge would yank the
     * light off somewhere - the click would then prove nothing about the
     * state it just changed.
     *
     * `undefined` stays `undefined` and is not replaced by a null:
     * the UI shows the note "start value unknown" for that instead,
     * rather than faking knowledge that does not exist.
     */
    readStartValues(deviceId) {
      // Cluster 8 attribute 0 = CurrentLevel; cluster 768: 0 = CurrentHue,
      // 1 = CurrentSaturation, 7 = ColorTemperatureMireds, 8 = ColorMode.
      // All checked against the installed SDK (see design, section 4).
      const mireds = this.signalValueByPath(deviceId, 768, 7);
      return {
        percent: this.signalValueByPath(deviceId, 8, 0),
        kelvin: mireds > 0 ? Math.round(1000000 / mireds) : undefined,
        hue: this.signalValueByPath(deviceId, 768, 0),
        saturation: this.signalValueByPath(deviceId, 768, 1),
        colormode: this.signalValueByPath(deviceId, 768, 8),
      };
    },

    // ---------------------------------------------------------------------
    // Export
    // ---------------------------------------------------------------------

    async loadExportStatus() {
      this.exportError = null;
      try {
        const rows = await this.request("GET", "/api/export/status");
        const byDevice = {};
        const byGroup = {};
        // One list, two shapes (`api/export.py`, `status` - final fix
        // pass, review finding Important #1): a device row carries
        // `device_id`, a group row carries `group_id` instead, never
        // both, so this is how the two are told apart rather than a
        // second field naming which is which.
        for (const row of rows) {
          if (row.group_id !== undefined) {
            byGroup[row.group_id] = row;
          } else {
            byDevice[row.device_id] = row;
          }
        }
        this.exportStatusByDevice = byDevice;
        this.exportStatusByGroup = byGroup;
      } catch (error) {
        this.exportError = t("web.export.status_load_error", { message: error.message });
      }
    },

    async loadExportOverview() {
      this.exportOverviewError = null;
      try {
        this.exportOverview = await this.request("GET", "/api/export/overview");
      } catch (error) {
        this.exportOverviewError = t("web.export.overview_load_error", { message: error.message });
      }
    },

    /** A capability chip's text (`export.capabilities`): a known key is
     * translated, anything else is the signal's title as it is. */
    exportCapabilityLabel(capability) {
      return capability.key ? t(`web.export.cap_${capability.key}`) : capability.label;
    },

    /** The chips of one row: values to Loxone first, then commands from
     * Loxone, at most `limit`, and how many more there are. A member shows
     * what its mode exports - nothing through the group, inputs only for
     * status values. */
    exportChips(entry, limit = 4) {
      const mode = entry.mode ?? "full";
      const inputs = mode === "group" ? [] : entry.inputs ?? [];
      const outputs = mode === "full" ? entry.outputs ?? [] : [];
      const all = [
        ...inputs.map((c) => ({ direction: "in", label: this.exportCapabilityLabel(c) })),
        ...outputs.map((c) => ({ direction: "out", label: this.exportCapabilityLabel(c) })),
      ];
      return { shown: all.slice(0, limit), more: Math.max(0, all.length - limit) };
    },

    exportRoomKey(room) {
      return room.name ?? "";
    },

    exportRoomLabel(room) {
      return room.name ?? t("web.export.overview_no_room");
    },

    exportGroupOwnCount(group) {
      return group.members.filter((m) => m.mode !== "group").length;
    },

    /** Owners ("d12", "g3") whose objects differ from the uploaded
     * project file, from the project-sync plan - `null` while no file has
     * been read in this session.
     *
     * The only comparison the export screen makes (2026-11-08, at the
     * user's request): "changed since the last export" depended on a ZIP
     * download stamping `exported_at`, and the project sync - the way
     * people actually export - never does, so everything read as changed
     * forever. The uploaded file is what Loxone really has. An orphaned
     * object counts too: it is left in the file for the user to remove;
     * its owner comes from its key (`d12_...`), as the plan carries no id
     * for it. */
    exportPlanChangedOwners() {
      const plan = this.projectSync.plan;
      if (!plan || !plan.entries) return null;
      const owners = new Set();
      for (const entry of plan.entries) {
        if (this.projectSyncStatusBucket(entry.status) === "unchanged") continue;
        if (entry.device_id >= 0) {
          owners.add((entry.owner_kind === "group" ? "g" : "d") + entry.device_id);
        } else {
          const match = /^([dg]\d+)_/.exec(entry.key);
          if (match) owners.add(match[1]);
        }
      }
      return owners;
    },

    exportCompared() {
      return this.exportPlanChangedOwners() !== null;
    },

    exportOwnerChanged(kind, id) {
      const owners = this.exportPlanChangedOwners();
      return owners !== null && owners.has(kind + id);
    },

    exportGroupChanged(group) {
      return (
        this.exportOwnerChanged("g", group.group_id) ||
        group.members.some((m) => this.exportOwnerChanged("d", m.device_id))
      );
    },

    exportRoomChangedCount(room) {
      let count = 0;
      for (const group of room.groups) {
        if (this.exportOwnerChanged("g", group.group_id)) count += 1;
        count += group.members.filter((m) => this.exportOwnerChanged("d", m.device_id)).length;
      }
      return count + room.devices.filter((d) => this.exportOwnerChanged("d", d.device_id)).length;
    },

    exportRoomMeta(room) {
      const parts = [];
      const groups = room.groups.length;
      const devices = room.devices.length;
      if (groups > 0) {
        parts.push(
          groups === 1
            ? t("web.export.overview_room_groups_one")
            : t("web.export.overview_room_groups_many", { count: groups }),
        );
      }
      if (devices > 0) {
        parts.push(
          devices === 1
            ? t("web.export.overview_room_devices_one")
            : t("web.export.overview_room_devices_many", { count: devices }),
        );
      }
      return parts.join(" · ");
    },

    exportGroupSub(group) {
      const count = group.members.length;
      const members =
        count === 1
          ? t("web.export.overview_room_devices_one")
          : t("web.export.overview_room_devices_many", { count });
      return t("web.export.overview_group_sub", { members });
    },

    exportDeviceSub(device) {
      if (device.transport) return t(`web.devices.transport_${device.transport}`);
      return device.technology === "zigbee" ? "Zigbee" : "Matter";
    },

    /** A room starts open when it differs from the uploaded project file; searching opens
     * every room it found something in. A room the user opened or closed
     * stays that way. */
    exportRoomOpen(room) {
      if (this.exportSearch.trim()) return true;
      const key = this.exportRoomKey(room);
      if (key in this.exportOpenRooms) return this.exportOpenRooms[key];
      // Before a project file is read, nothing tells rooms apart: all open.
      if (!this.exportCompared()) return true;
      return this.exportRoomChangedCount(room) > 0;
    },

    toggleExportRoom(room) {
      const key = this.exportRoomKey(room);
      this.exportOpenRooms = { ...this.exportOpenRooms, [key]: !this.exportRoomOpen(room) };
    },

    exportMembersOpen(group) {
      if (group.group_id in this.exportOpenMembers) return this.exportOpenMembers[group.group_id];
      // Open when one of them is exported on its own: the user chose that,
      // so it is worth seeing.
      return this.exportGroupOwnCount(group) > 0;
    },

    toggleExportMembers(group) {
      this.exportOpenMembers = {
        ...this.exportOpenMembers,
        [group.group_id]: !this.exportMembersOpen(group),
      };
    },

    exportMatches(text, room, ...lists) {
      const query = this.exportSearch.trim().toLowerCase();
      if (!query) return true;
      const haystack = [text, this.exportRoomLabel(room)];
      for (const list of lists) {
        for (const capability of list ?? []) haystack.push(this.exportCapabilityLabel(capability));
      }
      return haystack.some((value) => String(value).toLowerCase().includes(query));
    },

    /** The rooms as shown: narrowed by the search and by "changed only",
     * a room with nothing left in it dropped. A group stays when it or one
     * of its members matches. */
    exportVisibleRooms() {
      if (!this.exportOverview) return [];
      const rooms = [];
      for (const room of this.exportOverview.rooms) {
        const groups = room.groups.filter((group) => {
          if (this.exportChangedOnly && !this.exportGroupChanged(group)) {
            return false;
          }
          return (
            this.exportMatches(group.label, room, group.outputs) ||
            group.members.some((m) => this.exportMatches(m.label, room, m.inputs, m.outputs))
          );
        });
        const devices = room.devices.filter(
          (device) =>
            (!this.exportChangedOnly || this.exportOwnerChanged("d", device.device_id)) &&
            this.exportMatches(device.label, room, device.inputs, device.outputs),
        );
        if (groups.length + devices.length > 0) rooms.push({ ...room, groups, devices });
      }
      return rooms;
    },

    exportChangedTotal() {
      if (!this.exportOverview) return 0;
      return this.exportOverview.rooms.reduce((sum, room) => sum + this.exportRoomChangedCount(room), 0);
    },

    exportSummaryViaGroup() {
      const count = this.exportOverview ? this.exportOverview.totals.via_group : 0;
      if (count === 0) return "";
      return count === 1
        ? t("web.export.summary_via_group_one")
        : t("web.export.summary_via_group_many", { count });
    },

    exportSummaryChanged() {
      if (!this.exportCompared()) return t("web.export.summary_not_compared");
      const count = this.exportChangedTotal();
      if (count === 0) return t("web.export.summary_matches_file");
      return count === 1
        ? t("web.export.summary_differs_one")
        : t("web.export.summary_differs_many", { count });
    },

    exportBridgeLine() {
      const missing = t("web.export.overview_not_set");
      const bridge = this.bridgeSettings.bridge_ip
        ? `${this.bridgeSettings.bridge_ip}:${this.bridgeSettings.listen_port}`
        : missing;
      return t("web.export.overview_bridge_line", {
        miniserver: this.bridgeSettings.miniserver_ip || missing,
        bridge,
      });
    },

    /** A group member's export mode (design 2026-11-07, section 2). The
     * device tiles' "changed since export" depends on it too, hence the
     * status reload. */
    async setMemberExport(member, mode) {
      if (member.mode === mode) return;
      this.exportOverviewError = null;
      this.exportModeBusy = { ...this.exportModeBusy, [member.device_id]: true };
      try {
        await this.request("PATCH", `/api/devices/${member.device_id}`, { group_export: mode });
        await Promise.all([this.loadExportOverview(), this.loadExportStatus()]);
      } catch (error) {
        this.exportOverviewError = t("web.export.overview_mode_failed", { message: error.message });
      } finally {
        const { [member.device_id]: _, ...rest } = this.exportModeBusy;
        this.exportModeBusy = rest;
      }
    },

    /** "Update Loxone project": the project sync below does the work; this
     * opens its file picker and brings its card into view, where the plan
     * appears. */
    exportStatusFor(deviceId) {
      return this.exportStatusByDevice[deviceId] || null;
    },

    // The group counterparts of `exportedAtFor`/`changedSinceExport`
    // below (final fix pass, review finding Important #1) - same
    // fallbacks, same cautious default for a group not yet in the map
    // (not loaded yet, or never exported: both must read as "changed").
    groupExportStatusFor(groupId) {
      return this.exportStatusByGroup[groupId] || null;
    },

    // ---------------------------------------------------------------------
    // Settings
    // ---------------------------------------------------------------------

    async loadSettings() {
      this.settingsError = null;
      try {
        this.bridgeSettings = await this.request("GET", "/api/settings");
        this.settingsDraft = {
          miniserver_ip: this.bridgeSettings.miniserver_ip ?? "",
          bridge_ip: this.bridgeSettings.bridge_ip ?? "",
          udp_port: this.bridgeSettings.udp_port,
          listen_port: this.bridgeSettings.listen_port,
        };
      } catch (error) {
        this.settingsError = t("web.settings.load_error", { message: error.message });
      }
    },

    async loadRadios() {
      this.radiosError = null;
      // Read before the answer replaces them - see `jobEnded` below.
      const phaseWasActive = this.radiosPhaseActive();
      const awaitedJobId = this.radiosPendingJobId;
      try {
        this.radios = await this.request("GET", "/api/radios");
      } catch (error) {
        // Same rule as `loadUpdateStatus()`'s own 401 branch (see its
        // comment): a session that has ended elsewhere will never answer
        // this poll either, so keeping the timer armed would just fire
        // this same request every two seconds against a dead session
        // until the page is reloaded by hand.
        if (!this.authenticated) {
          this.stopRadiosTimer();
          return;
        }
        this.radiosError = t("web.settings.load_error", { message: error.message });
        return;
      }
      // No `current` at all - Review-Fix Critical/Minor #4: a `null`
      // `current` (sidecar missing/outdated) means the bridge genuinely
      // does not know what is configured, not that Thread is off and
      // Bluetooth is adapter 0. The draft is deliberately left as it was
      // (last known values, or the constructor defaults before the first
      // load) - `radiosThreadOptions()`/`radiosBluetoothOptions()` render
      // an explicit "unknown" placeholder in this case regardless of
      // whatever the draft happens to hold, and `radiosChanged()`/
      // `radiosConfirmKeys()` already refuse to treat any draft as a
      // change without a `current` to compare it against.
      // A radios job that has just reached a terminal phase - seen running
      // on an earlier poll, or finished before the first poll after its
      // POST. Thread may have been turned off or moved, and the Zigbee row
      // below reads which stick Thread holds: without a reload it kept the
      // freed stick locked as "in use for Thread" until Rescan.
      const job = this.radios.job;
      const jobEnded =
        Boolean(job) && !this.radiosPhaseActive() && (phaseWasActive || (awaitedJobId !== null && job.id === awaitedJobId));
      if (jobEnded) this.loadZigbeeRadio();
      const current = this.radios.current;
      if (current && !this.radiosDirty) {
        this.radiosDraft = {
          threadDevice: current.thread_enabled ? current.thread_device ?? "" : "",
          bluetoothAdapter: current.bluetooth_adapter,
        };
      }
      if (this.radiosPendingJobId !== null && this.radios.job?.id === this.radiosPendingJobId) {
        this.radiosPendingJobId = null;
        this.radiosPendingDeadline = null;
      }
      // `radiosJobAbandoned` is sticky on purpose (it must survive the poll
      // that would otherwise re-render it away), and that left it with no
      // exit but a page reload: `confirmApplyRadios()` was the only place
      // that ever cleared it, so a user who had seen it kept seeing it
      // while leaving Settings, coming back and pressing Rescan. A sidecar
      // that answers again with nothing running is proof the standing
      // warning no longer describes anything - clear it here.
      //
      // Review-Fix Minor: `radiosPendingMissed` used to be cleared by this
      // same condition, but `switchView("settings")` calls `loadRadios()`
      // (see the `view === "settings"` branch above), so simply reopening
      // Settings satisfied "sidecar ready, no phase active" and wiped the
      // "never collected" banner with nothing having actually resolved -
      // the request was still uncollected, the draft resynced to the
      // unrevert state, and no explanation was left on screen. That flag
      // must survive until the user acts on it, so it is intentionally
      // left out of this clearing block; `rescanRadios()` is its only exit.
      if (this.radios.sidecar === "ready" && !this.radiosPhaseActive()) {
        this.radiosJobAbandoned = false;
        this.radiosStallSince = null;
      }
      // Stall case (a) - Review-Fix Critical #2: `api/radios.py` returns
      // the frozen `job` regardless of sidecar health, so a dead sidecar
      // (crashed mid-job) never advances `phase` again. `radiosStalled()`
      // reads the CURRENT `radios.sidecar` value (see its own comment for
      // why that stays a live check, not a sticky one).
      //
      // Requiring the silence to PERSIST for `RADIOS_STALL_GRACE_MS` is
      // the fix for what that check did when it fired on the first stale
      // poll: with the sidecar's own heartbeat frozen for the whole of a
      // long step (see `refresh_heartbeat()` in radios-once.sh, which is
      // where the real bug was), about 30 seconds into a completely
      // healthy stick switch the card declared the job abandoned, stopped
      // polling, dropped the step list and put up a red banner - and then
      // the job finished successfully with the card never saying so. The
      // first stale poll starts the clock; only silence that outlasts the
      // window sets the flag, and any answering poll resets the clock.
      if (this.radiosStalled()) {
        if (this.radiosStallSince === null) {
          this.radiosStallSince = Date.now();
        } else if (Date.now() - this.radiosStallSince >= RADIOS_STALL_GRACE_MS) {
          this.radiosJobAbandoned = true;
        }
      } else {
        this.radiosStallSince = null;
      }
      // Stall case (b): accepted but never collected - the same shape as
      // `loadUpdateStatus()`'s own deadline check. Clearing
      // `radiosPendingJobId` here is what lets `keepPolling` below give up
      // on its own once the window closes, exactly as it already did the
      // moment a real job showed up (branch above) - see
      // `radiosNeverCollected()` for the sticky flag this sets.
      if (
        this.radiosPendingJobId !== null &&
        this.radiosPendingDeadline !== null &&
        Date.now() >= this.radiosPendingDeadline
      ) {
        this.radiosPendingMissed = true;
        this.radiosPendingJobId = null;
        this.radiosPendingDeadline = null;
      }
      // `radiosJobAbandoned` stops the poll outright: nothing further will
      // ever change for a job the sidecar has gone silent on. The
      // pending-pickup case needs no separate deadline check here - the
      // branch above already clears `radiosPendingJobId` once the window
      // closes, so this reads exactly like the pre-fix condition did.
      const keepPolling =
        !this.radiosJobAbandoned && (this.radiosPendingJobId !== null || this.radiosJobRunning());
      if (keepPolling && this.radiosTimer === null) {
        this.radiosTimer = setInterval(() => this.loadRadios(), 2000);
      } else if (!keepPolling && this.radiosTimer !== null) {
        this.stopRadiosTimer();
      }
    },

    stopRadiosTimer() {
      if (this.radiosTimer) {
        clearInterval(this.radiosTimer);
        this.radiosTimer = null;
      }
    },

    radiosCurrentThread() {
      const current = this.radios?.current;
      return current && current.thread_enabled ? current.thread_device ?? "" : "";
    },

    radiosThreadOptions() {
      // Review-Fix Critical/Minor #4: `current: null` (sidecar missing or
      // outdated, `api/radios.py`) means the bridge genuinely does not
      // know what is configured. The normal list below would otherwise
      // render the constructor default ("" - no stick) as if it were a
      // confirmed fact, or leave a real stick from the last successful
      // load marked "in use" when nothing has re-confirmed that since.
      // Checked against `this.radios` (not just `current`) so this still
      // returns the ordinary "nothing loaded yet" empty-ish list before
      // the first `loadRadios()` call, same as before this fix - only a
      // REPORTED `null` renders as unknown.
      if (this.radios && this.radios.current === null) {
        return [{ value: "", label: t("web.radios.thread_unknown"), inUse: false, missing: false, zigbee: false }];
      }
      const current = this.radios?.current;
      const inUse = this.radiosCurrentThread();
      // `zigbee` is set on EVERY option, `false` where it does not apply:
      // Alpine binds an `undefined` from a dotted expression as `""`, and
      // for a boolean attribute `""` means present - so `:disabled` on an
      // option without the key disabled it. Measured in the browser: "No
      // Thread stick (Thread off)" came out disabled, and Thread could no
      // longer be turned off from the card.
      const options = [
        { value: "", label: t("web.radios.no_thread_stick"), inUse: inUse === "", missing: false, zigbee: false },
      ];
      for (const radio of this.radios?.serial ?? []) {
        const name = this.stickName(radio);
        const suffix = radio.serial ? ` · …${radio.serial.slice(-4)}` : "";
        // `zigbee` is the server's `is_zigbee`: the stick the Zigbee row is
        // set up with, which `POST /api/radios` refuses for Thread.
        options.push({
          value: radio.path,
          label: name + suffix,
          inUse: radio.path === inUse,
          missing: false,
          zigbee: Boolean(radio.is_zigbee),
        });
      }
      if (current && current.thread_enabled && current.thread_device && !current.thread_device_present) {
        options.push({
          value: current.thread_device,
          label: t("web.radios.missing", { path: current.thread_device }),
          inUse: true,
          missing: true,
          zigbee: false,
        });
      }
      return options;
    },

    /** A USB stick's name, in the Thread row and in the Zigbee row alike -
     * one helper and one order, because two orders named the same MG24
     * "SONOFF Dongle Plus MG24" in one row and "SONOFF Zigbee Dongle Plus
     * MG24" in the other, and a user cannot tell those are one stick.
     *
     * The order: the USB product string, else the fingerprint table's name,
     * else the manufacturer, else the tty, else the by-id tail. The product
     * string comes first because it is what the stick calls itself - the
     * name in its by-id path and on its packaging - and because the
     * fingerprint table is a Zigbee table: in the Thread row, a stick
     * running Thread named "... Zigbee Dongle ..." would read as the wrong
     * stick. The fingerprint name fills the gap of a stick with no product
     * string, which the Thread row would otherwise call "ttyUSB1".
     *
     * `GET /api/radios` and `GET /api/zigbee/radio` each carry part of that
     * (only the first has manufacturer and tty, only the second has the
     * fingerprint), so both answers are read, matched by path. */
    stickName(stick) {
      const sources = [
        stick,
        (this.radios?.serial ?? []).find((candidate) => candidate.path === stick.path),
        (this.zigbee?.serial ?? []).find((candidate) => candidate.path === stick.path),
      ].filter(Boolean);
      const first = (read) => sources.map(read).find(Boolean);
      return (
        first((source) => source.product) ||
        first((source) => source.fingerprint?.name) ||
        first((source) => source.manufacturer) ||
        first((source) => source.tty) ||
        stick.path.split("/").pop()
      );
    },

    /** The text of a Thread `<option>`. One suffix for the stick's use, not
     * two: a stick both in use for Thread AND set up for Zigbee used to
     * read "... · in use · in use for Zigbee".
     *
     * The plain "in use" is left off while the draft still points at that
     * option, the rule `zigbeeRadioOptions()` already follows: a narrow
     * native select cuts the CLOSED select's text off from the right, and
     * the maintainer's real stick name came out as "SONOFF Dongle Plus MG24
     * · …50c9 · ir". The selected option being the configured one already
     * says it is in use, and the marker returns in the list as soon as the
     * draft moves elsewhere. */
    radiosThreadOptionLabel(option) {
      if (option.inUse && option.zigbee) return option.label + " · " + t("web.radios.thread_zigbee_took_over");
      if (option.inUse && this.radiosDraft.threadDevice !== option.value) {
        return option.label + " · " + t("web.radios.in_use");
      }
      if (option.zigbee) return option.label + " · " + t("web.radios.thread_option_zigbee");
      return option.label;
    },

    /** The text of a Bluetooth `<option>`, by the same "in use" rule as
     * `radiosThreadOptionLabel()`. The blocked marker stays either way: an
     * rfkill-blocked adapter is news even while it is the selected one. */
    radiosBluetoothOptionLabel(option) {
      let label = option.label;
      if (option.inUse && this.radiosDraft.bluetoothAdapter !== option.value) {
        label += " · " + t("web.radios.in_use");
      }
      if (option.blocked) label += " · " + t("web.radios.option_blocked");
      return label;
    },

    /** The line under the Thread select that says which stick Zigbee holds
     * and how to free it, or `null` when the list holds no Zigbee stick.
     *
     * Mirrors `zigbeeThreadHint()`: the option's own suffix is what a
     * narrow native select cuts off first (same 375 px measurement), and a
     * disabled option that gives no reason reads as detection being
     * broken. `option.label` already carries the stick's name
     * (`stickName()`, plus the serial-id suffix
     * `radiosThreadOptions()` bakes in), so it doubles as the `{name}` this
     * hint names - the same words the user then finds in the list. */
    radiosZigbeeHint() {
      const option = this.radiosThreadOptions().find((candidate) => candidate.zigbee);
      if (!option) return null;
      const key = option.inUse
        ? "web.radios.thread_zigbee_took_over_hint"
        : "web.radios.thread_zigbee_stick_hint";
      return t(key, { name: option.label });
    },

    /** The Thread state line under the select, shown regardless of
     * whether a job ever ran - the 13 September incident (design "The
     * radios card says when a rollback left Thread off", 2026-09-14) left
     * Thread off for about ten hours with nothing on the card saying so,
     * because the only place Thread's state showed up at all was inside a
     * job's own result text. `null` while a job is running: the border
     * router is being recreated on purpose then, and a state line reacting
     * to that churn would only be noise mid-flight - `radiosRollingBack()`
     * and the step list already say what is happening. `otbr_running` is
     * the sidecar's own container check (`read_current()` in
     * deploy/updater/radios-once.sh), not a Thread network probe, so `warn` here means
     * "the container is not up", nothing stronger. */
    radiosThreadStatus() {
      const current = this.radios?.current;
      if (!current || this.radiosJobRunning()) return null;
      if (!current.thread_enabled) return { key: "web.radios.thread_status_off", warn: false };
      return current.otbr_running
        ? { key: "web.radios.thread_status_running", warn: false }
        : { key: "web.radios.thread_status_not_running", warn: true };
    },

    /** The bridge's own view of the Thread network (design 2026-09-21,
     * section 5) - below the Thread state line, only while Thread is on and
     * no job is running. `unknown` shows nothing: it is also what a bridge
     * without a border router reports, once a minute, forever. A bridge from
     * before this field reports no `thread_network` at all. */
    radiosThreadNetworkLine() {
      const current = this.radios?.current;
      const network = this.radios?.thread_network;
      if (!current || !current.thread_enabled || !network || this.radiosJobRunning()) return null;
      if (network.state === "formed") {
        return {
          key: "web.radios.thread_network_formed",
          params: { name: network.name ?? "-", channel: network.channel ?? "-" },
          warn: false,
        };
      }
      if (network.state === "forming") {
        return { key: "web.radios.thread_network_forming", params: {}, warn: false };
      }
      if (network.state === "missing") {
        return { key: "web.radios.thread_network_missing", params: { count: network.thread_devices }, warn: true };
      }
      return null;
    },

    radiosBluetoothOptions() {
      // Same reasoning as `radiosThreadOptions()` above.
      if (this.radios && this.radios.current === null) {
        return [{ value: "", label: t("web.radios.bluetooth_unknown"), inUse: false, blocked: false }];
      }
      const inUse = this.radios?.current?.bluetooth_adapter;
      return (this.radios?.bluetooth ?? []).map((adapter) => ({
        value: adapter.index,
        label:
          adapter.bus === "uart"
            ? t("web.radios.bus_uart", { name: adapter.name })
            : adapter.bus === "usb"
              ? t("web.radios.bus_usb", { name: adapter.name, product: adapter.product ?? "" })
              : t("web.radios.bus_other", { name: adapter.name }),
        inUse: adapter.index === inUse,
        blocked: adapter.rfkill_blocked,
      }));
    },

    /** Each radio row is "changed" or "unchanged" on its own,
     * and every other radios helper is derived from these two so the
     * button, the confirmation text and the request body can never
     * disagree about which halves are moving. Both read `false` without a
     * `current` to compare against - see `loadRadios()` on why a missing
     * report is not evidence that anything is off. */
    radiosThreadChanged() {
      const current = this.radios?.current;
      if (!current) return false;
      return this.radiosDraft.threadDevice !== this.radiosCurrentThread();
    },

    radiosBluetoothChanged() {
      const current = this.radios?.current;
      if (!current) return false;
      return Number(this.radiosDraft.bluetoothAdapter) !== current.bluetooth_adapter;
    },

    radiosChanged() {
      return this.radiosThreadChanged() || this.radiosBluetoothChanged();
    },

    /** The POST body: an unchanged half is sent as `null`, which every
     * layer below reads as "leave this radio alone" (design 6.2/6.3).
     *
     * Why the halves are separate: on an installer-made `.env`
     * the stored value is `/dev/ttyUSB0` while this card and the API speak
     * in mapped by-id paths, so the old both-halves body made the sidecar
     * read every Bluetooth-only change as a stick SWITCH - `otbr`
     * force-recreated and up to 150 s of `verify_thread`, minutes
     * of Thread downtime that no confirmation text ever announced.
     * Sending `null` for the row the user did not touch is what stops
     * that, and it is also what lets a Bluetooth change go through at all
     * while the configured stick is unplugged: a half nobody is changing
     * is never validated against the host, so it cannot be rejected for
     * being absent. */
    radiosRequestBody() {
      return {
        thread: this.radiosThreadChanged()
          ? {
              enabled: this.radiosDraft.threadDevice !== "",
              device: this.radiosDraft.threadDevice || null,
            }
          : null,
        bluetooth: this.radiosBluetoothChanged()
          ? { adapter: Number(this.radiosDraft.bluetoothAdapter) }
          : null,
      };
    },

    /** Which confirmation paragraphs apply, in display order. Names only
     * what this change will actually do: the Thread paragraphs appear
     * exactly when the Thread half is really being sent, and a change that
     * leaves Thread alone says so outright rather than leaving the user to
     * infer it from silence - the border router staying up is the very
     * thing they cannot afford to guess about. */
    radiosConfirmKeys() {
      const current = this.radios?.current;
      if (!current) return [];
      const keys = [];
      if (this.radiosThreadChanged()) {
        const before = this.radiosCurrentThread();
        const after = this.radiosDraft.threadDevice;
        if (after === "") keys.push("web.radios.confirm_thread_off");
        else if (before === "") keys.push("web.radios.confirm_thread_on");
        else keys.push("web.radios.confirm_thread_switch");
      }
      if (this.radiosBluetoothChanged()) {
        keys.push("web.radios.confirm_bluetooth");
        // Only reassuring to someone who HAS Thread running. The text
        // promises a border router that keeps running, a stick it keeps
        // using and Thread devices that stay reachable; for an
        // installation with Thread switched off - no stick, no router, no
        // Thread devices - all three clauses are false, and a confirmation
        // dialog is the last place to tell a user something untrue about
        // what is about to happen to their installation. They are told
        // about the Bluetooth change and nothing else, which is the whole
        // truth for them.
        if (!this.radiosThreadChanged() && current.thread_enabled) {
          keys.push("web.radios.confirm_thread_untouched");
        }
      }
      return keys;
    },

    /** The raw "is `radios.job.phase` one of the non-terminal phases"
     * check, shared by `radiosJobRunning()` below (which additionally
     * accounts for `radiosJobAbandoned` - see there) and `radiosStalled()`
     * (which must NOT, or it could never observe the very transition it
     * exists to detect). */
    radiosPhaseActive() {
      const phase = this.radios?.job?.phase;
      return Boolean(phase) && !["idle", "done", "failed", "rejected", "unchanged"].includes(phase);
    },

    radiosJobRunning() {
      // Review-Fix Critical #2a: once `radiosJobAbandoned` is set (see
      // `loadRadios()`/`radiosStalled()`), this job is never going to
      // reach a terminal phase on its own - reading it as "still running"
      // forever would leave the Apply button hidden and the selects
      // disabled for the rest of the session, exactly the "stranded"
      // outcome that fix calls out. `radiosStalled()`/`radiosPhaseActive()`
      // still read the true underlying phase for their own purposes.
      return this.radiosPhaseActive() && !this.radiosJobAbandoned;
    },

    /** Case (a) of Review-Fix Critical #2: a job phase frozen mid-run
     * because the sidecar itself has gone quiet - the same "was running,
     * then went silent" reading `updateStalled()` gives the update card
     * (see its own comment there for the full reasoning). `api/radios.py`
     * writes `job` straight off `radios-state.json` with no regard for
     * whether anything is still alive to advance it; `sidecar_status()`
     * (radios/sidecar.py) is what actually knows - `missing` (the whole
     * updater container's heartbeat has gone stale) and `outdated` (this
     * container is up, but `radios-state.json`'s own `seen_at` has not
     * been refreshed recently) both mean nobody is going to write the
     * NEXT phase into that file, however long the current one keeps
     * looking like it is still `now`.
     *
     * Deliberately NOT `unmounted`: that status means the sidecar is
     * alive and reporting, just incapable (`/host/dev` not mounted) - a
     * real fact, but not "went silent mid-job", and `request_radios()`
     * refuses to start a job at all while `capable` is `false`, so a
     * running job could never observe that status in the first place.
     *
     * A live check on purpose, unlike the sticky `radiosJobAbandoned` it
     * feeds (see `loadRadios()`): it has to be able to notice the flip
     * from `ready` on every poll for that flag to ever get set. */
    radiosStalled() {
      const status = this.radios?.sidecar;
      return this.radiosPhaseActive() && (status === "missing" || status === "outdated");
    },

    /** Case (b) of Review-Fix Critical #2, the radios counterpart of
     * `updateNeverCollected()` - see its own comment for why this reads a
     * sticky field (written once, in `loadRadios()`, at the exact poll
     * where `radiosPendingDeadline` passes) rather than comparing
     * `Date.now()` against the deadline directly. */
    radiosNeverCollected() {
      return this.radiosPendingMissed;
    },

    radiosStepClass(step) {
      const job = this.radios?.job;
      if (!job) return { done: false, now: false };
      const steps = job.steps ?? [];
      const at = steps.indexOf(job.phase);
      const index = steps.indexOf(step);
      if (!this.radiosJobRunning()) return { done: job.phase === "done", now: false };
      return { done: index < at, now: index === at };
    },

    /** The rollback phase, which the step list alone cannot render.
     * `rollback` is not a member of `radios.job.steps` (it is not a step
     * of the forward pass - it is the undoing of one), so
     * `radiosStepClass()`'s `steps.indexOf(job.phase)` is `-1` and NO
     * step comes out `done` and none `now`. The result line cannot fill
     * the gap either: `rollback` is not terminal, so `radiosResultKey()`
     * returns `null`. The card therefore showed a completely unmarked
     * step list and no text at all for up to about two and a half
     * minutes - silence over the single most alarming moment in the
     * flow, while the system undoes a change that just failed. The
     * update card's sibling state has said this out loud for a while
     * (`web.system.update_rolled_back`); this is the radios counterpart. */
    radiosRollingBack() {
      return this.radios?.job?.phase === "rollback";
    },

    /** Whether the running job is one `radios-once.sh` started on its own
     * after an update brought a newer otbr image (`job.kind`, set in
     * `api/radios.py` from the id prefix) - so the banner can say the
     * border router is being brought up to date, rather than the card
     * silently doing something the user never asked for and never chose.
     * `!radiosRollingBack()`: the rollback phase already has its own
     * banner above, which covers an upkeep job's rollback too - no need
     * to show both at once. */
    radiosUpkeepRunning() {
      return (
        this.radios?.job?.kind === "otbr_upkeep" && this.radiosJobRunning() && !this.radiosRollingBack()
      );
    },

    /** Whether the job that just failed wanted Thread ON and the rollback
     * it triggered left Thread OFF - the 13 September incident (design
     * "The radios card says when a rollback left Thread off", 2026-09-14).
     * `result_failed_restored` below used to be the only text for this
     * case, and it reads as harmless ("previous setting restored") for
     * exactly the state where it is least true: Thread devices are now
     * unreachable, and the select had already resynced itself to "No
     * Thread stick (Thread off)" so the draft matched the current state
     * and the Apply button vanished, leaving no visible way back in.
     * `job.healthy !== false`: an unhealthy rollback keeps its OWN,
     * stronger text (`result_failed_unhealthy`) rather than this one.
     * `job.requested` is the bridge's own copy of what the failed request
     * actually asked for (`read_last_request()` in radios/sidecar.py) -
     * absent for a job started before that copy existed, in which case this reads `undefined?.thread?.enabled` as not `true`
     * and falls through to the old text, same as `null`. */
    radiosThreadLeftOff() {
      const job = this.radios?.job;
      return (
        Boolean(job) &&
        !this.radiosJobRunning() &&
        job.phase === "failed" &&
        job.error !== "interrupted" &&
        job.healthy !== false &&
        job.requested?.thread?.enabled === true &&
        this.radios?.current?.thread_enabled === false
      );
    },

    radiosResultKey() {
      const job = this.radios?.job;
      if (!job || this.radiosJobRunning()) return null;
      // An upkeep job carries no `requested` (it was never a card
      // request), so `radiosThreadLeftOff()` is always false for it and
      // the ordinary texts below would tell the user nothing happened
      // that they did not ask for - which is exactly backwards. Its own
      // three texts (design section 6) say what actually happened instead;
      // `interrupted` and an unhealthy rollback keep the existing wording,
      // since those two are about the sidecar/hardware state, not about
      // who asked for the change.
      if (job.kind === "otbr_upkeep") {
        if (job.phase === "failed" && job.error === "interrupted") {
          return "web.radios.result_interrupted";
        }
        if (job.phase === "failed") {
          return job.healthy === false
            ? "web.radios.result_failed_unhealthy"
            : "web.radios.result_upkeep_failed_restored";
        }
        if (job.phase === "done") return "web.radios.result_upkeep_done";
        return null;
      }
      if (job.phase === "done") return "web.radios.result_done";
      if (job.phase === "unchanged") return "web.radios.result_unchanged";
      if (job.phase === "rejected") return "web.radios.result_rejected";
      if (job.phase === "failed") {
        // A pass that was killed mid-job, healed into `failed` at the
        // next startup by `load_previous_state()` in radios-once.sh (see
        // its own comment). It needs its own sentence because BOTH of the
        // ordinary failure texts below would be false for it: nothing was
        // restored (the rollback is precisely what never ran, so .env may
        // already hold the new values), and nothing "did not come back up
        // either" (no rollback was attempted to come back up). The
        // honest report is that the change was neither finished nor
        // undone, and that the settings shown below are worth a look.
        if (job.error === "interrupted") return "web.radios.result_interrupted";
        if (this.radiosThreadLeftOff()) return "web.radios.result_failed_thread_off";
        return job.healthy === false ? "web.radios.result_failed_unhealthy" : "web.radios.result_failed_restored";
      }
      return null;
    },

    radiosReason() {
      const key = `web.radios.reason.${this.radios?.job?.error ?? "unknown"}`;
      const text = t(key);
      return text === key ? t("web.radios.reason.unknown") : text;
    },

    /** Review-Fix Minor #7: `t()` returns the key itself when a
     * translation is missing (see its own comment) - fine for most
     * callers, but the step `<li>` in index.html builds its key from
     * SERVER data (`radios.job.steps`), so a sidecar newer than this page
     * can name a step nobody has translated into `strings.yaml` yet.
     * Falls back to a readable sentence naming the raw step instead of
     * the literal `web.radios.step_<name>` string - the same stance
     * `radiosReason()` above already takes for `job.error`. */
    radiosStepLabel(step) {
      const key = `web.radios.step_${step}`;
      const text = t(key);
      return text === key ? t("web.radios.step_unknown", { step }) : text;
    },

    radiosSidecarMessage() {
      const status = this.radios?.sidecar;
      if (!status || status === "ready") return null;
      // Before either of the two "the sidecar is old" branches below, and
      // before `missing` as well, because a long update makes BOTH
      // timestamps stale in turn (measured: `health` reads `outdated`,
      // `pull` reads `missing`) - see the `update_running` comment in
      // src/loxmatter/api/radios.py. Neither of those readings is true
      // during an update, and the refresh command the `outdated` text
      // prints would kill the very update it is being shown during. This
      // says what is actually happening instead, and prints no command at
      // all: there is nothing for the user to do but wait, and the card
      // recovers on its own the moment the update finishes.
      if (this.radios?.update_running) return t("web.radios.sidecar_busy_update");
      if (status === "missing") return t("web.radios.sidecar_missing");
      const path = this.radios.updater_stack_host_path;
      return path
        ? t("web.radios.sidecar_refresh", { path })
        : t("web.radios.sidecar_refresh_unknown_path");
    },

    /** The Rescan button's handler. Reloads the report, and is also the
     * way out of a standing stall banner that `loadRadios()` cannot clear
     * on its own: a job the sidecar really did abandon never reaches a
     * terminal phase, so the "sidecar is ready and nothing is running"
     * condition there is never true for it and the banner would otherwise
     * stand until the page is reloaded by hand. Pressing Rescan is the
     * user saying "look again", and a fresh look should not come back
     * carrying the previous look's verdict.
     *
     * `radiosDirty` is cleared first for the reason it always was (Review
     * -Fix Minor #8): otherwise `loadRadios()`'s own
     * `if (current && !this.radiosDirty)` guard would skip its draft
     * resync for the rest of the session. */
    rescanRadios() {
      this.radiosDirty = false;
      this.radiosJobAbandoned = false;
      this.radiosPendingMissed = false;
      this.radiosStallSince = null;
      this.radiosApplyError = null;
      this.loadRadios();
      // The Zigbee row reads the same USB bus, so a rescan refreshes its
      // stick list too. Its draft is left alone: a Zigbee choice not yet
      // applied is not what the user asked Rescan to throw away.
      this.loadZigbeeRadio();
    },

    askApplyRadios() {
      if (!this.radiosChanged()) return;
      this.radiosConfirming = true;
    },

    /** Whether the Try again button is offered. `radiosThreadLeftOff()`
     * (which already requires that no job is running) plus the guards the
     * Apply button has (sidecar ready, not busy), and three more that only
     * matter here:
     * - a request already sent but not yet picked up (`radiosPendingJobId`,
     *   or one that was never collected): the failed job stays in the
     *   report until the sidecar's next pass, and a second click would
     *   only end in "busy";
     * - the stick the failed request named is no longer detected: retrying
     *   it can only be refused as an unknown device, so the button would
     *   offer a way back that does not exist. The sentence above it still
     *   says to pick a different stick. */
    radiosCanRetry() {
      const device = this.radios?.job?.requested?.thread?.device;
      return (
        this.radiosThreadLeftOff() &&
        this.radios.sidecar === "ready" &&
        !this.radiosBusy &&
        this.radiosPendingJobId === null &&
        !this.radiosNeverCollected() &&
        (this.radios.serial ?? []).some((radio) => radio.path === device)
      );
    },

    /** The Try again button's handler, shown only under
     * `radiosThreadLeftOff()` (design "The radios card says when a
     * rollback left Thread off", 2026-09-14, section 5). Re-seeds the
     * draft from `job.requested` - what the failed request actually
     * asked for, the bridge's own copy, not today's (already rolled-back)
     * `radios.current` - and reopens the ordinary confirmation dialog
     * rather than reapplying on its own, so the user still sees the
     * "Thread on" warning and a stick that has since disappeared is still
     * refused by `POST /api/radios`, same as any other Apply.
     *
     * The Bluetooth half only moves if the failed request touched it too:
     * `job.requested.bluetooth` is `null` for a Thread-only request (the
     * request body already sends `null` for a half nobody is changing -
     * see `radiosRequestBody()`), and re-seeding the draft's adapter from
     * a `null` half would turn a plain retry into an unrelated Bluetooth
     * change nobody asked for. */
    retryRadios() {
      if (!this.radiosThreadLeftOff()) return;
      const requested = this.radios.job.requested;
      this.radiosDraft = {
        threadDevice: requested.thread.device ?? "",
        bluetoothAdapter: requested.bluetooth
          ? requested.bluetooth.adapter
          : this.radiosDraft.bluetoothAdapter,
      };
      this.radiosDirty = true;
      this.askApplyRadios();
    },

    cancelApplyRadios() {
      this.radiosConfirming = false;
      // Review-Fix Minor #8: without this, a cancelled edit left
      // `radiosDirty` set and `loadRadios()`'s poll would keep skipping
      // its own draft resync (see its `if (current && !this.radiosDirty)`
      // guard) for the rest of the session - the card would never again
      // notice a change made anywhere else (another tab, the console
      // path).
      this.radiosDirty = false;
    },

    async confirmApplyRadios() {
      this.radiosConfirming = false;
      this.radiosBusy = true;
      this.radiosError = null;
      // A fresh attempt starts here, before the POST even lands - the
      // same reasoning `applyUpdate()` gives for resetting
      // `updateApplyMissed` up front: otherwise a retry that is itself
      // picked up promptly would still show a STALE stall banner, a true
      // fact about the PREVIOUS attempt wrongly presented as still true
      // about this one.
      this.radiosJobAbandoned = false;
      this.radiosPendingMissed = false;
      this.radiosStallSince = null;
      this.radiosApplyError = null;
      // Review-Fix Critical #1 found that writing this error to
      // `this.radiosError` loses it immediately: `loadRadios()` below sets
      // `this.radiosError = null` as its own first statement,
      // synchronously, before its first `await`. Re-applying it after
      // `loadRadios()` resolved fixed that for the errors whose path stops
      // there - but not for a 409. A 409 means a job is already running
      // (started in another tab, or from a phone), so the very
      // `loadRadios()` that follows sees a running job and arms the
      // two-second poll - and that poll's first tick runs the same
      // `radiosError = null` again and wipes the explanation off the
      // screen a moment after the user read it, leaving a card that just
      // silently did nothing they asked for.
      //
      // Its own field instead, which no poll touches: cleared here at the
      // start of the next attempt and by `rescanRadios()`, exactly like
      // the stall flags above. `radiosError` keeps its own job, the
      // failure of the GET itself.
      try {
        const response = await this.request("POST", "/api/radios", this.radiosRequestBody());
        this.radiosPendingJobId = response.id;
        this.radiosPendingDeadline = Date.now() + RADIOS_APPLY_GRACE_MS;
        this.radiosDirty = false;
      } catch (error) {
        this.radiosApplyError = error.message;
      } finally {
        this.radiosBusy = false;
      }
      await this.loadRadios();
    },

    // ---------------------------------------------------------------------
    // The Zigbee row of the radios card (design 2026-09-12, section 3.2)
    // ---------------------------------------------------------------------

    /** Loads `GET /api/zigbee/radio` and, while a connection attempt is
     * running or retrying, schedules the next load itself.
     *
     * A `setTimeout` chain rather than `setInterval`, because the cadence
     * depends on the answer (`zigbeeRadioPollInterval()`): an attempt that
     * fails moves from once a second to once every five without anyone
     * having to notice the change and re-arm a timer.
     *
     * Never touches `zigbeeApplyError` - see that field.
     *
     * `poll: false` is the Devices view's single load for the pairing tab's
     * gate: the same body, and no timer armed behind it. */
    async loadZigbeeRadio({ poll = true } = {}) {
      const sequence = ++this.zigbeeLoadSequence;
      this.stopZigbeeTimer();
      let body;
      try {
        body = await this.request("GET", "/api/zigbee/radio");
      } catch (error) {
        if (sequence !== this.zigbeeLoadSequence) return;
        // The same rule as `loadRadios()`: a session that has ended will
        // never answer the next poll either.
        if (!this.authenticated) return;
        this.zigbeeError = t("web.settings.load_error", { message: error.message });
        // A bridge that did not answer once - busy, restarting - is not a
        // reason to stop following an attempt that was running: keep asking,
        // at the slow cadence, and the next answer clears this error.
        if (poll && this.zigbee && this.zigbeeRadioPollInterval(this.zigbee.progress) !== null) {
          this.scheduleZigbeeLoad(ZIGBEE_FAILED_POLL_MS);
        }
        return;
      }
      if (sequence !== this.zigbeeLoadSequence) return;
      this.zigbeeError = null;
      this.zigbee = body;
      this.noteZigbeeAnnouncement();
      if (!this.zigbeeDirty) {
        this.zigbeeDraft.path = body.configured_path ?? "";
        this.resetZigbeeAdvanced();
      }
      const interval = this.zigbeeRadioPollInterval(body.progress);
      if (poll && interval !== null) this.scheduleZigbeeLoad(interval);
    },

    /** Updates `zigbeeAnnouncement` - and only when its text differs, so
     * Alpine does not rewrite the live region with the same sentence. */
    noteZigbeeAnnouncement() {
      const text = this.zigbeeAnnouncementText(this.zigbee?.progress, this.zigbee?.configured_device_present) ?? "";
      if (text !== this.zigbeeAnnouncement) this.zigbeeAnnouncement = text;
    },

    /** What a screen reader is told: the progress line's news WITHOUT the
     * attempt counter. A retry that fails for the reason the previous one
     * did is not news; a different reason, a stick that is gone, a
     * connection that holds are. */
    zigbeeAnnouncementText(progress, present) {
      if (!progress) return null;
      if (this.zigbeeStickMissing(present)) return this.zigbeeProgressText(progress, present);
      if (progress.state === "failed" || this.zigbeeRetrying(progress)) {
        return progress.error ?? t("web.radios.zigbee_failed_unknown");
      }
      return this.zigbeeProgressText(progress, present);
    },

    scheduleZigbeeLoad(delay) {
      this.stopZigbeeTimer();
      // Only while the card is on screen - `selectView()` stops the timer
      // on leaving Settings, and this keeps a load that was already in
      // flight at that moment from arming a new one behind its back.
      if (this.view !== "settings") return;
      this.zigbeeTimer = setTimeout(() => {
        this.zigbeeTimer = null;
        this.loadZigbeeRadio();
      }, delay);
    },

    stopZigbeeTimer() {
      if (this.zigbeeTimer !== null) {
        clearTimeout(this.zigbeeTimer);
        this.zigbeeTimer = null;
      }
    },

    /** Whether an attempt is still under way - the three working states
     * of `ConnectionState` (src/loxmatter/zigbee/source.py). `connected`,
     * `failed` and `idle` are not: nothing on screen is about to move on
     * its own. */
    zigbeeRadioPolling(progress) {
      return ZIGBEE_WORKING_STATES.includes(progress?.state);
    },

    /** How long until the next load, or `null` for "do not ask again".
     * `failed` is settled as far as `zigbeeRadioPolling()` is concerned but
     * NOT for the supervisor, which keeps retrying underneath - see
     * `ZIGBEE_FAILED_POLL_MS`. */
    zigbeeRadioPollInterval(progress) {
      if (this.zigbeeRadioPolling(progress)) return ZIGBEE_WORKING_POLL_MS;
      if (progress?.state === "failed") return ZIGBEE_FAILED_POLL_MS;
      if (progress?.state === "connected") return ZIGBEE_CONNECTED_POLL_MS;
      return null;
    },

    /** A working state on the second or later attempt: the supervisor
     * retrying a setting that has already failed. */
    zigbeeRetrying(progress) {
      return this.zigbeeRadioPolling(progress) && progress.state !== "applying" && progress.attempts > 0;
    },

    /** The sticks `GET /api/zigbee/radio` reported, as `<option>`s.
     *
     * `disabled` is the server's `selectable`, read and never re-derived:
     * the page and the `PUT` that refuses the Thread stick must not be
     * able to disagree about which stick is safe. The Thread stick is
     * LISTED - disabled, with the reason in its label - because a stick
     * that is simply missing here, while the Thread row above shows it,
     * reads as broken detection.
     *
     * `unrecognised` is a flag, not a sentence: the row turns it into the
     * hint and the Advanced disclosure. `fingerprint` is what that
     * disclosure starts from - the table's answer, or
     * `ZIGBEE_UNKNOWN_FINGERPRINT` for a stick the table does not know. */
    zigbeeRadioOptions() {
      const configured = this.zigbee?.configured_path ?? null;
      const options = [
        {
          value: "",
          label: t("web.radios.zigbee_none"),
          disabled: false,
          unrecognised: false,
          missing: false,
          fingerprint: null,
        },
      ];
      for (const stick of this.zigbee?.serial ?? []) {
        const unrecognised = stick.fingerprint === null || stick.fingerprint === undefined;
        const parts = [this.stickName(stick)];
        // One suffix for the stick's use, not two: a stick set up for
        // Zigbee that Thread was moved onto afterwards read "in use · in
        // use for Thread", two claims that seem to contradict each other.
        // Also skip the "in use" suffix while the draft still points at the
        // configured stick: on a narrow native select the marker is what
        // gets cut off the CLOSED select's text, and "in Verwendung" was
        // clipped to "in Verwendun". Dropping it there costs nothing - the
        // configured stick being selected already says it is in use - and
        // it returns in the open list as soon as the draft points
        // elsewhere.
        if (stick.is_thread && stick.path === configured) parts.push(t("web.radios.zigbee_thread_took_over"));
        else if (stick.is_thread) parts.push(t("web.radios.zigbee_is_thread_stick"));
        else if (stick.path === configured && this.zigbeeDraft.path !== configured)
          parts.push(t("web.radios.in_use"));
        if (unrecognised) parts.push(t("web.radios.zigbee_option_unrecognised"));
        options.push({
          value: stick.path,
          label: parts.join(" · "),
          disabled: !stick.selectable,
          unrecognised,
          missing: false,
          fingerprint: unrecognised ? { ...ZIGBEE_UNKNOWN_FINGERPRINT } : stick.fingerprint,
        });
      }
      // The configured stick, when the scan no longer finds it: without an
      // option of its own the select would show "No Zigbee stick" - a
      // setting nobody made - while the bridge keeps retrying the real one.
      if (configured !== null && !options.some((option) => option.value === configured)) {
        options.push({
          value: configured,
          label: t("web.radios.missing", { path: configured }),
          disabled: false,
          unrecognised: false,
          missing: true,
          fingerprint: null,
        });
      }
      return options;
    },

    /** The line under the select that says which stick Thread is using
     * and how to free it, or `null` when the list holds no Thread stick.
     *
     * The option's own suffix cannot carry this alone: a narrow native
     * select cuts a label off from the right, exactly where the suffix
     * sits (measured at 375 px in German), and a disabled option that
     * gives no reason is the "detection is broken" report the listing
     * exists to prevent. It is also the escape hatch - a dual-capable
     * stick moves to Zigbee by turning Thread off or moving it, in the row
     * above - and nothing else on the card says so. */
    zigbeeThreadHint() {
      const stick = (this.zigbee?.serial ?? []).find((candidate) => candidate.is_thread);
      if (!stick) return null;
      const key =
        stick.path === this.zigbee.configured_path
          ? "web.radios.zigbee_thread_took_over_hint"
          : "web.radios.zigbee_thread_stick_hint";
      return t(key, { name: this.stickName(stick) });
    },

    zigbeeSelectedOption() {
      return this.zigbeeRadioOptions().find((option) => option.value === this.zigbeeDraft.path) ?? null;
    },

    /** The Advanced fields back to what the selected stick starts from.
     * Only for an unrecognised stick: a recognised one has no Advanced
     * values that the server would read (`settings_for_path` ignores them),
     * so showing any would be showing a setting that does nothing. */
    resetZigbeeAdvanced() {
      const selected = this.zigbeeSelectedOption();
      if (selected?.unrecognised && selected.value === this.zigbee?.configured_path) {
        // The stick the bridge is already using: show what it is being
        // opened WITH (`configured_radio_type`/`configured_baudrate`), not
        // the defaults - a user checking Advanced on a stick that will not
        // connect is asking exactly that question.
        this.zigbeeDraft.radioType = this.zigbee.configured_radio_type ?? ZIGBEE_UNKNOWN_FINGERPRINT.radio_type;
        this.zigbeeDraft.baudrate = this.zigbee.configured_baudrate ?? ZIGBEE_UNKNOWN_FINGERPRINT.baudrate;
      } else {
        const fingerprint = selected?.fingerprint ?? ZIGBEE_UNKNOWN_FINGERPRINT;
        this.zigbeeDraft.radioType = fingerprint.radio_type;
        this.zigbeeDraft.baudrate = fingerprint.baudrate;
      }
      this.zigbeeAdvancedEdited = false;
    },

    /** The select's `@change`. A new choice makes the last Apply's error a
     * statement about a stick that is no longer selected, so it goes. */
    zigbeeSelectionChanged() {
      this.zigbeeDirty = true;
      this.zigbeeApplyError = null;
      if (!this.zigbeeSelectedOption()?.unrecognised) this.zigbeeAdvancedOpen = false;
      if (!this.zigbeeAdvancedEdited) this.resetZigbeeAdvanced();
    },

    zigbeeAdvancedChanged() {
      this.zigbeeDirty = true;
      this.zigbeeAdvancedEdited = true;
      this.zigbeeApplyError = null;
    },

    zigbeeRadioTypeOptions() {
      return ZIGBEE_RADIO_TYPES.map((type) => ({ value: type, label: t("web.radios.zigbee_radio_type_" + type) }));
    },

    /** Whether the draft differs from what the bridge has stored. An
     * Advanced edit counts only for an unrecognised stick, for the reason
     * `resetZigbeeAdvanced()` gives. */
    zigbeeRadioChanged() {
      if (!this.zigbee) return false;
      if (this.zigbeeDraft.path !== (this.zigbee.configured_path ?? "")) return true;
      return this.zigbeeAdvancedEdited && Boolean(this.zigbeeSelectedOption()?.unrecognised);
    },

    zigbeeBaudrateValid() {
      const baudrate = Number(this.zigbeeDraft.baudrate);
      return Number.isInteger(baudrate) && baudrate > 0;
    },

    /** Whether Apply may be pressed.
     *
     * Blocked only while a change is being carried out for the FIRST time
     * - `applying`, or the first attempt at a new setting (`attempts ===
     * 0`) - because a second change on top would only restart it. A retry
     * of a setting that has already failed is NOT blocked, nor is
     * `failed`: the failure text is telling the user to fix the radio type
     * or pick another stick, and refusing that for the length of every
     * retry refused it for most of the first minute, silently.
     * `ZigbeeRuntime.apply()` takes a change mid-attempt: it cancels the
     * supervisor and releases the stick before it opens the new one. */
    zigbeeCanApply() {
      if (!this.zigbeeRadioChanged() || this.zigbeeBusy) return false;
      if (this.zigbeeFirstAttemptRunning(this.zigbee?.progress)) return false;
      const selected = this.zigbeeSelectedOption();
      if (selected?.disabled) return false;
      if (selected?.unrecognised && !this.zigbeeBaudrateValid()) return false;
      return true;
    },

    zigbeeFirstAttemptRunning(progress) {
      return this.zigbeeRadioPolling(progress) && !this.zigbeeRetrying(progress);
    },

    /** The `PUT /api/zigbee/radio` body. The Advanced values travel only
     * for an unrecognised stick; for a recognised one the server takes the
     * table's answer and would ignore them anyway. */
    zigbeeRequestBody() {
      const path = this.zigbeeDraft.path || null;
      const selected = this.zigbeeSelectedOption();
      if (path === null || !selected?.unrecognised) return { path };
      return {
        path,
        radio_type: this.zigbeeDraft.radioType,
        baudrate: Number(this.zigbeeDraft.baudrate),
      };
    },

    /** The row's own Apply. No confirmation step, unlike the Thread and
     * Bluetooth rows: nothing is restarted and nothing else is touched, so
     * there is nothing to warn about - the hint beside the row says so.
     *
     * `zigbeeBusy` stays set until the reload after the `PUT` has
     * finished, so the Apply button cannot flash back up for the moment in
     * which the draft already names the new stick and `zigbee` still names
     * the old one. */
    async applyZigbeeRadio() {
      if (!this.zigbeeCanApply()) return;
      this.zigbeeBusy = true;
      this.zigbeeApplyError = null;
      try {
        try {
          const response = await this.request("PUT", "/api/zigbee/radio", this.zigbeeRequestBody());
          this.zigbeeDirty = false;
          this.zigbeeAdvancedEdited = false;
          if (this.zigbee && response?.progress) {
            this.zigbee = { ...this.zigbee, progress: response.progress };
          }
          // The Thread row reads which stick is the Zigbee one
          // (`is_zigbee`) from `GET /api/radios`, and the setting just
          // changed: without a reload it kept offering the new Zigbee stick
          // and disabling the old one until Rescan.
          if (this.radios) this.loadRadios();
        } catch (error) {
          this.zigbeeApplyError = error.message;
        }
        await this.loadZigbeeRadio();
      } finally {
        this.zigbeeBusy = false;
      }
    },

    /** The one line that says what the connection is doing.
     *
     * `present` is `configured_device_present`, and it wins over the
     * state: a configured stick that is not plugged in fails its attempt
     * the same way as one that is present and refusing to open, and the
     * two need opposite actions from the user. `null` for `idle`, which is
     * "nothing is configured" and needs no line at all. */
    zigbeeProgressText(progress, present) {
      if (!progress) return null;
      if (this.zigbeeStickMissing(present)) {
        return t("web.radios.zigbee_device_missing", { path: this.zigbee.configured_path });
      }
      switch (progress.state) {
        case "applying":
          return t("web.radios.zigbee_applying");
        case "loading_quirks":
        case "opening_radio":
          // A retry after failures is not "the first connection": the
          // supervisor sets these states again on every attempt, and the
          // first-connection wording would be untrue from the second on.
          // `error` on a retry is the PREVIOUS attempt's reason, which the
          // bridge carries through the retry (`ConnectionProgress`) and
          // translates per answer - so it is in the current language, and
          // it does not vanish for the length of every attempt.
          if (progress.attempts > 0) {
            const attempt = progress.attempts + 1;
            return progress.error
              ? t("web.radios.zigbee_retrying_after", { attempt, error: progress.error })
              : t("web.radios.zigbee_retrying", { attempt });
          }
          return t(
            progress.state === "loading_quirks" ? "web.radios.zigbee_loading_quirks" : "web.radios.zigbee_opening_radio",
          );
        case "connected":
          return t("web.radios.zigbee_connected");
        case "failed":
          return t("web.radios.zigbee_failed_retrying", {
            error: progress.error ?? t("web.radios.zigbee_failed_unknown"),
            attempts: progress.attempts,
          });
        default:
          return null;
      }
    },

    /** Whether that line reports a problem - a failed attempt, the retry
     * after one, or a stick that is not there - and should read as one.
     *
     * The retry counts: it carries the same failure sentence as the
     * `failed` line either side of it, and colouring only the `failed`
     * half flipped that sentence between red and grey on every retry. */
    zigbeeProgressFailing(progress, present) {
      if (!progress) return false;
      if (this.zigbeeStickMissing(present)) return true;
      return progress.state === "failed" || this.zigbeeRetrying(progress);
    },

    /** A stick is configured and the scan does not find it. The configured
     * path is part of the question: on a fresh install
     * `configured_device_present` is `false` too, with nothing to be
     * missing. */
    zigbeeStickMissing(present) {
      return present === false && Boolean(this.zigbee?.configured_path);
    },

    async saveSettings() {
      this.settingsError = null;
      if (!this.settingsDraft.bridge_ip.trim()) {
        this.settingsError = t("web.settings.bridge_ip_required");
        return;
      }
      this.settingsBusy = true;
      try {
        this.bridgeSettings = await this.request("PATCH", "/api/settings", {
          miniserver_ip: this.settingsDraft.miniserver_ip.trim() || null,
          bridge_ip: this.settingsDraft.bridge_ip.trim(),
          udp_port: Number(this.settingsDraft.udp_port),
          // Not from the draft: the field is read only, and the bridge
          // answers with the port it really listens on anyway.
          listen_port: this.bridgeSettings.listen_port,
        });
        this.showToast(t("web.settings.saved_toast"));
      } catch (error) {
        this.settingsError = t("web.settings.save_error", { message: error.message });
        this.bridgeSettings = { ...this.bridgeSettings, miniserver_check: null };
      } finally {
        this.settingsBusy = false;
      }
    },

    /** Sets the shared language setting (PATCH /api/language) and
     * then reloads the whole page - the confirmed, simpler variant from
     * the design discussion (Spec section 7): no special case for toasts
     * already shown or WebSocket state, which would otherwise stay in the
     * old language.
     *
     * try/catch/finally around `this.request(...)` - the same shape as
     * `saveSettings()` above (Review-Fix Important, whole-branch review
     * 2026-09-04): `this.request` rethrows on every error except 401,
     * and without this try/catch a failure (e.g. 400/502) would be an
     * unhandled promise rejection with no feedback at all for the user.
     * `settingsBusy` also prevents a fast double click from firing two
     * simultaneous PATCH calls - shared with `saveSettings()`, both
     * actions live in the same settings card. */
    async setLanguage(language) {
      if (language === this.language) {
        return;
      }
      this.settingsError = null;
      this.settingsBusy = true;
      try {
        await this.request("PATCH", "/api/language", { language });
        window.location.reload();
      } catch (error) {
        this.settingsError = t("web.settings.language_error", { message: error.message });
      } finally {
        this.settingsBusy = false;
      }
    },

// ---------------------------------------------------------------------
    // First-run assistant (design 2026-11-07)
    // ---------------------------------------------------------------------

    async loadSetup() {
      try {
        this.setup = await this.request("GET", "/api/setup");
      } catch (error) {
        // Without an answer the dashboard is the safe place to be: an
        // installation that predates the assistant must never be locked
        // into it by a failed request.
        this.setup = { completed: true, step: null, path: null };
        return;
      }
      if (this.setupActive()) {
        await this.enterSetupStep(this.setupStep());
      }
    },

    setupActive() {
      return Boolean(this.setup && !this.setup.completed);
    },

    setupStep() {
      return this.setup?.step || "welcome";
    },

    /** The steps of the chosen path, in order. Steps that do not apply
     * to this installation are left out rather than shown empty: the HA
     * Thread step needs a Thread stick, the Zigbee step needs ZHA and an
     * answer other than "skip". */
    setupSteps() {
      const common = ["welcome", "miniserver", "path"];
      if (this.setup?.path === "ha") {
        const steps = [...common, "ha_login", "ha_devices", "sticks"];
        if (this.setupHasThreadStick() || this.haDevicesOf("matter_thread").length) steps.push("ha_thread");
        steps.push("ha_matter");
        if (this.haInventory?.zha && this.haZigbeeMode !== "skip") steps.push("ha_zigbee");
        steps.push("ha_cleanup", "done");
        return steps;
      }
      if (this.setup?.path === "new") return [...common, "sticks", "networks", "done"];
      return common;
    },

    setupStepIndex() {
      return Math.max(0, this.setupSteps().indexOf(this.setupStep()));
    },

    setupProgressText() {
      const steps = this.setupSteps();
      return t("web.setup.progress", { current: this.setupStepIndex() + 1, total: steps.length });
    },

    async setupGo(step) {
      this.setupStopZigbeePoll();
      this.setupError = null;
      this.setupBusy = true;
      try {
        this.setup = await this.request("PATCH", "/api/setup", { step });
      } catch (error) {
        this.setupError = error.message;
        return;
      } finally {
        this.setupBusy = false;
      }
      window.scrollTo(0, 0);
      await this.enterSetupStep(step);
    },

    async setupNext() {
      if (this.setupStep() === "miniserver" && !(await this.setupSaveMiniserver())) return;
      const steps = this.setupSteps();
      const next = steps[this.setupStepIndex() + 1];
      if (next) await this.setupGo(next);
    },

    async setupBack() {
      const steps = this.setupSteps();
      const index = this.setupStepIndex();
      if (index > 0) await this.setupGo(steps[index - 1]);
    },

    /** Whether the Next button is offered on this step - the steps that
     * end in an action of their own (choosing a path, finishing) or
     * wait for one say so themselves. */
    setupNextShown() {
      return !["welcome", "path", "done", "ha_login"].includes(this.setupStep());
    },

    setupNextBlocked() {
      const step = this.setupStep();
      if (step === "ha_devices") return !this.haInventory;
      if (step === "ha_matter" && this.haBusyWith("matter_start")) return true;
      if (step === "ha_matter" || step === "ha_zigbee") {
        if (this.haJob?.running) return true;
      }
      // Moving on while the stick is still being set up left the next step
      // with a stick that was not there yet (7 November 2026).
      if (["sticks", "networks", "ha_zigbee"].includes(step)) {
        if (this.zigbeeBusy || this.setupZigbeeConnecting() || this.haBusyWith("pause", "restore")) return true;
      }
      if (this.setupZigbeeImportPending()) return true;
      return this.setupBusy;
    },

    async setupChoosePath(path) {
      this.setupError = null;
      this.setupBusy = true;
      try {
        this.setup = await this.request("PATCH", "/api/setup", { path });
      } catch (error) {
        this.setupError = error.message;
        return;
      } finally {
        this.setupBusy = false;
      }
      await this.setupGo(path === "ha" ? "ha_login" : "sticks");
    },

    async setupComplete() {
      this.setupBusy = true;
      try {
        this.setup = await this.request("POST", "/api/setup/complete");
      } catch (error) {
        this.setupError = error.message;
        return;
      } finally {
        this.setupBusy = false;
      }
      this.stopHaJobTimer();
      await this.loadDevices();
      await this.selectView("devices");
    },

    /** Settings → "Run the assistant again": for the Home Assistant
     * devices left behind the first time, once a stick is there. */
    async setupRestart() {
      try {
        this.setup = await this.request("POST", "/api/setup/restart");
      } catch (error) {
        this.settingsError = error.message;
        return;
      }
      window.scrollTo(0, 0);
      await this.enterSetupStep(this.setupStep());
    },

    /** Loads what a step shows. Called on every entry, a reload included. */
    async enterSetupStep(step) {
      if (step === "miniserver") {
        await this.loadSettings();
        if (!this.settingsDraft.bridge_ip && /^\d+\.\d+\.\d+\.\d+$/.test(window.location.hostname)) {
          this.settingsDraft.bridge_ip = window.location.hostname;
        }
      }
      if (step === "sticks" || step === "networks" || step === "ha_zigbee") {
        await Promise.all([this.loadRadios(), this.loadZigbeeRadio()]);
      }
      if (step.startsWith("ha_") || step === "sticks" || step === "done") {
        await this.loadHomeAssistant();
      }
      // Before the device list, which can take minutes: the Zigbee step's
      // first button waits for this, not for the list.
      if (step === "ha_zigbee") await this.haLoadZigbee();
      if (this.haCallback && step === "ha_login") {
        await this.haFinishSignIn();
      }
      // Read again on the steps after the sticks: a Thread stick set up
      // there turns "needs a Thread stick" into "can move".
      const fresh = ["ha_matter", "ha_zigbee", "ha_cleanup", "done"].includes(step);
      const wants = step.startsWith("ha_") || step === "sticks" || step === "done";
      // Not awaited: Home Assistant's device list can take minutes right
      // after a take-over, and startApp() waits for this step before it
      // opens the live connection - the header said "Connecting…" all that
      // time (7 November 2026). The step shows its own loading line.
      if (wants && this.ha?.signed_in && (fresh || !this.haInventory)) this.haLoadInventory();
      if (step === "ha_matter" || step === "ha_zigbee") await this.haPollJob();
      this.setupScheduleZigbeePoll();
    },

    async setupSaveMiniserver() {
      // Empty is allowed: the Miniserver can be entered later.
      if (!this.settingsDraft.bridge_ip.trim()) {
        this.settingsError = t("web.settings.bridge_ip_required");
        return false;
      }
      await this.saveSettings();
      return !this.settingsError;
    },

    setupHasThreadStick() {
      return Boolean(this.radios?.current?.thread?.enabled) || this.radiosDraft.threadDevice !== "";
    },

    setupHasZigbeeStick() {
      return Boolean(this.zigbee?.configured_path);
    },

    // --- Home Assistant -------------------------------------------------

    /** The Zigbee answer is kept with the assistant's state on the bridge,
     * so it survives a reload - including the one Home Assistant's sign-in
     * causes - and a second browser sees the same screens. */
    async haSetZigbeeMode(mode) {
      const previous = this.haZigbeeMode;
      this.haZigbeeMode = mode;
      try {
        this.setup = await this.request("PATCH", "/api/setup", { zigbee: mode });
      } catch (error) {
        this.haZigbeeMode = previous;
        this.haError = error.message;
      }
    },

    async loadHomeAssistant() {
      if (this.setup?.zigbee) this.haZigbeeMode = this.setup.zigbee;
      try {
        this.ha = await this.request("GET", "/api/homeassistant");
        if (this.ha.url) this.haUrl = this.ha.url;
        if (this.ha.job) this.haJob = this.ha.job;
      } catch (error) {
        this.haError = error.message;
      }
    },

    async haSignIn() {
      this.haError = null;
      this.haStartWork("sign_in");
      try {
        const probe = await this.request("POST", "/api/homeassistant/probe", { url: this.haUrl });
        this.haUrl = probe.url;
        const answer = await this.request("POST", "/api/homeassistant/auth/start", {
          url: this.haUrl,
          origin: window.location.origin,
        });
        // The same window, not a pop-up: a blocked pop-up is the one
        // failure here the page could not even see.
        window.location.href = answer.authorize_url;
      } catch (error) {
        this.haError = error.message;
        this.haEndWork("sign_in");
      }
    },

    async haFinishSignIn() {
      const callback = this.haCallback;
      this.haCallback = null;
      if (!callback?.code || !callback?.state) {
        this.haError = t("web.setup.ha_sign_in_cancelled");
        return;
      }
      this.haStartWork("sign_in");
      try {
        this.ha = await this.request("POST", "/api/homeassistant/auth/finish", callback);
      } catch (error) {
        this.haError = error.message;
        return;
      } finally {
        this.haEndWork("sign_in");
      }
      await this.setupGo("ha_devices");
    },

    async haSignInWithToken() {
      this.haError = null;
      this.haStartWork("sign_in");
      try {
        this.ha = await this.request("POST", "/api/homeassistant/auth/token", {
          url: this.haUrl,
          token: this.haToken,
        });
        this.haToken = "";
      } catch (error) {
        this.haError = error.message;
        return;
      } finally {
        this.haEndWork("sign_in");
      }
      await this.setupGo("ha_devices");
    },

    async haLoadInventory() {
      this.haError = null;
      this.haStartWork("inventory");
      try {
        this.haInventory = await this.request("GET", "/api/homeassistant/inventory");
        // Everything that can come over is ticked; what cannot is not.
        const selected = {};
        for (const device of this.haInventory.devices) {
          selected[device.ha_device_id] = this.haSelectable(device);
        }
        this.haSelected = { ...selected, ...this.haSelectedKept() };
      } catch (error) {
        this.haError = error.message;
      } finally {
        this.haEndWork("inventory");
      }
    },

    /** Choices already made in this tab survive a reload of the list. */
    haSelectedKept() {
      const kept = {};
      for (const [key, value] of Object.entries(this.haSelected)) {
        if (this.haInventory?.devices.some((d) => d.ha_device_id === key && this.haSelectable(d))) {
          kept[key] = value;
        }
      }
      return kept;
    },

    haDevicesOf(...kinds) {
      return (this.haInventory?.devices ?? []).filter((device) => kinds.includes(device.kind));
    },

    haCount(...kinds) {
      return this.haDevicesOf(...kinds).length;
    },

    /** Whether a device's box can be ticked. A Thread or Zigbee device
     * whose stick is not set up YET can be: the sticks step comes after
     * this list, and the box records what the user wants to move. */
    haSelectable(device) {
      if (device.kind === "zigbee" && this.haZigbeeMode === "skip") return false;
      return ["ready", "needs_thread", "needs_zigbee"].includes(device.availability);
    },

    /** The ticked devices that can move NOW - a Zigbee device only needs
     * its stick by the time it is entered, which the Zigbee step checks. */
    haChosen(...kinds) {
      return this.haDevicesOf(...kinds).filter(
        (device) =>
          this.haSelected[device.ha_device_id] &&
          this.haSelectable(device) &&
          (device.availability === "ready" || device.availability === "needs_zigbee"),
      );
    },

    haKindLabel(device) {
      return t(`web.setup.ha_kind_${device.kind}`);
    },

    haAvailabilityLabel(device) {
      // Already in this bridge's fabric (the take-over on the same host):
      // it moves without pairing, which is worth saying.
      if (device.in_fabric && device.availability === "ready") return t("web.setup.ha_availability_in_fabric");
      return t(`web.setup.ha_availability_${device.availability}`);
    },

    haAvailabilityTone(device) {
      if (device.availability === "ready" || device.availability === "done") return "ok";
      if (device.availability === "unsupported") return "";
      return "warn";
    },

    async haAdoptThread() {
      this.haError = null;
      this.haStartWork("thread");
      try {
        this.haThreadResult = await this.request("POST", "/api/homeassistant/thread");
      } catch (error) {
        this.haError = error.message;
      } finally {
        this.haEndWork("thread");
      }
    },

    async haStartMatter() {
      const devices = this.haChosen("matter_wifi", "matter_bridge", "matter_thread").map((d) => d.ha_device_id);
      await this.haStartJob("/api/homeassistant/matter", devices);
    },

    async haStartZigbee() {
      const devices = this.haChosen("zigbee").map((d) => d.ha_device_id);
      await this.haStartJob("/api/homeassistant/zigbee/import", devices);
    },

    async haStartJob(path, devices) {
      this.haError = null;
      this.haStartWork("matter_start");
      try {
        this.haJob = await this.request("POST", path, { devices });
      } catch (error) {
        this.haError = error.message;
        return;
      } finally {
        this.haEndWork("matter_start");
      }
      this.haScheduleJobPoll();
    },

    async haPollJob() {
      try {
        const answer = await this.request("GET", "/api/homeassistant/job");
        this.haJob = answer.job;
      } catch (error) {
        this.haError = error.message;
        return;
      }
      if (this.haJob?.running) {
        this.haScheduleJobPoll();
      } else if (this.haJob) {
        // The list's "done" marks come from the bridge's own record.
        await this.haLoadInventory();
      }
    },

    haScheduleJobPoll() {
      this.stopHaJobTimer();
      this.haJobTimer = window.setTimeout(() => this.haPollJob(), 2000);
    },

    stopHaJobTimer() {
      if (this.haJobTimer !== null) window.clearTimeout(this.haJobTimer);
      this.haJobTimer = null;
    },

    haStartWork(name) {
      this.haWorking = { ...this.haWorking, [name]: true };
    },

    haEndWork(name) {
      const { [name]: _ended, ...rest } = this.haWorking;
      this.haWorking = rest;
    },

    haBusyWith(...names) {
      return names.some((name) => this.haWorking[name]);
    },

    /** The one line the assistant shows while something runs: what it is
     * and, for the slow ones, how long it may take. `null` when nothing
     * runs. The most specific running thing wins. */
    setupActivity() {
      const order = ["pause", "restore", "matter_start", "thread", "cleanup", "sign_in", "inventory"];
      const running = order.find((name) => this.haWorking[name]);
      if (running) {
        return {
          text: t(`web.setup.busy_${running}`),
          hint: ["pause", "restore", "inventory"].includes(running) ? t(`web.setup.busy_${running}_hint`) : null,
        };
      }
      if (this.zigbeeBusy) return { text: t("web.setup.busy_zigbee_apply"), hint: null };
      const step = this.setupStep();
      if (["sticks", "networks", "ha_zigbee"].includes(step) && this.setupZigbeeConnecting()) {
        return {
          text: this.zigbeeProgressText(this.zigbee.progress, this.zigbee.configured_device_present),
          hint: t("web.setup.busy_zigbee_connect_hint"),
        };
      }
      if (this.haJob?.running) {
        const done = this.haJob.items.filter((item) => !["pending", "running"].includes(item.state)).length;
        return { text: t("web.setup.busy_job", { done, count: this.haJob.items.length }), hint: null };
      }
      return null;
    },

    /** Zigbee devices ticked for the move and not entered yet. Next used
     * to walk past them, and they then had to be added by hand - without
     * Home Assistant's names and rooms (7 November 2026). Unticking them
     * on the device list, or Back, still leaves the step. */
    setupZigbeeImportPending() {
      if (this.setupStep() !== "ha_zigbee" || this.haZigbeeMode === "skip") return false;
      if (!this.haChosen("zigbee").length) return false;
      const job = this.haJobFor("zigbee");
      return !job || job.running;
    },

    /** A Zigbee stick chosen and its connection still under way. */
    setupZigbeeConnecting() {
      return Boolean(this.zigbee && this.zigbeeRadioPolling(this.zigbee.progress));
    },

    /** While the Zigbee step waits for the stick, its state is read again
     * every few seconds: the Settings card's own timer only runs on the
     * Settings page, so the assistant showed a stick that had long
     * connected as still connecting until "Rescan". */
    setupScheduleZigbeePoll() {
      this.setupStopZigbeePoll();
      if (!["sticks", "networks", "ha_zigbee"].includes(this.setupStep())) return;
      this.setupZigbeeTimer = window.setTimeout(async () => {
        this.setupZigbeeTimer = null;
        await this.loadZigbeeRadio();
        if (this.setupStep() === "ha_zigbee" && !this.haBusyWith("pause", "restore")) await this.haLoadZigbee();
        this.setupScheduleZigbeePoll();
      }, 3000);
    },

    setupStopZigbeePoll() {
      if (this.setupZigbeeTimer !== null) window.clearTimeout(this.setupZigbeeTimer);
      this.setupZigbeeTimer = null;
    },

    haJobFor(kind) {
      return this.haJob?.kind === kind ? this.haJob : null;
    },

    haJobItemLabel(item) {
      return t(`web.setup.ha_item_${item.state}`);
    },

    async haLoadZigbee() {
      try {
        this.haZigbee = await this.request("GET", "/api/homeassistant/zigbee");
      } catch (error) {
        this.haError = error.message;
      }
    },

    async haPauseZha() {
      this.haZigbeeConfirmPause = false;
      this.haError = null;
      this.haStartWork("pause");
      try {
        this.haZigbee = await this.request("POST", "/api/homeassistant/zigbee/pause");
      } catch (error) {
        this.haError = error.message;
      } finally {
        this.haEndWork("pause");
      }
    },

    async haRestoreZigbee() {
      this.haError = null;
      this.haStartWork("restore");
      try {
        this.haZigbee = await this.request("POST", "/api/homeassistant/zigbee/restore", {
          overwrite_ieee: this.haOverwriteIeee,
        });
      } catch (error) {
        this.haError = error.message;
      } finally {
        this.haEndWork("restore");
      }
      // The stick reconnects after a restore; its new identity follows.
      window.setTimeout(() => this.haLoadZigbee(), 5000);
    },

    /** Where the Zigbee step stands, as one of four stages the page
     * walks through. */
    haZigbeeStage() {
      if (!this.haZigbee?.backup) return "pause";
      if (!this.haZigbee.stick_configured) return "stick";
      if (!this.haZigbee.same_network) return this.haZigbeeMode === "own" ? "restore" : "stick";
      return "import";
    },

    async haCleanUp() {
      this.haError = null;
      this.haStartWork("cleanup");
      const devices = this.haCleanupMatter
        ? (this.haInventory?.devices ?? [])
            .filter((d) => d.availability === "done" && d.integration === "matter")
            .map((d) => d.ha_device_id)
        : [];
      try {
        this.haCleanupResult = await this.request("POST", "/api/homeassistant/cleanup", {
          devices,
          remove_zha: this.haCleanupZha,
        });
      } catch (error) {
        this.haError = error.message;
        return;
      } finally {
        this.haEndWork("cleanup");
      }
      await this.haLoadInventory();
    },

    haDoneCount() {
      return (this.haInventory?.devices ?? []).filter((d) => d.availability === "done").length;
    },

    async haSignOutAndFinish() {
      try {
        await this.request("POST", "/api/homeassistant/sign-out");
      } catch {
        // Finishing must not depend on it: the bridge forgets the
        // sign-in on its own the next time the assistant runs.
      }
      await this.setupComplete();
    },

    async loadResendInterval() {
      this.resendIntervalError = null;
      try {
        this.resendInterval = await this.request("GET", "/api/settings/resend-interval");
        this.resendIntervalDraft = this.resendInterval.interval_seconds;
      } catch (error) {
        this.resendIntervalError = t("web.settings.resend_load_error", { message: error.message });
      }
    },

    async saveResendInterval() {
      this.resendIntervalError = null;
      if (!Number.isFinite(this.resendIntervalDraft) || this.resendIntervalDraft < 10) {
        this.resendIntervalError = t("web.settings.resend_interval_invalid");
        return;
      }
      this.resendIntervalBusy = true;
      try {
        this.resendInterval = await this.request("PATCH", "/api/settings/resend-interval", {
          interval_seconds: Number(this.resendIntervalDraft),
        });
        this.showToast(t("web.settings.resend_saved_toast"));
      } catch (error) {
        this.resendIntervalError = t("web.settings.resend_save_error", { message: error.message });
      } finally {
        this.resendIntervalBusy = false;
      }
    },

    /**
     * Sends a new password to `PUT /api/auth/password` (design 2026-09-29).
     * Only the match of the two fields is checked here; the minimum length
     * is the server's, and its 422 text is shown as it comes. Via
     * `this.request`, not `requestJson`: a 401 here means the session
     * expired, and that must lead back to the login screen.
     */
    async changePassword() {
      this.passwordChangeError = null;
      if (this.newPasswordDraft !== this.newPasswordRepeatDraft) {
        this.passwordChangeError = t("web.auth.password_mismatch");
        return;
      }
      this.passwordChangeBusy = true;
      try {
        await this.request("PUT", "/api/auth/password", { password: this.newPasswordDraft });
        this.showToast(t("web.settings.password_changed_toast"));
      } catch (error) {
        this.passwordChangeError = error.message;
      } finally {
        this.passwordChangeBusy = false;
        // In every case, as in `submitPassword`: a password does not stay in
        // the page's memory, not even after a failed attempt.
        this.newPasswordDraft = "";
        this.newPasswordRepeatDraft = "";
      }
    },

    async previewExport() {
      this.exportError = null;
      if (!this.bridgeSettings.bridge_ip) {
        this.exportError = t("web.export.bridge_ip_missing");
        return;
      }
      this.exportBusy = true;
      try {
        const params = new URLSearchParams({
          bridge_ip: this.bridgeSettings.bridge_ip,
          system: String(this.exportIncludeSystem),
        });
        this.exportPreview = await this.request("GET", `/api/export/preview?${params}`);
        await this.loadExportStatus();
      } catch (error) {
        this.exportError = t("web.export.preview_failed", { message: error.message });
      } finally {
        this.exportBusy = false;
      }
    },

    previewDevices() {
      if (!this.exportPreview) {
        return [];
      }
      if (!this.exportOnlyPending) {
        return this.exportPreview.devices;
      }
      return this.exportPreview.devices.filter((device) => {
        const status = this.exportStatusFor(device.device_id);
        return !status || status.changed_since_export;
      });
    },

    // The group counterpart of `previewDevices` (final fix pass, review
    // finding Important #1) - deliberately NOT filtered by
    // `exportOnlyPending`: `only_pending` never narrows the group loop in
    // `api.export.download` either (see the long comment there), a
    // single-device or filtered download still bundles every group's
    // template alongside it, so the preview table must keep showing all
    // of them regardless of the checkbox, or it would promise a smaller
    // download than the one `only_pending` actually produces.
    previewGroups() {
      return this.exportPreview ? this.exportPreview.groups : [];
    },

    // `only_pending` travels along with the request (Review-Fix Fix 4,
    // 2026-09-03). Previously the filter only applied to the table above
    // it, while the download delivered every device without exception AND
    // marked all of them as exported - anyone who filtered, saw a pending
    // device, and downloaded got everything, and the filter would be
    // empty forever afterward. Now the same checkbox decides both, and
    // `/api/export/download` only marks what it actually delivered (see
    // `api/export.py`).
    downloadUrl() {
      const params = new URLSearchParams({
        bridge_ip: this.bridgeSettings.bridge_ip,
        port: String(this.bridgeSettings.udp_port),
        listen: String(this.bridgeSettings.listen_port),
        system: String(this.exportIncludeSystem),
        only_pending: String(this.exportOnlyPending),
      });
      return `/api/export/download?${params}`;
    },

    // Formerly a plain `<a href>`: an error response (e.g. 401 after an
    // expired session, or 422 for an empty required field) would have
    // replaced the whole page with its raw text instead of appearing in
    // the UI (Review-Fix Fix 1a, 2026-09-03). Hence via `download()`,
    // which uses `requestDownload()` like every other call.
    //
    // The IP check was here for the same reason previously: without it, a
    // click with an empty IP field replaced the page with the backend's
    // raw 422 error response (required parameter `bridge_ip`, see
    // `api/export.py`) - for a diagnostics tool that is used precisely in
    // difficult moments, an error message in the same place where the
    // preview already shows its errors is the better answer.
    async downloadExport() {
      this.exportError = null;
      if (!this.bridgeSettings.bridge_ip) {
        this.exportError = t("web.export.bridge_ip_missing");
        return;
      }
      try {
        await this.download(this.downloadUrl(), "loxmatter-export.zip");
      } catch (error) {
        this.exportError = t("web.export.download_failed", { message: error.message });
        return;
      }
      // A download IS an export (see `api/export.py`, decision 1): it
      // writes `exported_at` for every delivered device. Without this
      // reload, the "Last exported" column kept showing the earlier state
      // and the "only not-yet-exported" filter kept showing the devices
      // just exported - until someone eventually reloaded the preview
      // (Review-Fix Fix 12, 2026-09-03).
      await Promise.all([this.loadExportStatus(), this.loadExportOverview()]);
    },

    // Export button on an individual device card (device dashboard
    // design, section 6) - no preview step: the values are already
    // openly displayed on the card, an additional preview would be
    // duplicate information.
    async exportDevice(device) {
      this.deviceActionError = null;
      if (!this.bridgeSettings.bridge_ip) {
        this.deviceActionError = t("web.export.bridge_ip_missing");
        return;
      }
      const params = new URLSearchParams({
        bridge_ip: this.bridgeSettings.bridge_ip,
        port: String(this.bridgeSettings.udp_port),
        listen: String(this.bridgeSettings.listen_port),
        device_id: String(device.id),
      });
      try {
        await this.download(`/api/export/download?${params}`, `loxmatter-d${device.id}-export.zip`);
        this.showToast(t("web.devices.exported_toast", { label: device.label }));
      } catch (error) {
        this.deviceActionError = t("web.devices.export_failed", { message: error.message });
        return;
      }
      await this.loadExportStatus();
    },

    // ---------------------------------------------------------------------
    // System
    // ---------------------------------------------------------------------

    // Now only loads the system check once via GET - datagrams, command
    // log, and log lines are delivered continuously by
    // the diagnostics channel (`connectDiagnosticsLive`, opens on
    // switching to this view in `selectView`). For the system check,
    // however, there is no third stream on `/api/diagnostics/live` - it
    // stays a one-time fetch, triggered here and via the "Refresh"
    // button.
    async loadSystem() {
      this.systemError = null;
      this.diagnosticsBusy = true;
      try {
        // Before the checks, not after: the version is the first card in
        // the tab and should not wait for the checks (the real network
        // work) to finish.
        //
        // In its OWN try now, no longer sharing one with the two update
        // calls below: `/api/version` is exactly the call in this
        // function that fails throughout the bridge's OWN restart window
        // (`recreate`/`health` in `update.py`'s `_RUNNING_PHASES`) -
        // precisely the window the update card further down exists to
        // report on. A shared `try` let this expected failure jump
        // straight to the outer `catch`, past both
        // `loadUpdateStatus()`/`loadUpdateCheck()`: on a cold load
        // `updateStatus` stayed `null`, `updateRunning()` read `false`,
        // and the poll timer - which only `loadUpdateStatus()` ever
        // starts - never got the chance to. Opening the System tab (or
        // reloading it, or pressing "Refresh") during exactly this
        // window then showed nothing but the generic load-error banner -
        // no restarting message, no steps, no polling - until a later,
        // manual retry happened to land after the bridge answered again.
        // Version and update state are two independent facts from two
        // independent sources (the bridge's own endpoint vs. the
        // sidecar's state file, read back through the bridge once it
        // returns) - one being briefly unreadable says nothing about the
        // other and must not blank it too.
        try {
          this.versionInfo = await this.request("GET", "/api/version");
        } catch {
          // Left as-is rather than set to `null`: the template's own
          // `x-if="versionInfo"` already hides a missing value, a stale
          // "last known" version is a truer answer than none during a
          // restart, and both the restart banner (index.html, driven by
          // `updateRunning()`) and the update card below already explain
          // WHY the bridge is not answering right now - a second message
          // for the same fact here would only be noise.
        }
        await this.loadUpdateStatus();
        await this.loadUpdateCheck();
        await this.loadFirmware();
        this.systemChecks = await this.request("GET", "/api/diagnostics/system");
      } catch (error) {
        this.systemError = t("web.system.load_error", { message: error.message });
      } finally {
        this.diagnosticsBusy = false;
      }
    },

    /** The phases in which the sidecar is still doing something - copied
     * one-to-one from `update.py`'s own `_RUNNING_PHASES` (that module's
     * docstring is explicit that `rejected`/`idle`/`done`/`failed` are
     * end states, `rollback` is not). Outside of these, the timer rests.
     *
     * `build` (the dev channel's own local build, alongside `pull` for
     * the stable channel's download - the two never both occur in one
     * pass) has to be in this list for the identical reason `pull` and
     * `recreate` already are: leaving it out does not just mislabel a
     * step, it makes THIS function read `false` for the better part of a
     * minute while a real build runs - stopping the poll timer
     * (`loadUpdateStatus`, below) and un-suppressing the "no updater
     * installed" hint (index.html, gated on `!updateRunning()`) for a
     * sidecar that is, at that exact moment, working as hard as it ever
     * does. */
    updateRunning() {
      const phase = this.updateStatus?.state?.phase;
      return ["queued", "backup", "pull", "build", "recreate", "health", "rollback"].includes(
        phase,
      );
    },

    /** `updateAvailable.target` (update_check.py) is a version tag on the
     * stable channel but the full 40-character commit SHA on dev (kept
     * full there for update-once.sh's own use, see that module's
     * comment) - so only the dev-channel case is a commit worth
     * shortening for display; a stable version tag must reach the
     * confirm dialog unchanged. */
    updateTargetLabel() {
      return this.updateStatus?.channel === "dev"
        ? this.formatCommit(this.updateAvailable?.target)
        : this.updateAvailable?.target;
    },

    /** Whether the UPDATER SIDECAR ITSELF (not the bridge, and nothing to
     * do with `updateRunning()`) is running an image GHCR no longer
     * serves under `:stable` - i.e. whether refreshing it (the command
     * `updaterRefreshMessage()` below prints) would actually change
     * anything. The sidecar no longer replaces its own container after a
     * successful update (removed - see the incident recorded in
     * update-once.sh, near the end of the success branch: measured to
     * corrupt its own container instead of updating it), so nothing keeps
     * the two in step on its own any more - this is the replacement
     * signal, and the card (index.html) shows the refresh command when
     * this reads `true`.
     *
     * A DIGEST comparison, deliberately not the version-STRING comparison
     * this used to be: `.github/workflows/ci.yml`'s `updater-image` job
     * bakes the release version into every tagged image unconditionally,
     * so a version-string comparison flags "newer" on every single
     * release - including one that never touched deploy/updater/ at all,
     * where the image is behaviourally identical and there is nothing to
     * refresh. The digest is the manifest GHCR would actually serve right
     * now for `:stable` (`published_updater_digest`, resolved on the
     * bridge - see `update_check.resolve_updater_digest`) against the one
     * the running sidecar container actually has
     * (`updater_digest`, `update-once.sh`'s own `updater_digest()`) -
     * either matches or it does not, with nothing left to guess.
     *
     * `false`, not "unknown", whenever either digest is missing: a
     * sidecar built before this field existed, one built locally rather
     * than pulled (no `RepoDigests` entry at all), checking switched off,
     * or GHCR unreachable right now, must not be nagged about a problem
     * that cannot be measured - an unknown is not a mismatch. `updater_version`/
     * `versionInfo.version` stay exactly what they were: not part of this
     * decision any more, only of the message `updaterRefreshMessage()`
     * below builds once this reads `true`. */
    updaterVersionBehind() {
      const updaterDigest = this.updateStatus?.state?.updater_digest;
      const publishedDigest = this.updateStatus?.published_updater_digest;
      return Boolean(updaterDigest) && Boolean(publishedDigest) && updaterDigest !== publishedDigest;
    },

    /** The TEXT of the "refresh the updater" warning `updaterVersionBehind()`
     * (above) decides whether to show at all - `updater_version`/
     * `versionInfo.version` still name what changed, exactly as before the
     * digest-based trigger replaced the version-based one (see that
     * method's own comment).
     *
     * The COMMAND half depends on whether the sidecar could resolve its
     * own `$LOXMATTER_STACK` to a HOST path
     * (`updater_stack_host_path` - update-once.sh's `host_path_for()`, via
     * entrypoint.sh's one-time resolution at container start). A
     * documentation-guessed path is exactly what this feature replaces:
     * `~/loxmatter/deploy/testhost` is wrong on any checkout not named
     * `loxmatter` (the maintainer's own is `~/matter-loxone`). When the
     * sidecar cannot resolve its own mount table either, this prints no
     * path at all rather than fabricate one - `web.system.updater_behind_unknown_path`
     * says WHERE to run the command in words instead. */
    updaterRefreshMessage() {
      const path = this.updateStatus?.state?.updater_stack_host_path;
      const params = {
        updater_version: this.updateStatus?.state?.updater_version,
        version: this.versionInfo?.version,
      };
      return path
        ? t("web.system.updater_behind", { ...params, path })
        : t("web.system.updater_behind_unknown_path", params);
    },

    /** Whether `state.json` still claims a job is running while the
     * sidecar itself has gone silent - `updater_present` (see
     * `update.py`'s own docstring and `_MAX_SILENT_SECONDS`) already
     * folds "no heartbeat in the last 30 seconds" into one boolean on
     * every `/api/update/status` response, so this only has to combine
     * it with `updateRunning()`. Without this check a crashed sidecar
     * (OOM, a full disk) is indistinguishable from a healthy one still
     * working through its steps: `phase` never advances once nothing is
     * left to write it, so the card would otherwise keep highlighting
     * the same step forever with no explanation for why it stopped
     * moving. */
    updateStalled() {
      return this.updateRunning() && this.updateStatus != null && !this.updateStatus.updater_present;
    },

    /** True from the moment `applyUpdate()`'s POST succeeds until either
     * `state.json` reports this exact job's `id` (see `loadUpdateStatus()`)
     * or `UPDATE_APPLY_GRACE_MS` runs out, whichever happens first. This is
     * the race this fix closes: the sidecar's own loop only wakes once
     * every two seconds (deploy/updater/entrypoint.sh), so a poll landing
     * in that window would otherwise see `updateRunning()` read `false` -
     * exactly the previous end state, not this request - and stop the
     * timer, going blind for the rest of a job that is in fact under way.
     * Every caller that decides whether to keep polling now checks this
     * alongside `updateRunning()` so that stale read cannot do that. */
    updateAwaitingPickup() {
      return this.updateApplyDeadline !== null && Date.now() < this.updateApplyDeadline;
    },

    /** The other half of the same race: the grace window above ran out and
     * `state.json` never once reported this apply's job id. This is the
     * honest reading of "the sidecar crashed between the 503 presence
     * check in `api/update.py`'s `apply()` and actually reading
     * request.json" - `updater_present` alone cannot tell that story in
     * time, since its own heartbeat can still look fresh for up to 30
     * seconds (`_MAX_SILENT_SECONDS` in update.py) after a crash that
     * happened right after the last one was written. Deliberately its own
     * predicate rather than folded into `updateStalled()`: that one means
     * "was running, then went quiet mid-step", worded and rendered (see
     * index.html) around an actual step list this request never reached -
     * conflating the two would either show step progress that never
     * happened or a message that refers to a step nobody can see.
     *
     * Reads `updateApplyMissed`, NOT a fresh `Date.now()` comparison against
     * `updateApplyDeadline` - the two were equivalent right up until the
     * moment this predicate actually flips, which is precisely the moment
     * that equivalence stops helping: Alpine's `x-show="updateNeverCollected()"`
     * (index.html) only re-evaluates when a reactive property IT read on a
     * PREVIOUS run later changes, and `Date.now()` is never such a
     * property. The one poll where a time-based version of this method
     * would first return `true` is also the poll where `loadUpdateStatus()`
     * lets the timer stop (nothing left to await) - so no future tick would
     * ever call this method again to notice, and the banner would stay
     * hidden behind the value computed one poll earlier: `false`. Reading a
     * plain boolean field instead means the ONE write to it, made below in
     * `loadUpdateStatus()` at the exact moment the deadline passes, is
     * itself the reactive event Alpine's `x-show` needs. */
    updateNeverCollected() {
      return this.updateApplyMissed;
    },

    stopUpdateTimer() {
      if (this.updateTimer) {
        clearInterval(this.updateTimer);
        this.updateTimer = null;
      }
    },

    /** Arms the poll timer if it is not already running - idempotent, so
     * every caller (the interval-driven arm below AND `applyUpdate`'s own
     * unconditional call, see there) can call this without first checking
     * `this.updateTimer` itself, and without ever ending up with two
     * `setInterval`s ticking against the same state. */
    startUpdateTimer() {
      if (!this.updateTimer) {
        this.updateTimer = setInterval(() => this.loadUpdateStatus(), 2000);
      }
    },

    /**
     * `allowStop` exists for exactly one caller: `applyUpdate`'s own
     * immediate read right after the POST (Critical 3). The sidecar's
     * loop wakes at most every two seconds (update-once.sh's own
     * `entrypoint.sh` cadence), so `state.json` - and with it this very
     * read - can still report the PREVIOUS end state (`idle`/`done`/
     * `failed`) for up to that long after the POST already succeeded.
     * `updateRunning()` reading `false` off that stale state must not be
     * mistaken for "nothing is running" - the POST already got a 2xx,
     * meaning the job was accepted. Proven end to end in a node harness
     * replaying the real methods: with the timer armed only through the
     * branch below (i.e. only once THIS function itself already sees a
     * running phase), the only requests after the click were the POST
     * and one status GET, `setInterval` was called zero times, and the
     * card kept showing "Install update" while the job actually ran -
     * worse, `updateRunning()` staying `false` also un-suppressed the
     * red "connection lost" banner, the exact outcome the update-specific
     * banner exists to prevent.
     *
     * `applyUpdate` arms the timer itself, unconditionally, BEFORE this
     * call - so the stop branch below, reached on this same stale read,
     * must not undo that arming. Every OTHER caller (the timer's own
     * interval tick, and the cold-load path through `loadSystem`) has no
     * such freshly-armed timer to protect and keeps the default
     * `allowStop: true` - once the job it already knows about genuinely
     * ends, THAT read is exactly what should turn the timer back off. */
    async loadUpdateStatus({ allowStop = true } = {}) {
      try {
        this.updateStatus = await this.request("GET", "/api/update/status");
        this.updateError = null;
        // Catches an update this page did not start - another tab, or a
        // phone - so its result still gets announced here. See
        // `updateWatchedJobId`.
        if (this.updateRunning() && this.updateStatus?.state?.id) {
          this.updateWatchedJobId = this.updateStatus.state.id;
        }
        // The moment `state.json`'s own `id` matches the job this
        // pending apply is waiting on, the race `updateAwaitingPickup()`
        // exists for is over - the sidecar has genuinely read
        // request.json, whatever phase it wrote next (even straight to
        // `rejected`). Clearing both fields here, unconditionally,
        // rather than only when `updateRunning()` is true: a request
        // that gets rejected on the spot never passes through a running
        // phase at all, and must not be left "awaiting pickup" for the
        // remainder of `UPDATE_APPLY_GRACE_MS` regardless.
        if (this.updateApplyJobId !== null && this.updateStatus?.state?.id === this.updateApplyJobId) {
          this.updateApplyJobId = null;
          this.updateApplyDeadline = null;
        }
      } catch (error) {
        // A 401 here means the session expired or was ended elsewhere -
        // `this.request()` has already flipped `this.authenticated` to
        // `false` and set `this.authError` by the time this `catch`
        // runs (see `noteAuthError`). Same rule `handleDiagnosticsDisconnect`
        // states for the diagnostics socket, one screen away: go back to
        // the login screen instead of retrying against a session that
        // will never answer again. Without this check, `updateRunning()`
        // kept reading `true` off the last good state fetched before the
        // session died - the branch below saw nothing wrong with that and
        // left the timer running, firing this same request every two
        // seconds against a dead session until the page was reloaded by
        // hand. An explicit logout is unaffected: it reloads the page
        // and clears all JS state, this timer included, before any of
        // this can run again.
        if (!this.authenticated) {
          this.stopUpdateTimer();
          return;
        }
        // During the restart the bridge itself is gone - that is the
        // normal case for this flow, not an error (the connection banner
        // in index.html carries the message for it). The last known
        // state stays on screen and the timer keeps trying. Only a
        // failure OUTSIDE a running job or a pending pickup - the bridge
        // is simply down, or there never was a job - is worth
        // `updateError`.
        if (!this.updateRunning() && !this.updateAwaitingPickup()) {
          this.updateError = error.message;
        }
      }
      // The reactive write `updateNeverCollected()` reads (see that
      // method's own comment). Placed here, ahead of the stop-timer
      // decision just below, because this IS "the same place that decides
      // to stop the timer" for exactly this case: a poll that still finds
      // `updateApplyJobId` set (no id match arrived, in the `try` above or
      // any earlier one) with `updateApplyDeadline` now in the past is
      // about to let `updateAwaitingPickup()` read `false` and, with
      // `updateRunning()` also `false` (nothing ever started), fall into
      // the stop branch below - the last moment ANY code runs for this
      // apply attempt. `Date.now()` is read here, this one time, by
      // ordinary function-call code that unconditionally executes on every
      // poll; the write it produces is what makes the fact durable and
      // Alpine-visible, not the read itself. Independent of whether the
      // `try` above succeeded: a bridge that stops answering entirely is
      // exactly as "never collected" as one that answers but never shows
      // the job.
      if (this.updateApplyJobId !== null && this.updateApplyDeadline !== null && Date.now() >= this.updateApplyDeadline) {
        this.updateApplyMissed = true;
        this.updateApplyJobId = null;
        this.updateApplyDeadline = null;
      }
      // `updateAwaitingPickup()` alongside `updateRunning()` in both
      // branches below is this fix's own core: a poll landing before the
      // sidecar has caught up sees `updateRunning()` read `false` off the
      // previous end state, same as before this fix - what changes is
      // that the timer no longer treats that as "nothing to watch for"
      // while a request is still within its grace window. Once the
      // window closes without a match, `updateAwaitingPickup()` itself
      // turns `false` (see its own comment) and the branch below
      // correctly gives up, exactly as the second half of this fix
      // requires.
      if (this.updateRunning() || this.updateAwaitingPickup()) {
        this.startUpdateTimer();
      }
      if (allowStop && !this.updateRunning() && !this.updateAwaitingPickup() && this.updateTimer) {
        this.stopUpdateTimer();
        // Fetch the version once more after the end: the card up top
        // should show the new number, not the one the page loaded with.
        this.versionInfo = await this.request("GET", "/api/version");
        // Review finding, 2026-09-09: `updateAvailable` used to keep
        // holding whatever offer this same job had just accepted -
        // nothing re-ran `loadUpdateCheck()` when a job ended, so the card
        // kept showing "Version X available" and an "Install update"
        // button right beside the "Now running: X" banner this very block
        // just made accurate above. This `this.updateTimer` truthy check
        // is exactly the "a job WAS running and just reached a terminal
        // phase" transition (see the comment above `updateRunning()`), so
        // it covers `done` (offer installed, almost certainly gone now)
        // AND `failed`/`rollback`'s own end state (the offer may well
        // still be valid, and the whole point of refreshing here is
        // letting the user retry with a check that reflects reality,
        // rather than leave them looking at a now-stale offer either way).
        // A plain rejection never runs this branch at all if it never
        // passed through a running phase - `updateStatus?.state?.phase
        // === 'rejected'` (index.html) already renders on its own from
        // `updateStatus` alone, no offer refresh needed for that case.
        await this.loadUpdateCheck();
      }
    },

    async loadUpdateCheck() {
      try {
        this.updateAvailable = await this.request("GET", "/api/update/check");
      } catch (error) {
        this.updateAvailable = { target: null, error: error.message };
      }
    },

    async applyUpdate() {
      this.updateConfirming = false;
      this.updateError = null;
      // A fresh attempt starts here, before the POST even lands - clear the
      // PREVIOUS attempt's `updateApplyMissed` now rather than wait for
      // this attempt to resolve one way or the other. Otherwise a retry
      // that is itself picked up promptly would still render the "never
      // collected" banner (index.html) for the up-to-`UPDATE_APPLY_GRACE_MS`
      // stretch until the id-match branch below clears `updateApplyJobId`/
      // `updateApplyDeadline` - a true fact about the LAST attempt wrongly
      // presented as still true about this one.
      this.updateApplyMissed = false;
      try {
        // `target` comes from `updateAvailable`, not from anything typed
        // in this dialog - Section 10 of the update design puts the
        // actual validation in the sidecar, and the one thing this route
        // must not do is offer a free-text field that reaches it.
        const accepted = await this.request("POST", "/api/update/apply", {
          target: this.updateAvailable.target,
        });
        // Remaining Stufe 2 gap: the fix above (arming the timer here,
        // unconditionally) stops the FIRST poll from undoing it, but does
        // nothing about the SECOND one, two seconds later, and every one
        // after that up to `UPDATE_APPLY_GRACE_MS` - each lands on
        // `loadUpdateStatus()`'s default `allowStop: true` and re-reads
        // `state.json` fresh. On a lightly loaded sidecar that read
        // already shows a running phase by then and none of this matters.
        // On one that is mid-cleanup of the pass before this request
        // arrived, or just slow, it can still be the previous end state -
        // and `updateAwaitingPickup()`/`updateNeverCollected()` (see
        // their own comments) are what keep those later polls from
        // making the exact same mistake the first poll used to.
        // `accepted.id` is the job id `api/update.py`'s
        // `apply()` route already hands back in its response body -
        // `update.py`'s own `request_update()` writes the identical value
        // into `request.json`, and the sidecar copies it into
        // `state.json`'s `id` field the instant it reads that file (see
        // `update-once.sh`'s `JOB_ID`/`set_state queued ""`) - so it is
        // the one signal that survives every possible phase the sidecar
        // could write next, rejection included.
        this.updateApplyJobId = accepted.id;
        this.updateWatchedJobId = accepted.id;
        this.updateApplyDeadline = Date.now() + UPDATE_APPLY_GRACE_MS;
        // Critical 3: arm the timer HERE, unconditionally, the moment the
        // POST itself succeeds - not by relying on the `loadUpdateStatus`
        // call right below to notice a running phase and arm it as a side
        // effect. `startUpdateTimer` is idempotent (see its own comment),
        // so this can never end up racing a SECOND `setInterval` against
        // whatever the cold-load/interval path already armed.
        this.startUpdateTimer();
        // `allowStop: false`: the read below can still land on the
        // sidecar's PREVIOUS end state (see `loadUpdateStatus`'s own
        // comment on this parameter) - including a read that fails
        // outright, e.g. a transient network hiccup right after the
        // POST. Either way `updateRunning()` off that stale/missing read
        // may say `false`, but the timer just armed above must survive
        // it regardless: the POST already succeeded, a job is queued.
        // From here on `updateApplyDeadline`, set just above, is what
        // keeps every LATER poll (this function is done after this one
        // call) from repeating the same mistake for up to
        // `UPDATE_APPLY_GRACE_MS`, and `updateNeverCollected()` is what
        // makes the card say something true if that whole window passes
        // with the sidecar never having read the request at all.
        await this.loadUpdateStatus({ allowStop: false });
      } catch (error) {
        // `error.message` is already the specific, human sentence the
        // backend chose for this exact refusal (busy, no updater, disk
        // full - see api/update.py's module docstring for why a 409 and
        // a 503 each carry their own text rather than a generic one) -
        // showing it as-is is the useful answer, not a rewrite of it.
        this.updateError = error.message;
      }
    },

    async setUpdateChannel(channel) {
      this.updateError = null;
      try {
        this.updateStatus = await this.request("PATCH", "/api/update/settings", { channel });
        await this.loadUpdateCheck();
      } catch (error) {
        // Every sibling method in this card (`applyUpdate`, `resyncAll`,
        // `downloadFabricBackup`, ...) funnels a failure into a visible
        // error - this one, alone, awaited the PATCH with no `try` at
        // all. A rejected request became an unhandled rejection straight
        // out of the `@click` handler in index.html: nothing shown, the
        // channel silently left as it was, and no way for whoever
        // clicked to tell the click did anything.
        this.updateError = error.message;
      }
    },

    // Also no longer an `<a href>` (see `downloadExport`): an error
    // (e.g. 503 with no data directory mounted) should appear as a
    // readable message, instead of resulting in a downloaded file that is
    // actually an error message.
    async downloadFabricBackup() {
      this.backupError = null;
      try {
        await this.download("/api/diagnostics/fabric-backup", "matter-fabric-backup.zip");
      } catch (error) {
        this.backupError = t("web.system.backup_error", { message: error.message });
      }
    },

    /**
     * Sends all known values to the Miniserver again - the same thing
     * that happens on bridge startup and when `/resync` is called from
     * the Config project. Goes via `POST /api/diagnostics/resync` and NOT
     * via `/resync` itself: `/resync` deliberately lives outside `/api`
     * and thus outside the guard, because the Miniserver cannot send an
     * `Authorization` header along. This UI certainly can, and
     * `this.request` brings the 401 handling with it, without which an
     * expired session here would appear as "Resend failed" instead of the
     * login screen.
     *
     * The count from the response goes into a toast: without it, a
     * successful resync cannot be told apart from one that had nothing to
     * send - both would look like a button that was briefly gray.
     */
    async resyncAll() {
      this.resyncError = null;
      this.resyncBusy = true;
      try {
        const result = await this.request("POST", "/api/diagnostics/resync");
        this.showToast(t("web.system.resync_toast", { count: result.sent }));
      } catch (error) {
        this.resyncError = t("web.system.resync_error", { message: error.message });
      } finally {
        this.resyncBusy = false;
      }
    },

    // ---------------------------------------------------------------------
    // Project file sync
    // ---------------------------------------------------------------------

    /**
     * Sends `file` to `/api/export/project-sync`, optionally with a
     * `miniserverIp` already chosen. Shared core of `uploadProjectFile`
     * (first attempt, without an IP) and `confirmProjectSyncMiniserver`
     * (second attempt, after the user has chosen a Miniserver in the
     * selection field) - both display the same response, only the caller
     * decides whether an IP is already fixed.
     *
     * `needs_miniserver_selection=true` in the response (user request
     * after the review: selecting instead of typing the IP by hand)
     * means: the file carries more than one Miniserver, `index.html` then
     * shows this selection field instead of a plan - not an error,
     * `projectSync.error` stays empty.
     */
    async _syncProjectFile(file, miniserverIp) {
      this.projectSync.error = "";
      this.projectSync.busy = true;
      this.projectSync.plan = null;
      this.projectSync.done = false;
      try {
        const result = await this._postProjectSync(file, miniserverIp, null, false);
        if (result.needs_miniserver_selection) {
          this.projectSync.needsMiniserverSelection = true;
          this.projectSync.availableMiniservers = result.available_miniservers;
        } else {
          this.projectSync.needsMiniserverSelection = false;
          this.projectSync.availableMiniservers = [];
          this.projectSync.plan = result;
        }
      } catch (error) {
        this.projectSync.error = t("web.export.projectsync_upload_failed", { message: error.message });
      } finally {
        this.projectSync.busy = false;
      }
    },

    /** One call to `/api/export/project-sync`. `decisions` (the two-way
     * sync's answers) and `apply` (store them in loxmatter too) are sent
     * only by the last step of the sync dialog. */
    async _postProjectSync(file, miniserverIp, decisions, apply) {
      const formData = new FormData();
      formData.append("file", file);
      if (decisions) {
        formData.append("decisions", JSON.stringify(decisions));
      }
      const params = new URLSearchParams({
        bridge_ip: this.bridgeSettings.bridge_ip,
        port: String(this.bridgeSettings.udp_port),
        listen: String(this.bridgeSettings.listen_port),
      });
      if (miniserverIp) {
        params.set("miniserver_ip", miniserverIp);
      }
      if (apply) {
        params.set("apply", "true");
      }
      // For the patched file's "last saved" stamp, which Loxone Config
      // shows in this browser's local time - the bridge's own clock zone
      // is usually UTC. `getTimezoneOffset` counts west positive.
      params.set("utc_offset", String(-new Date().getTimezoneOffset()));
      return await this.upload(`/api/export/project-sync?${params}`, formData);
    },

    /**
     * Uploads the uploaded Loxone project file to
     * `/api/export/project-sync` and displays the response (plan + both
     * patched files, or the Miniserver selection field). The same IP
     * check as `downloadExport`/`exportDevice`: without it, a click with
     * an empty IP field replaced the page with the backend's raw 422
     * error response (required parameter `bridge_ip`).
     */
    async uploadProjectFile(event) {
      const input = event.target;
      const file = input.files && input.files[0];
      if (!file) {
        return;
      }
      if (!this.bridgeSettings.bridge_ip) {
        this.projectSync.error = t("web.export.bridge_ip_missing");
        input.value = "";
        return;
      }
      // Cleared in case a previous upload had already required a
      // selection - a newly selected file starts over from zero,
      // regardless of whether the previous one had several Miniservers.
      this.projectSync.file = file;
      this.projectSync.needsMiniserverSelection = false;
      this.projectSync.availableMiniservers = [];
      this.projectSync.selectedMiniserverIp = "";
      await this._syncProjectFile(file, null);
      // Clears the file selection in the input field itself - without
      // this, a repeated upload of the SAME file no longer fires a
      // `change` event, because the field's value has not changed from
      // the browser's point of view.
      input.value = "";
    },

    /**
     * Second attempt, after the user has chosen a Miniserver in the
     * selection field - the same file (`projectSync.file`, still in the
     * browser's memory) goes out a second time, this time with
     * `miniserver_ip` set, no repeated file dialog needed.
     */
    async confirmProjectSyncMiniserver() {
      if (!this.projectSync.selectedMiniserverIp || !this.projectSync.file) {
        return;
      }
      await this._syncProjectFile(this.projectSync.file, this.projectSync.selectedMiniserverIp);
    },

    /** Short display label for the `PlanStatus` values from
     * `projectsync/diff.py` (`unchanged`, `updated`, `new_signal`,
     * `new_device`, `orphaned`, `conflict`, `possible_duplicate`) - the
     * raw values are English (this project's identifier convention, see
     * the comment at the top of this file), but must not land untranslated
     * on screen. */
    projectSyncStatusLabel(status) {
      const labels = {
        unchanged: t("web.export.projectsync_status_unchanged"),
        updated: t("web.export.projectsync_status_updated"),
        new_signal: t("web.export.projectsync_status_new_signal"),
        new_device: t("web.export.projectsync_status_new_device"),
        orphaned: t("web.export.projectsync_status_orphaned"),
        conflict: t("web.export.projectsync_status_conflict"),
        possible_duplicate: t("web.export.projectsync_status_possible_duplicate"),
      };
      return labels[status] || status;
    },

    /** Badge color for `projectSyncStatusLabel`. Four separate cases
     * instead of three previously (user request after the review:
     * new/updated must be distinguishable at a glance, not both collapse
     * into `warn`) - `ok` (green) for everything new is the same color
     * language as an added diff in a version control system, `warn` stays
     * exclusive to `updated`, `off` (the same neutral color as a device
     * card in the "offline" state) for `orphaned`, `danger` for
     * `conflict` AND `possible_duplicate` (neither is ever auto-created/
     * auto-adopted, both deserve the same "look at this" color).
     * `unchanged` no longer needs a badge here - it now only appears as a
     * plain chip, see `projectSyncSplitBySignificance`. */
    projectSyncStatusBadgeClass(status) {
      if (status === "conflict" || status === "possible_duplicate") {
        return "danger";
      }
      if (status === "orphaned") {
        return "off";
      }
      if (status === "updated") {
        return "warn";
      }
      return "ok";
    },

    /** Maps a plan status to one of five collection buckets - the same
     * classification underlies both the per-device counters
     * (`projectSyncGroupedEntries`) and the overall summary above
     * (`projectSyncOverallCounts`), as well as each entry row's CSS class
     * (`is-<bucket>`) - a single mapping instead of several that could
     * drift apart. `possible_duplicate` shares the `conflict` bucket:
     * both mean "something here is not right, please check", only the
     * label and explanation text (`projectSyncStatusLabel`/
     * `projectSyncEntryNote`) distinguishes them for the user. */
    projectSyncStatusBucket(status) {
      if (status === "new_signal" || status === "new_device") {
        return "new";
      }
      if (status === "updated") {
        return "updated";
      }
      if (status === "orphaned") {
        return "orphaned";
      }
      if (status === "conflict" || status === "possible_duplicate") {
        return "conflict";
      }
      return "unchanged";
    },

    /**
     * Groups the flat plan by owner and, within that, again by input/
     * output - exactly the nesting in which the signals later end up as
     * virtual inputs/outputs in Loxone Config (one container per device
     * or group, `Inputs` and `Outputs` as separate groups underneath it),
     * instead of one single long, unsorted list.
     *
     * Keyed on `owner_kind` + `device_id` TOGETHER, not `device_id` alone:
     * a group and a device can carry the same numeric id (both counters
     * start at 1, design 2026-09-10, section 8), and on a first
     * installation - the normal case, not an edge one - the first device
     * and the first group both get id 1. Keying on the id alone would
     * merge a group's outputs into the same-numbered device's card, under
     * the device's label (devices are planned first, so the device's
     * label would win the merge). A group's card is labelled via
     * `web.export.projectsync_group_label` so it reads as a group even
     * when its id collides with a device's.
     *
     * Orphaned entries (`device_id === -1`, see `PlanEntry` in `diff.py` -
     * no longer belong to any currently known device or group) get their
     * own group with no real owner name and are deliberately placed at
     * the end, regardless of their position in the flat plan. Orphaned
     * entries always carry `owner_kind === "device"` (the default in
     * `PlanEntry`, `diff.py`) regardless of whether they used to belong to
     * a device or a group - the object no longer maps to anything in the
     * current index, so there is nothing left to attribute it to, and
     * both cases share this one "no longer assigned" bucket by design.
     *
     * Each group additionally carries `counts` (per status bucket, for the
     * count chips in the collapsible card header) and `needsAttention`
     * (everything except `unchanged` - controls whether the card is
     * already expanded on first display). `sections` bundles inputs/
     * outputs already pre-sorted into "needs a look" vs. "unchanged,
     * collapsed" (`projectSyncSplitBySignificance`) - computed once here
     * instead of again on every render in the template.
     */
    projectSyncGroupedEntries(entries) {
      const groups = [];
      const byOwnerKey = new Map();
      for (const entry of entries || []) {
        const ownerKind = entry.owner_kind || "device";
        const ownerKey = `${ownerKind}:${entry.device_id}`;
        let group = byOwnerKey.get(ownerKey);
        if (!group) {
          const rawLabel = entry.device_label || "—";
          group = {
            key: ownerKey,
            deviceId: entry.device_id,
            ownerKind,
            deviceLabel:
              entry.device_id === -1
                ? t("web.export.projectsync_unassigned_device_label")
                : ownerKind === "group"
                  ? t("web.export.projectsync_group_label", { label: rawLabel })
                  : rawLabel,
            inputs: [],
            outputs: [],
            counts: { new: 0, updated: 0, unchanged: 0, orphaned: 0, conflict: 0 },
          };
          byOwnerKey.set(ownerKey, group);
          groups.push(group);
        }
        (entry.kind === "input" ? group.inputs : group.outputs).push(entry);
        group.counts[this.projectSyncStatusBucket(entry.status)] += 1;
      }
      groups.sort((a, b) => (a.deviceId === -1 ? 1 : 0) - (b.deviceId === -1 ? 1 : 0));
      for (const group of groups) {
        group.needsAttention =
          group.counts.new + group.counts.updated + group.counts.orphaned + group.counts.conflict >
          0;
        group.sections = [
          {
            label: t("web.export.projectsync_section_inputs"),
            ...this.projectSyncSplitBySignificance(group.inputs),
          },
          {
            label: t("web.export.projectsync_section_outputs"),
            ...this.projectSyncSplitBySignificance(group.outputs),
          },
        ];
      }
      return groups;
    },

    /** Splits a list of entries into `attention` (everything except
     * `unchanged` - always shown as its own row with status and, where
     * applicable, a diff) and `unchanged` (now only shown as a plain chip
     * behind a collapsed summary, see `index.html`) - for a real file that
     * has grown over years, that quickly amounts to dozens of signals that
     * have long been correct and would only get in the way of the overview
     * (user request: "faster and cleaner overview"). */
    projectSyncSplitBySignificance(items) {
      const attention = [];
      const unchanged = [];
      for (const entry of items) {
        (entry.status === "unchanged" ? unchanged : attention).push(entry);
      }
      return { attention, unchanged };
    },

    /** Total count per status bucket across the whole plan - the basis
     * for the summary row right at the top, before clicking through the
     * individual device cards. */
    projectSyncOverallCounts(entries) {
      const counts = { new: 0, updated: 0, unchanged: 0, orphaned: 0, conflict: 0 };
      for (const entry of entries || []) {
        counts[this.projectSyncStatusBucket(entry.status)] += 1;
      }
      return counts;
    },

    /** For the "everything up to date" message (Review-Fix Important #5):
     * `orphaned`, `conflict`, and `possible_duplicate` are informational
     * and are never patched (see `SyncPlan.has_changes` in `diff.py`,
     * which deliberately excludes exactly these statuses), but still need
     * to stay visible even though `has_changes` is therefore `false`. */
    projectSyncHasInformationalEntries(entries) {
      return (entries || []).some((entry) =>
        ["orphaned", "conflict", "possible_duplicate"].includes(entry.status),
      );
    },

    /** Short explanatory sentence under an entry row's title - makes
     * `new_device` (a complete new container) and `new_signal` (just one
     * new command in an existing container) distinguishable at a glance,
     * without the user first having to look up the difference between the
     * two badge texts (user request: see "which nodes + commands" are
     * newly added). `possible_duplicate` (user report "onoff shows up
     * twice"): an existing command with the same title was found, but
     * under a different key - more likely a damaged old object than a
     * genuinely new signal, hence no automatic creation. */
    projectSyncEntryNote(entry) {
      if (entry.status === "new_device") {
        return t("web.export.projectsync_note_new_device");
      }
      if (entry.status === "new_signal") {
        return t("web.export.projectsync_note_new_signal");
      }
      if (entry.status === "orphaned") {
        return t("web.export.projectsync_note_orphaned");
      }
      if (entry.status === "conflict") {
        return t("web.export.projectsync_note_conflict");
      }
      if (entry.status === "possible_duplicate") {
        return t("web.export.projectsync_note_possible_duplicate");
      }
      return "";
    },

    /** Label for a room assignment's status (`projectsync/rooms.py`,
     * `RoomStatus`). */
    projectSyncRoomStatusLabel(status) {
      const labels = {
        found: t("web.export.projectsync_room_status_found"),
        created: t("web.export.projectsync_room_status_created"),
        ambiguous: t("web.export.projectsync_room_status_ambiguous"),
        not_creatable: t("web.export.projectsync_room_status_not_creatable"),
      };
      return labels[status] || status;
    },

    /** Badge colour for a room: a created room is new, a room that exists
     * twice is an error, a room that could not be created is only a
     * warning (the fallback is harmless: objects keep their neighbours'
     * room), an existing one is fine - the colours
     * `projectSyncStatusBadgeClass` uses for entries. */
    projectSyncRoomBadgeClass(status) {
      if (status === "created") {
        return this.projectSyncStatusBadgeClass("new_device");
      }
      if (status === "ambiguous") {
        return this.projectSyncStatusBadgeClass("possible_duplicate");
      }
      if (status === "not_creatable") {
        return this.projectSyncStatusBadgeClass("updated");
      }
      return this.projectSyncStatusBadgeClass("unchanged");
    },

    /** Explanation under a room row; empty for a room that simply exists. */
    projectSyncRoomNote(room) {
      if (room.status === "created") {
        return t("web.export.projectsync_room_note_created");
      }
      if (room.status === "ambiguous") {
        return t("web.export.projectsync_room_note_ambiguous");
      }
      if (room.status === "not_creatable") {
        return t("web.export.projectsync_room_note_not_creatable");
      }
      return "";
    },

    /** Display label for the attribute names from `entry.changes` - the
     * same keys as `MANAGED_INPUT_CMD_ATTRS`/`MANAGED_OUTPUT_CMD_ATTRS` in
     * `projectsync/schema.py`, plus `Address`/`Port` of a device's
     * container (`diff._plan_containers`) and `Title` of an input that
     * still carries loxmatter's old bare name (`diff._input_title_change`).
     * Unknown names (should not
     * happen) appear untranslated instead of vanishing. */
    projectSyncAttrLabel(attr) {
      const labels = {
        Title: t("web.export.projectsync_attr_title"),
        Check: t("web.export.projectsync_attr_check"),
        Analog: t("web.export.projectsync_attr_analog"),
        Unit: t("web.export.projectsync_attr_unit"),
        CmdOn: t("web.export.projectsync_attr_cmd_on"),
        CmdOff: t("web.export.projectsync_attr_cmd_off"),
        Address: t("web.export.projectsync_attr_address"),
        Port: t("web.export.projectsync_attr_port"),
      };
      return labels[attr] || attr;
    },

    /**
     * Turns `entry.changes` (only filled for `status === "updated"`,
     * otherwise empty - see `ProjectSyncEntryOut` in `api/models.py`) into
     * a list of `{label, oldValue, newValue}` for the diff rows in the
     * template (Review-Fix Important #6, now structured instead of a
     * single block of running text, so the old and new value can be
     * styled separately). Plain `x-text` in the template, never `x-html`:
     * the values come from the uploaded project file and are not
     * trustworthy.
     */
    projectSyncChangeList(entry) {
      const changes = entry.changes || {};
      return Object.entries(changes).map(([attr, values]) => {
        const [oldValue, newValue] = values;
        return { label: this.projectSyncAttrLabel(attr), oldValue, newValue };
      });
    },

    /**
     * Builds the blob from the base64-encoded file that was already part
     * of the plan response (no second call to the bridge needed).
     */
    downloadPatchedProject() {
      if (!this.projectSync.plan) {
        return;
      }
      this._saveProjectFile(this.projectSync.plan.patched_base64);
    },

    _saveProjectFile(base64) {
      const blob = blobFromBase64(base64, "application/xml");
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = "loxmatter-project-patched.Loxone";
      link.click();
      // Delayed release like in `requestDownload` above - some browsers
      // (Firefox) only start the download of an object URL after the
      // current call stack.
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
    },

    // ---------------------------------------------------------------------
    // Two-way sync (design 2026-11-08)
    // ---------------------------------------------------------------------

    /** The plan's owners grouped by what happens to them: `same` (all
     * objects match), `added` (new objects in Loxone, one row per owner),
     * `updated` (only managed attributes change). */
    syncOwners() {
      const plan = this.projectSync.plan;
      const owners = new Map();
      if (!plan) return { same: 0, added: [], updated: 0 };
      for (const entry of plan.entries) {
        if (entry.status === "orphaned") continue;
        const key = `${entry.owner_kind}:${entry.device_id}`;
        if (!owners.has(key)) {
          owners.set(key, { key, label: entry.device_label, newDevice: false, newSignals: [], updated: false, room: null });
        }
        const owner = owners.get(key);
        if (entry.status === "new_device") owner.newDevice = true;
        if (entry.status === "new_signal") owner.newSignals.push(entry.title);
        if (entry.status === "updated") owner.updated = true;
        if ((entry.status === "new_device" || entry.status === "new_signal") && entry.target_room) {
          owner.room = entry.target_room;
        }
      }
      const differing = new Set(this.syncDifferences().map((d) => d.owner));
      const added = [];
      let same = 0;
      let updated = 0;
      for (const owner of owners.values()) {
        if (owner.newDevice || owner.newSignals.length > 0) added.push(owner);
        else if (owner.updated) updated += 1;
        else if (!differing.has(owner.key)) same += 1;
      }
      return { same, added, updated };
    },

    /** Every question of the first step, rooms before names. */
    syncDifferences() {
      const plan = this.projectSync.plan;
      if (!plan) return [];
      const rooms = (plan.room_differences || []).map((d) => ({
        id: `room:${d.owner}`,
        type: "room",
        owner: d.owner,
        label: d.label,
        loxone: d.loxone,
        loxmatter: d.loxmatter,
        preselect: d.preselect,
      }));
      const names = (plan.name_differences || []).map((d) => ({
        id: `name:${d.owner}`,
        type: "name",
        owner: d.owner,
        label: d.loxmatter,
        loxone: d.loxone,
        loxmatter: d.loxmatter,
        preselect: d.preselect,
      }));
      return [...rooms, ...names];
    },

    syncOrphans() {
      return (this.projectSync.plan && this.projectSync.plan.orphans) || [];
    },

    /** Whether there is anything to decide - otherwise the plain download
     * stays the one action. */
    syncHasQuestions() {
      return this.syncDifferences().length > 0 || this.syncOrphans().length > 0;
    },

    /** How the overview names a room value; `null` is "no room". */
    syncRoomText(room) {
      return room || t("web.sync.no_room");
    },

    syncOrphanReason(orphan) {
      if (orphan.reason === "via_group") {
        return t("web.sync.orphan_via_group", { groups: orphan.group_labels.join(", ") });
      }
      if (orphan.reason === "signal_dropped") {
        return t("web.sync.orphan_signal_dropped");
      }
      return t("web.sync.orphan_removed");
    },

    syncOrphanLinks(orphan) {
      const pages = [...new Set(orphan.links.map((link) => link.page).filter(Boolean))];
      if (orphan.links.length === 0) return t("web.sync.orphan_unlinked");
      return t("web.sync.orphan_linked", { count: orphan.links.length, pages: pages.join(", ") });
    },

    openSyncWizard() {
      const choices = {};
      for (const difference of this.syncDifferences()) {
        choices[difference.id] = difference.preselect;
      }
      const deletes = {};
      for (const orphan of this.syncOrphans()) {
        deletes[orphan.prefix] = orphan.delete_by_default;
      }
      this.syncWizard = {
        step: this.syncDifferences().length > 0 ? "differences" : this.syncOrphans().length > 0 ? "orphans" : "summary",
        index: 0,
        choices,
        sameForRest: false,
        deletes,
        busy: false,
        error: "",
      };
      this.$nextTick(() => this.$refs.syncDialog.showModal());
    },

    closeSyncWizard() {
      this.$refs.syncDialog.close();
    },

    syncCurrentDifference() {
      return this.syncDifferences()[this.syncWizard.index] || null;
    },

    syncChoose(side) {
      const current = this.syncCurrentDifference();
      if (current) this.syncWizard.choices[current.id] = side;
    },

    /** "Take over, next" or "Skip": records the answer (and, with the
     * box ticked, the same answer for every later question of the same
     * kind), then moves on. */
    syncNext(skip) {
      const differences = this.syncDifferences();
      const current = differences[this.syncWizard.index];
      if (current) {
        if (skip) this.syncWizard.choices[current.id] = "skip";
        if (this.syncWizard.sameForRest) {
          const answer = this.syncWizard.choices[current.id];
          for (const later of differences.slice(this.syncWizard.index + 1)) {
            if (later.type === current.type) this.syncWizard.choices[later.id] = answer;
          }
          this.syncWizard.index = differences.findIndex(
            (d, i) => i > this.syncWizard.index && d.type !== current.type,
          );
          this.syncWizard.sameForRest = false;
          if (this.syncWizard.index < 0) this.syncWizard.index = differences.length;
        } else {
          this.syncWizard.index += 1;
        }
      }
      if (this.syncWizard.index >= differences.length) {
        this.syncWizard.step = this.syncOrphans().length > 0 ? "orphans" : "summary";
      }
    },

    syncBack() {
      if (this.syncWizard.step === "summary") {
        if (this.syncOrphans().length > 0) {
          this.syncWizard.step = "orphans";
          return;
        }
        this.syncWizard.step = "differences";
        this.syncWizard.index = Math.max(0, this.syncDifferences().length - 1);
        return;
      }
      if (this.syncWizard.step === "orphans") {
        this.syncWizard.step = "differences";
        this.syncWizard.index = Math.max(0, this.syncDifferences().length - 1);
        return;
      }
      this.syncWizard.index = Math.max(0, this.syncWizard.index - 1);
    },

    syncStepNumber() {
      return { differences: 1, orphans: 2, summary: 3 }[this.syncWizard.step];
    },

    syncDeleteCount() {
      return Object.values(this.syncWizard.deletes).filter(Boolean).length;
    },

    syncKeepAll() {
      for (const prefix of Object.keys(this.syncWizard.deletes)) {
        this.syncWizard.deletes[prefix] = false;
      }
      this.syncWizard.step = "summary";
    },

    /** The request body's `decisions`, from the dialog's answers. */
    syncDecisions() {
      const decisions = { rooms: {}, names: {}, delete: [] };
      for (const [id, side] of Object.entries(this.syncWizard.choices)) {
        if (side === "skip") continue;
        const [type, ...owner] = id.split(":");
        decisions[type === "room" ? "rooms" : "names"][owner.join(":")] = side;
      }
      decisions.delete = Object.entries(this.syncWizard.deletes)
        .filter(([, chosen]) => chosen)
        .map(([prefix]) => prefix);
      return decisions;
    },

    /** The summary's two columns: what goes into the file, what changes
     * in loxmatter, and how many were skipped. */
    syncSummary() {
      const toLoxone = [];
      const toLoxmatter = [];
      let skipped = 0;
      for (const difference of this.syncDifferences()) {
        const side = this.syncWizard.choices[difference.id];
        if (side === "skip") {
          skipped += 1;
          continue;
        }
        const key = difference.type === "room" ? "web.sync.summary_room" : "web.sync.summary_name";
        const value = side === "loxone" ? difference.loxone : difference.loxmatter;
        const line = t(key, {
          label: difference.label,
          value: difference.type === "room" ? this.syncRoomText(value) : value,
        });
        (side === "loxone" ? toLoxmatter : toLoxone).push(line);
      }
      const owners = this.syncOwners();
      const newDevices = owners.added.filter((o) => o.newDevice).length;
      const newSignals = owners.added.filter((o) => !o.newDevice).length;
      if (newDevices > 0) toLoxone.unshift(t("web.sync.summary_new_devices", { count: newDevices }));
      if (newSignals > 0) toLoxone.unshift(t("web.sync.summary_new_signals", { count: newSignals }));
      if (owners.updated > 0) toLoxone.push(t("web.sync.summary_updated", { count: owners.updated }));
      const deleted = this.syncDeleteCount();
      if (deleted > 0) toLoxone.push(t("web.sync.summary_deleted", { count: deleted }));
      return { toLoxone, toLoxmatter, skipped };
    },

    /** The last step: the bridge writes the file with every answer,
     * stores the "Loxone is right" ones, and the browser downloads the
     * result. The file just written is then read back in, so the page
     * shows the state both sides are now in rather than the old file's. */
    async finishSync() {
      const file = this.projectSync.file;
      if (!file || this.syncWizard.busy) return;
      this.syncWizard.busy = true;
      this.syncWizard.error = "";
      try {
        const result = await this._postProjectSync(
          file,
          this.projectSync.selectedMiniserverIp || null,
          this.syncDecisions(),
          true,
        );
        this._saveProjectFile(result.patched_base64);
        const patched = new File(
          [blobFromBase64(result.patched_base64, "application/xml")],
          "loxmatter-project-patched.Loxone",
        );
        this.projectSync.file = patched;
        this.closeSyncWizard();
        await this._syncProjectFile(patched, this.projectSync.selectedMiniserverIp || null);
        this.projectSync.done = true;
        await Promise.all([this.loadDevices(), this.loadGroups(), this.loadExportOverview()]);
      } catch (error) {
        this.syncWizard.error = t("web.export.projectsync_upload_failed", { message: error.message });
      } finally {
        this.syncWizard.busy = false;
      }
    },

    // ---------------------------------------------------------------------
    // Live diagnostics (Spec 10.5)
    // ---------------------------------------------------------------------

    /**
     * Opens the diagnostics channel (`/api/diagnostics/live`) - the same
     * clean-up-before-rebuild pattern as `connectLive()` for the value
     * channel (see there for the detailed rationale, not repeated here):
     * an old timer is stopped first, an old socket is first removed from
     * `this.diagnosticsSocket` and THEN closed, so that its `close` event
     * hits a field that has already been swapped out and does not trigger
     * a second reconnection.
     *
     * No subprotocol (review of the task statement, see
     * `.superpowers/sdd/task-6-report.md`): contrary to what the task text
     * assumed, `connectLive()` no longer carries a `["bearer", token]`
     * subprotocol since the WebUI login - the session cookie travels along
     * on its own for a WebSocket to the same origin (see its comment).
     * This channel hangs off exactly the same `build_api_guard` as
     * `/api/live` (`loxone/server.py`) and therefore needs the same,
     * simpler path - inventing a second subprotocol would be a deviation
     * from the model, not a following of it.
     *
     * **Clears all three streams BEFORE the new connection is built**
     * (since 2026-09-03): every (re)connection gets a
     * snapshot of up to `SNAPSHOT_LIMIT` entries per stream from
     * `api/diagnostics_live.py`, in exactly the same message shape as a
     * running line and with no marker of its own identifying it as a
     * snapshot. Without this clearing, that snapshot would simply attach
     * to what was already held - switching away from "System" and back,
     * or any automatic reconnection after a network hiccup, would have
     * appended up to 150 already-present lines a second time, on the most
     * ordinary path through the UI. The simpler of the two possible
     * approaches compared to a server-side marking of the snapshot:
     * `clearDiagnosticsBuffers()` (the same function the "Clear" button
     * also calls) simply makes the "snapshot vs. running line" distinction
     * unnecessary in the browser, instead of reproducing it there - no new
     * message shape, no merging of two sources on display. The cost: a
     * reconnection also discards lines older than the last
     * `SNAPSHOT_LIMIT` per stream (50) that are NOT replaced by the
     * following snapshot - for a diagnostics view whose "Clear" button
     * already deliberately offers exactly that at any time anyway, this
     * is not a new risk, just the same loss at one additional point in
     * time.
     */
    connectDiagnosticsLive() {
      if (this.diagnosticsReconnectTimer !== null) {
        window.clearTimeout(this.diagnosticsReconnectTimer);
        this.diagnosticsReconnectTimer = null;
      }
      const previous = this.diagnosticsSocket;
      this.diagnosticsSocket = null;
      this.diagnosticsConnected = false;
      if (previous) {
        previous.close();
      }
      this.clearDiagnosticsBuffers();

      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const url = `${protocol}//${window.location.host}/api/diagnostics/live`;
      const socket = new WebSocket(url);

      socket.addEventListener("open", () => {
        this.diagnosticsConnected = true;
        this.diagnosticsReconnectDelayMs = RECONNECT_DELAY_INITIAL_MS;
      });

      socket.addEventListener("message", (event) => {
        this.handleDiagnosticsMessage(JSON.parse(event.data));
      });

      // The same `this.diagnosticsSocket === socket` check as in
      // `connectLive()`: only a connection that still counts as THE
      // current one may trigger a reconnection - a deliberately closed
      // one (see `disconnectDiagnosticsLive`) no longer has `this.
      // diagnosticsSocket` set by that point.
      socket.addEventListener("close", () => {
        if (this.diagnosticsSocket === socket) {
          this.handleDiagnosticsDisconnect();
        }
      });
      socket.addEventListener("error", () => socket.close());

      this.diagnosticsSocket = socket;
    },

    /**
     * Closes the diagnostics channel and stops any scheduled reconnection -
     * called by `selectView` as soon as "System" is no longer the active
     * view (trap 3: exactly one connection, only while the view is open).
     * Sets `this.diagnosticsSocket` to `null` BEFORE the `close()` call,
     * so the `close` handler above does not answer this disconnection with
     * a reconnection.
     */
    disconnectDiagnosticsLive() {
      if (this.diagnosticsReconnectTimer !== null) {
        window.clearTimeout(this.diagnosticsReconnectTimer);
        this.diagnosticsReconnectTimer = null;
      }
      const socket = this.diagnosticsSocket;
      this.diagnosticsSocket = null;
      this.diagnosticsConnected = false;
      if (socket) {
        socket.close();
      }
    },

    /**
     * Reacts to the diagnostics channel dropping - the equivalent of
     * `handleLiveDisconnect` for the value channel (see there), measured
     * against this view instead of the session: the view can have been
     * left long before this `close` event arrives (asynchronous), and
     * `disconnectDiagnosticsLive` has already cleared `this.
     * diagnosticsSocket` by then - the `close` handler above does not even
     * call this function in that case. If it still hits a view that has
     * meanwhile been left (e.g. a switch happening exactly while this call
     * is already running), it aborts here instead of continuing to retry
     * in the background.
     */
    async handleDiagnosticsDisconnect() {
      this.diagnosticsConnected = false;
      if (this.view !== "system") {
        return;
      }
      // As with `handleLiveDisconnect`: a 401 mid-operation means the
      // session has expired - then back to login instead of continuing to
      // retry every second against an invalid session.
      await this.loadAuthInfo();
      if (!this.authenticated) {
        this.authError = t("web.auth.session_expired");
        return;
      }
      this.scheduleDiagnosticsReconnect();
    },

    scheduleDiagnosticsReconnect() {
      if (this.diagnosticsReconnectTimer !== null) {
        return;
      }
      this.diagnosticsReconnectTimer = window.setTimeout(() => {
        this.diagnosticsReconnectTimer = null;
        this.connectDiagnosticsLive();
      }, this.diagnosticsReconnectDelayMs);
      this.diagnosticsReconnectDelayMs = Math.min(
        this.diagnosticsReconnectDelayMs * 2,
        RECONNECT_DELAY_MAX_MS,
      );
    },

    /**
     * Dispatches a diagnostics channel message to its stream, based on
     * `message.kind` (see api/diagnostics_live.py for the three shapes).
     * While `diagnosticsPaused` is set, NOTHING is appended - that is the
     * pause itself, not a display filter (see its comment in the state
     * above).
     */
    handleDiagnosticsMessage(message) {
      if (this.diagnosticsPaused) {
        return;
      }
      if (message.kind === "datagram") {
        this.appendDiagnosticsEntry(this.datagrams, message);
        this.pinLogListToTop("datagramsList");
      } else if (message.kind === "command") {
        this.appendDiagnosticsEntry(this.commandLog, message);
      } else if (message.kind === "log") {
        this.appendDiagnosticsEntry(this.diagnosticsLogs, message);
        this.pinLogListToTop("diagnosticsLogsList");
      }
      // An unknown `kind` is silently ignored rather than thrown: a
      // future message type not yet known here should not tear down the
      // connection.
    },

    /** Appends, capped at DIAGNOSTICS_LINE_LIMIT per stream (see there). */
    appendDiagnosticsEntry(list, entry) {
      list.push(entry);
      if (list.length > DIAGNOSTICS_LINE_LIMIT) {
        list.shift();
      }
    },

    /**
     * Keeps a `.log-list` pinned to the top after a new line has arrived -
     * but only if you were already there. The template displays the
     * streams in reverse (newest first, see
     * `visibleDatagrams`/`visibleDiagnosticsLogs`), so "following along"
     * here means: keeping the scroll position at the top (0), not jumping
     * to the end. Anyone who has scrolled down to read older lines is not
     * yanked back by newly arriving lines - the tolerance value (4px)
     * catches rounding remainders from scrolling, since no trackpad/mouse
     * wheel stops at exactly 0.
     */
    pinLogListToTop(ref) {
      const el = this.$refs[ref];
      if (!el) {
        return;
      }
      const wasAtTop = el.scrollTop <= 4;
      this.$nextTick(() => {
        if (wasAtTop) {
          el.scrollTop = 0;
        }
      });
    },

    /**
     * The UDP capture lines as `hideNoise` currently wants them shown.
     * The filter reads `entry.forced` (`api/diagnostics_live.py`, filled
     * from `DatagramLogEntry.forced` - see there for the rationale behind
     * why this information comes from the server instead of a time
     * heuristic reconstructed in the browser): `True` stands exclusively
     * for the heartbeat and a full resend, never for a real value change -
     * not even when two real changes (e.g. a pulse and its counter, see
     * `Runtime.on_event`) arrive back to back within microseconds.
     */
    visibleDatagrams() {
      const entries = this.hideNoise
        ? this.datagrams.filter((entry) => !entry.forced)
        : this.datagrams;
      // Displayed in reverse (newest first) - the ring buffer itself stays
      // oldest-first, so `appendDiagnosticsEntry` with `shift()` continues
      // to cap at the oldest entry (see there).
      return [...entries].reverse();
    },

    /**
     * The log lines from `logLevel` up (see LOG_LEVEL_ORDER above). A
     * line with a level unknown here stays visible instead of silently
     * disappearing.
     */
    visibleDiagnosticsLogs() {
      const threshold = LOG_LEVEL_ORDER.indexOf(this.logLevel);
      const entries = this.diagnosticsLogs.filter((entry) => {
        const rank = LOG_LEVEL_ORDER.indexOf(entry.level);
        return rank === -1 || rank >= threshold;
      });
      // See the comment in visibleDatagrams(): display reversed, ring
      // buffer not.
      return entries.reverse();
    },

    /**
     * Clears all three streams held on this page - only the display in
     * this tab, no effect on the server's rings (the next snapshot on
     * reconnecting shows them again unchanged). Also called by
     * `connectDiagnosticsLive()` itself, BEFORE every (re)build of the
     * connection - see the comment there.
     */
    clearDiagnosticsBuffers() {
      this.datagrams = [];
      this.commandLog = [];
      this.diagnosticsLogs = [];
    },

    // ---------------------------------------------------------------------
    // Live connection (Spec 8.3)
    // ---------------------------------------------------------------------

    connectLive() {
      // Clean up before every rebuild - previously the body of
      // `restartLive()`, which served token cleanup (a token change
      // invalidated an existing connection) and was deleted along with
      // the token input as supposedly dead code when that was removed. It
      // was not: the same cleanup is now also missing for the case where
      // `connectLive()` is called again while an OLD connection is still
      // alive - for instance when, after an expired session
      // (`noteAuthError`, login screen), the old connection's
      // `reconnectTimer` is still armed AND `submitPassword` ->
      // `startApp()` itself triggers a call after re-login: without this
      // cleanup, the old, orphaned socket would keep running
      // authenticated (its `close` handler would already have lost the
      // `this.socket === socket` comparison against the NEW socket and
      // therefore never triggers a reconnection), while the timer opens a
      // third connection shortly afterward.
      if (this.reconnectTimer !== null) {
        window.clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      const previous = this.socket;
      this.socket = null;
      this.socketConnected = false;
      if (previous) {
        previous.close();
      }

      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const url = `${protocol}//${window.location.host}/api/live`;
      // No more subprotocol: the session cookie travels along on its own
      // during the handshake, because this WebSocket has the same origin
      // as the page. The previously necessary detour `new WebSocket(url,
      // ["bearer", token])` - and with it the special case where a token
      // containing spaces made the constructor throw synchronously - is
      // dropped with nothing taking its place. The server still reads the
      // subprotocol, but for scripts (see
      // `loxone.server.build_api_guard`).
      const socket = new WebSocket(url);

      socket.addEventListener("open", () => {
        this.socketConnected = true;
        // Clears a stale "bridge unreachable" banner (review finding,
        // 2026-09-09): `handleLiveDisconnect()` (below) calls
        // `loadAuthInfo()` on every drop, and DURING an outage that call's
        // own request can fail outright (the HTTP server is gone along
        // with this socket) - its generic catch then lands the
        // `web.errors.bridge_unreachable` text in `authError`, and nothing
        // ever ran `loadAuthInfo()` again to clear it once the socket
        // alone reconnected: this `open` handler used to only flip
        // `socketConnected` and backfill devices. The header then read
        // "Live connection active" right next to a red banner about an
        // outage that had already ended - not specific to updates, any
        // transient network drop left the same stale text.
        //
        // Guarded by `this.authenticated` rather than cleared
        // unconditionally, to keep this from ever touching a GENUINE auth
        // failure: `noteAuthError` and `handleLiveDisconnect`'s own `if
        // (!this.authenticated)` branch a few lines below both flip
        // `authenticated` to `false` before putting such a message into
        // `authError`, and a socket rejected for an invalid session never
        // reaches `open` in the first place (`build_api_guard`,
        // loxone/server.py, closes the handshake before that event can
        // fire) - so a message still sitting in `authError` at this exact
        // point can only be the stale connection text above.
        if (this.authenticated) {
          this.authError = null;
        }
        // On a RE-connection, fetch the server's `last_heard` again
        // (final review, A2). Everything sent while the socket was down
        // never reached this tab, and `deviceHeardAt` is the tab's own
        // bookkeeping: it cannot know what it missed, and nothing else
        // backfills it - `loadDevices()` otherwise runs only from
        // `startApp()` and after commissioning or removal. A window
        // contact that reports once during a two-hour outage would
        // otherwise leave its tile reading "Last heard 3h ago"
        // indefinitely, with the staleness banner already cleared: the
        // same wasted investigation this line was built to prevent,
        // pointing the other way. The server's `Runtime._last_heard`
        // does know, and `lastHeardAt` takes the LATER of the two
        // sources, so the refresh can only ever move a label forward.
        //
        // Read BEFORE `socketEverConnected` is set below, so this is the
        // previous connection state, not this one: on the very first
        // connection `startApp()` has just loaded the list and a second
        // identical request per page load would buy nothing.
        if (this.socketEverConnected) {
          this.loadDevices();
        }
        this.socketEverConnected = true;
        this.reconnectDelayMs = RECONNECT_DELAY_INITIAL_MS;
      });

      socket.addEventListener("message", (event) => {
        const message = JSON.parse(event.data);
        // `d<id>_signals`: the device gained a signal or a command at
        // runtime (`Runtime.on_node_snapshot`) - a TRADFRI motion
        // sensor's occupancy, say, born with its first motion. A value
        // carries no row to show it in, so this tab reloads what it loaded
        // once in `startApp()` for that one device; without it the new
        // signal appeared only after a page reload.
        const gained = /^d(\d+)_signals$/.exec(message.key);
        if (gained) {
          const deviceId = Number(gained[1]);
          this.loadSignals(deviceId);
          this.loadControls(deviceId);
          this.loadExportStatus();
        }
        this.liveValues[message.key] = message.value;
        const now = Date.now();
        this.recordValueHistory(message.key, message.value, now);
        this.liveSeenAt[message.key] = now;
        // Which device a message belongs to is in its key: signal keys
        // start with `d<device id>_`. The heartbeat (`bridge_alive`)
        // matches no device on purpose - see the comment below for why it
        // is the honest sign of life, and exactly for that reason it must
        // not count here: it arrives every 30 seconds regardless, and
        // crediting it would make every tile claim it had just been heard
        // from.
        //
        // `d<id>_online` is the second key that must not count, and the
        // key pattern does NOT exclude it on its own (final review, A1;
        // the design reasoned only about the heartbeat and assumed it
        // did). Reachability is matter-server's bookkeeping ABOUT a node,
        // not the node saying anything - which is why `Runtime` calls
        // `_mark_heard` from `on_attribute`, `on_node_snapshot` and
        // `on_event`, but deliberately not from `set_online`
        // (loxone/runtime.py). `set_online` still notifies its observers,
        // so `d<id>_online` reaches this handler verbatim; without the
        // exclusion below the tile would render the Offline pill and
        // "Last heard just now" on the same card, at the exact moment
        // this line exists to serve. The client's definition of "heard"
        // is hereby the same as `Runtime._mark_heard`'s.
        const owner = /^d(\d+)_/.exec(message.key);
        if (owner && message.key !== `d${owner[1]}_online`) {
          this.deviceHeardAt[Number(owner[1])] = now;
        }
        // The heartbeat does not belong to any device (Spec 6.5) and is
        // exactly for that reason the honest sign of life: it arrives
        // even when nothing changes on any device.
        if (message.key === HEARTBEAT_KEY) {
          this.lastHeartbeatAt = now;
        }
      });

      // Both a clean close and a connection error should trigger the same
      // reconnection - a UI that keeps showing frozen values as current
      // is worse than one that admits it has lost the connection. The
      // `this.socket === socket` check prevents a deliberately discarded
      // connection from still triggering a reconnection: the cleanup part
      // above in `connectLive()` only closes an old connection AFTER it
      // has already cleared `this.socket`, and this call itself sets
      // `this.socket` to the new socket right afterward - the old
      // connection's `close` event fires asynchronously and therefore
      // hits a `this.socket` here that is no longer itself. Only one path
      // can ever let `connectLive()` run into a still-living connection
      // at all: `startApp()` after a re-login. The `reconnectTimer`
      // below, by contrast, only ever arises from this connection's own
      // `close` event and therefore always hits an already-closed socket.
      socket.addEventListener("close", () => {
        if (this.socket === socket) {
          this.handleLiveDisconnect();
        }
      });
      socket.addEventListener("error", () => socket.close());

      this.socket = socket;
    },

    /**
     * Reacts to the live connection dropping: an ordinary network outage
     * should keep automatically reconnecting, while a session that has
     * become invalid should instead lead back to login - without this
     * distinction, an open tab would hang forever on "Connection lost",
     * because the browser cannot tell a WebSocket connection rejected
     * with 401 apart from a genuine network error (both only fire
     * `close`), and `scheduleReconnect` would therefore keep trying
     * indefinitely, every second.
     *
     * Triggered, among other things, by `loxmatter set-password` (logs
     * out every session) or a logout in another tab - no call on this
     * page would otherwise ever learn about it, as long as no one asks:
     * there is no periodic HTTP call that catches the session state, the
     * views only load on click.
     *
     * `/auth-info` sits outside the guard (see api/auth.py) and exists
     * exactly for this question. If the session stays valid (or the
     * request itself already fails, e.g. because the network is
     * completely gone - `loadAuthInfo` does not touch `authenticated` in
     * that case), things continue as before with `scheduleReconnect`; the
     * exponential backoff thus remains unchanged in effect.
     */
    async handleLiveDisconnect() {
      // FIRST, before the `await` below: the socket is already dead at
      // this point (this call comes from its `close` event); without this
      // line, the header would keep reporting "Live connection active"
      // until `loadAuthInfo()` finished and would omit the "Values may be
      // stale" banner - exactly the state the comment in `connectLive()`
      // above describes as "worse than admitting the connection is gone"
      // (review finding, 2026-09-03).
      this.socketConnected = false;
      await this.loadAuthInfo();
      if (!this.authenticated) {
        this.authError = t("web.auth.session_expired");
        return;
      }
      this.scheduleReconnect();
    },

    scheduleReconnect() {
      this.socketConnected = false;
      if (!this.socketEverConnected) {
        // Never successfully connected before - this attempt was one of
        // the FIRST ones, not the loss of an existing connection
        // (Review-Fix Minor #4). Capped from above, so the number does
        // not grow without bound while the bridge stays permanently
        // unreachable - `connectionStatusText()` below only ever asks
        // whether the threshold has been reached anyway, not for the
        // exact value.
        this.initialConnectFailures = Math.min(
          this.initialConnectFailures + 1,
          INITIAL_CONNECT_FAILURES_BEFORE_GIVING_UP_ON_SILENCE,
        );
      }
      if (this.reconnectTimer !== null) {
        return;
      }
      this.reconnectTimer = window.setTimeout(() => {
        this.reconnectTimer = null;
        this.connectLive();
      }, this.reconnectDelayMs);
      this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, RECONNECT_DELAY_MAX_MS);
    },

    // Header text of the live connection (Spec 8.3) - as a dedicated
    // function instead of a nested condition directly in `index.html`,
    // since Review-Fix Minor #4 added a third case (see
    // `INITIAL_CONNECT_FAILURES_BEFORE_GIVING_UP_ON_SILENCE` above).
    connectionStatusText() {
      if (this.socketConnected) {
        return t("web.connection.live");
      }
      if (this.socketEverConnected) {
        return t("web.connection.lost_reconnecting");
      }
      if (this.initialConnectFailures >= INITIAL_CONNECT_FAILURES_BEFORE_GIVING_UP_ON_SILENCE) {
        return t("web.connection.never_connected");
      }
      return t("web.connection.connecting");
    },

    // ---------------------------------------------------------------------
    // Formatting
    // ---------------------------------------------------------------------

    formatTimestamp(isoTimestamp) {
      if (!isoTimestamp) {
        return t("web.format.never");
      }
      try {
        return new Date(isoTimestamp).toLocaleString(this.language === "de" ? "de-DE" : "en-US");
      } catch {
        return isoTimestamp;
      }
    },

    // Same 7-character convention `git rev-parse --short` and every Git
    // host use - a full 40-character SHA (the dev channel can ship one,
    // see build_target_image() in update-once.sh) gains nothing on this
    // tile over its first 7 characters, which already identify the commit
    // unambiguously in this project's history.
    formatCommit(commit) {
      return commit ? commit.slice(0, 7) : commit;
    },

    // Numbers get at most two decimal places (2026-09-07). Live values
    // arise from Matter attributes that arrive as integer hundredths and
    // inherit the usual floating-point imprecision when converted - 2253
    // becomes 22.529999999999998, and that used to appear as-is in the
    // tile: it blows up the column and asserts a precision the device
    // never delivered.
    //
    // `toFixed(2)` rounds to two places and returns a string,
    // `Number(...)` throws away the resulting trailing zeros again -
    // otherwise a clean value would read "21.00" instead of "21".
    // The detour via `Number.isFinite` keeps out `NaN` and `Infinity`,
    // which `toFixed` does not throw on but also does not round
    // sensibly. Non-numbers (strings from the live connection) are left
    // untouched: parsing a string here would mean guessing what in it
    // is a number.
    formatValue(value) {
      if (value === null || value === undefined) {
        return "-";
      }
      if (typeof value === "boolean") {
        return value ? t("web.format.true") : t("web.format.false");
      }
      if (typeof value === "number" && Number.isFinite(value)) {
        return String(Number(value.toFixed(2)));
      }
      return String(value);
    },
  };
}
