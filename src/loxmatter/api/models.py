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

"""Response models of the REST API.

Deliberately separate from the storage models in `model.store`: what the
UI sees is a view of the state, not a mapping of the tables. If the schema
changes, the API does not necessarily change along with it.
"""

from __future__ import annotations

import re
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


class SignalOut(BaseModel):
    """`exportable`/`reason` (Spec 6.6) and `exported` (user-toggleable, see
    `model.store.StoredSignal.exported`) say what TECHNICALLY fits a
    Loxone input and which OF THOSE should go into the next export -
    `functional` answers a third, independent question: whether
    `profiles.relevance.is_functional` classifies this signal as intended
    for the DEVICE TYPE. The UI uses only this field to divide the signal
    list into "Functional" and "Expert" (`api.devices._signal_out` reads
    it unchanged from `StoredSignal.functional`) - there is no second
    computation of the rule, neither in the API layer nor in JavaScript.

    `resend` (periodic resend design, 2026-09-04) is a FOURTH, again
    independent question: whether the periodic timer (`Runtime.
    resend_marked`) should resend this signal again even without a
    change. Does not affect `/resync` or bridge startup
    (`Runtime.resend_all`) - those deliberately ignore this field, see
    the docstring there."""

    model_config = ConfigDict(frozen=True)

    key: str
    path: str
    kind: str
    title: str
    unit: str
    value: float | bool | str | None
    # When the bridge last watched this value arrive (`Runtime.
    # reported_at_for`), or `None` - the start of the tile's hold-time
    # countdown after a page reload (design 2026-10-01, 3.3).
    reported_at: str | None = None
    exportable: bool
    reason: str | None
    exported: bool
    functional: bool
    resend: bool
    # endpoint/cluster_id (design 2026-09-07, section 7.4): `path` carries
    # the same numbers as "1/59/2", but as text. The UI groups by
    # endpoint and recognizes the battery level by cluster 47 -
    # parsing both from `path` would mean maintaining `matter.paths` a
    # second time, in JavaScript. `endpoint_label` is the human-readable
    # name of that same endpoint ("Button 1"), translated from
    # `profiles.endpoints`; without backfilled device types it reads
    # "Endpoint 1" there.
    endpoint: int
    cluster_id: int
    endpoint_label: str


class DeviceOut(BaseModel):
    """`signal_count`/`exportable_count` say how many signals exist and how
    many of them technically fit a Loxone input (Spec 6.6) - both
    regardless of whether they would actually be exported as a template.
    `next_export_count` is the distinct number
    that the device tile did not show at all until then: how many
    `LoxoneInput`s (including the online signal) the next export would
    actually produce (`export.signals.to_inputs`, filtered on `exported`)
    - for the test template's plug, about 159 signals, 110 exportable, but
    only 6 in the next export (5 functional plus the online signal)."""

    model_config = ConfigDict(frozen=True)

    id: int
    # Which source the device belongs to, and its address there (design
    # 2026-09-11, section 5.3). Not used by the web UI today.
    technology: str
    address: str
    # "thread", "ip", "zigbee" or None - see `profiles/transport.py`. The
    # tile shows a badge only when this is not None.
    transport: str | None
    label: str
    online: bool
    # When something last arrived from this device at all; `None` if
    # nothing has come since the bridge started. `online` alone does not
    # answer the question that stayed open on 8 September 2026: a device
    # that only sends on change and is currently quiet looks exactly there
    # like one from which nothing has come for days.
    last_heard: str | None
    signal_count: int
    exportable_count: int
    next_export_count: int
    # Room and category (device-tab design, 2026-09-05). `room` is the
    # freely chosen name, `None` means "No room". `category` is the id
    # from `profiles.categories.Category` (`socket`, `light`, …), NOT the
    # translated name - the UI sets that itself via
    # `t("web.devices.category." + category)`, so that searching for
    # "Steckdose" or "socket" matches in whichever language is displayed.
    # `category_rank` comes from the same source as the category, instead
    # of maintaining the order a second time in JavaScript.
    room: str | None
    category: str
    category_rank: int
    # Whether the device can blink on request (Identify cluster present);
    # design 2026-10-02, section 9.1.
    identify: bool = False
    # How many configuration values the device brings (design 2026-11-08):
    # the tile offers "Configuration…" only when there is one.
    config_options: int = 0
    # A removal of this device is under way (`DELETE /api/devices/{id}`
    # answered 202), or the latest one failed with `removal_error`. Kept by
    # the bridge, not the page, so a reload or a second tab shows the same
    # state instead of a tile that looks untouched.
    removing: bool = False
    removal_error: str | None = None


