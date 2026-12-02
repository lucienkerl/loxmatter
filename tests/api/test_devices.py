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

import asyncio

import httpx2 as httpx
import pytest
from conftest import authenticate, load_snapshot

from loxmatter import i18n
from loxmatter.export.commands import extract_commands
from loxmatter.loxone.server import build_app
from loxmatter.matter.client import CommissioningError, MatterUnavailableError
from loxmatter.matter.commissioning_progress import CommissioningTracker
from loxmatter.matter.otbr import ThreadDatasetUnavailableError
from loxmatter.model.store import Store
from loxmatter.sources import DeviceUnreachableError, IdentifyUnsupportedError
from loxmatter.zigbee.translate import DeviceFacts, EndpointFacts, build_snapshot

_ZLL_PROFILE = 0xC05E


@pytest.fixture
async def api(tmp_path, no_invoke, fake_runtime, fake_client, fake_otbr):
    store = Store(tmp_path / "t.sqlite")
    snapshot = load_snapshot("ikea_grillplats_plug.json")
    device_id = store.register_device(snapshot)
    store.register_signals(device_id, snapshot)
    store.register_commands(device_id, extract_commands(snapshot))
    fake_client.store = store

    app = build_app(
        store,
        no_invoke,
        fake_runtime(store),
        client=fake_client,
        thread_dataset_source=fake_otbr,
    )
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
        await authenticate(store, c)
        yield c, store, device_id, fake_client
    store.close()


@pytest.fixture
async def unauthenticated_api(tmp_path, no_invoke, fake_runtime, fake_client, fake_otbr):
    """Like `api` above, but the client never logs in - the same pattern as
    `unauthenticated_api` in `test_version_api.py`/`test_language.py`, for
    the guard test of the new status route."""
    store = Store(tmp_path / "t.sqlite")
    snapshot = load_snapshot("ikea_grillplats_plug.json")
    device_id = store.register_device(snapshot)
    store.register_signals(device_id, snapshot)
    store.register_commands(device_id, extract_commands(snapshot))
    fake_client.store = store

    app = build_app(
        store,
        no_invoke,
        fake_runtime(store),
        client=fake_client,
        thread_dataset_source=fake_otbr,
    )
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
        yield c
    store.close()


@pytest.fixture
async def button_api(tmp_path, no_invoke, fake_runtime, fake_client, fake_otbr):
    """Like `api` above, but with `ikea_bilresa_button.json` instead of the
    plug: the remote is the case that makes `profiles.endpoints`
    necessary in the first place - the same device type (GenericSwitch) on
    two endpoints (Ep 1 and Ep 2)."""
    store = Store(tmp_path / "t.sqlite")
    snapshot = load_snapshot("ikea_bilresa_button.json")
    device_id = store.register_device(snapshot)
    store.register_signals(device_id, snapshot)
    store.register_commands(device_id, extract_commands(snapshot))
    fake_client.store = store

    app = build_app(
        store,
        no_invoke,
        fake_runtime(store),
        client=fake_client,
        thread_dataset_source=fake_otbr,
    )
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
        await authenticate(store, c)
        yield c, store, device_id
    store.close()


@pytest.fixture
async def zigbee_api(tmp_path, no_invoke, fake_runtime, fake_client, fake_otbr):
    """A Zigbee device, built the same way as
    `tests/zigbee/test_zigbee_translate.py`'s `_lamp()` helper: there is
    no Zigbee stick on the test Pi (design 2026-09-12, section 10.3), so
    every Zigbee-side test in this repo builds `DeviceFacts` by hand
    rather than loading a recorded snapshot."""
    store = Store(tmp_path / "t.sqlite")
    facts = DeviceFacts(
        ieee="00:12:4b:00:1c:a1:b2:c3",
        manufacturer="IKEA of Sweden",
        model="TRADFRI bulb",
        is_mains_powered=True,
        available=True,
        quirk_applied=False,
        endpoints=(
            EndpointFacts(
                endpoint=1,
                profile_id=_ZLL_PROFILE,
                device_type=0x0210,
                in_cluster_ids=frozenset({0x0006, 0x0008}),
                attributes={(0x0006, 0x0000): True, (0x0008, 0x0000): 254},
            ),
        ),
    )
    snapshot = build_snapshot(facts)
    device_id = store.register_device(snapshot)
    store.register_signals(device_id, snapshot)
    store.register_commands(device_id, extract_commands(snapshot))
    app = build_app(
        store, no_invoke, fake_runtime(store), client=fake_client, thread_dataset_source=fake_otbr
    )
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
        await authenticate(store, c)
        yield c, store, device_id
    store.close()


async def test_expert_reads_vendor_model_and_firmware_from_basic_information(api):
    """`tests/fixtures/nodes/ikea_grillplats_plug.json` carries
    0/40/1="IKEA of Sweden", 0/40/3="GRILLPLATS Plug", 0/40/10="1.4.6",
    and no 0/40/15 at all - a real device, both the normal case and the
    "device never reported this" case in one fixture."""
    client, _, device_id, _ = api

    response = await client.get(f"/api/devices/{device_id}/expert")

    assert response.status_code == 200
    data = response.json()
    assert data["technology"] == "matter"
    assert data["address"] == "3"
    assert data["vendor"] == "IKEA of Sweden"
    assert data["model"] == "GRILLPLATS Plug"
    assert data["firmware"] == "1.4.6"
    assert data["serial"] is None


async def test_expert_shows_the_matter_version(api):
    """The GRILLPLATS fixture carries 0/40/21 = 0x01040000 (design 2026-09-30, 9.3)."""
    client, _, device_id, _ = api
    response = await client.get(f"/api/devices/{device_id}/expert")
    assert response.json()["matter_version"] == "1.4"


async def test_expert_endpoints_list_matter_clusters_by_endpoint(api):
    """Endpoint 0 of the plug fixture carries clusters
    {29, 31, 40, 42, 48, 49, 51, 53, 60, 62, 63} (11 total), endpoint 1
    {3, 4, 6, 29} (4 total), endpoint 2 {29, 144, 145} (3 total) - counts
    read off `store.signals()`, not the raw device JSON: endpoint 2 also
    carries cluster 156 (Power Topology) in the fixture, but every one of
    its attributes is global/metadata, so `extract_signals` never turns
    it into a stored signal, and `_endpoints_summary` never sees it. Only
    the cluster ids this plan independently verified against the
    installed chip SDK are asserted by name; the rest are covered by the
    count."""
    client, _, device_id, _ = api

    response = await client.get(f"/api/devices/{device_id}/expert")

    by_endpoint = {e["endpoint"]: e["clusters"] for e in response.json()["endpoints"]}
    assert "Basic Information" in by_endpoint[0]
    assert "Descriptor" in by_endpoint[0]
    assert len(by_endpoint[0]) == 11
    assert "On Off" in by_endpoint[1]
    assert len(by_endpoint[1]) == 4
    assert "Electrical Power Measurement" in by_endpoint[2]
    assert "Electrical Energy Measurement" in by_endpoint[2]
    assert len(by_endpoint[2]) == 3


