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

"""Compares the desired inputs/outputs (`export.signals.to_inputs`/
`export.outputs.to_outputs` - the same source as the existing template
export) against a `ProjectIndex` and builds the diff plan (design
section 5)."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field, replace
from enum import StrEnum

from loxmatter import i18n
from loxmatter.export.documents import LoxoneCommand
from loxmatter.export.outputs import to_group_outputs, to_outputs
from loxmatter.export.signals import LoxoneInput, to_inputs
from loxmatter.model.store import (
    StoredCommand,
    StoredDevice,
    StoredGroup,
    StoredGroupCommand,
    StoredSignal,
)
from loxmatter.projectsync.index import ProjectIndex
from loxmatter.projectsync.rooms import RoomAssignment, assign_rooms, room_key
from loxmatter.projectsync.scan import Element
from loxmatter.projectsync.schema import (
    MANAGED_INPUT_CMD_ATTRS,
    MANAGED_OUTPUT_CMD_ATTRS,
    desired_input_cmd_attrs,
    desired_output_cmd_attrs,
)

__all__ = ["PlanEntry", "PlanStatus", "SyncPlan", "build_plan"]

# `Analog` is not required, and a missing one means "false" (2026-11-08,
# measured on the maintainer's project file): Loxone Config leaves an
# attribute out when it holds its default. Every event input it had saved
# (`V="179"`) - a digital pulse - carried no `Analog` at all, and requiring
# it listed all 24 of them as conflicts that were skipped.
_REQUIRED_INPUT_ATTRS = ("Title", "Check")
_DEFAULT_ATTRS: dict[str, str] = {"Analog": "false"}
_REQUIRED_OUTPUT_ATTRS = ("Title", "CmdOn")


class PlanStatus(StrEnum):
    UNCHANGED = "unchanged"
    UPDATED = "updated"
    NEW_SIGNAL = "new_signal"
    NEW_DEVICE = "new_device"
    ORPHANED = "orphaned"
    CONFLICT = "conflict"
    # A desired signal has NO object with a matching key, but an existing
    # command in the same device container already carries the desired
    # title (design addendum, found from the user report "onoff in there
    # twice"): more likely a sign of a damaged/stale key on this one
    # object (e.g. `Check`/`CmdOn` edited by hand) than a truly new
    # signal. Like ORPHANED/CONFLICT, this is never created automatically
    # - see `patch.apply_plan`, which only explicitly handles UPDATED/
    # NEW_SIGNAL/NEW_DEVICE.
    POSSIBLE_DUPLICATE = "possible_duplicate"


@dataclass(frozen=True)
class PlanEntry:
    kind: str  # "input" | "output"
    device_id: int
    device_label: str
    key: str
    title: str
    status: PlanStatus
    # attrname -> (old value, new value) - non-empty only for UPDATED.
    changes: dict[str, tuple[str, str]] = field(default_factory=dict)
    # "device" or "group" (design 2026-09-10, section 8). A group and a
    # device can carry the SAME numeric id - both counters start at 1 -
    # so anything that groups entries by owner must key on this as well,
    # or a group's outputs land in a device's container.
    owner_kind: str = "device"
    # The owner's room in loxmatter (design 2026-09-29, section 5) - only
    # on NEW_SIGNAL/NEW_DEVICE entries: an object that already exists keeps
    # whatever room Loxone Config gave it, so its room is never looked at.
    room: str | None = None
    # Set only on an UPDATED entry for a device or group CONTAINER rather
    # than one of its commands: the `open_start` of that `VirtualUdpIn`/
    # `VirtualOut` element, so `patch` edits that container's own start
    # tag. A container carries the bridge's address - the IP and UDP port
    # inputs come from, the `http://ip:port` outputs are sent to - and
    # before this field a changed address reached only containers created
    # after the change: re-reading the file left every existing one
    # pointing at the old port.
    container_at: int | None = None


@dataclass(frozen=True)
class SyncPlan:
    entries: list[PlanEntry]
    # One per distinct room a new entry needs (design 2026-09-29, section 7).
    rooms: list[RoomAssignment] = field(default_factory=list)

    @property
    def has_changes(self) -> bool:
        return any(
            entry.status in (PlanStatus.UPDATED, PlanStatus.NEW_SIGNAL, PlanStatus.NEW_DEVICE)
            for entry in self.entries
        )

    def room_for(self, entry: PlanEntry) -> RoomAssignment | None:
        """The room assignment `entry` goes into, if it has a room."""
        if entry.room is None:
            return None
        key = room_key(entry.room)
        return next((a for a in self.rooms if room_key(a.name) == key), None)


def _diff_managed_attrs(
    existing: dict[str, str], desired: dict[str, str], managed: Sequence[str]
) -> dict[str, tuple[str, str]]:
    changes: dict[str, tuple[str, str]] = {}
    for name in managed:
        if name not in desired:
            continue
        old = existing.get(name, _DEFAULT_ATTRS.get(name, ""))
        new = desired[name]
        if old != new:
            changes[name] = (old, new)
    return changes


def _has_required_attrs(attrs: dict[str, str], required: Sequence[str]) -> bool:
    return all(name in attrs for name in required)


def _title_collision(cmds: Mapping[str, Element], prefix: str, title: str) -> bool:
    """Does any already-existing command of the same device (key starts
    with `prefix`) carry exactly the desired title, even though NO object
    was found under the desired key itself?

    Covers the case the user reported on their real file: an existing
    combined output command "onoff" carried a damaged `CmdOn`
    (`/cmd/d1_1_o/1` instead of `/cmd/d1_1_onoff/1`, the missing
    character) due to an old export bug - `key_from_cmd_on` reads the
    wrong key `d1_1_o` out of that, so the object that was actually meant
    shows up nowhere under `d1_1_onoff`. Without this check, the result
    would be a second, genuine "onoff" command in the same container - a
    silent duplicate, not a helpful new entry. `index.input_cmds`/
    `index.output_cmds` are already indexed by the (possibly wrong)
    extracted key, so they carry the damaged entry anyway - just under the
    wrong name, not the desired one."""
    return any(
        key.startswith(prefix) and element.attrs.get("Title") == title
        for key, element in cmds.items()
    )


def _input_title_change(attrs: Mapping[str, str], entry: LoxoneInput) -> dict[str, tuple[str, str]]:
    """The one case in which a sync writes an existing input's `Title`
    (design 2026-12-01): the title is still one loxmatter itself gave the
    input before the device name came first. Anything else - a name the
    user chose in Loxone Config - is theirs and stays, which is why
    `Title` is not among `MANAGED_INPUT_CMD_ATTRS`."""
    old = attrs.get("Title", "")
    if old != entry.title and old in entry.previous_titles:
        return {"Title": (old, entry.title)}
    return {}


def _plan_inputs(
    index: ProjectIndex, device: StoredDevice, entries: Sequence[LoxoneInput]
) -> list[PlanEntry]:
    prefix = f"d{device.id}_"
    has_existing_container = any(key.startswith(prefix) for key in index.input_containers)
    plan_entries: list[PlanEntry] = []
    for entry in entries:
        existing = index.input_cmds.get(entry.key)
        if existing is None:
            if has_existing_container and any(
                _title_collision(index.input_cmds, prefix, title)
                for title in (entry.title, *entry.previous_titles)
            ):
                status = PlanStatus.POSSIBLE_DUPLICATE
            else:
                status = PlanStatus.NEW_SIGNAL if has_existing_container else PlanStatus.NEW_DEVICE
            plan_entries.append(
                PlanEntry("input", device.id, device.label, entry.key, entry.title, status)
            )
            continue
        if not _has_required_attrs(existing.attrs, _REQUIRED_INPUT_ATTRS):
            plan_entries.append(
                PlanEntry(
                    "input", device.id, device.label, entry.key, entry.title, PlanStatus.CONFLICT
                )
            )
            continue
        desired = desired_input_cmd_attrs(entry)
        changes = _diff_managed_attrs(existing.attrs, desired, MANAGED_INPUT_CMD_ATTRS)
        changes.update(_input_title_change(existing.attrs, entry))
        status = PlanStatus.UPDATED if changes else PlanStatus.UNCHANGED
        plan_entries.append(
            PlanEntry("input", device.id, device.label, entry.key, entry.title, status, changes)
        )
    return plan_entries


def _plan_outputs(
    index: ProjectIndex,
    owner_kind: str,
    owner_id: int,
    owner_label: str,
    commands: Sequence[LoxoneCommand],
) -> list[PlanEntry]:
    prefix = f"{'g' if owner_kind == 'group' else 'd'}{owner_id}_"
    has_existing_container = any(key.startswith(prefix) for key in index.output_containers)
    plan_entries: list[PlanEntry] = []
    for command in commands:
        existing = index.output_cmds.get(command.key)
        if existing is None:
            if has_existing_container and _title_collision(
                index.output_cmds, prefix, command.title
            ):
                status = PlanStatus.POSSIBLE_DUPLICATE
            else:
                status = PlanStatus.NEW_SIGNAL if has_existing_container else PlanStatus.NEW_DEVICE
            plan_entries.append(
                PlanEntry(
                    "output",
                    owner_id,
                    owner_label,
                    command.key,
                    command.title,
                    status,
                    owner_kind=owner_kind,
                )
            )
            continue
        if not _has_required_attrs(existing.attrs, _REQUIRED_OUTPUT_ATTRS):
            plan_entries.append(
                PlanEntry(
                    "output",
                    owner_id,
                    owner_label,
                    command.key,
                    command.title,
                    PlanStatus.CONFLICT,
                    owner_kind=owner_kind,
                )
            )
            continue
        desired = desired_output_cmd_attrs(command)
        changes = _diff_managed_attrs(existing.attrs, desired, MANAGED_OUTPUT_CMD_ATTRS)
        status = PlanStatus.UPDATED if changes else PlanStatus.UNCHANGED
        plan_entries.append(
            PlanEntry(
                "output",
                owner_id,
                owner_label,
                command.key,
                command.title,
                status,
                changes,
                owner_kind=owner_kind,
            )
        )
    return plan_entries


def _plan_containers(
    kind: str,
    owner_kind: str,
    owner_id: int,
    owner_label: str,
    containers: Mapping[str, Element],
    desired: dict[str, str],
) -> list[PlanEntry]:
    """An UPDATED entry for every existing container of this owner whose
    bridge address differs from `desired`.

    Only the address attributes are compared - the container's `Title` is
    the user's to rename in Loxone Config, and is left alone exactly like
    a command's room. An owner normally has one container per kind; a
    file where someone split one by hand gets one entry per container, so
    none of them is left behind on the old address."""
    prefix = f"{'g' if owner_kind == 'group' else 'd'}{owner_id}_"
    seen: set[int] = set()
    plan_entries: list[PlanEntry] = []
    for key, container in containers.items():
        if not key.startswith(prefix) or container.open_start in seen:
            continue
        seen.add(container.open_start)
        changes = _diff_managed_attrs(container.attrs, desired, tuple(desired))
        if not changes:
            continue
        suffix = "" if len(seen) == 1 else f"_{len(seen)}"
        plan_entries.append(
            PlanEntry(
                kind,
                owner_id,
                owner_label,
                f"{prefix}container{suffix}",
                i18n.t("projectsync.container_address_title"),
                PlanStatus.UPDATED,
                changes,
                owner_kind=owner_kind,
                container_at=container.open_start,
            )
        )
    return plan_entries


def _is_managed_owner_key(key: str) -> bool:
    """Whether `key`'s owner segment (everything before the first `_`)
    looks like something THIS module could have created: `d{id}` for a
    device, or `g{id}` for a group (design 2026-09-10, section 8) - both
    counters exist and both produce output containers of this shape, so
    an orphan check that only recognised `d` would silently swallow a
    deleted group's leftover `g{id}_*` commands while still reporting the
    device equivalent. Anything that starts with neither is not a key
    this module ever mints and is therefore not ours to call orphaned."""
    owner = key.split("_", 1)[0]
    return owner.startswith(("d", "g"))


def _orphaned_entries(
    index: ProjectIndex, known_input_keys: set[str], known_output_keys: set[str]
) -> list[PlanEntry]:
    orphaned: list[PlanEntry] = []
    for key, element in index.input_cmds.items():
        if key not in known_input_keys and _is_managed_owner_key(key):
            orphaned.append(
                PlanEntry(
                    "input", -1, "", key, element.attrs.get("Title", key), PlanStatus.ORPHANED
                )
            )
    for key, element in index.output_cmds.items():
        if key not in known_output_keys and _is_managed_owner_key(key):
            orphaned.append(
                PlanEntry(
                    "output", -1, "", key, element.attrs.get("Title", key), PlanStatus.ORPHANED
                )
            )
    return orphaned


_NEW_STATUSES = (PlanStatus.NEW_SIGNAL, PlanStatus.NEW_DEVICE)


def _with_owner_room(entry: PlanEntry, room: str | None) -> PlanEntry:
    if room is None or entry.status not in _NEW_STATUSES:
        return entry
    return replace(entry, room=room)


def build_plan(
    index: ProjectIndex,
    devices: Sequence[StoredDevice],
    signals_by_device: dict[int, Sequence[StoredSignal]],
    commands_by_device: dict[int, Sequence[StoredCommand]],
    groups: Sequence[StoredGroup] = (),
    commands_by_group: dict[int, Sequence[StoredGroupCommand]] | None = None,
    *,
    bridge_ip: str | None = None,
    port: int | None = None,
    listen: int | None = None,
    room_overrides: Mapping[tuple[str, int], str | None] | None = None,
    extra_room_names: Sequence[str] = (),
) -> SyncPlan:
    """`room_overrides` sets the room new objects of an owner
    (`(owner_kind, id)`) go into instead of its loxmatter room, and
    `extra_room_names` are rooms the plan must find or create although no
    new object needs them - both from the two-way sync (design
    2026-11-08): new signals join the room their siblings share in Loxone,
    and existing objects can move into loxmatter's room.

    `bridge_ip`, `port` and `listen` are the address new containers get
    (`patch._new_device_edit`). Given, every EXISTING container is compared
    against the same address too, so a changed IP or port reaches the
    whole file and not only what this sync creates. Without them - a plan
    built for something other than a patch - containers are not looked at."""
    entries: list[PlanEntry] = []
    known_input_keys: set[str] = set()
    known_output_keys: set[str] = set()
    input_address: dict[str, str] = {}
    output_address: dict[str, str] = {}
    if bridge_ip:
        if port is not None:
            input_address = {"Address": bridge_ip, "Port": str(port)}
        if listen is not None:
            output_address = {"Address": f"http://{bridge_ip}:{listen}"}

    for device in devices:
        inputs = to_inputs(signals_by_device.get(device.id, []), device.id, device.label)
        outputs = to_outputs(commands_by_device.get(device.id, []))
        known_input_keys.update(entry.key for entry in inputs)
        known_output_keys.update(command.key for command in outputs)
        if input_address:
            entries += _plan_containers(
                "input",
                "device",
                device.id,
                device.label,
                index.input_containers,
                input_address,
            )
        entries += _plan_inputs(index, device, inputs)
        if output_address:
            entries += _plan_containers(
                "output",
                "device",
                device.id,
                device.label,
                index.output_containers,
                output_address,
            )
        entries += _plan_outputs(index, "device", device.id, device.label, outputs)

    # Groups have outputs only - no signals, no inputs (design 2).
    for group in groups:
        outputs = to_group_outputs((commands_by_group or {}).get(group.id, []))
        known_output_keys.update(command.key for command in outputs)
        if output_address:
            entries += _plan_containers(
                "output",
                "group",
                group.id,
                group.label,
                index.output_containers,
                output_address,
            )
        entries += _plan_outputs(index, "group", group.id, group.label, outputs)

    owner_rooms: dict[tuple[str, int], str | None] = {
        ("device", device.id): device.room for device in devices
    }
    owner_rooms.update({("group", group.id): group.room for group in groups})
    owner_rooms.update(room_overrides or {})
    entries = [
        _with_owner_room(entry, owner_rooms.get((entry.owner_kind, entry.device_id)))
        for entry in entries
    ]

    entries += _orphaned_entries(index, known_input_keys, known_output_keys)
    rooms = assign_rooms(
        index, [entry.room for entry in entries if entry.room is not None] + list(extra_room_names)
    )
    return SyncPlan(entries, rooms)
