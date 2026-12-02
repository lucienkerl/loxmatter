"""The writable values of a Matter thermostat (design 2026-12-02)."""

import pytest

from loxmatter.commands.translate import UnsupportedValueError, to_device_calls
from loxmatter.device_config import ConfigOption, from_raw, option_command_id, to_raw
from loxmatter.export.commands import extract_commands
from loxmatter.export.outputs import to_outputs
from loxmatter.loxone.values import to_loxone_value
from loxmatter.matter.client import BridgeMatterClient
from loxmatter.matter.models import NodeSnapshot
from loxmatter.matter.thermostat import thermostat_options
from loxmatter.model.store import Store
from loxmatter.sources import DeviceCall, DeviceUnreachableError

# As the IKEA LILJEBAGGE reported it on 2 December 2026, shortened.
ATTRIBUTES: dict[str, object] = {
    "0/40/1": "IKEA of Sweden",
    "0/40/3": "LILJEBAGGE radiator thermostat",
    "0/40/18": "thermostat-1",
    "1/29/0": [{"0": 769, "1": 4}],
    "1/513/0": 2020,
    "1/513/3": 500,
    "1/513/4": 3500,
    "1/513/18": 1800,
    "1/513/21": 500,
    "1/513/22": 3500,
    "1/513/27": 2,
    "1/513/28": 4,
    "1/513/41": 1,
    "1/513/65529": [0, 5, 6, 254],
    "1/513/65532": 385,
}


def _options(**changes: object) -> dict[str, ConfigOption]:
    attributes = {k: v for k, v in (ATTRIBUTES | changes).items() if v is not None}
    return {o.name: o for o in thermostat_options(attributes)}


def test_setpoint_and_mode_become_options():
    options = _options()
    setpoint = options["setpoint"]
    assert (setpoint.minimum, setpoint.maximum, setpoint.unit) == (5.0, 35.0, "°C")
    assert to_raw(setpoint, "21.5") == 2150
    assert from_raw(setpoint, 1800) == 18.0
    assert [(c.raw, c.name) for c in options["heating_mode"].choices] == [(0, "off"), (4, "heat")]
    assert to_raw(options["heating_mode"], "4") == 4


def test_limits_fall_back_to_the_absolute_ones_and_then_to_the_specification():
    assert _options(**{"1/513/22": None})["setpoint"].maximum == 35.0
    assert _options(**{"1/513/22": None, "1/513/4": None})["setpoint"].maximum == 30.0


@pytest.mark.parametrize("features", [None, 0, 2, 3])
def test_a_thermostat_that_does_not_only_heat_has_no_options(features):
    assert _options(**{"1/513/65532": features}) == {}


def test_the_flag_survives_the_stored_row():
    option = _options()["setpoint"]
    assert ConfigOption.from_json(option.to_json()) == option


@pytest.fixture
def registered(tmp_path):
    store = Store(tmp_path / "t.sqlite")
    snapshot = NodeSnapshot.from_raw(59, {"attributes": ATTRIBUTES})
    device_id = store.register_device(snapshot)
    store.register_signals(device_id, snapshot)
    store.register_commands(device_id, extract_commands(snapshot))
    yield store, device_id
    store.close()


def test_outputs_and_readings_are_preselected_and_nothing_else_of_the_cluster(registered):
    store, device_id = registered
    commands = {c.slug: c for c in store.commands(device_id)}
    assert set(commands) == {"set_setpoint", "set_heating_mode"}
    assert len(to_outputs(list(commands.values()))) == 2
    exported = {s.title for s in store.signals(device_id) if s.exported}
    assert exported == {"temp", "setpoint", "heating_mode", "running_state"}


def test_readings_reach_loxone_in_degrees(registered):
    store, device_id = registered
    values = {
        s.title: to_loxone_value(s.ref, ATTRIBUTES[s.ref.path])
        for s in store.signals(device_id)
        if s.exported
    }
    assert values["temp"] == pytest.approx(20.2)
    assert values["setpoint"] == pytest.approx(18.0)
    assert values["heating_mode"] == 4


def test_a_value_outside_the_limits_is_refused_before_it_is_sent(registered):
    store, device_id = registered
    command = next(c for c in store.commands(device_id) if c.slug == "set_setpoint")
    (call,) = to_device_calls(command, "35")
    assert call.payload == {"value": 3500}
    with pytest.raises(UnsupportedValueError):
        to_device_calls(command, "35.5")


class _Upstream:
    def __init__(self, answer: object) -> None:
        self.answer = answer
        self.written: list[tuple[int, str, object]] = []

    async def write_attribute(self, node_id: int, path: str, value: object) -> object:
        self.written.append((node_id, path, value))
        return self.answer


SETPOINT_CALL = DeviceCall("matter", "59", 1, 513, option_command_id(18), {"value": 2100})


async def _send(monkeypatch, answer: object) -> _Upstream:
    bridge = BridgeMatterClient(url="ws://test/ws")
    upstream = _Upstream(answer)
    monkeypatch.setattr(bridge, "_require_upstream", lambda: upstream)
    await bridge.send(SETPOINT_CALL)
    return upstream


async def test_the_client_writes_the_attribute(monkeypatch):
    upstream = await _send(monkeypatch, [{"Path": {}, "Status": 0}])
    assert upstream.written == [(59, "1/513/18", 2100)]


async def test_a_refused_write_is_an_error(monkeypatch):
    with pytest.raises(DeviceUnreachableError, match="135"):
        await _send(monkeypatch, [{"Path": {}, "Status": 135}])


def test_an_update_reaches_the_signals_of_a_device_commissioned_earlier(registered):
    store, device_id = registered
    store._db.execute("UPDATE signal SET unit = '', functional = 1")
    store._db.execute("UPDATE signal SET exported = 1")
    store._db.execute("UPDATE device SET updated_at = 'before'")
    snapshot = NodeSnapshot.from_raw(59, {"attributes": ATTRIBUTES})
    assert store.refresh_signals([snapshot]) > 0
    by_path = {s.ref.path: s for s in store.signals(device_id)}
    assert by_path["1/513/0"].unit == "°C"
    assert not by_path["1/513/22"].functional
    assert by_path["1/513/22"].exported  # the user's choice stays
    assert store.device(device_id).updated_at != "before"
    assert store.refresh_signals([snapshot]) == 0