async def test_expert_labels_a_zigbee_devices_address_as_its_ieee_address(zigbee_api):
    """Zigbee's `address` is already `facts.ieee` (`zigbee/translate.py`)
    and its manufacturer/model are written to the same cluster-40 paths
    Matter uses (`_VENDOR_NAME_PATH`/`_PRODUCT_NAME_PATH`,
    `zigbee/translate.py:431-436`) - no separate code path needed for
    either. Firmware and serial are always null for Zigbee: nothing in
    `zigbee/translate.py` ever writes a SoftwareVersionString (0/40/10)
    or SerialNumber (0/40/15) signal."""
    client, _, device_id = zigbee_api

    response = await client.get(f"/api/devices/{device_id}/expert")

    assert response.status_code == 200
    data = response.json()
    assert data["technology"] == "zigbee"
    assert data["address"] == "00:12:4b:00:1c:a1:b2:c3"
    assert data["vendor"] == "IKEA of Sweden"
    assert data["model"] == "TRADFRI bulb"
    assert data["firmware"] is None
    assert data["serial"] is None
    assert data["matter_version"] is None


async def test_expert_yields_404_for_an_unknown_device(api):
    client, _, _, _ = api
    assert (await client.get("/api/devices/999/expert")).status_code == 404


async def test_a_signal_carries_its_endpoint_cluster_and_endpoint_label(button_api):
    """The UI groups by endpoint and recognizes the battery state
    by its cluster. Parsing both out of `path` ("1/59/2") in JavaScript
    would mean maintaining the split a second time -
    so the API delivers the numbers ready-made."""
    client, _store, device_id = button_api

    response = await client.get(f"/api/devices/{device_id}/signals")

    signals = response.json()
    battery = next(s for s in signals if s["key"].endswith("_0_battery"))
    assert battery["endpoint"] == 0
    assert battery["cluster_id"] == 47
    assert battery["endpoint_label"] == "Device"

    press = next(s for s in signals if s["key"].endswith("_1_press"))
    assert press["endpoint"] == 1
    assert press["endpoint_label"] == "Button 1"


async def test_signals_fall_back_to_a_plain_endpoint_label_when_types_are_null(button_api):
    """`device.device_types` is `NULL` as long as `Store.backfill_device_types`
    has not run - per its docstring the documented normal case for a
    device that was offline at bridge start. `endpoints.endpoint_labels(None)`
    returns an empty dict for that (see `tests/profiles/test_endpoints.py`);
    this test here proves the SHIPPED spot that actually has to handle this
    empty mapping - `_signal_out` in `api/devices.py`.
    Without its `.get(..., i18n.t(...))` fallback, the route here would raise a
    KeyError instead of a name that always exists."""
    client, store, device_id = button_api
    store._db.execute("UPDATE device SET device_types = NULL WHERE id = ?", (device_id,))
    store._db.commit()

    response = await client.get(f"/api/devices/{device_id}/signals")

    assert response.status_code == 200
    signals = response.json()
    assert signals
    for signal in signals:
        assert signal["endpoint_label"] == f"Endpoint {signal['endpoint']}"


async def test_device_list_carries_name_and_signal_count(api):
    client, _, device_id, _ = api
    response = await client.get("/api/devices")
    assert response.status_code == 200
    devices = response.json()
    assert len(devices) == 1
    assert devices[0]["id"] == device_id
    assert "GRILLPLATS" in devices[0]["label"]
    assert devices[0]["signal_count"] == 159


async def test_device_list_reports_how_many_inputs_the_next_export_would_produce(api):
    """Follow-up fix 7 (closing review): the device tile used to show only
    `signal_count` (159) and `exportable_count` (110) - both correct, but
    neither answers how many inputs the next export would actually
    produce. `next_export_count` is the same number as
    `ExportDeviceOut.inputs` in the export preview: 4 functional signals
    (`onoff` is feedback since 2026-09-24) plus the online signal, see
    `test_export_api.py::test_preview_reports_what_would_be_written`."""
    client, _, device_id, _ = api
    response = await client.get("/api/devices")
    devices = response.json()
    device = next(d for d in devices if d["id"] == device_id)
    assert device["next_export_count"] == 5


async def test_signal_tree_marks_what_cannot_be_exported(api):
    """Spec 6.6: values that can't be mapped are shown but not exportable."""
    client, _, device_id, _ = api
    signals = (await client.get(f"/api/devices/{device_id}/signals")).json()
    assert len(signals) == 159
    assert sum(1 for s in signals if s["exportable"]) == 110
    unexportable = next(s for s in signals if not s["exportable"])
    assert unexportable["reason"]


async def test_the_unexportable_reason_follows_the_selected_language(api):
    """The reasons in `_UNEXPORTABLE_REASON_KEYS` must run through i18n.t()
    like every other user-facing string, not sit hardcoded in German."""
    client, store, device_id, _ = api

    async def fetch_reasons() -> set[str]:
        signals = (await client.get(f"/api/devices/{device_id}/signals")).json()
        return {s["reason"] for s in signals if s.get("reason")}

    english = await fetch_reasons()
    store.locale.set_language("de")
    german = await fetch_reasons()

    assert english, "fixture must contain at least one unexportable signal"
    assert english != german
    assert any("virtual UDP input" in reason for reason in english)
    assert any("virtueller UDP-Eingang" in reason for reason in german)


async def test_the_signal_payload_says_whether_a_signal_is_functional(api):
    """The UI must be able to separate the two blocks without rebuilding the
    rule a second time in JavaScript (Task 8)."""
    client, _, device_id, _ = api
    rows = (await client.get(f"/api/devices/{device_id}/signals")).json()
    onoff = next(r for r in rows if r["key"].endswith("_onoff"))
    counter = next(r for r in rows if "_c53_" in r["key"])
    assert onoff["functional"] is True
    assert counter["functional"] is False


async def test_signal_carries_its_immutable_key_and_editable_title(api):
    client, _, device_id, _ = api
    signals = (await client.get(f"/api/devices/{device_id}/signals")).json()
    signal = signals[0]
    assert signal["key"].startswith(f"d{device_id}_")
    assert "title" in signal


async def test_renaming_a_signal_leaves_its_key_alone(api):
    """Spec 6.2: the key is the wiring in Loxone."""
    client, store, device_id, _ = api
    before = {s.ref: s.key for s in store.signals(device_id)}
    key = next(iter(before.values()))
    response = await client.patch(f"/api/signals/{key}", json={"title": "Kaffeemaschine"})
    assert response.status_code == 200
    assert {s.ref: s.key for s in store.signals(device_id)} == before
    assert any(s.title == "Kaffeemaschine" for s in store.signals(device_id))


async def test_the_key_cannot_be_changed_through_the_api(api):
    client, store, device_id, _ = api
    key = store.signals(device_id)[0].key
    response = await client.patch(f"/api/signals/{key}", json={"key": "d99_9_boese"})
    assert response.status_code in (200, 422)
    assert any(s.key == key for s in store.signals(device_id))


async def test_unknown_signal_yields_404(api):
    client, _, _, _ = api
    response = await client.patch("/api/signals/d1_1_gibtsnicht", json={"title": "x"})
    assert response.status_code == 404
    assert response.json()["detail"] == "unknown signal key 'd1_1_gibtsnicht'"


async def test_unknown_signal_yields_404_in_german(api):
    """German companion test to test_unknown_signal_yields_404."""
    client, store, _, _ = api
    store.locale.set_language("de")
    response = await client.patch("/api/signals/d1_1_gibtsnicht", json={"title": "x"})
    assert response.status_code == 404
    assert response.json()["detail"] == "unbekannter Signal-Schluessel 'd1_1_gibtsnicht'"


async def test_unknown_device_yields_404(api):
    client, _, _, _ = api
    assert (await client.get("/api/devices/999/signals")).status_code == 404


