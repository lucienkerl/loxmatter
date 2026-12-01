# loxmatter - connects Matter devices to a Loxone Miniserver.
# Copyright (C) 2026 Lucien Kerl
#
# This program is free software: you can redistribute it and/or modify
# it under the terms of the GNU General Public License as published by
# the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# This program is distributed in the hope that it will be useful,
# but WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
# GNU General Public License for more details.
#
# You should have received a copy of the GNU General Public License
# along with this program.  If not, see <https://www.gnu.org/licenses/>.

"""The commissioning session (design 2026-10-02, section 8).

In memory only: cards for devices in pairing mode (from a Bluetooth scan)
and for scanned pairing codes, a queue the worker commissions one card at a
time, and the naming line in which exactly one finished device blinks.

**A pairing code never leaves this module.** It lives in `_codes`, keyed by
card id, never on `Card`, is never logged, and is deleted as soon as its card
is done or removed. `view()` - the JSON of `GET /api/commissioning` - only
says whether a card has one.
"""

from __future__ import annotations

import asyncio
import enum
import logging
import time
from collections.abc import Awaitable, Callable, Coroutine
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Final, Literal

from loxmatter import i18n
from loxmatter.commissioning.run import (
    MANUAL_DATASET_ORIGIN_KEY,
    CommissionFailed,
    CommissionResult,
    ThreadDatasetSource,
    commission,
)
from loxmatter.matter.commissioning_progress import CommissioningTracker
from loxmatter.matter.dcl import DclDirectory, ProductLabel
from loxmatter.matter.otbr import ThreadDatasetUnavailableError, validated_dataset
from loxmatter.matter.setup_payload import (
    SetupPayload,
    TypoError,
    UnreadableCodeError,
    decode,
    discriminator_for,
)
from loxmatter.model.store import Store, UnknownDeviceError
from loxmatter.radios.bluetooth_health import KernelLog, counts_since
from loxmatter.radios.bluez import (
    BluezReader,
    BluezScanError,
    BluezScanner,
    BluezSnapshot,
    MatterAdvert,
)

if TYPE_CHECKING:
    from loxmatter.api.devices import RuntimeValues
    from loxmatter.commissioning.identify import IdentifyCoordinator
    from loxmatter.matter.client import BridgeMatterClient
    from loxmatter.matter.models import NodeSnapshot

logger = logging.getLogger(__name__)

SCAN_SECONDS: Final = 10.0
AUTO_SCAN_MIN_INTERVAL: Final = 60.0
# A Bluetooth card whose last scan ended longer ago than this gets a fresh
# scan right before it runs.
#
# Measured on the test Pi on 15 October 2026: twice the first Bluetooth
# lamp of a queue was commissioned and the next one failed - matter-server
# connected to an address BlueZ no longer had ("interface not found in
# proxy object"), and every retry then failed at once with "unexpected
# state error". The IKEA lamps changed their Bluetooth address during the
# day.
#
# Read in matter.js and noble, not measured: matter.js keeps every
# Bluetooth device it heard, by address and without expiry, and connects to
# that entry; noble reports a device BlueZ announces even while it is not
# scanning itself; and matter.js drops an entry once the same advertisement
# arrives from another address more than a minute later. A scan of ours
# right before the card is meant to make BlueZ announce the device under
# its current address. 20 s stays below BlueZ's default 30 s for
# forgetting a device it no longer hears.
REFRESH_SCAN_AFTER_SECONDS: Final = 20.0
EARLY_WARNING_SECONDS: Final = 20.0
# Fail fast on a Bluetooth connection that never holds (2026-11-08,
# measured on the test Pi): the Pi's adapter aborted every connection to a
# TIMMERFLOTTE within 1-2 s (`le-connection-abort-by-local`), matter.js gave
# up after three tries - and then answered `commission_with_code` only at
# its own 180 s discovery timeout, with the card showing "running" all the
# while (and the retry below adding another 180 s). A real commissioning
# keeps the BLE connection up through PASE and the network setup, for many
# seconds; an attempt whose device has been seen for `NO_PROGRESS_SECONDS`
# without ever staying connected for `HELD_CONNECTION_SECONDS` is shown as
# failed right away.
NO_PROGRESS_SECONDS: Final = 20.0
HELD_CONNECTION_SECONDS: Final = 5.0
CHECK_BLINK_SECONDS: Final = 3
# How often the worker looks at the tracker and BlueZ while a card runs -
# the tracker's own sampling cadence (design 2026-09-22, section 5.1).
_MONITOR_INTERVAL: Final = 2.0
# How often the worker looks again while matter-server is away.
_RECONNECT_POLL: Final = 1.0
# Basic Information (cluster 0x0028) on endpoint 0: VendorID, ProductID.
_VENDOR_ID_PATH: Final = "0/40/2"
_PRODUCT_ID_PATH: Final = "0/40/4"

CardState = Literal["found", "ready", "queued", "running", "naming", "done", "not_nearby", "failed"]


class Unset(enum.Enum):
    """`update_card(room=...)` left out - `None` means "no room"."""

    TOKEN = 0


UNSET: Final = Unset.TOKEN


