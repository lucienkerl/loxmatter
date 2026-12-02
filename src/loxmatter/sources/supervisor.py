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

"""Keeps the connection to a device source alive.

On 8 September 2026 the websocket to matter-server died, and loxmatter did
not reconnect - it did not even notice. From the outside everything looked
healthy: the web UI answered, the heartbeat kept pulsing, diagnostics
reported "Connected". In fact no device value arrived any more, and every
Loxone command failed with 502. The only way out was a restart of the
container, and the same thing happened a second time that same evening.

This module deliberately does NOT live in the client: rebuilding the
connection needs `Store` and `Runtime`, and a client that knows half the
application would be the worse boundary. The client only reports that the
connection is gone (`wait_for_link_loss`); what has to happen afterwards is
this layer's knowledge.

Moved from `matter/supervisor.py` on 11 September 2026 (design device source
boundary, section 3.3): nothing in it was Matter-specific except the type of
its argument, and a second source needs the same guarantees.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from functools import partial

from loxmatter.loxone.runtime import Runtime
from loxmatter.model.store import Store
from loxmatter.sources import DeviceSource

logger = logging.getLogger(__name__)

BACKOFF_START_SECONDS = 1.0
BACKOFF_MAX_SECONDS = 60.0


async def attach(source: DeviceSource, store: Store, runtime: Runtime) -> int:
    """Binds an existing connection to the store and the runtime.

    Exactly the sequence that, until 8 September 2026, lived only in
    `cli.serve()`. Bundling it here is not tidying-up work: startup and
    reconnect MUST do the same thing, otherwise they drift apart - and that
    only shows up once something is missing after a reconnect that was
    taken for granted at startup.

    `resend_all()` at the end is the actual gain. The existing guarantee
    "a restart of the bridge behaves like /resync" (spec 6.4) thereby
    applies to a reconnect as well: Loxone gets the complete state back,
    instead of being stuck on whichever values happened to be the last ones
    before the link dropped.

    Returns the number of backfilled commands - `cli.serve()` reports them
    on the console at startup, the supervisor logs them. A `typer.echo`
    does not belong here: this module also runs when nobody is looking at a
    terminal.

    `runtime.start()` DELIBERATELY does not belong here. It starts the
    heartbeat and resend loops, and those are meant to outlast an outage,
    not to begin anew with it.
    """
    await source.subscribe(partial(store.device_id_for, source.technology), runtime)
    snapshots = await source.snapshots()
    store.refresh_signals(snapshots)
    await runtime.seed_from_snapshot(snapshots)
    store.backfill_device_types(snapshots)
    store.backfill_network_features(snapshots)
    store.backfill_basic_information(snapshots)
    store.backfill_matter_spec_version(snapshots)
    gained: int = store.backfill_commands(snapshots)
    await runtime.resend_all()
    return gained


def _failure_identity(exc: BaseException) -> tuple[str, str]:
    """What makes two failed attempts "the same failure" for the log: the
    exception's type and its text, and those of its cause.

    The cause is part of it because a source reports its own failures in
    its own words - `ZigbeeUnavailableError` carries a translated sentence -
    while what actually went wrong, `FileNotFoundError` against `EBUSY`,
    sits one level down."""
    cause = exc.__cause__
    described = f"{type(exc).__name__}: {exc}"
    if cause is not None:
        described += f" <- {type(cause).__name__}: {cause}"
    return type(exc).__name__, described


async def supervise(
    source: DeviceSource,
    store: Store,
    runtime: Runtime,
    *,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    backoff_start: float = BACKOFF_START_SECONDS,
    backoff_max: float = BACKOFF_MAX_SECONDS,
) -> None:
    """Rebuilds the connection after every breakdown - endlessly.

    **Without a give-up limit**, and that is a decision: a bridge that
    gives up after ten attempts is worse than one that keeps knocking every
    sixty seconds. matter-server can be gone for arbitrarily long - an
    update, a restart of the host, a container that only comes up after the
    network - and nobody is standing by to help along by hand.

    `sleep` is injectable so that the tests can MEASURE the waiting times
    instead of sitting them out. A test that sleeps for eight seconds gets
    skipped as "slow" at the next rework and then checks nothing at all.
    """
    while True:
        try:
            # Read BEFORE the wait, because the wait is what changes it. A
            # source that was never connected - every Zigbee source, whose
            # first connect this loop performs (see `cli._run`) - returns
            # from `wait_for_link_loss()` at once, and announcing that as a
            # lost connection put a WARNING into the log on every start of
            # every installation with a stick, before anything had failed.
            was_connected = source.connected
            await source.wait_for_link_loss()
            if was_connected:
                logger.warning("connection of source %s lost - rebuilding it", source.technology)
            else:
                logger.info("source %s is not connected yet - connecting it", source.technology)
        except asyncio.CancelledError:
            raise
        except Exception:
            # A module built against silent failure must not fail silently
            # itself: without this `except`, `supervise()` would end here
            # without comment, nobody would restart it, and the bridge would
            # be deaf again without reporting it - exactly the state of
            # 8 September 2026.
            #
            # It waits `backoff_max`, NOT `backoff_start`: an error at this
            # point is not a connection problem (the inner loop below catches
            # those), but most likely a programming error. Repeating it in a
            # tight loop does not fix it, it only fills the log and buries
            # everything next to it.
            logger.exception("supervisor: unexpected error while waiting for the breakdown")
            await sleep(backoff_max)
            continue
        delay = backoff_start
        # The failures of THIS outage already logged with their traceback,
        # by `_failure_identity`. Cleared by starting a new outage.
        explained: set[tuple[str, str]] = set()
        attempt = 0
        while True:
            try:
                await source.connect()
                gained = await attach(source, store, runtime)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                # Every cause should trigger the same backoff: an unreachable
                # matter-server is just as much a reason to try again as a state
                # error during the rebuild. A narrower exception would let one of
                # these cases slip through unnoticed (ruff no longer flags the broad
                # `except Exception` as blind thanks to the `exc_info=exc` below - a
                # `noqa: BLE001` would be unused here and would make `ruff check`
                # fail).
                # The traceback MUST go into the log: otherwise a state error in
                # `attach()` repeats every few seconds as the same line without a
                # cause - and on 8 September 2026 that was exactly the reason why
                # nobody found the actual cause of the outage.
                #
                # But once per distinct failure, not once per attempt. A Zigbee
                # stick that is unplugged fails the same way every 60 s for as
                # long as it stays out, and a full traceback each time pushed
                # everything else out of the System tab's 500-line ring within
                # hours - the warm-up and firmware lines included. The first
                # occurrence of a failure carries its traceback; a repeat of
                # the same one is a single line that says it is a repeat, so
                # the cause is still one scroll up, and a DIFFERENT failure in
                # the same outage gets its own traceback again.
                attempt += 1
                identity = _failure_identity(exc)
                if identity in explained:
                    logger.warning(
                        "rebuild of source %s failed again, attempt %d (%s) - "
                        "next attempt in %.0f s",
                        source.technology,
                        attempt,
                        exc,
                        delay,
                    )
                else:
                    explained.add(identity)
                    logger.warning(
                        "rebuild of source %s failed (%s) - next attempt in %.0f s",
                        source.technology,
                        exc,
                        delay,
                        exc_info=exc,
                    )
                await sleep(delay)
                delay = min(delay * 2, backoff_max)
            else:
                logger.info(
                    "connection of source %s restored (%d commands backfilled)",
                    source.technology,
                    gained,
                )
                break
