# Presence Falls Back to 0 When Its Sensor Goes Offline

Design, 10 December 2026. A motion or presence sensor that can no longer be
heard reports no presence: its occupancy goes to 0 in Loxone, and only the
next presence the sensor actually tells brings it back.

## 1. What Happened

On 10 December 2026 the maintainer found that a motion sensor which went
offline while it reported presence left the 1 standing in Loxone. Nothing
ever replaced it: the bridge sends a value when the device reports one, and
a device that is gone reports nothing. The light the presence block drove
stayed on.

`d<id>_online` already went to 0 at the same moment. Wiring it into every
presence block by hand would work, but nobody expects to, and the
occupancy input on its own says something false.

## 2. What Counts as Presence

Every presence a source knows reaches the runtime on one path,
OccupancySensing `occupancy` (`<endpoint>/1030/0`): Matter occupancy
sensors, Zigbee OccupancySensing, IAS motion zones (`translate.py` folds
the motion bit into occupancy), the TRADFRI motion sensor's `on`/`off`, and
zigbee2mqtt's `occupancy` and `presence` (`herdsman/properties.py`). So the
fallback is keyed on that path and needs no list of device models.

## 3. When a Sensor Counts as Offline

No new timer. The bridge already decides reachability, and the fallback
follows that decision:

- **Zigbee:** `zigbee/availability.py`, ZHA's own thresholds - six hours
  without any message for a battery device, two hours (plus two pings) for
  a mains device, and every device at once when the stick is lost.
- **Matter:** matter-server's `available`, which drops when the node's
  subscription fails.

A per-device, shorter timeout was considered and left out: a presence
sensor reports on change, so silence while someone sits still is not a
fault, and only the device's whole silence - which availability already
measures - says it is gone.

## 4. Design

### 4.1 The runtime takes the presence back

`Runtime.set_online(device, False)` sends `d<id>_online` and then, for every
occupancy signal of the device whose cached value is not 0, caches 0 and
sends it (observers are told too). Cached, so `resend_all` after a
Miniserver restart restores the 0, not the stale 1.

The same fallback applies, cache only, to a snapshot of an offline device
when seeding at startup, and in `on_node_snapshot`, where it is sent like
any other changed known signal.

Coming back online restores nothing: the old value is not news.

### 4.2 Zigbee: the remembered presence stays out

zigpy's attribute cache still holds the 1 after the outage. The first
message a returning sensor sends is often a battery report, and a delivery
built from the cache - a whole snapshot after a reconnect in particular -
would put the 1 straight back.

The availability checker therefore tells the source (`note_offline`) before
it tells the handler. Until the device reports something on a presence
cluster (OccupancySensing, IAS Zone, the TRADFRI output OnOff) or the
zigbee2mqtt library has news for it, `_deliver` leaves its occupancy paths
out. The first presence it does report goes out even if zigpy's value did
not change - Loxone holds 0, not that value. A device offline at startup is
marked the same way by `_seed_baseline`.

### 4.3 Matter: a returning node is seeded

matter-server reports an attribute only when its value changed. A sensor
still occupied after its outage would leave Loxone at 0. `BridgeMatterClient`
remembers nodes reported unavailable and, when one returns, owes it a
snapshot (`_seed_pending`), which `on_node_snapshot` sends as changed values.

## 5. Not in Scope

- A configurable timeout per device (see section 3).
- Other signals of an offline device keep their last value. A temperature
  from an hour ago is old, not false; a presence from an hour ago is false.