async def test_exporting_a_signal_can_be_turned_off(api):
    """`SignalPatch.exported` is the counterpart to `title` - independent
    fields, settable independently (Spec 5, data model)."""
    client, store, device_id, _ = api
    key = next(s.key for s in store.signals(device_id) if s.exported)
    response = await client.patch(f"/api/signals/{key}", json={"exported": False})
    assert response.status_code == 200
    assert response.json()["exported"] is False
    assert next(s for s in store.signals(device_id) if s.key == key).exported is False


async def test_the_signal_payload_says_whether_resend_is_flagged(api):
    """Periodic resend as opt-in (design 2026-09-04) - default value off."""
    client, _, device_id, _ = api
    signals = (await client.get(f"/api/devices/{device_id}/signals")).json()
    assert signals
    assert all(s["resend"] is False for s in signals)


async def test_resend_can_be_turned_on_through_the_api(api):
    client, store, device_id, _ = api
    key = store.signals(device_id)[0].key
    response = await client.patch(f"/api/signals/{key}", json={"resend": True})
    assert response.status_code == 200
    assert response.json()["resend"] is True
    assert next(s for s in store.signals(device_id) if s.key == key).resend is True


async def test_resend_and_exported_are_independent_fields(api):
    client, store, device_id, _ = api
    key = store.signals(device_id)[0].key
    await client.patch(f"/api/signals/{key}", json={"exported": False})

    response = await client.patch(f"/api/signals/{key}", json={"resend": True})

    body = response.json()
    assert body["resend"] is True
    assert body["exported"] is False


async def test_signal_route_404s_once_its_device_has_been_removed(api):
    """Review-fix Important #4, 2026-09-02: `rename_signal` used to resolve
    exclusively via `signal_by_key`, without checking, as every
    device-bound route does, whether the associated device is still
    active. After removal, `GET /api/devices/{id}` correctly reported 404,
    but `PATCH /api/signals/{key}` kept mutating the orphaned row without
    complaint. Calls `store.forget_device` here directly instead of via
    `DELETE /api/devices/{id}` - this test holds independent of the Matter
    client."""
    client, store, device_id, _ = api
    key = store.signals(device_id)[0].key
    store.forget_device(device_id)

    response = await client.patch(f"/api/signals/{key}", json={"title": "x"})
    assert response.status_code == 404
    assert response.json()["detail"] == (
        f"signal {key!r} belongs to device {device_id}, which was removed"
    )


async def test_signal_route_404s_once_its_device_has_been_removed_in_german(api):
    """German companion test to
    test_signal_route_404s_once_its_device_has_been_removed."""
    client, store, device_id, _ = api
    key = store.signals(device_id)[0].key
    store.forget_device(device_id)
    store.locale.set_language("de")

    response = await client.patch(f"/api/signals/{key}", json={"title": "x"})
    assert response.status_code == 404
    assert response.json()["detail"] == (
        f"Signal {key!r} gehoert zu Geraet {device_id}, das entfernt wurde"
    )


async def test_signal_route_404s_after_the_device_is_removed_through_the_api(api):
    """Like above, but via the real `DELETE` path instead of a direct
    `store.forget_device` call - proves the fix also holds for the path a
    user actually triggers in the UI."""
    client, store, device_id, _ = api
    key = store.signals(device_id)[0].key

    remove_response = await client.delete(f"/api/devices/{device_id}")
    assert remove_response.status_code == 204

    response = await client.patch(f"/api/signals/{key}", json={"exported": False})
    assert response.status_code == 404


async def test_single_device_matches_the_list_entry(api):
    client, _, device_id, _ = api
    detail = (await client.get(f"/api/devices/{device_id}")).json()
    (listed,) = (await client.get("/api/devices")).json()
    assert detail == listed


async def test_unknown_device_detail_yields_404(api):
    client, _, _, _ = api
    assert (await client.get("/api/devices/999")).status_code == 404


async def test_renaming_a_device_changes_its_label(api):
    client, store, device_id, _ = api
    response = await client.patch(f"/api/devices/{device_id}", json={"label": "Terrasse"})
    assert response.status_code == 200
    assert response.json()["label"] == "Terrasse"
    assert store.device(device_id).label == "Terrasse"


async def test_renaming_an_unknown_device_yields_404(api):
    client, _, _, _ = api
    assert (await client.patch("/api/devices/999", json={"label": "x"})).status_code == 404


async def test_commissioning_a_device_registers_it(api):
    client, store, _, fake_client = api
    response = await client.post("/api/devices/commission", json={"code": "MT:ABC123"})
    assert response.status_code == 201
    assert fake_client.commissioned == ["MT:ABC123"]
    new_device = response.json()
    assert store.device(new_device["id"]).id == new_device["id"]
    assert len(store.devices()) == 2


async def test_a_pairing_code_with_dashes_reaches_the_stack_without_them(api):
    """The case this is about: that is how the code is printed on the device,
    and that is how everyone types it in. Up to here, nobody strips the
    dashes - not even `MatterClient.commission_with_code`, which puts the
    string unchanged into the WebSocket command."""
    client, _, _, fake_client = api
    response = await client.post("/api/devices/commission", json={"code": "1234-567-8901"})
    assert response.status_code == 201
    assert fake_client.commissioned == ["12345678901"]


async def test_a_qr_code_reaches_the_stack_untouched(api):
    """The MT: text is Base38-encoded - a dash inside it carries
    meaning. Normalization must therefore leave it alone."""
    client, _, _, fake_client = api
    response = await client.post(
        "/api/devices/commission", json={"code": " MT:Y.K90SO527JA0648G00 "}
    )
    assert response.status_code == 201
    assert fake_client.commissioned == ["MT:Y.K90SO527JA0648G00"]


async def test_spaces_inside_a_pairing_code_are_removed_as_well(api):
    """Someone copying from a manual often brings along spaces instead
    of dashes."""
    client, _, _, fake_client = api
    response = await client.post("/api/devices/commission", json={"code": "3497 011 2332"})
    assert response.status_code == 201
    assert fake_client.commissioned == ["34970112332"]


async def test_a_code_made_only_of_separators_normalizes_to_an_empty_string(api):
    """Edge case of normalization, not of validation (design section
    8): a code made only of separators has no digit that could be
    left over. The backend therefore passes "" to the stack - an empty code
    stays an empty code and fails where it fails today."""
    client, _, _, fake_client = api
    response = await client.post("/api/devices/commission", json={"code": "---"})
    assert response.status_code == 201
    assert fake_client.commissioned == [""]


async def test_an_overlong_code_is_passed_on_rather_than_rejected(api):
    """The validator normalizes, it does NOT validate (design section 8):
    the Matter stack decides on the shapes of setup codes, not
    this bridge. An overlong code therefore passes through and fails
    where it belongs."""
    client, _, _, fake_client = api
    response = await client.post(
        "/api/devices/commission", json={"code": "1234-567-8901-2345-678-9012"}
    )
    assert response.status_code == 201
    assert fake_client.commissioned == ["1234567890123456789012"]


async def test_a_rejected_pairing_code_yields_422(api):
    client, _, _, fake_client = api
    fake_client.fail_commission_with = CommissioningError("Commissioning failed: rejected")
    response = await client.post("/api/devices/commission", json={"code": "MT:ABC123"})
    assert response.status_code == 422


async def test_matter_server_unreachable_during_commissioning_yields_502(api):
    client, _, _, fake_client = api
    fake_client.fail_commission_with = MatterUnavailableError("matter-server unreachable")
    response = await client.post("/api/devices/commission", json={"code": "MT:ABC123"})
    assert response.status_code == 502


