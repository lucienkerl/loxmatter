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

"""The writable values of a Matter thermostat (design 2026-12-02).

A thermostat's setpoint and mode are attributes, not commands: Loxone sets
them by writing. They travel as `ConfigOption`s, marked `operated` because
they are what the device is for. A curated list, for the reason
`api/control.py` gives: nothing here says which attributes can be written.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, Final

from loxmatter.device_config import ConfigOption, choice

THERMOSTAT_CLUSTER: Final = 513

# IDs as in chip.clusters.Objects.Thermostat.Attributes.
_ABS_MIN_HEAT: Final = 3
_ABS_MAX_HEAT: Final = 4
_HEATING_SETPOINT: Final = 18
_MIN_HEAT: Final = 21
_MAX_HEAT: Final = 22
_SYSTEM_MODE: Final = 28
_FEATURE_MAP: Final = 65532

_FEATURE_HEATING: Final = 0x01
_FEATURE_COOLING: Final = 0x02

_MODE_OFF: Final = 0
_MODE_HEAT: Final = 4

# The specification's defaults where a device names no limits: 7 and 30 °C.
_DEFAULT_MIN: Final = 700
_DEFAULT_MAX: Final = 3000
_CENTIDEGREE: Final = 0.01


def _number(value: object) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return int(value)


def thermostat_options(attributes: Mapping[str, Any]) -> tuple[ConfigOption, ...]:
    """Heating setpoint and mode of every heating-only thermostat endpoint.

    A device that also cools is left out: its mode has more than two values
    and its setpoints depend on one another (dead band). No such device has
    been seen here."""
    options: list[ConfigOption] = []
    suffix = f"/{THERMOSTAT_CLUSTER}/{_FEATURE_MAP}"
    for endpoint in sorted(int(path.split("/")[0]) for path in attributes if path.endswith(suffix)):

        def read(attribute_id: int, endpoint: int = endpoint) -> int | None:
            return _number(attributes.get(f"{endpoint}/{THERMOSTAT_CLUSTER}/{attribute_id}"))

        features = read(_FEATURE_MAP) or 0
        if not features & _FEATURE_HEATING or features & _FEATURE_COOLING:
            continue

        def first(*values: int | None, default: int) -> int:
            return next((v for v in values if v is not None), default)

        if read(_HEATING_SETPOINT) is not None:
            minimum = first(read(_MIN_HEAT), read(_ABS_MIN_HEAT), default=_DEFAULT_MIN)
            maximum = first(read(_MAX_HEAT), read(_ABS_MAX_HEAT), default=_DEFAULT_MAX)
            options.append(
                ConfigOption(
                    endpoint=endpoint,
                    cluster_id=THERMOSTAT_CLUSTER,
                    attribute_id=_HEATING_SETPOINT,
                    name="setpoint",
                    kind="number",
                    fallback_title="Heating setpoint",
                    unit="°C",
                    minimum=minimum / 100,
                    maximum=maximum / 100,
                    step=0.5,
                    multiplier=_CENTIDEGREE,
                    operated=True,
                )
            )
        if read(_SYSTEM_MODE) is not None:
            options.append(
                ConfigOption(
                    endpoint=endpoint,
                    cluster_id=THERMOSTAT_CLUSTER,
                    attribute_id=_SYSTEM_MODE,
                    name="heating_mode",
                    kind="enum",
                    fallback_title="Mode",
                    # Set and reported by the raw value (0 and 4), so the
                    # reading needs no conversion of its own.
                    choices=(choice(_MODE_OFF, "off"), choice(_MODE_HEAT, "heat")),
                    operated=True,
                )
            )
    return tuple(options)