@dataclass
class Card:
    id: int
    state: CardState
    product: str
    detail: str
    pairing_hint: str
    rssi: int | None
    advert_address: str | None
    payload: SetupPayload | None
    name: str = ""
    room: str | None = None
    phase: str | None = None
    note: str | None = None
    device_id: int | None = None
    candidates: list[str] = field(default_factory=list)


Identity = tuple[int, int, int]


def _identity(advert: MatterAdvert) -> Identity:
    """What tells one device in pairing mode from another: vendor, product
    and the full 12-bit discriminator - not the Bluetooth address.

    IKEA devices change their address while they advertise (the KAJPLATS
    lamps on 15 October 2026; a MYGGSPRAY motion sensor on 1 December 2026
    showed as two cards side by side, -72 and -69 dBm, and its numeric code
    "matched 2 devices nearby"). A scan that spans the change, or a BlueZ
    entry not yet expired, then holds the same advertisement under two
    addresses. Two different devices with the same product and the same
    discriminator are possible, but one in 4096 for devices that pick it at
    random - and the second one shows as soon as the first is commissioned
    and stops advertising."""
    return (advert.vendor_id, advert.product_id, advert.discriminator)


class CodeRejected(Exception):
    """A request the session refuses. `detail` is translated, `status` the
    HTTP status the route answers with: 422 for an unusable code or a
    missing name, 409 for a duplicate code, a refused scan or a card that is
    being commissioned, 404 for a card that no longer exists."""

    def __init__(self, key: str, status: int) -> None:
        self.detail = i18n.t(key)
        self.status = status
        super().__init__(self.detail)


def _normalized(text: str, payload: SetupPayload) -> str:
    """One spelling per code, for the duplicate check and for
    `commission()`: a manual code without the spaces and hyphens it is
    printed with (as `CommissionRequest._strip_separators` does), a QR
    payload in upper case (base38 has no lower-case letters; `-` and `.`
    belong to its alphabet and stay)."""
    if payload.kind == "long":
        return text.upper()
    return "".join(char for char in text if not (char.isspace() or char == "-"))


def _refuse_a_code_as_name(name: str) -> None:
    """A pairing code is no name. A handheld scanner types a code plus
    Enter into whatever field holds the focus; landing in a name field, it
    would become a device's label - written to the store, shown on every
    tile. Only a code that decodes counts: a manual code with a typo, or a
    name that merely holds digits, passes."""
    try:
        decode(name)
    except UnreadableCodeError:
        return
    raise CodeRejected("api.commissioning.fail_name_is_code", 422)