async def test_an_unexpected_failure_still_ends_the_attempt_as_failed(api):
    """Review fix: an exception that is neither `CommissioningError` nor
    `MatterUnavailableError` used to leave the tracker's attempt stuck at
    `searching` forever - nothing ever called `progress.finish` for it. The
    route re-raises the exception unchanged rather than turning it into an
    `HTTPException` - `httpx2.ASGITransport`'s default (`raise_app_exceptions
    =True`) then re-raises it here exactly as it always has; this test
    proves only that the tracker is no longer left dangling, not that this
    response behaviour changes."""
    client, _, _, fake_client = api
    fake_client.fail_commission_with = RuntimeError("boom")

    with pytest.raises(RuntimeError, match="boom"):
        await client.post("/api/devices/commission", json={"code": "MT:ABC123"})

    attempt = (await client.get("/api/devices/commission/status")).json()["attempt"]
    assert attempt["phase"] == "failed"


async def test_a_failing_sampler_does_not_break_a_successful_commissioning(
    tmp_path, no_invoke, fake_runtime, fake_client, fake_otbr, monkeypatch
):
    """Review fix: the sampling task used to let an exception from
    `progress.sample()` (a BlueZ read over D-Bus, so genuinely flaky) end
    its own loop, and the route's old `finally` -
    `with contextlib.suppress(asyncio.CancelledError): await sampler` - let
    that exception through unchanged, because it isn't a `CancelledError`.
    A device that commissioned successfully would then answer with a
    server error instead of 201. `progress.sample()`'s caller now catches
    and logs instead of letting the loop die.

    `commission_with_code` here yields control back to the event loop a
    few times before returning, so the sampler task - created just before
    it - actually gets to run (and fail) before the route reaches its
    `finally` and cancels it: a freshly created task that is cancelled
    before its very first scheduled step never enters its body at all, and
    without the yields this test would pass even on the old, broken code."""
    store = Store(tmp_path / "t.sqlite")
    tracker = CommissioningTracker()

    async def _broken_sample() -> None:
        raise RuntimeError("BlueZ is gone")

    monkeypatch.setattr(tracker, "sample", _broken_sample)

    original_commission = fake_client.commission_with_code

    async def commission_after_yielding(code: str):
        for _ in range(5):
            await asyncio.sleep(0)
        return await original_commission(code)

    monkeypatch.setattr(fake_client, "commission_with_code", commission_after_yielding)

    app = build_app(
        store,
        no_invoke,
        fake_runtime(store),
        client=fake_client,
        thread_dataset_source=fake_otbr,
        commissioning_tracker=tracker,
    )
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        await authenticate(store, client)
        response = await client.post("/api/devices/commission", json={"code": "MT:ABC123"})

    assert response.status_code == 201
    new_device_id = response.json()["id"]
    assert store.device(new_device_id).id == new_device_id
    store.close()


# ---------------------------------------------------------------------------
# The route drives CommissioningTracker; GET /api/devices/commission/status
# (design 2026-09-22, sections 5.2 and 7.2).
# ---------------------------------------------------------------------------


async def test_the_status_route_before_any_attempt(api):
    client, *_ = api
    body = (await client.get("/api/devices/commission/status")).json()
    assert body["attempt"] is None
    assert body["bridge_started_at"].endswith("Z")


async def test_a_not_found_failure_names_the_discriminator_and_is_kept(api):
    client, _, _, fake_client = api
    fake_client.fail_commission_with = CommissioningError(
        "Commissioning failed: Commission failed: discovery of node with discriminator 9 "
        "failed: No commissionable device was discovered"
    )
    response = await client.post(
        "/api/devices/commission",
        json={"code": "34970112332", "discriminator": {"value": 9, "kind": "short"}},
    )
    assert response.status_code == 422
    assert response.json()["detail"] == i18n.t(
        "web.devices.commission_reason_not_found", discriminator=9
    )
    attempt = (await client.get("/api/devices/commission/status")).json()["attempt"]
    assert (attempt["phase"], attempt["reason"]) == ("failed", "not_found")


async def test_an_older_servers_unmarked_text_is_named_not_found(api):
    """The older `python-matter-server` still on the test Pi as measured on
    23 September 2026 (design 2026-09-22, section 10 addendum) fails a code
    no device answers with only this text - no marker `classify_failure`
    knows. Without BlueZ wired, `api`'s tracker never sees a matching
    advertisement, so the route's own evidence (`saw_match`) must carry the
    classification instead of the text."""
    client, _, _, fake_client = api
    fake_client.fail_commission_with = CommissioningError(
        "Commission with code failed for node 27."
    )
    response = await client.post(
        "/api/devices/commission",
        json={"code": "34970112332", "discriminator": {"value": 9, "kind": "short"}},
    )
    assert response.status_code == 422
    assert response.json()["detail"] == i18n.t(
        "web.devices.commission_reason_not_found", discriminator=9
    )
    attempt = (await client.get("/api/devices/commission/status")).json()["attempt"]
    assert (attempt["phase"], attempt["reason"]) == ("failed", "not_found")


async def test_a_connection_loss_is_named(api):
    client, _, _, fake_client = api
    fake_client.fail_commission_with = CommissioningError(
        "Commissioning failed: Commission failed: No device could be commissioned "
        "(1 of 1 started attempt(s) failed, 1 discovered)"
    )
    response = await client.post("/api/devices/commission", json={"code": "34970112332"})
    assert response.status_code == 422
    assert response.json()["detail"] == i18n.t("web.devices.commission_reason_connection_lost")
    attempt = (await client.get("/api/devices/commission/status")).json()["attempt"]
    assert attempt["reason"] == "connection_lost"


async def test_a_device_not_reached_after_joining_its_network_is_named(api):
    client, _, _, fake_client = api
    fake_client.fail_commission_with = CommissioningError(
        "Commissioning failed: Commission failed: Operative reconnection with device failed"
    )
    response = await client.post("/api/devices/commission", json={"code": "34970112332"})
    assert response.status_code == 422
    assert response.json()["detail"] == i18n.t("web.devices.commission_reason_network_unreachable")
    attempt = (await client.get("/api/devices/commission/status")).json()["attempt"]
    assert attempt["reason"] == "network_unreachable"


async def test_another_failure_keeps_matter_servers_text(api):
    client, _, _, fake_client = api
    fake_client.fail_commission_with = CommissioningError("Commissioning failed: boom")
    response = await client.post("/api/devices/commission", json={"code": "34970112332"})
    assert response.json()["detail"] == "Commissioning failed: boom"
    attempt = (await client.get("/api/devices/commission/status")).json()["attempt"]
    assert attempt["reason"] == "other"


