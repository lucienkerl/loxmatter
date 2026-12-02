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
"""The phases of a commissioning attempt (design 2026-09-22, section 5) and
the failure reasons (section 7.2). BlueZ and the kernel log are fakes; the
matter-server texts are the ones logged on pi3-andi on 21 September 2026."""

from __future__ import annotations

import logging
from datetime import UTC, datetime, timedelta

import pytest

from loxmatter.matter.commissioning_progress import (
    CommissioningTracker,
    Discriminator,
    classify_failure,
)
from loxmatter.radios.bluetooth_health import KernelFinding
from loxmatter.radios.bluez import (
    MATTER_SERVICE_UUID,
    AdapterState,
    BluezSnapshot,
    MatterAdvert,
    snapshot_from_objects,
)


def _advert(
    discriminator: int, *, connected: bool = False, address: str = "E0:55:02:06:D3:79"
) -> MatterAdvert:
    return MatterAdvert(
        address=address,
        name=None,
        rssi=-60,
        discriminator=discriminator,
        vendor_id=4476,
        product_id=36871,
        connected=connected,
        adapter="/org/bluez/hci0",
    )


class FakeBluez:
    def __init__(self) -> None:
        self.snapshots: list[BluezSnapshot | None] = []
        self.last: BluezSnapshot | None = None

    async def snapshot(self) -> BluezSnapshot | None:
        if self.snapshots:
            self.last = self.snapshots.pop(0)
        return self.last


class FakeKernel:
    def __init__(self) -> None:
        self.now = 1_000_000_000
        self.log: list[KernelFinding] | None = []

    def findings(self) -> list[KernelFinding] | None:
        """Deliberately NOT called by `CommissioningTracker.sample()` (final
        review item 4: the tracker's sampling path must use the async,
        off-loop accessor, never this blocking one) - `status()`/
        `_bluetooth()` do not call it either any more, they read the cache
        `sample()` filled via `findings_async()`. Kept only so a test could
        still exercise it directly if it ever needed to."""
        return self.log

    async def findings_async(self) -> list[KernelFinding] | None:
        return self.log

    def now_usec(self) -> int | None:
        return self.now


class Clock:
    def __init__(self) -> None:
        self.now = datetime(2026, 9, 22, 7, 0, tzinfo=UTC)

    def __call__(self) -> datetime:
        return self.now


SCANNING = AdapterState(name="hci0", powered=True, discovering=True)


def _tracker() -> tuple[CommissioningTracker, FakeBluez, FakeKernel, Clock]:
    bluez, kernel, clock = FakeBluez(), FakeKernel(), Clock()
    return CommissioningTracker(bluez=bluez, kernel=kernel, clock=clock), bluez, kernel, clock


def test_a_short_discriminator_matches_the_top_four_bits() -> None:
    assert Discriminator(4, "short").matches(1059)
    assert not Discriminator(9, "short").matches(1059)
    assert Discriminator(1059, "long").matches(1059)
    assert not Discriminator(1058, "long").matches(1059)


@pytest.mark.parametrize(
    ("text", "reached", "reason"),
    [
        (
            "Commissioning failed: Commission failed: discovery of node with discriminator 9 failed: No commissionable device was discovered",
            "searching",
            "not_found",
        ),
        (
            "Commissioning failed: Commission failed: discovery of node with discriminator 1 failed: No device could be commissioned (1 of 1 started attempt(s) failed, 1 discovered)",
            "searching",
            "connection_lost",
        ),
        ("Commissioning failed: something else", "connected", "connection_lost"),
        (
            "Commissioning failed: Commission failed: Operative reconnection with device failed",
            "connected",
            "network_unreachable",
        ),
        ("Commissioning failed: something else", "searching", "other"),
    ],
)
def test_failures_are_classified(text: str, reached: str, reason: str) -> None:
    assert classify_failure(text, reached) == reason  # type: ignore[arg-type]


# The text below is the older `python-matter-server`'s own wording, as
# measured on the test Pi (`pi@10.0.1.56`) on 23 September 2026 (design
# 2026-09-22, section 10 addendum): unlike matterjs-server's texts above, it
# carries none of the markers `classify_failure` knows, for any failure.
_OLD_SERVER_TEXT = "Commission with code failed for node 27."


def test_an_unmarked_text_with_a_known_discriminator_and_no_match_is_not_found() -> None:
    assert (
        classify_failure(_OLD_SERVER_TEXT, "searching", discriminator=True, saw_match=False)
        == "not_found"
    )