class IdentifyRequest(BaseModel):
    on: bool


class CommissioningScanIn(BaseModel):
    """`POST /api/commissioning/scan` - the body is optional. `automatic`:
    the dialog's own scan on opening, skipped within 60 s of the last one."""

    automatic: bool = False


class CommissioningCardIn(BaseModel):
    """`PATCH /api/commissioning/cards/{id}`. A field left out stays as it
    is; `"room": null` clears the room - `model_fields_set` tells the two
    apart."""

    name: str | None = None
    room: str | None = None


class EndpointClustersOut(BaseModel):
    model_config = ConfigDict(frozen=True)

    endpoint: int
    clusters: list[str]


class DeviceExpertOut(BaseModel):
    model_config = ConfigDict(frozen=True)

    technology: str
    transport: str | None
    address: str
    vendor: str | None
    model: str | None
    firmware: str | None
    # `SpecificationVersion` (0/40/21) as a person reads it; `None` for a
    # non-Matter device (design 2026-09-30, 9.3).
    matter_version: str | None = None
    serial: str | None
    endpoints: list[EndpointClustersOut]


class ConfigChoiceOut(BaseModel):
    model_config = ConfigDict(frozen=True)

    # On the option's one scale (`device_config`): what Loxone sends.
    value: float
    label: str


class ConfigOptionOut(BaseModel):
    """One configuration value of a device (design 2026-11-08, section 6).
    `key` is its command key: `POST /api/commands/{key}` sets it."""

    model_config = ConfigDict(frozen=True)

    key: str
    name: str
    title: str
    kind: str
    unit: str
    minimum: float | None
    maximum: float | None
    step: float | None
    choices: list[ConfigChoiceOut]
    # What the device last reported; `None` before it ever did.
    value: float | None
    # A value set but not yet taken by the device - a sleeping battery
    # device takes it when it is next heard.
    pending: float | None
    exported: bool
    # The key of the signal carrying `value`, for the Loxone input.
    signal_key: str | None


class ConfigOptionsOut(BaseModel):
    model_config = ConfigDict(frozen=True)

    options: list[ConfigOptionOut]


class SignalPatch(BaseModel):
    """What can be changed on a signal at all.

    Spec 6.2: the key is the wiring in Loxone. If it were changeable here,
    a click in the UI could silently kill a component in the house dead -
    which is why this model has no `key` field at all. A `key` sent along
    anyway never lands on the object with Pydantic and is accordingly
    never read by `devices.rename_signal`, let alone applied - that is not
    a matter of care in the handler, but one this model makes structurally
    impossible. The reason is Pydantic v2's own default for unknown
    fields, `extra="ignore"` (correction M1, review 2026-09-02: this
    incorrectly said `extra="allow"` as the default - the opposite, which
    would actually keep unknown fields).
    """

    model_config = ConfigDict(frozen=True)

    title: str | None = None
    exported: bool | None = None
    resend: bool | None = None


class DevicePatch(BaseModel):
    """`PATCH /api/devices/{device_id}` - label and room, nothing else.

    Was called `DeviceRename` up to the device-tab design and could only
    do the label; the name has moved along with the capability. Neither
    `technology`/`address` (the device's identity, design 2026-09-11,
    section 4.1) nor `id` belong here, for the same reason as with
    `SignalPatch`: a route cannot accidentally pick up what the model
    does not know about (Pydantic v2 discards unknown fields via
    `extra="ignore"`).

    `None` means "unchanged" - for BOTH fields, as with `SignalPatch`. The
    room therefore needs a second way to REMOVE it: that is the empty
    string `""`, which `Store.set_room` turns into `NULL` via
    `_normalized_room`. A name made of pure whitespace takes the same
    path - it has the same unambiguous meaning and is therefore not worth
    a 422."""

    model_config = ConfigDict(frozen=True)

    label: str | None = None
    room: str | None = None
    # How the device is exported while it belongs to a group (design
    # 2026-11-07, section 2). `None` means "unchanged", like the two above;
    # there is no way back to the stored default, which a member never
    # needs: `group` IS that default.
    group_export: Literal["group", "status", "full"] | None = None