async def test_a_success_ends_the_attempt_as_done_and_node_added_marks_joined(
    tmp_path, no_invoke, fake_runtime, fake_client, fake_otbr, monkeypatch
):
    """`commission_with_code` on the real client only returns after
    matter-server has already announced `NODE_ADDED` for the new node (the
    race recorded in `api/devices.py`'s module docstring) - `FakeMatterClient`
    itself never fires that listener, so this test wraps it to do exactly
    that before returning the snapshot, the way a successful commissioning
    does.

    Review fix: the previous version of this test only asserted the FINAL
    `phase == "done"` via the status route - but `finish(None)` forces
    `done` regardless of what happened before it (`_advance(..., force=True)`
    in `commissioning_progress.py`), so deleting the `emit_node_added(...)`
    call below left this test green. A dedicated `CommissioningTracker`,
    passed explicitly via `build_app(..., commissioning_tracker=tracker)` -
    a seam that was untested anywhere before this - lets the test read
    `tracker.phase` from INSIDE the request, before the route ever calls
    `finish`, and prove the listener actually drove the advance to
    `joined`."""
    store = Store(tmp_path / "t.sqlite")
    snapshot = load_snapshot("ikea_grillplats_plug.json")
    device_id = store.register_device(snapshot)
    store.register_signals(device_id, snapshot)
    store.register_commands(device_id, extract_commands(snapshot))
    fake_client.store = store
    tracker = CommissioningTracker()
    app = build_app(
        store,
        no_invoke,
        fake_runtime(store),
        client=fake_client,
        thread_dataset_source=fake_otbr,
        commissioning_tracker=tracker,
    )
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        await authenticate(store, client)

        original_commission = fake_client.commission_with_code

        async def commission_then_announce(code: str):
            snapshot = await original_commission(code)
            fake_client.emit_node_added(100)
            assert tracker.phase == "joined"
            return snapshot

        monkeypatch.setattr(fake_client, "commission_with_code", commission_then_announce)

        response = await client.post("/api/devices/commission", json={"code": "34970112332"})
        assert response.status_code == 201
        attempt = (await client.get("/api/devices/commission/status")).json()["attempt"]
        assert attempt["phase"] == "done"
    store.close()


async def test_a_short_discriminator_above_15_is_refused(api):
    """422 alone doesn't tell a request-validation failure (never reaches
    the Matter stack) apart from a commissioning failure the stack itself
    rejected - both this route and `commission_with_code` answer 422.
    `detail[0]["loc"]` is FastAPI's own shape for a request validation
    error and only appears for that case (a commissioning failure's
    `detail` is a plain string, see `commissioning.run._reason_detail`);
    `fake_client.commissioned` staying empty proves the fake client's `commission_with_code` was never
    called at all."""
    client, _, _, fake_client = api
    response = await client.post(
        "/api/devices/commission",
        json={"code": "34970112332", "discriminator": {"value": 16, "kind": "short"}},
    )
    assert response.status_code == 422
    detail = response.json()["detail"]
    assert any("discriminator" in entry["loc"] for entry in detail)
    assert fake_client.commissioned == []


async def test_the_status_route_is_guarded(unauthenticated_api):
    assert (await unauthenticated_api.get("/api/devices/commission/status")).status_code == 401


async def test_removing_a_device_forgets_it_and_frees_the_fabric(api):
    client, store, device_id, fake_client = api
    address = store.device(device_id).address
    response = await client.delete(f"/api/devices/{device_id}")
    assert response.status_code == 204
    assert fake_client.removed == [address]
    assert store.devices() == []


async def test_removing_an_unknown_device_yields_404(api):
    client, _, _, _ = api
    assert (await client.delete("/api/devices/999")).status_code == 404


async def test_a_failed_fabric_removal_leaves_the_device_listed(api):
    """Proves the order justified in `api/devices.py`: if `remove`
    fails, the device stays visible and removable in `Store` instead of
    silently disappearing while it still hangs around in the fabric."""
    client, store, device_id, fake_client = api
    fake_client.fail_remove_with = MatterUnavailableError("matter-server gone")
    response = await client.delete(f"/api/devices/{device_id}")
    assert response.status_code == 502
    assert [d.id for d in store.devices()] == [device_id]


async def test_commissioning_without_a_matter_client_yields_503(tmp_path, no_invoke, fake_runtime):
    store = Store(tmp_path / "t.sqlite")
    app = build_app(store, no_invoke, fake_runtime(store))  # client defaults to None
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
        await authenticate(store, c)
        response = await c.post("/api/devices/commission", json={"code": "MT:ABC123"})
    assert response.status_code == 503
    assert response.json()["detail"] == (
        "No matter-server client configured — the bridge is running without a Matter connection"
    )
    store.close()


async def test_commissioning_without_a_matter_client_yields_503_in_german(
    tmp_path, no_invoke, fake_runtime
):
    """German companion test to
    test_commissioning_without_a_matter_client_yields_503."""
    store = Store(tmp_path / "t.sqlite")
    app = build_app(store, no_invoke, fake_runtime(store))  # client defaults to None
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
        await authenticate(store, c)
        store.locale.set_language("de")
        response = await c.post("/api/devices/commission", json={"code": "MT:ABC123"})
    assert response.status_code == 503
    assert response.json()["detail"] == (
        "Matter-Client nicht verfuegbar - die Bruecke laeuft ohne Verbindung zu matter-server"
    )
    store.close()


async def test_removal_without_a_matter_client_yields_503(tmp_path, no_invoke, fake_runtime):
    store = Store(tmp_path / "t.sqlite")
    snapshot = load_snapshot("ikea_grillplats_plug.json")
    device_id = store.register_device(snapshot)
    store.register_signals(device_id, snapshot)

    app = build_app(store, no_invoke, fake_runtime(store))  # only 3 args, as in Phase 4
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
        await authenticate(store, c)
        response = await c.delete(f"/api/devices/{device_id}")
    assert response.status_code == 503
    assert response.json()["detail"] == (
        "No matter-server client configured — the bridge is running without a Matter connection"
    )
    store.close()


async def test_removal_without_a_matter_client_yields_503_in_german(
    tmp_path, no_invoke, fake_runtime
):
    """German companion test to
    test_removal_without_a_matter_client_yields_503."""
    store = Store(tmp_path / "t.sqlite")
    snapshot = load_snapshot("ikea_grillplats_plug.json")
    device_id = store.register_device(snapshot)
    store.register_signals(device_id, snapshot)

    app = build_app(store, no_invoke, fake_runtime(store))  # only 3 args, as in Phase 4
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
        await authenticate(store, c)
        store.locale.set_language("de")
        response = await c.delete(f"/api/devices/{device_id}")
    assert response.status_code == 503
    assert response.json()["detail"] == (
        "Matter-Client nicht verfuegbar - die Bruecke laeuft ohne Verbindung zu matter-server"
    )
    store.close()


# ---------------------------------------------------------------------------
# Reachability of a freshly commissioned device
#
# The recorded real-world incident from 2026-09-04: a device that had just
# been commissioned showed as "offline" in the UI and stayed that way, even
# though matter-server had cleanly interviewed it and built a subscription
# for it ("Subscription succeeded with report interval [1, 60]").
#
# The cause lies in the ordering: matter-server reports `NODE_ADDED` while
# `commission_with_code` is still running (see there
# `device_controller._setup_node`, `signal_event(EventType.NODE_ADDED, ...)`
# still before the call returns). At that point the store doesn't know the
# node yet - `store.register_device` only runs afterward - and
# `BridgeMatterClient._dispatch_loop` consequently discards the report
# ("update for unknown node ... discarded"). After that, a device sitting
# quietly on the network produces no further `NODE_ADDED`/`NODE_UPDATED`
# report, and `_device_out` reads `d<id>_online` as missing, i.e. as
# `False`. Only a restart of the bridge set the value - via
# `Runtime.seed_from_snapshot`.
#
# Commissioning must therefore seed the value itself, from exactly the
# snapshot it already has in hand anyway.
# ---------------------------------------------------------------------------


async def test_a_freshly_commissioned_device_is_online_right_away(api):
    client, _, _, _ = api
    response = await client.post("/api/devices/commission", json={"code": "MT:ABC123"})
    assert response.status_code == 201
    assert response.json()["online"] is True