def test_an_unmarked_text_is_unchanged_once_a_matching_advert_was_seen() -> None:
    """A matching advertisement was seen at some point during the attempt -
    the device was found, so whatever failed it later must not be reported
    as `not_found`. `classify_failure`'s existing rules, unaffected by the
    new fallback, still give `other` for this unmarked text."""
    assert (
        classify_failure(_OLD_SERVER_TEXT, "searching", discriminator=True, saw_match=True)
        == "other"
    )


def test_an_unmarked_text_without_a_discriminator_is_other() -> None:
    """An IP attempt never expects a BLE advertisement at all, so the
    absence of one is not evidence of anything - the fallback must not
    fire."""
    assert (
        classify_failure(_OLD_SERVER_TEXT, "searching", discriminator=False, saw_match=False)
        == "other"
    )


async def test_the_phases_follow_bluez_and_node_added() -> None:
    tracker, bluez, _, _ = _tracker()
    tracker.start(Discriminator(1, "short"))
    assert tracker.phase == "searching"

    bluez.snapshots = [BluezSnapshot([_advert(0x100 | 5)], SCANNING)]  # short discriminator 1
    await tracker.sample()
    assert tracker.phase == "found"

    bluez.snapshots = [BluezSnapshot([_advert(0x105, connected=True)], SCANNING)]
    await tracker.sample()
    assert tracker.phase == "connected"

    tracker.node_added(3)
    assert tracker.phase == "joined"

    await tracker.finish(None)
    assert tracker.phase == "done"


