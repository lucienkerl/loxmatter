"""A thermostat in the control dialog (design 2026-12-02, section 3)."""

import httpx2 as httpx
import pytest
from conftest import authenticate
from test_web import NODE, _app_state

from loxmatter.export.commands import extract_commands
from loxmatter.loxone.server import build_app
from loxmatter.matter.models import NodeSnapshot
from loxmatter.model.store import Store
from loxmatter.sources import DeviceCall

ATTRIBUTES = {
    "0/40/1": "IKEA of Sweden",
    "0/40/3": "LILJEBAGGE radiator thermostat",
    "0/40/18": "thermostat-1",
    "1/29/0": [{"0": 769, "1": 4}],
    "1/513/0": 2020,
    "1/513/18": 1800,
    "1/513/21": 500,
    "1/513/22": 3500,
    "1/513/28": 4,
    "1/513/65532": 385,
}


@pytest.fixture
async def api(tmp_path, fake_runtime, fake_client):
    store = Store(tmp_path / "t.sqlite")
    snapshot = NodeSnapshot.from_raw(59, {"attributes": ATTRIBUTES})
    device_id = store.register_device(snapshot)
    store.register_signals(device_id, snapshot)
    store.register_commands(device_id, extract_commands(snapshot))
    calls: list[DeviceCall] = []

    async def invoke(call: DeviceCall) -> None:
        calls.append(call)

    app = build_app(store, invoke, fake_runtime(store), client=fake_client)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        await authenticate(store, client)
        yield client, device_id, calls
    store.close()


async def test_setpoint_and_mode_are_controls_and_not_configuration(api):
    client, device_id, calls = api
    controls = (await client.get(f"/api/devices/{device_id}/controls")).json()
    assert controls["hidden_raw_commands"] == 0
    by_slug = {c["slug"]: c for c in controls["commands"]}
    assert {c["control"] for c in by_slug.values()} == {"setting"}
    setpoint = by_slug["set_setpoint"]["setting"]
    assert (setpoint["kind"], setpoint["minimum"], setpoint["maximum"], setpoint["unit"]) == (
        "number",
        5,
        35,
        "°C",
    )
    assert setpoint["path"] == "1/513/18"
    mode = by_slug["set_heating_mode"]["setting"]
    assert [(c["value"], c["label"]) for c in mode["choices"]] == [(0, "Off"), (4, "On (heat)")]

    options = (await client.get(f"/api/devices/{device_id}/options")).json()
    assert options["options"] == []
    devices = (await client.get("/api/devices")).json()
    assert devices[0]["config_options"] == 0

    response = await client.post(
        f"/api/commands/{by_slug['set_setpoint']['key']}", json={"value": "21.5"}
    )
    assert response.status_code == 200
    assert [c.payload for c in calls] == [{"value": 2150}]


@pytest.mark.skipif(NODE is None, reason="node is required for this test")
def test_the_dialog_shows_the_reported_value_and_drops_a_refused_one():
    values = _app_state(
        """
        global.window = { setTimeout: () => 0 };
        const command = { key: "d1_1_set_setpoint", slug: "set_setpoint", takes_value: true,
                          control: "setting", setting: { kind: "number", unit: "°C",
                          minimum: 5, maximum: 35, step: 0.5, choices: [], path: "1/513/18" } };
        state.controlsBySubject = { 1: { commands: [command], hidden_raw_commands: 0 } };
        state.signalsByDevice = { 1: [{ key: "s", path: "1/513/18" }] };
        state.liveValueOf = () => 18;
        state.devices = [{ id: 1, label: "Valve" }];
        state.controlModalDevice = 1;
        state.controlDrafts = {};
        let fail = false;
        state.request = async () => { if (fail) throw new Error("no"); return null; };
        (async () => {
          const out = { first: state.settingValueText(1, command) };
          await state.setSetting(1, command, 21.5);
          out.sent = state.settingValue(1, command);
          fail = true;
          await state.setSetting(1, command, 25);
          out.refused = state.settingValue(1, command);
          out.unhandled = state.unhandledControls(1).length;
          console.log(JSON.stringify(out));
        })();
        """
    )
    assert values == {"first": "18 °C", "sent": 21.5, "refused": 18, "unhandled": 0}