async def test_the_online_state_of_a_new_device_outlives_its_own_response(api):
    """Not only in the response to commissioning itself: the value must be
    in the runtime, or the tile falls back to "offline" the next time the
    page loads - exactly the picture that was reported."""
    client, _, _, _ = api
    new_device = (await client.post("/api/devices/commission", json={"code": "MT:X"})).json()

    listed = {device["id"]: device for device in (await client.get("/api/devices")).json()}

    assert listed[new_device["id"]]["online"] is True


async def test_a_new_device_that_matter_server_cannot_reach_stays_offline(api):
    """The value is seeded, not assumed: if matter-server reports the node
    as unreachable, the tile says so too."""
    client, _, _, fake_client = api
    fake_client.available = False

    response = await client.post("/api/devices/commission", json={"code": "MT:ABC123"})

    assert response.json()["online"] is False


# ---------------------------------------------------------------------------
# Thread credentials during commissioning
#
# matter-server keeps them only in memory and forgets them on every restart
# (see `loxmatter/matter/otbr.py`). The UI's input field alone didn't catch
# this: it's optional and gets cleared after every commissioning, so it was
# empty the next time - and a Thread device failed with "Commission with
# code failed for node N", while the actual reason ("Required network
# information not provided") only showed up in matter-server's log.
# ---------------------------------------------------------------------------


async def test_a_missing_thread_dataset_is_fetched_from_the_border_router(api, fake_otbr):
    client, _, _, fake_client = api
    fake_client.thread_dataset_set = False

    response = await client.post("/api/devices/commission", json={"code": "MT:ABC123"})

    assert response.status_code == 201
    assert fake_client.datasets == [fake_otbr.dataset]
    # Order, not just occurrence: set after commissioning, the dataset
    # would be too late for this exact device. "follow" is added last
    # (Task 4): catching up on subscriptions requires the device_id that
    # has already been assigned.
    assert fake_client.order == ["dataset", "commission", "follow"]


async def test_a_dataset_from_the_request_wins_over_the_border_router(api, fake_otbr):
    """The manual path stays: whoever enters a dataset - say for a Thread
    network that doesn't come from this border router - gets theirs, not
    the host's."""
    client, _, _, fake_client = api
    fake_client.thread_dataset_set = False

    response = await client.post(
        "/api/devices/commission", json={"code": "MT:ABC123", "thread_dataset": "0e08AAAA"}
    )

    assert response.status_code == 201
    assert fake_client.datasets == ["0e08AAAA"]
    assert fake_otbr.calls == 0


async def test_a_hand_entered_dataset_that_is_no_dataset_yields_422(api):
    """The dataset fetched from the border router goes through the same
    check (`otbr.validated_dataset`); the one entered by hand used to run
    through unchecked. Pasting it in as a JSON structure or with line
    breaks triggered a `bytes.fromhex` failure at matter-server - that
    comes back as a `FailedCommand`, not as a `MatterUnavailableError`, and
    landed as a 500 "Internal Server Error" in the UI."""
    client, _, _, fake_client = api

    response = await client.post(
        "/api/devices/commission",
        json={"code": "MT:ABC123", "thread_dataset": '{"NetworkKey": "cafebabe"}'},
    )

    assert response.status_code == 422
    # And that BEFORE commissioning: a consumed pairing code would be an
    # expensive price for a typo in the input field.
    assert fake_client.datasets == []
    assert fake_client.commissioned == []


async def test_the_rejected_dataset_never_appears_in_the_message(api):
    """The dataset contains the Thread network's network key - it belongs
    in neither a log nor an error message (see `matter/otbr.py`)."""
    client, _, _, _ = api

    response = await client.post(
        "/api/devices/commission",
        json={"code": "MT:ABC123", "thread_dataset": '{"NetworkKey": "cafebabe"}'},
    )

    detail = response.json()["detail"]
    assert "cafebabe" not in detail
    assert "NetworkKey" not in detail


async def test_a_hand_entered_dataset_with_an_odd_length_yields_422(api):
    """Exactly the case the `strip()` was built for, one step further: when
    copying the output of `ot-ctl dataset active -x`, a character gets
    lost at the line end, leaving 221 instead of 222 hex characters. Each
    of those is hex, so the character-class check let it through - at
    matter-server, `bytes.fromhex` then failed, and that error comes back
    as `UnknownError`, not as `MatterUnavailableError`. The route's
    `except` didn't catch it, and the response was 500 "Internal Server
    Error" - exactly the outcome this check was meant to eliminate."""
    client, _, _, fake_client = api

    response = await client.post(
        "/api/devices/commission",
        json={"code": "MT:ABC123", "thread_dataset": "0e08AAA"},
    )

    assert response.status_code == 422
    # Also before commissioning here: the printed pairing code stays intact.
    assert fake_client.datasets == []
    assert fake_client.commissioned == []
    # The dataset is a credential and does not belong in the response.
    assert "0e08AAA" not in response.json()["detail"]


async def test_a_hand_entered_dataset_may_carry_a_trailing_newline(api):
    """A dataset copied from the terminal almost always brings a trailing
    newline along. `validated_dataset` trims it instead of rejecting it -
    matter-server gets the cleaned-up dataset."""
    client, _, _, fake_client = api

    response = await client.post(
        "/api/devices/commission", json={"code": "MT:ABC123", "thread_dataset": "0e08AAAA\n"}
    )

    assert response.status_code == 201
    assert fake_client.datasets == ["0e08AAAA"]


async def test_a_server_that_already_has_the_credentials_is_left_alone(api, fake_otbr):
    client, _, _, fake_client = api
    fake_client.thread_dataset_set = True

    response = await client.post("/api/devices/commission", json={"code": "MT:ABC123"})

    assert response.status_code == 201
    assert fake_otbr.calls == 0
    assert fake_client.datasets == []


async def test_commissioning_goes_ahead_when_no_border_router_answers(api, fake_otbr):
    """A WiFi device doesn't need a Thread dataset at all. A missing border
    router must therefore not abort commissioning - it's a hint, not an
    error."""
    client, _, _, _ = api
    fake_otbr.fail_with = ThreadDatasetUnavailableError("no border router reachable")

    response = await client.post("/api/devices/commission", json={"code": "MT:ABC123"})

    assert response.status_code == 201


async def test_a_failure_without_thread_credentials_names_the_likely_cause(api, fake_otbr):
    """The core of the reported problem: the UI showed only "Commission with
    code failed for node 7" - without the one sentence saying why."""
    client, _, _, fake_client = api
    fake_client.thread_dataset_set = False
    fake_otbr.fail_with = ThreadDatasetUnavailableError("no border router reachable")
    fake_client.fail_commission_with = CommissioningError(
        "Commissioning failed: Commission with code failed for node 7."
    )

    response = await client.post("/api/devices/commission", json={"code": "MT:ABC123"})

    assert response.status_code == 422
    detail = response.json()["detail"]
    assert "Commission with code failed for node 7." in detail
    assert "Thread" in detail
    assert "no border router reachable" in detail


async def test_commissioning_follows_the_new_node(api):
    """Without this call, the freshly commissioned device would have no
    attribute subscription at all: `subscribe()` ran once when the bridge
    started, and the `NODE_ADDED` for this device demonstrably arrived
    before the store could give it a device_id."""
    client, store, _, fake_client = api

    new_device = (await client.post("/api/devices/commission", json={"code": "MT:X"})).json()

    assert fake_client.followed == [store.device(new_device["id"]).address]