class RoomRename(BaseModel):
    """`POST /api/rooms/rename`.

    The fields are named `from_room`/`to_room` internally because `from`
    is a Python keyword; externally they carry the short names that
    appear in the JSON via `alias`. `populate_by_name` allows both, so a
    test can also build the model directly with the Python names."""

    model_config = ConfigDict(frozen=True, populate_by_name=True)

    from_room: str = Field(alias="from")
    to_room: str = Field(alias="to")


class ControlRange(BaseModel):
    """Limits of a slider, in the unit the UI displays.

    Today only for the color temperature, in Kelvin. The conversion from
    mired happens in the server and not in JavaScript: it is a
    reciprocal, where min and max swap - a trap you don't want to set
    twice (design 2026-09-07, section 5.5)."""

    model_config = ConfigDict(frozen=True)

    min: int
    max: int


class ControlSetting(BaseModel):
    """What the control dialog needs to draw an operated option (design
    2026-12-02, section 3): a slider over the range, or a button per choice.
    `path` is the attribute the current value is read from."""

    model_config = ConfigDict(frozen=True)

    title: str
    kind: str
    unit: str
    minimum: float | None
    maximum: float | None
    step: float | None
    choices: list[ConfigChoiceOut]
    path: str


class CommandOut(BaseModel):
    """A control for `GET /api/devices/{device_id}/controls`.

    Deliberately carries only what a click needs - the key to trigger it
    and the slug as a label. `takes_value` tells the UI whether a
    simple button is enough (e.g. `on`) or a slider is needed (e.g.
    `level`).

    `control` says WHICH control should be built (`none`,
    `percent`, `kelvin`, `hue_sat`, `unknown`) - see
    `profiles.table.command_control`. `takes_value` continues to exist
    alongside it because it answers something different: whether the
    EXPORT produces an analog or digital output."""

    model_config = ConfigDict(frozen=True)

    key: str
    slug: str
    takes_value: bool
    control: str
    range: ControlRange | None = None
    # Set for `control: setting` only.
    setting: ControlSetting | None = None


class ControlsOut(BaseModel):
    """Response of `GET /api/devices/{device_id}/controls`.

    `hidden_raw_commands` (review fix Minor #4, 2026-09-02): how many of
    the device's commands were filtered out because `profiles.table.
    command_slug` does not know them (see `CommandOut` above and the
    route's docstring). The filter itself remains correct - a button with
    no recognisable meaning would be useless -, but without this number
    an unknown command vanishes without a trace for a person diagnosing a
    foreign device. With it, the UI can say: "N more commands present but
    not named" instead of silently showing nothing."""

    model_config = ConfigDict(frozen=True)

    commands: list[CommandOut]
    hidden_raw_commands: int


class OutputOut(BaseModel):
    """One virtual output as the web UI's "Outputs" part shows it (design
    2026-09-24, 4.5). `functional` places it - open at the top or in the
    expert block - and comes from the store's rule unchanged; `exported` is
    what the next template carries."""

    model_config = ConfigDict(frozen=True)

    key: str
    slug: str
    title: str
    exported: bool
    functional: bool


class OutputPatch(BaseModel):
    """Only the export flag can change. The key is the wiring in Loxone
    (Spec 6.2) - like `SignalPatch`, this model has no field for it."""

    model_config = ConfigDict(frozen=True)

    exported: bool


class GroupIn(BaseModel):
    """Body of `POST /api/groups`.

    `member_ids` is required and must not be empty: the first member fixes
    the group's category (design 2026-09-10, section 2).
    """

    model_config = ConfigDict(frozen=True)

    label: str
    member_ids: list[int]
    room: str | None = None


class GroupPatch(BaseModel):
    """Body of `PATCH /api/groups/{id}` - label and room, both optional."""

    model_config = ConfigDict(frozen=True)

    label: str | None = None
    room: str | None = None


