# Run it under systemd

The units in `deploy/` are systemd user units of the dedicated `nightcrew` user. Nothing installs them for you.

Deploy a new build only between nights: a checkpoint saved by an older build parks as workflow_changed.

| Unit | What it does |
|---|---|
| `night-crew.service` | Runs one night, with restart rules, a memory ceiling and a lower CPU and disk share |
| `night-crew-watchdog.timer` | Runs the Watchdog every minute while the crew runs, and stops with it |
| `night-crew-watchdog.service` | One heartbeat check |
| `night-crew-down.service` | Runs once from `OnFailure=` when the crew unit has failed for good, and writes the crew-down record |
| `night-crew-boot.service` | At boot, starts the crew only when an interrupted night is waiting |

**Node.** The `nightcrew` user installs its own Node 22.18 at `~/.local/bin/node` and checks its checksum against the
`SHASUMS256.txt` of the release. The units run only that file, never the system Node. If it is missing, the crew unit
fails with `203/EXEC`, and the journal says so. There is no fallback.

**Install,** once, from the owner's account:

```sh
sudo loginctl enable-linger nightcrew      # its user manager runs from boot, without a login
sudo machinectl shell nightcrew@           # a shell of nightcrew with its user manager
```

Without `machinectl`, use `sudo -iu nightcrew` and then `export XDG_RUNTIME_DIR=/run/user/$(id -u)`, so that
`systemctl --user` reaches that user's manager.

Then, as `nightcrew`, with the crew checked out and built in `~/night-crew`:

```sh
ls -l ~/.local/bin/node && ~/.local/bin/node --version     # v22.18.0
install -d -m 700 ~/.config/night-crew
install -m 600 /dev/null ~/.config/night-crew/env           # then add the variables of .env.example
systemctl --user link ~/night-crew/deploy/night-crew.service ~/night-crew/deploy/night-crew-watchdog.timer \
  ~/night-crew/deploy/night-crew-watchdog.service ~/night-crew/deploy/night-crew-down.service \
  ~/night-crew/deploy/night-crew-boot.service
systemctl --user daemon-reload
systemctl --user enable night-crew-boot.service
```

If the crew lives elsewhere, `systemctl --user edit night-crew.service` sets another `WorkingDirectory=` (and the same
for the other services).

**Run and stop.** `systemctl --user start night-crew` starts a night. `touch ~/night-crew/state/STOP` stops it after the
current step, and so does `systemctl --user stop night-crew`, within 90 seconds. `journalctl --user -u 'night-crew*'`
shows the journal.

| How the crew ended | What systemd does |
|---|---|
| Exit 0: `window_closed`, `operator_stop`, `hangup` | Nothing. A person starts the next night |
| Exit 2: `preflight_failed`, or the lock is held | Restarts after 30 s, with a longer pause each time, up to 5 minutes |
| A crash or a kill (a signal) | Restarts the same way, and the crew resumes the night from SQLite |
| Exit 5: `stalled` | Restarts the same way, and the crew resumes the job from its last checkpoint. Three in a row without a new checkpoint are a crash loop |
| Exit 3: `crash_loop` (or an older crew's `circuit_open`). Exit 4: `fatal` | Never restarts. The crew wrote its own report |
| More than 20 starts in an hour, or no Node | The unit stays failed, and `night-crew-down.service` writes the crew-down record |

**New night or continued night.** A stop that needs a person finishes the night: `window_closed`, `operator_stop` (the
kill switch, `systemctl stop`, Ctrl+C, a shutdown), `crash_loop`, `fatal` and an older crew's `circuit_open`. The next
start then opens a new night with a full window. A start continues the open night, with the window it already had,
only when the last start ended without a clean stop (a kill, a power loss, an OOM kill), or with `hangup`, `stalled` or
`preflight_failed`. An open night whose window has passed is never continued: the next start closes it as
`window_closed`, writes a `night.closed` line, and opens a new night. The first log line (`crew.start`), the service
journal and the start message in Slack say which it is and when the window ends, in UTC and in the report's time zone.

**Reboot.** `night-crew-boot.service` runs `night-open`. It follows the same rule: it starts the crew only when the newest
night is unfinished, its window has not passed, and its last start crashed, was killed, hung up, stalled or failed its
preflight. After a finished night, or a stop that needs a person, a reboot starts nothing.

**Watchdog.** When the heartbeat is stale, the Watchdog kills the crew process once, but only when it can prove it is the
process that wrote the heartbeat (pid, start time and boot). `Restart=` brings the crew back. A beat after that ends the
silent spell. Still silent 10 minutes after its one restart, the crew is down: the Watchdog never kills again, and it
writes a critical line in the journal, an incident file in `runs/<date>/`, and, when the lock is free, a critical
`crew.down` line in the run log and a new Morning Report. `night-crew-down.service` writes the same record when the unit
has failed for good, unless the crew closed the night itself with `crash_loop`, `circuit_open` or `fatal`. Each spell
gets one record. The crash-loop guard still applies on top. The Watchdog also sends crew down to Slack itself (see
[Crew down](real-services.md)).

**Limits.** `MemoryHigh=3G`, `MemoryMax=4G`, `MemorySwapMax=512M`, `TasksMax=1024`, `CPUWeight=20`, `IOWeight=20` and
`Nice=10`. A Fixer killed for memory fails its attempt, and the crew goes on (`OOMPolicy=continue`).

**Follow-up.** `ProtectSystem=strict` with `ReadWritePaths=`, and `PrivateTmp=`, need user namespaces, which Ubuntu
restricts for user units on this host. They need a system unit with `User=nightcrew`.

Check the units without installing them, as `nightcrew`: `systemd-analyze --user verify deploy/*.service deploy/*.timer`.
It names a missing `~/.local/bin/node` or `~/night-crew`.

## Run it every night

`deploy/night-crew.timer` starts `night-crew.service` every day at 19:00 UTC (`OnCalendar=*-*-* 19:00:00 UTC`). It has
`Persistent=false`, so a start missed while the machine was off is never run late: the crew waits for the next evening.
No script enables it. To use it, as `nightcrew`, after the install above:

```sh
systemctl --user link ~/night-crew/deploy/night-crew.timer
systemctl --user daemon-reload
systemctl --user enable --now night-crew.timer
```

See the next start with `systemctl --user list-timers night-crew.timer`. To change the time, `systemctl --user edit
night-crew.timer` sets another `OnCalendar=`.

The switches still win. A night the timer starts while `state/STOP` is present stops at once, and
`systemctl --user disable --now night-crew.timer` ends the schedule; the next start is then by hand again.