async def test_the_new_node_is_followed_only_after_it_is_registered(api):
    """The ordering is the whole reason for this call: if the route caught
    up earlier, `resolve_device_id` would run into nothing again - exactly
    the race that `NODE_ADDED` already lost. The mere ordering "commission
    before follow" doesn't prove that - only the assurance that the store
    could already resolve the node ID to the new `device_id` at the time
    of the `follow` call shows that the route actually catches up
    only AFTER registration."""
    client, _, _, fake_client = api
    # The Thread dataset isn't the subject of this test (see
    # test_a_missing_thread_dataset_is_fetched_from_the_border_router for
    # that) - without this line, "dataset" would additionally sit at the
    # front of the list.
    fake_client.thread_dataset_set = True

    response = await client.post("/api/devices/commission", json={"code": "MT:X"})

    assert fake_client.order == ["commission", "follow"]
    new_device_id = response.json()["id"]
    assert fake_client.followed_resolved == [new_device_id]


async def test_the_route_forces_the_seeding_of_the_new_node(api):
    """The route catches up AFTER the dispatch loop has already done the
    same thing: matter-server reports `NODE_ADDED` while
    `commission_with_code` is still running, and the dispatch task
    subscribes to every path of the new node in the process. The route's
    catch-up therefore finds an empty diff - without
    `seed_even_without_new_paths` it ends before the handler, and the
    device's starting values would never be seeded (see
    `BridgeMatterClient.follow` and
    `test_the_commissioning_route_still_seeds_after_the_dispatch_loop_was_first`
    in tests/matter/test_client.py)."""
    client, _, _, fake_client = api

    await client.post("/api/devices/commission", json={"code": "MT:X"})

    assert fake_client.followed_forced == [True]


# ---------------------------------------------------------------------------
# The follow-up of commissioning must not retroactively cancel the process
#
# `set_online` and `follow` run AFTER `register_device` - so from the
# point at which the device is in the fabric AND in the store. A failure
# there is not a failed commissioning, but an incomplete follow-up on a
# completed process.
#
# The scenario is exactly what this branch is built around: matter-server
# restarts right after commissioning, `follow` fails with
# `MatterUnavailableError`, and the route answered with 500. The UI showed
# "Commissioning failed", the device tile didn't appear - but the device
# WAS commissioned. Anyone who then presses "commission" again fails on a
# consumed pairing code (422) and looks for the mistake in themselves.
# Second path there: `Runtime.set_online` -> `UdpSender.send` ->
# `socket.sendto` raises `OSError` when the Miniserver network is briefly
# down.
# ---------------------------------------------------------------------------


async def test_a_failing_follow_up_still_reports_the_device_as_commissioned(api):
    client, store, _, fake_client = api
    fake_client.fail_follow_with = MatterUnavailableError("matter-server unreachable")

    response = await client.post("/api/devices/commission", json={"code": "MT:X"})

    assert response.status_code == 201
    assert store.device(response.json()["id"]).address == "100"


async def test_a_failing_online_seed_still_reports_the_device_as_commissioned(
    tmp_path, no_invoke, fake_runtime, fake_client, fake_otbr
):
    """A dedicated setup instead of the `api` fixture: the failure must be
    set on the `FakeRuntime`, and the fixture doesn't hand that out."""
    store = Store(tmp_path / "t.sqlite")
    fake_client.store = store
    runtime = fake_runtime(store)
    runtime.fail_set_online_with = OSError("Network is unreachable")
    app = build_app(store, no_invoke, runtime, client=fake_client, thread_dataset_source=fake_otbr)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
        await authenticate(store, c)
        response = await c.post("/api/devices/commission", json={"code": "MT:X"})

    assert response.status_code == 201
    assert store.device(response.json()["id"]).address == "100"
    # And the follow-up keeps going despite the failure: catching up on
    # subscriptions doesn't depend on the reachability seed succeeding.
    assert fake_client.followed == ["100"]
    store.close()


async def test_a_failing_follow_up_step_ends_the_attempt_as_failed(api, monkeypatch):
    """Final-review fix: the try/except/finally around `commission_with_code`
    only covered the BLE half of the route (up to `unsubscribe()`) -
    `register_signals` and everything else after `register_device` ran
    unguarded, so a failure there left the tracker's attempt stuck at
    `joined` forever even though the HTTP request itself failed. Unlike
    `fail_follow_with`/`fail_set_online_with` above - deliberately
    swallowed, see the route's own comments, because a device that is
    already in the fabric and in the store must not be reported as a
    failure - a failure in `register_signals` is a genuine bug that must
    still surface as an error; this test only proves the tracker no longer
    dangles, not that the response itself changes."""
    client, store, _, _ = api

    def _broken_register_signals(*args, **kwargs):
        raise RuntimeError("disk full")

    monkeypatch.setattr(store, "register_signals", _broken_register_signals)

    with pytest.raises(RuntimeError, match="disk full"):
        await client.post("/api/devices/commission", json={"code": "MT:X"})

    attempt = (await client.get("/api/devices/commission/status")).json()["attempt"]
    assert attempt["phase"] == "failed"


async def test_the_device_list_carries_last_heard_from_the_runtime(
    tmp_path, no_invoke, fake_runtime, fake_client, fake_otbr
):
    """Traces "last heard" from the runtime all the way into the JSON response.

    A dedicated setup instead of the `api` fixture, for the same reason as
    `test_a_failing_online_seed_still_reports_the_device_as_commissioned`
    above: the timestamp has to be set on the `FakeRuntime`, and the fixture
    doesn't hand that out.

    The counter-check in the same test is the actual point: a second, unheard
    device must report `None`. Without it the guarantee would also hold if the
    route inserted some timestamp for every device instead of THIS device's."""
    store = Store(tmp_path / "t.sqlite")
    snapshot = load_snapshot("ikea_grillplats_plug.json")
    heard_id = store.register_device(snapshot)
    store.register_signals(heard_id, snapshot)
    silent_id = store.register_device(load_snapshot("ikea_bilresa_button.json"))
    fake_client.store = store
    runtime = fake_runtime(store)
    runtime.last_heard[heard_id] = "2026-09-08T21:13:00+00:00"
    app = build_app(store, no_invoke, runtime, client=fake_client, thread_dataset_source=fake_otbr)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
        await authenticate(store, c)
        devices = (await c.get("/api/devices")).json()

    by_id = {d["id"]: d for d in devices}
    assert by_id[heard_id]["last_heard"] == "2026-09-08T21:13:00+00:00"
    assert by_id[silent_id]["last_heard"] is None
    store.close()


async def test_a_signal_carries_when_it_was_last_reported(
    tmp_path, no_invoke, fake_runtime, fake_client, fake_otbr
):
    """The tile's hold-time countdown starts from the last report of
    `occupancy`, and must be right after a page reload too - which only
    the server can answer (design 2026-10-01, 3.3). A signal the bridge
    never watched arrive reports `None`.

    Fault to prove it: leave `reported_at` at `None` in `_signal_out`."""
    store = Store(tmp_path / "t.sqlite")
    snapshot = load_snapshot("ikea_grillplats_plug.json")
    device_id = store.register_device(snapshot)
    store.register_signals(device_id, snapshot)
    fake_client.store = store
    runtime = fake_runtime(store)
    reported, silent = store.signals(device_id)[:2]
    runtime.reported_at[reported.key] = "2026-10-01T18:30:00+00:00"
    app = build_app(store, no_invoke, runtime, client=fake_client, thread_dataset_source=fake_otbr)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
        await authenticate(store, c)
        signals = (await c.get(f"/api/devices/{device_id}/signals")).json()

    by_key = {s["key"]: s for s in signals}
    assert by_key[reported.key]["reported_at"] == "2026-10-01T18:30:00+00:00"
    assert by_key[silent.key]["reported_at"] is None
    store.close()