class GroupMembersIn(BaseModel):
    """Body of `PUT /api/groups/{id}/members` - the COMPLETE list.

    Not add/remove: the group's command list is recomputed after every
    change anyway, and two single removals would pass through an
    intermediate state nobody asked for (design 5).
    """

    model_config = ConfigDict(frozen=True)

    member_ids: list[int]


class GroupOut(BaseModel):
    """A group for the WebUI. `member_labels` travels with `member_ids` so
    a tile can name its members without one request per member."""

    model_config = ConfigDict(frozen=True)

    id: int
    label: str
    room: str | None
    category: str
    member_ids: list[int]
    member_labels: list[str]
    command_count: int


class GroupControlsOut(BaseModel):
    """Response of `GET /api/groups/{id}/controls`.

    `seed_device_id`/`seed_device_label` name the member the sliders'
    initial values were read from. A group has no state of its own, and
    the lamp-controls design ruled out showing a slider with no initial
    value at all - so the number is shown and attributed rather than
    presented as the group's (design 5). Both are `None` for an empty
    group.
    """

    model_config = ConfigDict(frozen=True)

    commands: list[CommandOut]
    hidden_raw_commands: int
    seed_device_id: int | None
    seed_device_label: str | None


class ValueIn(BaseModel):
    """Body of `POST /api/commands/{key}` and `POST /api/signals/{key}/write`
    - the same string value that `/cmd/{key}/{value}` (Phase 4)
    accepts as a path segment. One value, one type, in both places (Spec 4.2)."""

    model_config = ConfigDict(frozen=True)

    value: str


# Anything that is NOT a digit, whitespace, or hyphen makes the value a
# QR payload (`MT:...`, base38). A hyphen INSIDE it carries meaning
# and must not be dropped - which is why this pattern decides first, before
# anything is stripped at all.
#
# This rule exists TWICE: here and as `isPairingQrCode`/
# `normalizePairingCode` in `web/app.js`. That is deliberate - there the
# UI formats while typing, here the route normalizes for
# EVERY caller. Whoever changes one of the two versions changes the other.
_COMMISSION_QR_PAYLOAD = re.compile(r"[^0-9\s-]")
_COMMISSION_CODE_SEPARATORS = re.compile(r"[\s-]")


class DiscriminatorIn(BaseModel):
    """The discriminator the browser decoded from the pairing code (design
    2026-09-22, section 4): 4 bits from a manual code, 12 from a QR payload.
    Only for showing progress - commissioning itself never depends on it."""

    model_config = ConfigDict(frozen=True)

    value: int = Field(ge=0, le=4095)
    kind: Literal["short", "long"]

    @model_validator(mode="after")
    def _short_fits_four_bits(self) -> DiscriminatorIn:
        if self.kind == "short" and self.value > 15:
            raise ValueError("a short discriminator has four bits")
        return self


class CommissionRequest(BaseModel):
    """`POST /api/devices/commission` - the pairing code from the device or
    its packaging (spec 7.1). Two forms: the numeric code (11 digits,
    printed on the device as `1234-567-8901`, more rarely 21 digits) or
    the text behind the QR code (`MT:...`).

    `code` is normalized on arrival, see `_strip_separators`.

    `thread_dataset` is optional: only Thread devices need it, and only
    before `commission_with_code` is even attempted (see
    `BridgeMatterClient.commission_with_code` - without a prior
    `set_thread_dataset` call a Thread device fails with "Required
    network information not provided").
    """

    model_config = ConfigDict(frozen=True)

    code: str
    thread_dataset: str | None = None
    # Room (device-tab design, 2026-09-05, section 6.7): optional, because
    # a device without a chosen room lands under "No room" and can be
    # assigned one at any later time. If commissioning fails, no device is
    # created and therefore no room either.
    room: str | None = None
    # The discriminator the browser decoded from the same code (design
    # 2026-09-22, section 4/5.2) - only for showing progress in
    # `CommissioningTracker`, never consulted by commissioning itself. A
    # code the browser could not decode sends none, and the `found`/
    # `connected` phases then stay out (section 5.2).
    discriminator: DiscriminatorIn | None = None

    @field_validator("code")
    @classmethod
    def _strip_separators(cls, value: str) -> str:
        """Accepts the code exactly as it appears on the device.

        There it appears grouped - `1234-567-8901` - and that is exactly how
        everyone types it. On the way to the Matter stack no one else
        strips the separators: `api.devices` passes the value unchanged to
        `BridgeMatterClient.commission_with_code`, and
        `MatterClient.commission_with_code` likewise puts it unchanged into
        the WebSocket command (checked against the installed version,
        `matter_server/client/client.py:140`).

        The validator ONLY NORMALIZES, it does not validate (design
        section 8): the Matter stack decides which forms are valid.
        If the rule lived here, this bridge could reject a code
        that the stack would have accepted - with no way around it.
        Stripping separators is lossless, a length rule
        would be a gamble.
        """
        text = value.strip()
        if _COMMISSION_QR_PAYLOAD.search(text):
            return text
        return _COMMISSION_CODE_SEPARATORS.sub("", text)