class CommissioningSession:
    def __init__(
        self,
        *,
        store: Store,
        client_for: Callable[[], BridgeMatterClient | None],
        runtime: RuntimeValues,
        tracker: CommissioningTracker,
        fetch_dataset: ThreadDatasetSource,
        reader: BluezReader,
        scanner: BluezScanner,
        kernel: KernelLog | None,
        dcl: DclDirectory,
        identify: IdentifyCoordinator,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ) -> None:
        self._store = store
        self._client_for = client_for
        self._runtime = runtime
        self._tracker = tracker
        self._fetch_dataset = fetch_dataset
        self._reader = reader
        self._scanner = scanner
        self._kernel = kernel
        self._dcl = dcl
        self._identify = identify
        self._clock = clock
        self._sleep = sleep

        self._cards: dict[int, Card] = {}
        self._codes: dict[int, str] = {}
        # The advert each scanned card came from, for matching a code
        # (discriminator) and adopting a numeric-code card (vendor/product).
        self._adverts: dict[int, MatterAdvert] = {}
        # Devices whose card the user removed while they still advertise,
        # by `_identity` (an address changes), with their latest advert. A scan does not bring them
        # back as a new `found` card - the dialog opens with a scan of its
        # own, and a removed card used to return with it. An entry ends when
        # its device stops advertising, or when a code that fits it is
        # added (see `_restore_dismissed`).
        self._dismissed: dict[Identity, MatterAdvert] = {}
        self._next_id = 1
        self._queue: list[int] = []
        self._naming: list[int] = []
        # "Try anyway": queued without the advertising check.
        self._forced: set[int] = set()
        # One lock for the radio: a scan and a commissioning never overlap.
        self._radio = asyncio.Lock()
        self._scanning = False
        # The addresses that advertised in the latest scan - what a code
        # is matched against and what the worker checks before a card
        # (design 8.2, 8.3). Not a fresh BlueZ read: once the bridge's scan
        # has stopped, BlueZ has cleared every RSSI and the reader would
        # see nothing.
        self._latest: set[str] = set()
        # Results of two scans are taken one after the other: a scan's DCL
        # lookups can still run while the next scan ends.
        self._results = asyncio.Lock()
        self._last_scan_at: float | None = None
        self._scan_ended_at: float | None = None
        self.bluetooth_warning = False
        # A Thread dataset entered by hand ("Different Thread network"):
        # handed to every commissioning instead of the Border Router's.
        # In memory only - it holds the network key, so it is never
        # stored, logged or part of `view()`.
        self._thread_dataset: str | None = None
        self._worker: asyncio.Task[None] | None = None
        self._side_tasks: set[asyncio.Task[None]] = set()
        self._naming_calls = asyncio.Lock()

    # --- properties ---------------------------------------------------

    @property
    def busy(self) -> bool:
        """Whether the worker holds the radio - for a commissioning or the
        follow-up work after it. A scan is refused for exactly as long."""
        return self._radio.locked() and not self._scanning

    @property
    def has_work(self) -> bool:
        return any(card.state in ("queued", "running", "naming") for card in self._cards.values())

    def _worker_active(self) -> bool:
        return self._worker is not None and not self._worker.done()

    def _startable(self) -> CardState:
        """A card that could run: queued while the worker runs, ready
        otherwise (design 4.3: codes scanned while it runs queue at the end)."""
        return "queued" if self._worker_active() else "ready"

    def _enqueue(self, card: Card) -> None:
        """Puts a `queued` card at the end of the queue and makes sure a
        worker runs it - a queued card nobody runs would wait forever."""
        if card.state == "queued" and card.id not in self._queue:
            self._queue.append(card.id)
        self._ensure_worker()

    def _matter_connected(self) -> bool:
        client = self._client_for()
        return client is not None and bool(client.connected)

    def set_thread_dataset(self, dataset: str | None) -> None:
        """Sets (or with `None` removes) the hand-entered Thread dataset.

        Checked with the same `validated_dataset` that `commission()` uses,
        so a wrong one is refused here, at the field, rather than failing
        every card later. A refused one leaves the previous one in place."""
        if dataset is None:
            self._thread_dataset = None
            return
        try:
            self._thread_dataset = validated_dataset(dataset, i18n.t(MANUAL_DATASET_ORIGIN_KEY))
        except ThreadDatasetUnavailableError as exc:
            # The reason names the length only, never the value.
            logger.warning("Entered Thread dataset rejected: %s", exc)
            raise CodeRejected("api.devices.fail_manual_thread_dataset", 422) from exc

    # --- scanning -----------------------------------------------------

    async def scan(self, *, automatic: bool = False) -> bool:
        """A short Bluetooth scan of our own. False when it was skipped (an
        automatic scan within `AUTO_SCAN_MIN_INTERVAL`), refused (a device
        is being commissioned, or a scan already runs) or failed."""
        if self._radio.locked() or self._scanning:
            return False
        now = self._clock()
        if (
            automatic
            and self._last_scan_at is not None
            and now - self._last_scan_at < AUTO_SCAN_MIN_INTERVAL
        ):
            return False
        async with self._radio:
            self._scanning = True
            self._last_scan_at = now
            start_usec = self._kernel.now_usec() if self._kernel is not None else None
            try:
                snapshot = await self._radio_scan()
            finally:
                self._scanning = False
        if snapshot is None:
            return False
        await self._take_snapshot(snapshot)
        await self._update_warning(start_usec)
        return True

    async def _radio_scan(self) -> BluezSnapshot | None:
        """The scan itself; the caller holds the radio. `None` when it
        failed - the warning is set then."""
        try:
            return await self._scanner.scan(seconds=SCAN_SECONDS)
        except BluezScanError as exc:
            logger.warning("Bluetooth scan failed: %s", exc)
            self.bluetooth_warning = True
            return None
        except Exception as exc:  # noqa: BLE001 - any failure is a warning
            # dbus-fast's own errors when the bus drops, or a snapshot
            # that could not be built: the same warning, type only.
            logger.warning("Bluetooth scan failed unexpectedly: %s", type(exc).__name__)
            self.bluetooth_warning = True
            return None
        finally:
            self._scan_ended_at = self._clock()

    async def _take_snapshot(self, snapshot: BluezSnapshot) -> None:
        async with self._results:
            self._latest = {advert.address for advert in snapshot.adverts}
            seen = {_identity(advert) for advert in snapshot.adverts}
            for identity in [i for i in self._dismissed if i not in seen]:
                del self._dismissed[identity]
            for advert in snapshot.adverts:
                await self._take_advert(advert)
            self._forget_unseen()
            await self._rematch_not_nearby(self._latest)

    async def _update_warning(self, start_usec: int | None) -> None:
        if self._kernel is not None and start_usec is not None:
            findings = await self._kernel.findings_async()
            counts = counts_since(findings or [], start_usec)
            self.bluetooth_warning = bool(counts["stuck"] or counts["transport"])
        else:
            self.bluetooth_warning = False

    def _uses_bluetooth(self, card: Card) -> bool:
        payload = card.payload
        return payload is not None and not (payload.on_network and not payload.ble)

    async def _refresh_before(self, card: Card, *, always: bool = False) -> None:
        """A fresh scan right before a Bluetooth card runs, unless the last
        one has just ended (see `REFRESH_SCAN_AFTER_SECONDS`) and `always`
        is not set. The worker holds the radio. A failed scan changes
        nothing: the card runs on what the last scan saw."""
        if not self._uses_bluetooth(card):
            return
        if (
            not always
            and self._scan_ended_at is not None
            and self._clock() - self._scan_ended_at < REFRESH_SCAN_AFTER_SECONDS
        ):
            return
        start_usec = self._kernel.now_usec() if self._kernel is not None else None
        snapshot = await self._radio_scan()
        if snapshot is None:
            return
        self._follow_new_address(card, snapshot)
        await self._take_snapshot(snapshot)
        await self._update_warning(start_usec)

    def _follow_new_address(self, card: Card, snapshot: BluezSnapshot) -> None:
        """Moves the card onto its device's new Bluetooth address, if the
        device changed it since the card was found: the one advert that
        fits the card's code. Otherwise the scan would show the device as a
        second, new card and the card itself as no longer nearby."""
        if card.payload is None or card.advert_address is None:
            return
        if any(advert.address == card.advert_address for advert in snapshot.adverts):
            return
        discriminator = discriminator_for(card.payload)
        matches = [
            advert for advert in snapshot.adverts if discriminator.matches(advert.discriminator)
        ]
        if len(matches) == 1:
            card.advert_address = matches[0].address
            self._adverts[card.id] = matches[0]

    def _refresh_known(self, advert: MatterAdvert) -> bool:
        """Updates the card that already shows this device; False if none.

        By address first, then by `_identity`: a card not yet commissioned
        whose device now advertises from another address is that device.
        While its old address still advertises too (in the same scan), the
        card keeps it and the other advert is the same device again; once
        the old one is gone, the card moves onto the new address - except a
        running card, whose address matter-server is connected to."""
        for card_id, known in self._adverts.items():
            if known.address == advert.address and card_id in self._cards:
                self._adverts[card_id] = advert
                self._cards[card_id].rssi = advert.rssi
                return True
        identity = _identity(advert)
        for card_id, known in self._adverts.items():
            card = self._cards.get(card_id)
            if card is None or card.device_id is not None or _identity(known) != identity:
                continue
            if card.state != "running" and known.address not in self._latest:
                self._adverts[card_id] = advert
                card.advert_address = advert.address
                card.rssi = advert.rssi
            return True
        return False

    async def _take_advert(self, advert: MatterAdvert) -> None:
        identity = _identity(advert)
        if identity in self._dismissed:
            # The first advert of the scan stays: the strongest, as
            # `snapshot_from_objects` sorts them.
            if self._dismissed[identity].address not in self._latest:
                self._dismissed[identity] = advert
            return
        if self._refresh_known(advert):
            return
        label = await self._dcl.product_label(advert.vendor_id, advert.product_id)
        # Looked again: the lookup may have let another card for this
        # device in meanwhile.
        if self._refresh_known(advert):
            return
        card = self._new_card("found", label, payload=None)
        card.rssi = advert.rssi
        card.advert_address = advert.address
        self._adverts[card.id] = advert

    def _forget_unseen(self) -> None:
        """A `found` card whose device did not advertise in the latest scan
        goes: it was not seen again. One with a code attached stays."""
        for card in list(self._cards.values()):
            if (
                card.state == "found"
                and card.id not in self._codes
                and card.advert_address not in self._latest
            ):
                self._drop(card.id)

    async def _rematch_not_nearby(self, advertising: set[str]) -> None:
        """ "Scan again" for a `not_nearby` card: a skipped card whose device
        advertises again can run again; a code-only card that matches
        exactly one device advertising in this scan moves onto its card.
        Either is queued while the worker runs, ready otherwise."""
        for card in list(self._cards.values()):
            if card.state != "not_nearby" or card.payload is None:
                continue
            if card.advert_address is not None:
                if card.advert_address in advertising:
                    card.state = self._startable()
                    card.note = None
                    self._enqueue(card)
                continue
            matches = self._matching_found(card.payload, advertising)
            if len(matches) != 1:
                continue
            target = matches[0]
            target.payload = card.payload
            target.name = card.name
            target.room = card.room
            target.state = self._startable()
            self._codes[target.id] = self._codes.pop(card.id)
            self._drop(card.id)
            self._enqueue(target)

    # --- codes --------------------------------------------------------

    def _matching_found(
        self, payload: SetupPayload, advertising: set[str] | None = None
    ) -> list[Card]:
        """The `found` cards whose advert fits the code's discriminator and
        whose device is in `advertising` (by default the latest scan)."""
        if advertising is None:
            advertising = self._latest
        discriminator = discriminator_for(payload)
        return [
            card
            for card in self._cards.values()
            if card.state == "found"
            and card.id in self._adverts
            and self._adverts[card.id].address in advertising
            and discriminator.matches(self._adverts[card.id].discriminator)
        ]

    async def add_code(self, code: str, room: str | None) -> Card:
        text = code.strip()
        try:
            payload = decode(text)
        except TypoError as exc:
            raise CodeRejected("api.commissioning.fail_typo", 422) from exc
        except UnreadableCodeError as exc:
            raise CodeRejected("api.commissioning.fail_unreadable_code", 422) from exc
        text = _normalized(text, payload)
        if text in self._codes.values():
            raise CodeRejected("api.commissioning.fail_duplicate", 409)

        # Queued if the worker ran when the code was scanned or runs once the
        # lookup below is back; `_enqueue` then makes sure a worker runs it,
        # even if the one that ran has finished during the lookup.
        worker_ran = self._worker_active()
        await self._restore_dismissed(payload)
        matches = self._matching_found(payload)
        if len(matches) == 1:
            card = matches[0]
            card.payload = payload
            card.room = room
            card.state = self._startable()
        else:
            label = await self._dcl.product_label(payload.vendor_id, payload.product_id)
            startable: CardState = "queued" if worker_ran else self._startable()
            if len(matches) > 1:
                card = self._new_card(startable, label, payload=payload)
                card.candidates = [match.advert_address or "" for match in matches]
                card.note = i18n.t("web.commissioning.note_several", count=len(matches))
            elif payload.on_network and not payload.ble:
                card = self._new_card(startable, label, payload=payload)
                card.note = i18n.t("web.commissioning.note_wifi")
            else:
                card = self._new_card("not_nearby", label, payload=payload)
                card.note = i18n.t("web.commissioning.note_not_nearby", hint=label.pairing_hint)
            card.room = room
        self._codes[card.id] = text
        if card.state == "queued":
            self._enqueue(card)
        return card

    async def _restore_dismissed(self, payload: SetupPayload) -> None:
        """A code typed or scanned for a device whose card was removed
        brings that card back: the code says the user wants the device
        after all, and without its card the code could only land in
        `not_nearby` next to a device that is advertising right there."""
        discriminator = discriminator_for(payload)
        for identity, advert in list(self._dismissed.items()):
            if advert.address in self._latest and discriminator.matches(advert.discriminator):
                del self._dismissed[identity]
                await self._take_advert(advert)

    def _new_card(
        self, state: CardState, label: ProductLabel, *, payload: SetupPayload | None
    ) -> Card:
        card = Card(
            id=self._next_id,
            state=state,
            product=label.product,
            detail=label.detail,
            pairing_hint=label.pairing_hint,
            rssi=None,
            advert_address=None,
            payload=payload,
        )
        self._next_id += 1
        self._cards[card.id] = card
        return card

    def _card(self, card_id: int) -> Card:
        card = self._cards.get(card_id)
        if card is None:
            raise CodeRejected("api.commissioning.fail_unknown_card", 404)
        return card

    # --- editing ------------------------------------------------------

    async def update_card(
        self, card_id: int, *, name: str | None = None, room: str | None | Unset = UNSET
    ) -> Card:
        """Name and room stay editable in every state (design 4.2). A `done`
        card writes them to its device at once; a card in the naming line
        writes its name on `confirm_name`, so "continue without a name" can
        still keep the default label."""
        card = self._card(card_id)
        if name is not None:
            _refuse_a_code_as_name(name)
        if card.device_id is not None and (card.state == "done" or not isinstance(room, Unset)):
            self._check_device(card)
        if name is not None:
            card.name = name
        if not isinstance(room, Unset):
            card.room = room
        if card.device_id is not None and card.state == "done":
            if name is not None and name.strip():
                self._store.rename_device(card.device_id, name.strip())
            if not isinstance(room, Unset):
                self._store.set_room(card.device_id, room)
        elif card.device_id is not None and not isinstance(room, Unset):
            self._store.set_room(card.device_id, room)
        return card

    def remove(self, card_id: int) -> None:
        """Any card that is not being commissioned right now - a `found`
        card for a device just put into pairing mode included."""
        card = self._card(card_id)
        if card.state == "running":
            raise CodeRejected("api.commissioning.fail_card_running", 409)
        self._dismiss(card)
        self._drop(card_id)

    def clear(self) -> None:
        """Every card that is not being commissioned right now."""
        for card_id in [cid for cid, card in self._cards.items() if card.state != "running"]:
            self._dismiss(self._cards[card_id])
            self._drop(card_id)

    def _dismiss(self, card: Card) -> None:
        """Keeps the next scan from bringing a removed card straight back
        while its device is still advertising. Only for a device not yet
        commissioned: a commissioned one stops advertising anyway."""
        advert = self._adverts.get(card.id)
        if advert is not None and card.device_id is None:
            self._dismissed[_identity(advert)] = advert

    def _drop(self, card_id: int) -> None:
        card = self._cards.pop(card_id)
        self._codes.pop(card_id, None)
        self._adverts.pop(card_id, None)
        self._forced.discard(card_id)
        if card_id in self._queue:
            self._queue.remove(card_id)
        if card_id in self._naming:
            was_first = self._naming[0] == card_id
            self._naming.remove(card_id)
            self._spawn(self._after_naming_left(card, was_first))

    def _spawn(self, coroutine: Coroutine[Any, Any, None]) -> None:
        task = asyncio.ensure_future(coroutine)
        self._side_tasks.add(task)
        task.add_done_callback(self._side_tasks.discard)

    # --- the worker ---------------------------------------------------

    async def start(self) -> None:
        """Queues every ready card, in card order, and starts the worker."""
        for card in sorted(self._cards.values(), key=lambda c: c.id):
            if card.state == "ready":
                card.state = "queued"
                self._queue.append(card.id)
        self._ensure_worker()

    async def force(self, card_id: int) -> Card:
        """ "Try anyway": queues a card that was skipped or failed, without
        checking that its device advertises."""
        card = self._card(card_id)
        if card.state == "running":
            raise CodeRejected("api.commissioning.fail_card_running", 409)
        if card.state in ("not_nearby", "failed") and card_id in self._codes:
            card.state = "queued"
            card.note = None
            self._forced.add(card_id)
            self._queue.append(card_id)
            self._ensure_worker()
        return card

    def _ensure_worker(self) -> None:
        if self._queue and not self._worker_active():
            self._worker = asyncio.ensure_future(self._work())

    async def _work(self) -> None:
        while self._queue:
            client = self._client_for()
            if client is None or not client.connected:
                await self._sleep(_RECONNECT_POLL)
                continue
            card_id = self._queue[0]
            card = self._cards.get(card_id)
            if card is None or card.state != "queued" or card_id not in self._codes:
                self._queue.pop(0)
                continue
            if (
                card.advert_address is not None
                and card_id not in self._forced
                and card.advert_address not in self._latest
            ):
                self._queue.pop(0)
                card.state = "not_nearby"
                card.note = i18n.t("web.commissioning.note_not_nearby", hint=card.pairing_hint)
                continue
            async with self._radio:
                # Removed or cleared while a scan held the radio.
                if not self._queue or self._queue[0] != card_id or card_id not in self._cards:
                    continue
                # matter-server may have gone while a scan held the radio:
                # the card stays queued and the loop waits for it (8.3).
                client = self._client_for()
                if client is None or not client.connected:
                    continue
                await self._refresh_before(card)
                # A scan that ran meanwhile may no longer see the device.
                if (
                    card.advert_address is not None
                    and card_id not in self._forced
                    and card.advert_address not in self._latest
                ):
                    self._queue.pop(0)
                    card.state = "not_nearby"
                    card.note = i18n.t("web.commissioning.note_not_nearby", hint=card.pairing_hint)
                    continue
                self._queue.pop(0)
                self._forced.discard(card_id)
                await self._run(card, client)

    async def _run(self, card: Card, client: BridgeMatterClient) -> None:
        code = self._codes[card.id]
        room = card.room
        card.state = "running"
        card.phase = None
        stalled = asyncio.Event()
        monitor = asyncio.ensure_future(self._monitor(card, stalled))
        try:
            try:
                result = await self._commission_watched(card, code, room, client, stalled)
            except CommissionFailed as exc:
                if exc.reason != "connection_lost" or not self._uses_bluetooth(card):
                    raise
                # Once more after a fresh scan, see `REFRESH_SCAN_AFTER_SECONDS`:
                # on the test Pi such an attempt failed on an address BlueZ
                # no longer had, and matter-server still waited its full
                # 180 s for it (15 October 2026).
                logger.info("Card %s lost its Bluetooth connection; scanning again", card.id)
                await self._refresh_before(card, always=True)
                stalled.clear()
                result = await self._commission_watched(card, code, room, client, stalled)
            if result is None:
                # Shown as failed while matter-server still waited (see
                # `NO_PROGRESS_SECONDS`), and it failed in the end.
                return
        except CommissionFailed as exc:
            card.state = "failed"
            card.note = exc.detail
            return
        except Exception as exc:  # noqa: BLE001 - the worker goes on
            # The type only, no message and no traceback: an unrecognised
            # exception's text is not known to be free of the code.
            logger.error(
                "Commissioning card %s failed unexpectedly: %s", card.id, type(exc).__name__
            )
            card.state = "failed"
            # The note reaches the API: the type only there, too.
            card.note = i18n.t("api.errors.commissioning_failed", exc=type(exc).__name__)
            return
        finally:
            monitor.cancel()
            await asyncio.gather(monitor, return_exceptions=True)
            card.phase = None
        try:
            await self._finish(card, result.device_id, result.snapshot, room)
        except Exception as exc:  # noqa: BLE001 - commissioned anyway
            # The device is commissioned and registered; a failed rename or
            # lookup afterwards must neither stop the worker nor mark it failed.
            # Logged by type only, like a failed commissioning above.
            logger.error(
                "Follow-up work for commissioned card %s failed: %s", card.id, type(exc).__name__
            )
            card.device_id = result.device_id
            if card.state == "running":
                card.state = "naming"
                self._naming.append(card.id)
                if self._naming[0] == card.id:
                    await self._quietly(self._identify.start(result.device_id, renew=True))

    async def _commission_watched(
        self,
        card: Card,
        code: str,
        room: str | None,
        client: BridgeMatterClient,
        stalled: asyncio.Event,
    ) -> CommissionResult | None:
        """`_commission`, with the card shown as failed as soon as the
        monitor sets `stalled` (see `NO_PROGRESS_SECONDS`).

        matter-server's call is not cancelled: it goes on until it answers,
        and the worker - holding the radio - waits for it, so the next card
        never starts while matter-server still commissions. When it answers
        after the card was shown as failed, a failure is `None` (no second
        try: the radio, not the address, was the problem), and a success
        still finishes the card - the device is commissioned."""
        job = asyncio.ensure_future(self._commission(card, code, room, client))
        waiter = asyncio.ensure_future(stalled.wait())
        try:
            await asyncio.wait({job, waiter}, return_when=asyncio.FIRST_COMPLETED)
        finally:
            waiter.cancel()
            await asyncio.gather(waiter, return_exceptions=True)
        if job.done():
            return job.result()
        logger.info("Card %s: the Bluetooth connection never held; shown as failed", card.id)
        card.state = "failed"
        card.note = i18n.t("web.commissioning.note_bluetooth_aborted")
        try:
            result = await job
        except Exception as exc:  # noqa: BLE001 - already shown as failed
            logger.info("Card %s: matter-server gave up too: %s", card.id, type(exc).__name__)
            return None
        card.state = "running"
        card.note = None
        return result

    async def _commission(
        self, card: Card, code: str, room: str | None, client: BridgeMatterClient
    ) -> CommissionResult:
        return await commission(
            code=code,
            room=room,
            discriminator=discriminator_for(card.payload) if card.payload else None,
            client=client,
            store=self._store,
            runtime=self._runtime,
            tracker=self._tracker,
            fetch_dataset=self._fetch_dataset,
            manual_dataset=self._thread_dataset,
        )

    async def _monitor(self, card: Card, stalled: asyncio.Event) -> None:
        """Phase and early warning while a card runs (design 8.3), and
        `stalled` once the device was seen but its Bluetooth connection
        never held (see `NO_PROGRESS_SECONDS`)."""
        payload = card.payload
        discriminator = discriminator_for(payload) if payload is not None else None
        watch = discriminator is not None and not (
            payload is not None and payload.on_network and not payload.ble
        )
        last_seen = self._clock()
        warned = False
        found_at: float | None = None
        connected_since: float | None = None
        held = False
        while True:
            phase = self._tracker.phase
            card.phase = phase
            if phase in (None, "searching"):
                # A new attempt (the retry) starts over.
                found_at = connected_since = None
                held = False
            if watch and discriminator is not None:
                try:
                    snapshot = await self._reader.snapshot()
                except Exception as exc:  # noqa: BLE001 - only a hint
                    logger.info("Reading BlueZ during commissioning failed: %s", exc)
                    snapshot = None
                matching = (
                    [a for a in snapshot.adverts if discriminator.matches(a.discriminator)]
                    if snapshot is not None
                    else []
                )
                if matching:
                    last_seen = self._clock()
                now = self._clock()
                if phase in ("found", "connected"):
                    if found_at is None:
                        found_at = now
                    if snapshot is not None and any(a.connected for a in matching):
                        if connected_since is None:
                            connected_since = now
                        if now - connected_since >= HELD_CONNECTION_SECONDS:
                            held = True
                    elif snapshot is not None:
                        connected_since = None
                    if snapshot is not None and not held and now - found_at >= NO_PROGRESS_SECONDS:
                        stalled.set()
                if phase == "searching" and self._clock() - last_seen >= EARLY_WARNING_SECONDS:
                    card.note = i18n.t("web.commissioning.note_no_signal_yet")
                    warned = True
                elif warned and phase != "searching":
                    card.note = None
                    warned = False
            await self._sleep(_MONITOR_INTERVAL)

    async def _finish(
        self, card: Card, device_id: int, snapshot: NodeSnapshot, room: str | None
    ) -> None:
        card.device_id = device_id
        if card.room != room:
            # Changed while the card ran.
            self._store.set_room(device_id, card.room)
        if (
            card.advert_address is None
            and card.payload is not None
            and card.payload.vendor_id is None
        ):
            await self._adopt(card, snapshot)
        if card.name.strip():
            self._store.rename_device(device_id, card.name.strip())
            self._done(card)
            await self._quietly(self._identify.start_if_idle(device_id, CHECK_BLINK_SECONDS))
            return
        card.state = "naming"
        self._naming.append(card.id)
        if self._naming[0] == card.id:
            # The front of the naming line always blinks (design 4.4): it
            # takes over from a blink started on a tile or card.
            await self._quietly(self._identify.start(device_id, renew=True))

    async def _adopt(self, card: Card, snapshot: NodeSnapshot) -> None:
        """A numeric-code card learns which device it was: the product from
        the device's Basic Information, and the first `found` card among its
        candidates with the same vendor and product goes away."""
        vendor = snapshot.attributes.get(_VENDOR_ID_PATH)
        product = snapshot.attributes.get(_PRODUCT_ID_PATH)
        card.note = None
        if not isinstance(vendor, int) or not isinstance(product, int):
            return
        label = await self._dcl.product_label(vendor, product)
        card.product, card.detail, card.pairing_hint = (
            label.product,
            label.detail,
            label.pairing_hint,
        )
        for other in list(self._cards.values()):
            advert = self._adverts.get(other.id)
            if (
                other.state == "found"
                and advert is not None
                and (not card.candidates or advert.address in card.candidates)
                and advert.vendor_id == vendor
                and advert.product_id == product
            ):
                card.rssi = advert.rssi
                self._drop(other.id)
                break
        card.candidates = []

    def _done(self, card: Card) -> None:
        card.state = "done"
        self._codes.pop(card.id, None)

    # --- naming -------------------------------------------------------

    def _check_device(self, card: Card) -> None:
        """The card's device must still exist: one deleted on the device
        page meanwhile ends the card's naming turn and answers 404 - a
        rename of it would silently write nothing."""
        if card.device_id is None:
            return
        try:
            self._store.device(card.device_id)
        except UnknownDeviceError as exc:
            if card.state == "naming":
                self._leave_naming(card)
            raise CodeRejected("api.commissioning.fail_device_gone", 404) from exc

    async def confirm_name(self, card_id: int) -> Card:
        card = self._card(card_id)
        if card.state != "naming" or card.device_id is None:
            return card
        name = card.name.strip()
        if not name:
            raise CodeRejected("api.commissioning.fail_name_missing", 422)
        _refuse_a_code_as_name(name)
        self._check_device(card)
        self._store.rename_device(card.device_id, name)
        self._leave_naming(card)
        return card

    async def skip_name(self, card_id: int) -> Card:
        card = self._card(card_id)
        if card.state != "naming":
            return card
        self._leave_naming(card)
        return card

    def _leave_naming(self, card: Card) -> None:
        """Ends a card's naming turn. The identify calls that follow - stop
        this device, start the next one - run in the background: a device
        that does not answer must not hold up the click."""
        was_first = bool(self._naming) and self._naming[0] == card.id
        if card.id in self._naming:
            self._naming.remove(card.id)
        self._done(card)
        self._spawn(self._after_naming_left(card, was_first))

    async def _after_naming_left(self, card: Card, was_first: bool) -> None:
        # One after the other: two names confirmed in quick succession must
        # not let the first one's "start the next" land after the second
        # one's "stop it".
        async with self._naming_calls:
            await self._hand_on_blink(card, was_first)

    async def _hand_on_blink(self, card: Card, was_first: bool) -> None:
        if card.device_id is not None and self._identify.blinking == card.device_id:
            await self._quietly(self._identify.stop())
        if was_first and self._naming:
            following = self._cards[self._naming[0]]
            if following.device_id is not None:
                await self._quietly(self._identify.start(following.device_id, renew=True))

    # --- identify -----------------------------------------------------

    async def identify_card(self, card_id: int, on: bool) -> None:
        """Identify from a card: 30 s without renewal (renewed for the front
        of the naming line), or stop. Errors reach the caller - this is a
        user's click, not the worker."""
        card = self._card(card_id)
        if card.device_id is None:
            raise CodeRejected("api.commissioning.fail_no_identify", 409)
        self._check_device(card)
        if on:
            # The front of the naming line blinks until it is named (4.4),
            # also when it is started again from its card.
            front = card.state == "naming" and bool(self._naming) and self._naming[0] == card.id
            await self._identify.start(card.device_id, renew=front)
        elif self._identify.blinking == card.device_id:
            await self._identify.stop()

    async def _quietly(self, call: Awaitable[Any]) -> None:
        """An identify call from the worker or the naming line: a device
        that cannot blink, or does not answer, never stops the queue."""
        try:
            await call
        except Exception as exc:  # noqa: BLE001
            logger.info("Identify failed: %s", exc)

    def _can_identify(self, card: Card) -> bool:
        if card.device_id is None:
            return False
        client = self._client_for()
        if client is None:
            return False
        try:
            return bool(client.supports_identify(self._store.device(card.device_id).address))
        except Exception:  # noqa: BLE001 - removed meanwhile, or the source is away
            return False

    # --- the view -----------------------------------------------------

    def view(self) -> dict[str, Any]:
        """The JSON of `GET /api/commissioning`. Never contains a code."""
        if self._scanning:
            scan_state = "scanning"
        elif self._radio.locked():
            scan_state = "blocked"
        else:
            scan_state = "idle"
        # `lit`, not `blinking`: a device whose renewal went unanswered has
        # stopped, and the dialog must not keep saying it blinks.
        blinking = self._identify.lit
        blinking_card = next(
            (
                card.id
                for card in self._cards.values()
                if blinking is not None and card.device_id == blinking
            ),
            None,
        )
        return {
            "scan": {
                "state": scan_state,
                # How long a scan runs, so the dialog can count down the
                # one under way from `last_scan_age` (its start) without a
                # second copy of the number.
                "seconds": SCAN_SECONDS,
                "last_scan_age": (
                    None if self._last_scan_at is None else self._clock() - self._last_scan_at
                ),
            },
            "bluetooth_warning": self.bluetooth_warning,
            "thread_dataset_set": self._thread_dataset is not None,
            "matter_connected": self._matter_connected(),
            "naming": list(self._naming),
            "blinking_card": blinking_card,
            # In card order: the dialog sorts them (`sortedCards()` in
            # app.js, design 4.2) by state, naming line, queue position
            # and id - one order, kept in one place.
            "cards": [self._card_view(card) for card in self._cards.values()],
        }

    def card_view(self, card_id: int) -> dict[str, Any]:
        """One card as `view()` shows it - the body of the card routes."""
        return self._card_view(self._card(card_id))

    def _card_view(self, card: Card) -> dict[str, Any]:
        payload = card.payload
        return {
            "id": card.id,
            "state": card.state,
            "product": card.product,
            "detail": card.detail,
            "pairing_hint": card.pairing_hint,
            "rssi": card.rssi,
            "has_code": card.id in self._codes,
            "name": card.name,
            "room": card.room,
            "phase": card.phase,
            "note": card.note,
            "device_id": card.device_id,
            "queue_position": (
                self._queue.index(card.id) + 1
                if card.state == "queued" and card.id in self._queue
                else None
            ),
            "on_network": bool(payload is not None and payload.on_network and not payload.ble),
            "can_identify": self._can_identify(card),
        }

    # --- lifetime -----------------------------------------------------

    async def aclose(self) -> None:
        tasks = [task for task in (self._worker, *self._side_tasks) if task is not None]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self._worker = None
        self._side_tasks.clear()
        await self._quietly(self._identify.aclose())
