"""Only synthetic child processes; never installs a service or touches CE state."""
import json
import importlib.util
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace


SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/install-ce-supervision.py'


@unittest.skipUnless(sys.platform == 'linux' and shutil.which('bun'), 'Linux Bun only')
class WatchdogTest(unittest.TestCase):
    def test_notify(self):
        with tempfile.TemporaryDirectory() as tmp, socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as sock:
            path = str(Path(tmp) / 'notify')
            sock.bind(path)
            sock.setblocking(False)
            code = """import {startWatchdog} from './src/shared/watchdog'
              startWatchdog(() => process.env.READY === '1')"""
            for ready, pid, expected in [('0', '', False), ('1', '1', False), ('1', '', True)]:
                env = dict(os.environ, READY=ready, WATCHDOG_USEC='90000000', WATCHDOG_PID=pid, NOTIFY_SOCKET=path)
                subprocess.run(['bun', '-e', code], cwd=SCRIPT.parents[1], env=env, check=True, timeout=5)
                if expected:
                    self.assertEqual(sock.recv(64), b'WATCHDOG=1')
                else:
                    with self.assertRaises(BlockingIOError):
                        sock.recv(64)


class SupervisionTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='ce supervision % ')
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.state = self.directory / 'private'
        code = ("import json,os,sys,time; print(json.dumps({'argv':sys.argv[1:],"
                "'cwd':os.getcwd(),'token':os.environ['PROVIDER_TEST_TOKEN'],"
                "'invocation':os.getenv('INVOCATION_ID')}),flush=True);"
                "time.sleep(0 if os.getenv('INVOCATION_ID')=='new-service' else 30)")
        self.child = subprocess.Popen(
            [sys.executable, '-c', code, '--daemon', '--jupyter=http://example.invalid',
             '--jupyter-token=synthetic-token'], cwd=self.directory,
            env={**os.environ, 'PROVIDER_TEST_TOKEN': 'synthetic-provider', 'INVOCATION_ID': 'old-service'},
            stdout=subprocess.PIPE, text=True)
        self.addCleanup(self.stop_child)
        self.child.stdout.readline()

    def stop_child(self):
        if self.child.poll() is None:
            self.child.terminate()
        self.child.wait(timeout=5)
        self.child.stdout.close()

    def prepare(self):
        return subprocess.run([sys.executable, str(SCRIPT), '--prepare', '--pid', str(self.child.pid),
                               '--state-dir', str(self.state)], capture_output=True, text=True)

    def test_private_capture_and_launcher_preserve_provider_jupyter_cwd_and_new_invocation(self):
        result = self.prepare()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('synthetic-token', result.stdout + result.stderr)
        self.assertNotIn('synthetic-provider', result.stdout + result.stderr)
        self.assertEqual(self.state.stat().st_mode & 0o777, 0o700)
        self.assertEqual((self.state / 'process.json').stat().st_mode & 0o777, 0o600)
        self.assertEqual((self.state / 'launch.py').stat().st_mode & 0o777, 0o700)
        replay = subprocess.run([sys.executable, str(self.state / 'launch.py')],
                                env={**os.environ, 'INVOCATION_ID': 'new-service',
                                     'PROVIDER_TEST_TOKEN': 'must-not-override-captured-provider'},
                                capture_output=True, text=True, timeout=5)
        self.assertEqual(replay.returncode, 0, replay.stderr)
        observed = json.loads(replay.stdout)
        self.assertEqual(observed['token'], 'synthetic-provider')
        self.assertEqual(observed['invocation'], 'new-service')
        self.assertEqual(observed['cwd'], str(self.directory))
        self.assertEqual(observed['argv'], ['--daemon', '--jupyter=http://example.invalid',
                                            '--jupyter-token=synthetic-token'])
        unit = (self.state / 'ce-daemon.service').read_text()
        for setting in ['Restart=on-failure', 'KillSignal=SIGINT', 'KillMode=mixed', 'TimeoutStopSec=45', 'WatchdogSec=90s', 'WatchdogSignal=SIGKILL']:
            self.assertIn(setting, unit)
        self.assertIn('%%', unit)

    def test_install_rejects_wrong_binary_hash_before_service_or_process_mutation(self):
        result = self.prepare()
        self.assertEqual(result.returncode, 0, result.stderr)
        result = subprocess.run([sys.executable, str(SCRIPT), '--install', '--state-dir', str(self.state),
                                 '--binary-sha256', '0' * 64], capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('binary hash mismatch', result.stderr)
        self.assertIsNone(self.child.poll())
        self.assertFalse((self.state / 'rollback.json').exists())

    def test_failed_activation_restores_previous_unit_and_legacy_autostart(self):
        self.assertEqual(self.prepare().returncode, 0)
        self.stop_child()
        specification = importlib.util.spec_from_file_location('ce_supervision', SCRIPT)
        supervision = importlib.util.module_from_spec(specification)
        specification.loader.exec_module(supervision)
        staged = self.directory / 'staged-python'
        shutil.copyfile(sys.executable, staged)
        with staged.open('ab') as file:
            file.write(b'new-reviewed-build')
        staged.chmod(0o700)
        process = json.loads((self.state / 'process.json').read_text())
        process['binary'] = process['argv'][0] = str(staged)
        process['ceDirectory'] = str(self.directory / 'ce')
        (self.state / 'process.json').write_text(json.dumps(process))
        previous_unit = self.directory / 'existing.service'
        previous_unit.write_text('previous system unit')
        user_unit = self.directory / '.config/systemd/user/ce.service'
        user_unit.parent.mkdir(parents=True)
        user_unit.write_text('previous user unit')
        operations = []

        def systemctl(*arguments, user=False, check=True):
            operations.append((arguments, user))
            if arguments[0] == 'is-active':
                return 'inactive'
            if arguments[0] == 'is-enabled':
                return 'enabled' if user else 'disabled'
            if arguments == ('enable', '--now', supervision.UNIT):
                raise RuntimeError('synthetic activation failure')
            return ''

        args = SimpleNamespace(binary_sha256=supervision.digest(staged))
        with patch.object(supervision, 'UNIT_PATH', previous_unit), \
                patch.object(supervision, 'systemctl', systemctl), \
                patch.object(supervision.Path, 'home', return_value=self.directory):
            with self.assertRaisesRegex(RuntimeError, 'synthetic activation failure'):
                supervision.install(args, self.state)
        self.assertEqual(previous_unit.read_text(), 'previous system unit')
        self.assertEqual((self.state / 'rollback/user.service').read_text(), 'previous user unit')
        self.assertIn((('disable', 'ce.service'), True), operations)
        self.assertIn((('enable', 'ce.service'), True), operations)
        self.assertEqual((self.state / 'rollback.json').stat().st_mode & 0o777, 0o600)


if __name__ == '__main__':
    unittest.main()
