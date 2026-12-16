#!/usr/bin/env python3
"""Capture an existing Linux CE privately, then supervise a separately staged binary.

  /usr/bin/python3 scripts/install-ce-supervision.py --prepare --state-dir /root/.ce/supervision/DATE
  /usr/bin/python3 scripts/install-ce-supervision.py --install --state-dir SAME --binary-sha256 NEW_SHA256

Preparation never stops a process or changes systemd. Installation requires root,
the reviewed replacement binary, and CE's INVOCATION_ID-aware restart behavior.
The existing external Jupyter, identity, pairing and relay state are not modified.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import time


UNIT = 'ce-daemon.service'
UNIT_PATH = Path('/etc/systemd/system') / UNIT
SYSTEMD_ENV = ('INVOCATION_ID', 'JOURNAL_STREAM', 'NOTIFY_SOCKET', 'WATCHDOG_PID',
               'WATCHDOG_USEC', 'SYSTEMD_EXEC_PID', 'CREDENTIALS_DIRECTORY',
               'LISTEN_PID', 'LISTEN_FDS', 'LISTEN_FDNAMES')


def digest(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as file:
        for chunk in iter(lambda: file.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def process_identity(pid):
    try:
        fields = Path(f'/proc/{pid}/stat').read_text().rpartition(') ')[2].split()
        return fields[19] if fields[0] != 'Z' else None
    except FileNotFoundError:
        return None


def private_write(path, value, mode=0o600):
    path.write_text(value)
    path.chmod(mode)


def systemd_quote(value):
    if any(char in str(value) for char in '\r\n\x00'):
        raise ValueError('control characters are not allowed in service paths')
    return '"' + str(value).replace('\\', '\\\\').replace('"', '\\"').replace('%', '%%') + '"'


def prepare(args, directory):
    ce_directory = Path.home() / '.ce'
    pid = args.pid or json.loads((ce_directory / 'daemon.json').read_text())['pid']
    proc = Path(f'/proc/{pid}')
    identity = process_identity(pid)
    if not identity or proc.stat().st_uid != os.getuid():
        raise RuntimeError('capture requires a live daemon owned by this user')
    argv = [os.fsdecode(x) for x in (proc / 'cmdline').read_bytes().split(b'\0') if x]
    if '--daemon' not in argv or not any(x == '--jupyter' or x.startswith('--jupyter=') for x in argv):
        raise RuntimeError('capture requires --daemon and explicit --jupyter; never start another Jupyter')
    environment = dict(os.fsdecode(x).split('=', 1) for x in (proc / 'environ').read_bytes().split(b'\0') if x)
    binary = Path(args.binary or os.readlink(proc / 'exe').removesuffix(' (deleted)')).resolve()
    if not binary.is_file() or not os.access(binary, os.X_OK):
        raise RuntimeError('captured binary path must remain executable after staging')
    data = {'pid': pid, 'startTicks': identity, 'binary': str(binary), 'argv': [str(binary), *argv[1:]],
            'cwd': os.readlink(proc / 'cwd'), 'env': environment,
            'processSha256': digest(proc / 'exe'), 'ceDirectory': str(ce_directory)}
    if process_identity(pid) != identity:
        raise RuntimeError('daemon changed during capture; retry preparation')
    directory.mkdir(mode=0o700, parents=True)
    private_write(directory / 'process.json', json.dumps(data))
    launcher = f'''#!/usr/bin/env python3
import json, os
from pathlib import Path
data = json.loads(Path(__file__).with_name('process.json').read_text())
environment = data['env']
for name in {SYSTEMD_ENV!r}:
    environment.pop(name, None)
    if name in os.environ:
        environment[name] = os.environ[name]
os.chdir(data['cwd'])
os.execve(data['binary'], data['argv'], environment)
'''
    private_write(directory / 'launch.py', launcher, 0o700)
    log = Path(environment.get('HOME', str(Path.home()))) / '.ce/ce.log'
    if any(char in str(log) for char in '\r\n\x00'):
        raise ValueError('invalid log path')
    private_write(directory / UNIT, f'''[Unit]
Description=Coding Everywhere daemon
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=300
StartLimitBurst=10

[Service]
Type=simple
UMask=0077
ExecStart={systemd_quote(sys.executable)} {systemd_quote(directory / 'launch.py')}
Restart=on-failure
RestartSec=2
WatchdogSec=90s
WatchdogSignal=SIGKILL
KillSignal=SIGINT
KillMode=mixed
TimeoutStopSec=45
StandardOutput=append:{str(log).replace('%', '%%')}
StandardError=inherit

[Install]
WantedBy=multi-user.target
''')
    print(f'Prepared privately: {directory}; no service or process changed.')


def systemctl(*arguments, user=False, check=True):
    environment = dict(os.environ)
    if user and Path('/run/user/0/bus').exists():
        environment.update(XDG_RUNTIME_DIR='/run/user/0', DBUS_SESSION_BUS_ADDRESS='unix:path=/run/user/0/bus')
    result = subprocess.run(['systemctl', *(['--user'] if user else []), *arguments],
                            env=environment, capture_output=True, text=True)
    if check and result.returncode:
        raise RuntimeError(f'systemctl {arguments[0]} failed (exit {result.returncode})')
    return result.stdout.strip()


def daemon_pid(data):
    state = Path(data['ceDirectory']) / 'daemon.json'
    pid = json.loads(state.read_text())['pid'] if state.exists() else data['pid']
    identity = process_identity(pid)
    if not identity:
        return None
    proc = Path(f'/proc/{pid}')
    argv = [os.fsdecode(x) for x in (proc / 'cmdline').read_bytes().split(b'\0') if x]
    binary = os.readlink(proc / 'exe').removesuffix(' (deleted)')
    if binary != data['binary'] or argv[1:] != data['argv'][1:]:
        raise RuntimeError('live daemon differs from captured launch; refusing to stop it')
    if pid == data['pid'] and identity != data['startTicks']:
        raise RuntimeError('captured PID was reused; refusing to stop it')
    return pid, identity


def install(args, directory):
    data = json.loads((directory / 'process.json').read_text())
    if not args.binary_sha256 or digest(data['binary']) != args.binary_sha256.lower():
        raise RuntimeError('binary hash mismatch: pass the reviewed, staged binary SHA-256')
    if args.binary_sha256.lower() == data['processSha256']:
        raise RuntimeError('stage the new supervision-aware binary before installing')
    if os.geteuid() != 0 or directory.stat().st_uid != 0 or directory.stat().st_mode & 0o077:
        raise RuntimeError('installation requires root and a root-owned private capture directory')
    for name in ('process.json', 'launch.py', UNIT):
        path = directory / name
        if path.stat().st_uid != 0 or path.stat().st_mode & 0o077:
            raise RuntimeError('prepared files must remain private and root-owned')
    if systemctl('is-active', UNIT, check=False) == 'active':
        raise RuntimeError('supervision already active; use systemctl restart ce-daemon instead')
    if systemctl('is-active', 'ce.service', user=True, check=False) == 'active':
        raise RuntimeError('legacy user ce.service is active; stop it safely before installation')
    previous = daemon_pid(data)
    rollback = directory / 'rollback'
    rollback.mkdir(mode=0o700)
    user_unit = Path.home() / '.config/systemd/user/ce.service'
    for source, name in [(UNIT_PATH, 'system.service'), (user_unit, 'user.service')]:
        if source.exists():
            shutil.copyfile(source, rollback / name)
            (rollback / name).chmod(0o600)
    metadata = {'previousDaemon': previous, 'systemUnitExisted': UNIT_PATH.exists(),
                'systemUnitEnabled': systemctl('is-enabled', UNIT, check=False),
                'userUnitEnabled': systemctl('is-enabled', 'ce.service', user=True, check=False),
                'userUnitPath': str(user_unit), 'expectedBinarySha256': args.binary_sha256}
    private_write(directory / 'rollback.json', json.dumps(metadata, indent=2))
    changed = False
    try:
        if metadata['userUnitEnabled'].startswith('enabled'):
            systemctl('disable', 'ce.service', user=True)
        if previous:
            pid, identity = previous
            if process_identity(pid) == identity:
                os.kill(pid, signal.SIGINT)
            deadline = time.monotonic() + 45
            while process_identity(pid) == identity:
                if time.monotonic() >= deadline:
                    raise RuntimeError('legacy daemon did not stop; no forced kill performed')
                time.sleep(0.1)
        shutil.copyfile(directory / UNIT, UNIT_PATH)
        UNIT_PATH.chmod(0o644)
        changed = True
        systemctl('daemon-reload')
        systemctl('enable', '--now', UNIT)
        if systemctl('is-active', UNIT, check=False) != 'active':
            raise RuntimeError('supervisor did not become active')
    except Exception:
        if changed:
            systemctl('stop', UNIT, check=False)
            systemctl('disable', UNIT, check=False)
            if metadata['systemUnitExisted']:
                shutil.copyfile(rollback / 'system.service', UNIT_PATH)
                UNIT_PATH.chmod(0o644)
            else:
                UNIT_PATH.unlink(missing_ok=True)
            systemctl('daemon-reload', check=False)
            if metadata['systemUnitEnabled'].startswith('enabled'):
                systemctl('enable', *(['--runtime'] if metadata['systemUnitEnabled'] == 'enabled-runtime' else []), UNIT, check=False)
        if metadata['userUnitEnabled'].startswith('enabled'):
            systemctl('enable', *(['--runtime'] if metadata['userUnitEnabled'] == 'enabled-runtime' else []), 'ce.service', user=True, check=False)
        if previous and process_identity(previous[0]) != previous[1] and not daemon_pid(data):
            with (directory / 'rollback.log').open('ab') as log:
                environment = {k: v for k, v in os.environ.items() if k not in SYSTEMD_ENV}
                subprocess.Popen([sys.executable, str(directory / 'launch.py')], env=environment,
                                 stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
        raise
    print(f'Installed {UNIT}; rollback metadata: {directory / "rollback.json"}. Verify relay connection and restart recovery.')


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--prepare', action='store_true')
    mode.add_argument('--install', action='store_true')
    parser.add_argument('--state-dir', required=True, type=Path)
    parser.add_argument('--pid', type=int)
    parser.add_argument('--binary')
    parser.add_argument('--binary-sha256')
    args = parser.parse_args()
    os.umask(0o077)
    try:
        (prepare if args.prepare else install)(args, args.state_dir.resolve())
    except Exception as error:
        print(f'CE supervision: {error}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