class ExportDeviceOut(BaseModel):
    """A device in the response of `GET /api/export/preview`.

    Mirrors the output of `loxmatter export` on the command line
    (`cli.py`) as numbers instead of terminal lines: `inputs` and
    `commands` are the number of objects that would result in the two
    template files, `skipped` the signals that produce no Loxone input
    (lists, structs, text, null values - Spec 6.6), regardless of the
    `exported` flag. `viu_filename`/`vo_filename` are the same names that
    also end up in the ZIP of `GET /api/export/download` (`filename_for`)
    - so the UI can already show which files will be produced before the
    download.

    `hidden_count`: how many of this device's signals the signal
    list hides by default in the collapsed "expert" block, because
    `profiles.relevance.is_functional` does not classify them as intended
    (`StoredSignal.functional`) - regardless of whether they would be
    technically exportable. For the test template's plug, that is 154 of
    159 signals."""

    model_config = ConfigDict(frozen=True)

    device_id: int
    label: str
    viu_filename: str
    vo_filename: str
    inputs: int
    commands: int
    skipped: int
    hidden_count: int


class ExportGroupOut(BaseModel):
    """A group in the response of `GET /api/export/preview` (final fix
    pass, review finding Important #1) - the group counterpart of
    `ExportDeviceOut`, stripped to what actually applies to a group.

    A group has no signals of its own (`api.groups`'s module docstring:
    it is driven, never read), so it produces no VIU template and none of
    `ExportDeviceOut`'s `inputs`/`skipped`/`hidden_count` describe
    anything real for it - there is nothing to leave at zero, the
    concepts themselves do not apply, so the fields are simply absent
    rather than present-and-meaningless. Only `vo_filename`/`commands`
    survive: the same two things `api.export.download` actually writes
    for a group (`filename_for(..., kind="g")`, `to_group_outputs`).
    Before this fix, the preview never mentioned groups at all even
    though a download always bundles every group's template alongside
    whatever devices it writes - the preview's file list therefore always
    undercounted what the ZIP actually contained."""

    model_config = ConfigDict(frozen=True)

    group_id: int
    label: str
    vo_filename: str
    commands: int
    # hidden_count (Task 6): signals and commands the expert area withholds
    # from this export - a group has no signals, so this counts commands
    # only (`api.export._group_preview`). Defaults to 0 so existing
    # callers/tests that build this model without it keep working.
    hidden_count: int = 0


class ExportPreviewOut(BaseModel):
    """Response of `GET /api/export/preview` - a pure preview, no
    write access (see `api.export.preview`).

    `groups` (final fix pass, review finding Important #1): every group
    that has at least one command, i.e. every group `download` would
    actually write a `VO_g*.xml` for. An emptied group (design 4.3) has
    nothing to export and is left out here exactly as `download` skips
    writing a file for it."""

    model_config = ConfigDict(frozen=True)

    devices: list[ExportDeviceOut]
    groups: list[ExportGroupOut]
    system_files: list[str]


class CapabilityOut(BaseModel):
    """One chip of the export overview (`export.capabilities.Capability`).
    `key` is translated by the web UI; `None` means "not in the table",
    and `label` is then shown as it is."""

    model_config = ConfigDict(frozen=True)

    key: str | None
    label: str


