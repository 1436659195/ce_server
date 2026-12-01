# CE supervision process regression

Only isolated CE processes were started. Each test uses a new temporary HOME/cwd, an in-memory local relay bound to 127.0.0.1 on a random port, and an explicit fake external Jupyter on another random local port. No production identity, relay, Jupyter, provider credentials or state is loaded. strace follows all descendants, so a short-lived detached daemon cannot evade the check.

Current source main.ts SHA-256: `5ff37fc2048066141b970af9050c6372b8e374fe3a6f03da1ba40f57a7f86d4f`.

| Environment | Control request | Exit code | Daemon execs | Relay connections | External Jupyter after exit |
|---|---|---:|---:|---:|---|
| INVOCATION_ID | restart | 75 | 1 | 1 | still responds 200 |
| CE_SUPERVISED=1 | restart | 75 | 1 | 1 | still responds 200 |
| INVOCATION_ID | stop | 0 | 1 | 1 | still responds 200 |
| CE_SUPERVISED=1 | stop | 0 | 1 | 1 | still responds 200 |

Every case also verifies removal of the temporary daemon.json. The test only kills its own new process session and any process carrying that test's exact synthetic HOME, then closes the test servers. This does not install a real supervisor; live systemd restart recovery remains a separate deployment check.

Red verification: copied the existing legacy binary to a private temporary directory, without modifying the live executable. Legacy SHA-256: `e337eb2beb92243f88bcfc1214c5f403ff81e67c63243f5524068ea9fbb253d2`. Running the same isolated INVOCATION_ID restart test against this copy failed specifically with `supervised control spawned another daemon`, confirming the test catches the original detached-spawn behavior.

```text
CE_SUPERVISION_TEST_BINARY=/tmp/ce-supervision-legacy-20261128/ce-linux-x64 bun test test/daemon-supervision.test.ts -t 'supervised invocation: restart'
0 pass / 1 expected fail / 3 filtered

bun test test/daemon-supervision.test.ts
4 pass / 0 fail / 24 expectations

bunx tsc --noEmit
exit 0
```

The optional CE_SUPERVISION_TEST_BINARY flag permits the same regression to be run against a staged final binary before deployment. The test needs Linux and /usr/bin/strace; otherwise it is explicitly skipped.
