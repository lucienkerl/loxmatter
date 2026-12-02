# Matter Thermostats

Date: 2 December 2026. Extends "Configuration Values a Device Brings Along"
(2026-11-08), whose section 3 left Matter for later.

## 1. What happened

An IKEA LILJEBAGGE radiator thermostat was commissioned and offered nothing
to control. Read from matter-server (node 59, endpoint 1, firmware 1.1.0):

- device type 0x0301, clusters 3, 29, 513, 516 and 0x117CFC01;
- 513: LocalTemperature (0) 2020, OccupiedHeatingSetpoint (18) 1800, limits
  500 to 3500, SystemMode (28) 4, RunningState (41), feature map 385
  (heating, schedules, presets), AcceptedCommandList [0, 5, 6, 254];
- no PIHeatingDemand (8), no RemoteSensing (26), no Switch cluster (59);
- an empty client list, so it cannot read a sensor of another device.

There is therefore no valve position to read or write, no button event, and
no way to give it an external sensor. What it has is a setpoint and a mode,
both attributes.

## 2. The design

`matter/thermostat.py` turns the two attributes into `ConfigOption`s:
`setpoint` (°C, limits from the device) and `heating_mode` (0 off, 4 heat,
the raw values, so reading and write are the same number). Everything behind
it - key, `/cmd`, dialog, export - is the existing option path.

- **`operated`.** A setpoint is not set once but all the time. The new flag
  on the option preselects its output and its reading for export.
- **Write path.** `BridgeMatterClient.send` writes the attribute for a
  negative command ID. matter-server reports a refusal as a status in its
  answer; that becomes a `DeviceUnreachableError` (502).
- **40 s instead of 10 s.** The valve polls every 10 s when idle. First 25 s,
  until a write took 26 s on the device and was reported as failed.
- **Newest value wins.** An option write has a slot in the command gate.
- **Heating only.** A thermostat that also cools gets no options.
- **`clusters.yaml`** names cluster 513 and scales temperature and setpoint.
  Zigbee thermostats share the cluster and get the same scale: the ZCL
  counts in centidegrees too.

An external sensor is used in Loxone: setpoint = wanted + (temperature at the
valve - external temperature), within the device's limits.

## 3. The control dialog

Amended on the same day, after the first use: the user looked for the two
values among the device's commands, not under "Configuration…". An operated
option is therefore a control (`control: setting`): a slider over the
device's range, or a button per choice, starting at the reported value. It
is left out of the configuration dialog. A value the device refuses goes
back to the reported one.

`Store.refresh_signals` runs when a source attaches, so a cluster named in
an update reaches the signals of devices commissioned earlier.

## 4. On hardware (2 December 2026)

Writes of setpoint and mode were accepted by the LILJEBAGGE. A setpoint
change reported SetpointChangeSource 0 (manual), presumably its + button.
Cluster 0x117CFC01 is IKEA's valve calibration (matterjs-server,
`custom-clusters/src/clusters/ikea.ts`). Firmware 1.1.6 has the same
attribute and command lists as 1.1.0: no valve position, no button event.