class OverviewMemberOut(BaseModel):
    """A group member in `GET /api/export/overview`.

    `inputs`/`outputs` are what the member would export on its own in full,
    whatever its `mode`: the web UI shows the inputs for `status` and both
    for `full`, and needs them before the user picks a mode."""

    model_config = ConfigDict(frozen=True)

    device_id: int
    label: str
    mode: str
    inputs: list[CapabilityOut]
    outputs: list[CapabilityOut]
    changed_since_export: bool


class OverviewGroupOut(BaseModel):
    model_config = ConfigDict(frozen=True)

    group_id: int
    label: str
    category: str
    outputs: list[CapabilityOut]
    output_count: int
    changed_since_export: bool
    members: list[OverviewMemberOut]


class OverviewDeviceOut(BaseModel):
    model_config = ConfigDict(frozen=True)

    device_id: int
    label: str
    category: str
    technology: str
    transport: str | None
    inputs: list[CapabilityOut]
    outputs: list[CapabilityOut]
    input_count: int
    output_count: int
    changed_since_export: bool


class OverviewRoomOut(BaseModel):
    """A room of the export overview; `name` `None` is "no room", always
    the last one."""

    model_config = ConfigDict(frozen=True)

    name: str | None
    groups: list[OverviewGroupOut]
    devices: list[OverviewDeviceOut]


class OverviewTotalsOut(BaseModel):
    """`devices`: devices with Loxone objects of their own, group members
    with `status` or `full` included. `inputs`/`outputs`: the objects the
    templates would hold, online inputs and paired on/off outputs counted
    as the template writes them. `via_group`: members switched only
    through their group. `changed`: groups and devices changed since their
    last export."""

    model_config = ConfigDict(frozen=True)

    groups: int
    devices: int
    inputs: int
    outputs: int
    via_group: int
    changed: int


class ExportOverviewOut(BaseModel):
    """`GET /api/export/overview` (design 2026-11-07, section 3)."""

    model_config = ConfigDict(frozen=True)

    rooms: list[OverviewRoomOut]
    totals: OverviewTotalsOut


class ExportStatusOut(BaseModel):
    """A device in the response of `GET /api/export/status`.

    `exported_at` is `None` as long as a device has never been exported
    via `GET /api/export/download` (API) or `loxmatter export` (CLI) -
    both write the same timestamp into the same database (see
    `model.store.Store.mark_exported`). `changed_since_export` is also
    `True` in that case: without a previous export there is nothing the
    current state could be unchanged against."""

    model_config = ConfigDict(frozen=True)

    device_id: int
    label: str
    exported_at: str | None
    changed_since_export: bool


class GroupExportStatusOut(BaseModel):
    """A group in the response of `GET /api/export/status` (final fix
    pass, review finding Important #1) - the group counterpart of
    `ExportStatusOut`, riding along in the SAME response list as a
    differently-shaped entry rather than under a second top-level key:
    `GET /api/export/status` is pinned to answer with a list, not an
    object (`tests/api/test_devices.py`,
    `test_patching_the_room_does_not_make_the_device_pending`).

    `group_id`, never `device_id`: a device counter and a group counter
    both start at 1 (`ProjectSyncEntryOut.owner_kind`'s docstring records
    the same collision for the project-sync plan), so a group's id needs
    its own field rather than borrowing the device one. `exported_at`/
    `changed_since_export` mean exactly what they mean on
    `ExportStatusOut` - see `model.store.Store.mark_group_exported` and
    `model.store.changed_since_export`."""

    model_config = ConfigDict(frozen=True)

    group_id: int
    label: str
    exported_at: str | None
    changed_since_export: bool


class BridgeSettingsOut(BaseModel):
    """Response of `GET`/`PATCH /api/settings` (device dashboard design,
    section 4). `bridge_ip`/`saved_at` are `None` as long as no one has
    set up the connection to the Miniserver - the case in which the UI
    disables the export button on every device card."""

    model_config = ConfigDict(frozen=True)

    bridge_ip: str | None
    udp_port: int
    listen_port: int
    saved_at: str | None
    miniserver_ip: str | None
    # Only a `PATCH` that set an address probes it; `GET` never does.
    miniserver_check: MiniserverCheckOut | None = None