async def test_each_phase_is_logged_with_the_seconds_since_the_start(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """How long a commissioning took, and where, could only be read from
    matter-server's log until the tracker logged its own phases."""
    tracker, bluez, _, clock = _tracker()
    with caplog.at_level(logging.INFO, logger="loxmatter.matter.commissioning_progress"):
        token = tracker.start(Discriminator(1, "short"))
        clock.now += timedelta(seconds=4)
        bluez.snapshots = [BluezSnapshot([_advert(0x105)], SCANNING)]
        await tracker.sample()
        clock.now += timedelta(seconds=99.5)
        await tracker.finish("connection_lost", token=token)

    assert [record.getMessage() for record in caplog.records] == [
        f"Commissioning attempt {token}: started",
        f"Commissioning attempt {token}: found after 4.0 s",
        f"Commissioning attempt {token}: failed after 103.5 s (connection_lost)",
    ]


async def test_a_connection_after_the_scan_stopped_still_reaches_connected() -> None:
    """Once the scanner stops discovery to connect, BlueZ drops the device's
    RSSI (see `tests/radios/test_bluez.py`). Read through the real snapshot
    parser, the connected device must still move the attempt on."""
    tracker, bluez, _, _ = _tracker()
    tracker.start(Discriminator(1059, "long"))
    device = {
        "Address": "FB:73:82:07:E3:AD",
        "ServiceData": {MATTER_SERVICE_UUID: bytes.fromhex("0023047c11019000")},
    }
    path = "/org/bluez/hci0/dev_FB_73_82_07_E3_AD"

    heard = {path: {"org.bluez.Device1": {**device, "RSSI": -60, "Connected": False}}}
    bluez.snapshots = [snapshot_from_objects(heard)]
    await tracker.sample()
    assert tracker.phase == "found"

    connected = {path: {"org.bluez.Device1": {**device, "Connected": True}}}
    bluez.snapshots = [snapshot_from_objects(connected)]
    await tracker.sample()
    assert tracker.phase == "connected"
    # Connected, it no longer advertises: not a "nearby" device with an
    # empty signal strength.
    assert tracker.status()["attempt"]["nearby"] == []  # type: ignore[index]


async def test_phases_never_move_backwards() -> None:
    tracker, bluez, _, _ = _tracker()
    tracker.start(Discriminator(1, "short"))
    tracker.node_added(3)
    bluez.snapshots = [BluezSnapshot([_advert(0x105)], SCANNING)]
    await tracker.sample()
    assert tracker.phase == "joined"


async def test_an_ip_attempt_goes_from_searching_to_joined() -> None:
    """An IP-commissioned device (no discriminator) skips BLE phases and goes
    straight from searching to joined when node_added fires. Verify that
    sample() discovers it: the nearby list contains the advertised device with
    matches=False because the attempt has no discriminator to match against."""
    tracker, bluez, _, _ = _tracker()
    tracker.start(None)
    bluez.snapshots = [BluezSnapshot([_advert(1059)], SCANNING)]
    await tracker.sample()
    assert tracker.phase == "searching"
    nearby = tracker.status()["attempt"]["nearby"]  # type: ignore[index]
    assert len(nearby) == 1
    assert nearby[0]["matches"] is False
    tracker.node_added(4)
    assert tracker.phase == "joined"


async def test_a_long_discriminator_drives_found_and_connected() -> None:
    tracker, bluez, _, _ = _tracker()
    tracker.start(Discriminator(1059, "long"))

    bluez.snapshots = [BluezSnapshot([_advert(1059)], SCANNING)]
    await tracker.sample()
    assert tracker.phase == "found"

    bluez.snapshots = [BluezSnapshot([_advert(1059, connected=True)], SCANNING)]
    await tracker.sample()
    assert tracker.phase == "connected"


async def test_the_status_carries_nearby_devices_and_marks_the_match() -> None:
    tracker, bluez, _, _ = _tracker()
    tracker.start(Discriminator(9, "short"))
    bluez.snapshots = [BluezSnapshot([_advert(1059, address="FB:73:82:07:E3:AD")], SCANNING)]
    await tracker.sample()
    nearby = tracker.status()["attempt"]["nearby"]  # type: ignore[index]
    assert nearby == [
        {
            "address": "FB:73:82:07:E3:AD",
            "name": None,
            "rssi": -60,
            "discriminator": 1059,
            "vendor_id": 4476,
            "product_id": 36871,
            "connected": False,
            "matches": False,
        }
    ]


async def test_bluetooth_findings_are_counted_during_the_attempt_and_the_hour() -> None:
    tracker, bluez, kernel, _ = _tracker()
    kernel.log = [KernelFinding("power", kernel.now - 30 * 60 * 1_000_000)]  # before the attempt
    tracker.start(Discriminator(1, "short"))
    kernel.log = kernel.log + [KernelFinding("transport", kernel.now + 5)]
    bluez.snapshots = [BluezSnapshot([], SCANNING)]
    await tracker.sample()
    bluetooth = tracker.status()["attempt"]["bluetooth"]  # type: ignore[index]
    assert bluetooth["available"] is True
    assert bluetooth["during_attempt"] == {"transport": 1, "stuck": 0, "power": 0}
    assert bluetooth["last_hour"] == {"transport": 1, "stuck": 0, "power": 1}
    assert bluetooth["stuck_now"] is False


async def test_an_adapter_that_stops_scanning_while_searching_is_stuck() -> None:
    """Measured 21 September 22:26: `Discovering: false` while matter-server
    waited for an advertisement, after the adapter HAD been seen scanning
    (final review item 3: without that, `stuck_now` would also fire for an
    attempt whose BLE scan simply never started - see the two tests below).
    Only after `stuck_after` seconds once it stops, because an attempt's
    first sample can come before matter-server has started to scan."""
    tracker, bluez, _, clock = _tracker()
    tracker.start(Discriminator(4, "short"))
    bluez.snapshots = [BluezSnapshot([], SCANNING)]
    await tracker.sample()
    assert tracker.status()["attempt"]["bluetooth"]["stuck_now"] is False  # type: ignore[index]

    bluez.snapshots = [BluezSnapshot([], AdapterState("hci0", True, False))]
    await tracker.sample()
    assert tracker.status()["attempt"]["bluetooth"]["stuck_now"] is False  # type: ignore[index]
    clock.now += timedelta(seconds=11)
    await tracker.sample()
    assert tracker.status()["attempt"]["bluetooth"]["stuck_now"] is True  # type: ignore[index]


async def test_an_attempt_without_a_discriminator_never_reports_stuck() -> None:
    """Final review item 3: an IP-commissioned attempt never starts a BLE
    scan at all - `Discovering: false` for the whole run is the expected,
    healthy state, not a fault. Without this, the dialog would show "the
    Bluetooth adapter stopped scanning" for a perfectly healthy attempt over
    the IP network (the bug this item fixes)."""
    tracker, bluez, _, clock = _tracker()
    tracker.start(None)
    bluez.snapshots = [BluezSnapshot([], AdapterState("hci0", True, False))]
    await tracker.sample()
    clock.now += timedelta(seconds=11)
    await tracker.sample()
    assert tracker.status()["attempt"]["bluetooth"]["stuck_now"] is False  # type: ignore[index]


async def test_an_adapter_that_never_discovered_is_not_reported_stuck() -> None:
    """Final review item 3: a BLE attempt (has a discriminator) whose
    adapter was never once seen discovering - matter-server has not told
    BlueZ to start scanning yet - is not "stuck", it simply has not started.
    Only a scan that STOPS after having run is a fault (the test above)."""
    tracker, bluez, _, clock = _tracker()
    tracker.start(Discriminator(4, "short"))
    bluez.snapshots = [BluezSnapshot([], AdapterState("hci0", True, False))]
    await tracker.sample()
    clock.now += timedelta(seconds=11)
    await tracker.sample()
    assert tracker.status()["attempt"]["bluetooth"]["stuck_now"] is False  # type: ignore[index]


class _RaisingKernel:
    """Proves `CommissioningTracker.sample()` never calls the blocking
    `findings()` (final review item 4) - only the async, off-loop
    `findings_async()`."""

    def findings(self) -> list[KernelFinding] | None:
        raise AssertionError("sample() must call findings_async(), not findings()")

    async def findings_async(self) -> list[KernelFinding] | None:
        return [KernelFinding("power", 1)]

    def now_usec(self) -> int | None:
        return 2_000_000


async def test_sample_never_calls_the_blocking_kernel_read() -> None:
    bluez, clock = FakeBluez(), Clock()
    tracker = CommissioningTracker(bluez=bluez, kernel=_RaisingKernel(), clock=clock)
    tracker.start(Discriminator(4, "short"))
    bluez.snapshots = [BluezSnapshot([], SCANNING)]
    await tracker.sample()  # must not raise
    bluetooth = tracker.status()["attempt"]["bluetooth"]  # type: ignore[index]
    assert bluetooth["last_hour"] == {"transport": 0, "stuck": 0, "power": 1}


async def test_without_sources_bluetooth_is_not_available() -> None:
    tracker = CommissioningTracker()
    tracker.start(Discriminator(4, "short"))
    await tracker.sample()
    assert tracker.status()["attempt"]["bluetooth"]["available"] is False  # type: ignore[index]


async def test_node_added_bound_to_a_stale_token_does_not_advance_a_newer_attempt() -> None:
    """Final review item 1: `node_added()` used to be the one mutator left
    unscoped by the token, even though `finish()`/`sample()` both learned
    the token guard in item 2. With two POSTs in flight, the route's
    `add_node_added_listener` callback is bound to the token it owns - a
    node joining during attempt A must not advance attempt B just because
    B happens to be the current attempt when A's listener fires."""
    tracker, _, _, _ = _tracker()
    token_a = tracker.start(Discriminator(9, "short"))
    token_b = tracker.start(Discriminator(4, "short"))
    assert token_a != token_b

    tracker.node_added(3, token=token_a)
    assert tracker.phase == "searching"

    tracker.node_added(3, token=token_b)
    assert tracker.phase == "joined"


async def test_a_stale_finish_does_not_touch_a_newer_attempt() -> None:
    """Two POSTs in flight (final review, item 2): B's start() replaces the
    attempt A was tracking; A's finish() must not reach into B's still-live
    attempt and force it to `failed` with A's reason. `start()` returns a
    token that `finish()`/`sample()` must match - a stale one is a no-op."""
    tracker, bluez, _, _ = _tracker()
    token_a = tracker.start(Discriminator(9, "short"))
    token_b = tracker.start(Discriminator(4, "short"))
    assert token_a != token_b

    await tracker.finish("not_found", token=token_a)
    attempt = tracker.status()["attempt"]
    assert attempt["phase"] == "searching"  # type: ignore[index]
    assert attempt["reason"] is None  # type: ignore[index]
    assert attempt["discriminator"] == {"value": 4, "kind": "short"}  # type: ignore[index]

    bluez.snapshots = [BluezSnapshot([], SCANNING)]
    await tracker.sample(token=token_a)  # stale - must not touch B either
    assert tracker.status()["attempt"]["phase"] == "searching"  # type: ignore[index]

    await tracker.finish(None, token=token_b)
    attempt = tracker.status()["attempt"]
    assert attempt["phase"] == "done"  # type: ignore[index]


async def test_phase_for_reads_the_tokens_own_attempt_not_a_newer_one() -> None:
    """`phase_for()` closes the same gap as item 2's token check on
    `finish()`/`sample()`, but for the route's OWN read of `progress.phase`
    while classifying a failure (`classify_failure`'s `reached` argument):
    `commission_with_code` can await for up to 180 s, long enough for a
    second POST to replace the attempt via `start()` before the first one's
    exception handler runs - a bare `.phase` there would misclassify the
    OLDER attempt's failure using the NEWER attempt's phase."""
    tracker, bluez, _, _ = _tracker()
    token_a = tracker.start(Discriminator(9, "short"))
    bluez.snapshots = [BluezSnapshot([_advert(0x900)], SCANNING)]  # matches short 9
    await tracker.sample()
    assert tracker.phase_for(token_a) == "found"

    token_b = tracker.start(Discriminator(4, "short"))
    assert tracker.phase_for(token_a) is None  # stale - A's own read must not see B
    assert tracker.phase_for(token_b) == "searching"
    assert tracker.phase == "searching"  # the un-scoped reader still sees the CURRENT attempt


async def test_saw_match_reads_the_tokens_own_attempt_not_a_newer_one() -> None:
    """Same token-scoping as `phase_for` (final review item 2), for the
    evidence `classify_failure`'s fallback rule reads instead."""
    tracker, bluez, _, _ = _tracker()
    token_a = tracker.start(Discriminator(9, "short"))
    assert tracker.saw_match(token_a) is False

    bluez.snapshots = [BluezSnapshot([_advert(0x900)], SCANNING)]  # matches short 9
    await tracker.sample()
    assert tracker.saw_match(token_a) is True

    token_b = tracker.start(Discriminator(4, "short"))
    assert tracker.saw_match(token_a) is False  # stale - A's own read must not see B
    assert tracker.saw_match(token_b) is False  # B has no match of its own yet


async def test_a_failure_keeps_the_last_attempt_with_its_reason() -> None:
    tracker, _, _, _ = _tracker()
    assert tracker.status()["attempt"] is None
    tracker.start(Discriminator(9, "short"))
    await tracker.finish("not_found")
    attempt = tracker.status()["attempt"]
    assert attempt["phase"] == "failed"  # type: ignore[index]
    assert attempt["reason"] == "not_found"  # type: ignore[index]
    assert attempt["discriminator"] == {"value": 9, "kind": "short"}  # type: ignore[index]
    assert tracker.status()["bridge_started_at"] == "2026-09-22T07:00:00Z"


@pytest.mark.parametrize("reason", ["no_thread_network", "matter_server_unreachable"])
async def test_finish_ends_the_attempt_as_failed_with_its_reason(reason: str) -> None:
    tracker, _, _, _ = _tracker()
    tracker.start(Discriminator(9, "short"))
    await tracker.finish(reason)  # type: ignore[arg-type]
    attempt = tracker.status()["attempt"]
    assert attempt["phase"] == "failed"  # type: ignore[index]
    assert attempt["reason"] == reason  # type: ignore[index]


async def test_a_second_finish_after_the_attempt_is_already_terminal_keeps_the_first_reason() -> (
    None
):
    """A second `finish("other")` reaching a `done` attempt - reachable
    when the route's follow-up work (`register_signals`, `follow`, ...)
    raises after `finish(None)` already ran - must not overwrite the
    reason the attempt already ended with."""
    tracker, _, _, _ = _tracker()
    tracker.start(Discriminator(9, "short"))
    await tracker.finish(None)
    attempt = tracker.status()["attempt"]
    assert attempt["phase"] == "done"  # type: ignore[index]
    assert attempt["reason"] is None  # type: ignore[index]

    await tracker.finish("other")
    attempt = tracker.status()["attempt"]
    assert attempt["phase"] == "done"  # type: ignore[index]
    assert attempt["reason"] is None  # type: ignore[index]


async def test_sample_leaves_a_finished_attempt_alone() -> None:
    """A status route that samples must not overwrite the finished attempt's
    `nearby` list - it is what the "not found" message shows."""
    tracker, bluez, _, _ = _tracker()
    tracker.start(Discriminator(9, "short"))
    await tracker.finish("not_found")
    before = tracker.status()["attempt"]

    bluez.snapshots = [BluezSnapshot([_advert(1059, address="FB:73:82:07:E3:AD")], SCANNING)]
    await tracker.sample()

    after = tracker.status()["attempt"]
    assert after["nearby"] == before["nearby"]  # type: ignore[index]
    assert after["phase"] == "failed"  # type: ignore[index]
    assert after["reason"] == "not_found"  # type: ignore[index]