async def test_the_device_list_carries_room_and_category(api):
    client, _store, device_id, _fake = api
    devices = (await client.get("/api/devices")).json()
    device = next(d for d in devices if d["id"] == device_id)
    assert device["room"] is None
    assert device["category"] == "socket"
    assert device["category_rank"] == 1


async def test_patching_only_the_room_leaves_the_label_alone(api):
    client, store, device_id, _fake = api
    before = store.device(device_id).label
    response = await client.patch(f"/api/devices/{device_id}", json={"room": "  Küche  "})
    assert response.status_code == 200
    assert response.json()["room"] == "Küche"
    assert store.device(device_id).label == before


async def test_patching_only_the_label_leaves_the_room_alone(api):
    client, store, device_id, _fake = api
    store.set_room(device_id, "Bad")
    response = await client.patch(f"/api/devices/{device_id}", json={"label": "Steckdose"})
    assert response.status_code == 200
    assert response.json()["room"] == "Bad"
    assert response.json()["label"] == "Steckdose"


async def test_an_empty_room_string_clears_the_room(api):
    """`""` means "remove room", `null`/omitted means "unchanged" - the same
    principle as `SignalPatch`."""
    client, store, device_id, _fake = api
    store.set_room(device_id, "Bad")
    response = await client.patch(f"/api/devices/{device_id}", json={"room": ""})
    assert response.status_code == 200
    assert response.json()["room"] is None


async def test_patching_the_room_does_not_make_the_device_pending(api):
    """The room doesn't land in any export template - a freshly exported
    device must not become pending again through a room assignment
    (design 3.3).

    The export up front is needed so the starting state is unambiguous: a
    device that was never exported always counts as pending, and this
    test's point wouldn't be visible there.

    The counter-check - a rename MUST mark the device as pending - already
    exists in `tests/api/test_export_api.py` (the test around line 280,
    "rename … must be reported by `GET /api/export/status`") and is not
    written a second time here. It's the reason this test can't turn green
    just because `updated_at` accidentally stops being set at all.

    `GET /api/export/status` answers with a LIST, not an object
    (`-> list[ExportStatusOut]`, `api/export.py:362`)."""
    client, store, device_id, _fake = api
    store.mark_exported(device_id)

    status = (await client.get("/api/export/status")).json()
    entry = next(e for e in status if e["device_id"] == device_id)
    assert entry["changed_since_export"] is False

    await client.patch(f"/api/devices/{device_id}", json={"room": "Flur"})

    status = (await client.get("/api/export/status")).json()
    entry = next(e for e in status if e["device_id"] == device_id)
    assert entry["changed_since_export"] is False


async def test_commissioning_accepts_a_room(api):
    client, _store, _device_id, fake_client = api
    fake_client.snapshot_to_return = load_snapshot("ikea_bilresa_button.json")
    response = await client.post(
        "/api/devices/commission", json={"code": "1234-567-8901", "room": "Küche"}
    )
    assert response.status_code == 201
    assert response.json()["room"] == "Küche"
    assert response.json()["category"] == "switch"


async def test_recommissioning_a_known_device_applies_the_chosen_room(api):
    """Review finding, Finding 4: `register_device` returns early for a
    device that's already active, BEFORE the INSERT - the `room` argument
    gets dropped in the process (see its docstring). The UI's
    commissioning tile now offers a room field; without the fix here, a
    person who recommissions an already-known device with a chosen room
    would get a 201 and no hint at all that their choice was ignored.

    `fake_client.snapshot_to_return` deliberately returns the same
    `unique_id` as the device the `api` fixture already registered without
    a room (`ikea_grillplats_plug.json`) - that's the case
    "recommissioning a known device", not "new device"."""
    client, store, device_id, fake_client = api
    assert store.device(device_id).room is None
    fake_client.snapshot_to_return = load_snapshot("ikea_grillplats_plug.json")

    response = await client.post(
        "/api/devices/commission", json={"code": "MT:ABC123", "room": "Küche"}
    )

    assert response.status_code == 201
    body = response.json()
    assert body["id"] == device_id
    assert body["room"] == "Küche"
    assert store.device(device_id).room == "Küche"
    # No second device created - `register_device` took the early return
    # path, `set_room` added the room afterward.
    assert len(store.devices()) == 1


async def test_recommissioning_a_known_device_uses_set_room_not_rename_device(api, monkeypatch):
    """The counter-check to the fix from Finding 4, at the store level
    instead of via `GET /api/export/status`: `register_signals` marks a
    device as "changed since" on EVERY recommissioning anyway -
    deliberately, with its own justification in the docstring there ("a
    plain refresh of an already-known device"), independent of any room
    choice. An end-to-end test via `GET /api/export/status` therefore
    couldn't tell the two causes apart and would always show "changed",
    regardless of whether the added room touches `updated_at` or not.

    This test checks the actual guarantee directly: the route in
    `api/devices.py` may only call `Store.set_room` to add the room
    choice afterward, never `Store.rename_device` - `rename_device` would
    set `updated_at`, and the room doesn't land in any export template
    (design 3.3). `rename_device` is replaced here with a trap that would
    make the test fail if it were actually called."""
    client, store, device_id, fake_client = api
    fake_client.snapshot_to_return = load_snapshot("ikea_grillplats_plug.json")

    def _rename_device_is_the_wrong_call(*_args, **_kwargs):
        raise AssertionError("rename_device must not be called when adding a room choice afterward")

    monkeypatch.setattr(store, "rename_device", _rename_device_is_the_wrong_call)

    response = await client.post(
        "/api/devices/commission", json={"code": "MT:ABC123", "room": "Küche"}
    )

    assert response.status_code == 201
    assert store.device(device_id).room == "Küche"


async def test_the_device_list_says_how_a_device_is_connected(api):
    """The GRILLPLATS fixture reports NetworkCommissioning FeatureMap 2.
    Fault to prove it: return `None` from `transport_for` for Thread."""
    client, _, _, _ = api
    devices = (await client.get("/api/devices")).json()
    assert devices[0]["transport"] == "thread"
    assert devices[0]["technology"] == "matter"
    assert "node_id" not in devices[0]


async def test_identify_route_starts_and_stops(api):
    client, store, device_id, fake = api
    address = store.device(device_id).address
    assert (
        await client.post(f"/api/devices/{device_id}/identify", json={"on": True})
    ).status_code == 204
    assert (
        await client.post(f"/api/devices/{device_id}/identify", json={"on": False})
    ).status_code == 204
    assert fake.identified == [(address, 30), (address, 0)]


async def test_device_out_says_whether_it_can_identify(api):
    client, _, device_id, _ = api
    devices = (await client.get("/api/devices")).json()
    assert next(d for d in devices if d["id"] == device_id)["identify"] is True


async def test_identify_route_answers_409_for_a_device_without_identify(api):
    client, _, device_id, fake = api
    fake.fail_identify_with = IdentifyUnsupportedError("no Identify cluster")
    response = await client.post(f"/api/devices/{device_id}/identify", json={"on": True})
    assert response.status_code == 409


async def test_identify_route_answers_502_when_the_device_does_not_answer(api):
    client, _, device_id, fake = api
    fake.fail_identify_with = DeviceUnreachableError("device unreachable: asleep")
    response = await client.post(f"/api/devices/{device_id}/identify", json={"on": True})
    assert response.status_code == 502