class MiniserverCheckOut(BaseModel):
    """What `PATCH /api/settings` found at the Miniserver's address
    (`loxone.probe`). `message` is already translated: the UI shows it as
    it is."""

    model_config = ConfigDict(frozen=True)

    found: bool
    serial: str | None
    firmware: str | None
    message: str


class BridgeSettingsIn(BaseModel):
    """Body of `PATCH /api/settings`. `bridge_ip` and the ports are sent
    together, no partial update: they belong together functionally (the
    same virtual connection), a partial update could otherwise leave a valid
    IP paired with a now-wrong port. `min_length=1` on `bridge_ip` yields
    422 for an empty field, without a dedicated validator.

    `miniserver_ip` is the one exception (design 2026-09-25, section 7): a
    body **without** it keeps the stored address, because a browser tab
    still running the previous version's `app.js` sends none. `null` or an
    empty string clears it."""

    model_config = ConfigDict(frozen=True)

    bridge_ip: str = Field(min_length=1)
    udp_port: int
    listen_port: int
    miniserver_ip: str | None = None


class ProjectSyncEntryOut(BaseModel):
    """A row in the diff plan of `POST /api/export/project-sync` (design
    section 5/7). `changes` is always empty outside of
    `status == "updated"`.

    `owner_kind` (design 2026-09-10, section 8) is `"device"` or
    `"group"` - carried through unchanged from `PlanEntry.owner_kind`
    because a group and a device can share the same `device_id` (both
    counters start at 1). The WebUI groups entries into per-owner cards
    (`projectSyncGroupedEntries` in `app.js`); without this field it keys
    that grouping on `device_id` alone and a group's outputs land inside
    the same-numbered device's card, mislabelled with the device's name
    (devices are planned first, so the device's label wins the merge).

    `target_room` (design 2026-09-29, section 7) is the title of the Loxone
    room a new entry goes into, `None` when it keeps its neighbour's room."""

    model_config = ConfigDict(frozen=True)

    kind: str
    device_id: int
    device_label: str
    owner_kind: str
    key: str
    title: str
    status: str
    changes: dict[str, list[str]]
    target_room: str | None = None


class ProjectSyncMiniserverOut(BaseModel):
    """A Miniserver found in the uploaded project file
    (`projectsync.index.MiniserverCandidate`) - fills the selection field
    in the WebUI when the file configures more than one (user request:
    select the desired Miniserver instead of typing its IP by hand)."""

    model_config = ConfigDict(frozen=True)

    title: str
    int_addr: str


class ProjectSyncRoomOut(BaseModel):
    """One loxmatter room a new entry needs, and what the sync does with it
    (`projectsync.rooms.RoomAssignment`, design 2026-09-29, section 7)."""

    model_config = ConfigDict(frozen=True)

    name: str
    status: str
    loxone_title: str | None


class ProjectSyncRoomDifferenceOut(BaseModel):
    """An owner whose objects all sit in one Loxone room other than
    loxmatter's (design 2026-11-08, section 3). `owner` is `device:5` or
    `group:2`, the key `decisions.rooms` answers by. `loxone`/`loxmatter`
    are `None` for "no room"."""

    model_config = ConfigDict(frozen=True)

    owner: str
    label: str
    loxone: str | None
    loxmatter: str | None
    preselect: str


class ProjectSyncNameDifferenceOut(BaseModel):
    """An owner whose Loxone container carries another name than
    loxmatter's label (design 2026-11-08, section 3)."""

    model_config = ConfigDict(frozen=True)

    owner: str
    loxone: str
    loxmatter: str
    preselect: str


class ProjectSyncSplitRoomsOut(BaseModel):
    """An owner whose objects Loxone spreads over several rooms - shown,
    never changed (design 2026-11-08, section 3)."""

    model_config = ConfigDict(frozen=True)

    owner: str
    label: str
    loxmatter: str | None
    rooms: list[str]


class ProjectSyncLinkOut(BaseModel):
    model_config = ConfigDict(frozen=True)

    title: str
    page: str


