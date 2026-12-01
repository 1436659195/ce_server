# CE supervision preparation

Prepared only; no production service installed, stopped or restarted.

The private snapshot is `/root/.ce/supervision/20261128-completion`. It captures PID 536835, the stable production executable path, cwd, complete argv including the existing explicit Jupyter connection, and 79 environment variables. The directory is 0700, data and unit text are 0600, and the execve launcher is 0700. Captured credentials remain outside this repository.

The launcher restores the original provider environment and cwd while taking the current systemd `INVOCATION_ID` and related service variables. It executes CE in place, retaining systemd's main PID. The generated system unit uses `Restart=on-failure`, `KillSignal=SIGINT`, `KillMode=mixed`, a 45-second graceful shutdown timeout, private umask, and the existing CE log file. An external Jupyter is never restarted or moved into the service.

Install only after the reviewed CE binary has been atomically staged at the captured executable path and `main.ts` supports supervised restart:

```sh
/usr/bin/python3 scripts/install-ce-supervision.py --install \
  --state-dir /root/.ce/supervision/20261128-completion \
  --binary-sha256 REVIEWED_FINAL_BINARY_SHA256
```

The final hash is mandatory, checked before service or process changes, and must differ from the captured legacy process executable. Installation backs up existing system/user unit files and enabled states to private rollback metadata, disables the stale user `ce.service`, gracefully stops the matching daemon, then enables the system `ce-daemon.service`. A live mismatched/reused PID or an already active legacy user service causes an abort. Installation failures restore unit/autostart state and relaunch the daemon if it was stopped. Original Jupyter args, provider credentials, cwd, identity and pairing remain intact.

Release review points:

- Supervised `/control/restart` and self-update must gracefully exit 75 so systemd restarts them; they must not also spawn a detached daemon.
- `/control/stop` must still exit 0 and remain stopped; `Restart=always` would break that behavior.
- The old root user `ce.service` is enabled while root linger is on. It must remain disabled after installation to avoid a second daemon after boot.
- The relay is local `ce-relay.service` running TypeScript from the original backend. It requires a separate controlled restart to load changed purge behavior; do not alter its state files, env, session identity or Jupyter.
- After installation, verify daemon version, relay connectivity and original session identity, normal stop/restart semantics, and one controlled crash recovery only when tasks/runs are idle. Compare Jupyter terminal identities before/after. These live checks have not been performed by this audit.

Verification completed:

```text
/usr/bin/python3 test/ce-supervision.test.py
Ran 3 tests; OK
/usr/bin/python3 -m py_compile scripts/install-ce-supervision.py
exit 0
systemd-analyze verify /root/.ce/supervision/20261128-completion/ce-daemon.service
exit 0 (host's existing snapd.service has an unrelated RestartMode warning)
```

Tests use synthetic child processes and a stub systemctl, checking real argv/env/cwd replay, fresh invocation identity, private permissions, hash rejection without process mutation, and rollback after simulated activation failure. They do not install or restart a real service. The installed host Python is 3.10.12; the script avoids Python 3.11-only APIs.