class ProjectSyncOrphanOut(BaseModel):
    """The orphaned objects of one owner (design 2026-11-08, section 5).
    `prefix` (`d8`) is what `decisions.delete` names; `reason` is
    `removed`, `via_group` or `signal_dropped`."""

    model_config = ConfigDict(frozen=True)

    prefix: str
    label: str
    reason: str
    group_labels: list[str]
    titles: list[str]
    links: list[ProjectSyncLinkOut]
    delete_by_default: bool


class ProjectSyncPlanOut(BaseModel):
    """Response of `POST /api/export/project-sync` - plan and the patched
    file in one response (design section 4/7): no second server round
    trip, the "confirm" step is purely client-side.

    **Two response shapes** (user request after the review): if the file
    carries more than one Miniserver and none was selected, the endpoint
    returns, instead of a plan, `needs_miniserver_selection=True` plus
    `available_miniservers` - all other fields then stay empty/`None`.
    The WebUI shows a selection field instead of the plan in this case
    and requests again with the same file (already present in the
    browser, no repeated file dialog) and the chosen `miniserver_ip`."""

    model_config = ConfigDict(frozen=True)

    needs_miniserver_selection: bool = False
    available_miniservers: list[ProjectSyncMiniserverOut] = Field(default_factory=list)
    entries: list[ProjectSyncEntryOut] = Field(default_factory=list)
    rooms: list[ProjectSyncRoomOut] = Field(default_factory=list)
    has_changes: bool = False
    patched_base64: str | None = None
    room_differences: list[ProjectSyncRoomDifferenceOut] = Field(default_factory=list)
    name_differences: list[ProjectSyncNameDifferenceOut] = Field(default_factory=list)
    split_rooms: list[ProjectSyncSplitRoomsOut] = Field(default_factory=list)
    orphans: list[ProjectSyncOrphanOut] = Field(default_factory=list)
    # Whether the decisions sent along were stored in loxmatter (`apply`).
    applied: bool = False


class ResendIntervalOut(BaseModel):
    """Response of `GET`/`PATCH /api/settings/resend-interval` (periodic
    resend design, 2026-09-04, section 5)."""

    model_config = ConfigDict(frozen=True)

    interval_seconds: float


class ResendIntervalIn(BaseModel):
    """Body of `PATCH /api/settings/resend-interval`. `gt=0` catches a
    non-positive value here already (422 without a dedicated validator);
    the actual lower bound (`MIN_RESEND_INTERVAL_SECONDS`) is checked by
    `ResendSettingsStore.set_interval_seconds` itself, see there."""

    model_config = ConfigDict(frozen=True)

    interval_seconds: float = Field(gt=0)


class FirmwareOfferOut(BaseModel):
    model_config = ConfigDict(frozen=True)

    version: int
    version_string: str
    release_notes_url: str | None
    source: str


class FirmwareDeviceOut(BaseModel):
    """One row of the update overview (design 2026-09-30, 9.1)."""

    model_config = ConfigDict(frozen=True)

    device_id: int
    label: str
    room: str | None
    technology: str
    matter_version: str | None
    installed: str | None
    # `None` when the source cannot tell (a Zigbee device in stage 1).
    online: bool | None
    state: str
    progress: int | None
    offer: FirmwareOfferOut | None
    checked_at: str | None
    check_error: str | None
    job_error: str | None
    # 1-based place in the update queue; None when not queued.
    queue_position: int | None


class FirmwareCheckOut(BaseModel):
    model_config = ConfigDict(frozen=True)

    running: bool
    checked: int
    total: int


class FirmwareQueueOut(BaseModel):
    model_config = ConfigDict(frozen=True)

    device_ids: list[int]
    active: bool
    # Already translated; None while the queue is not halted.
    halted_reason: str | None


class FirmwareOverviewOut(BaseModel):
    model_config = ConfigDict(frozen=True)

    supported: bool
    daily_check_enabled: bool
    # UTC; None while the daily check is switched off.
    next_check_at: str | None
    last_checked_at: str | None
    check: FirmwareCheckOut
    updating_device_id: int | None
    queue: FirmwareQueueOut
    devices: list[FirmwareDeviceOut]


class FirmwareQueueIn(BaseModel):
    device_ids: list[int]


class FirmwareInstallIn(BaseModel):
    software_version: int


class FirmwareSettingsIn(BaseModel):
    daily_check_enabled: bool
