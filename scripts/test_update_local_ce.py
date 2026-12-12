#!/usr/bin/env python3
"""隔离故障注入：不调用真实 systemctl、不替换真实 dist、不接触运行状态。"""
import contextlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

sys.dont_write_bytecode = True
SPEC = importlib.util.spec_from_file_location('update_local_ce', Path(__file__).with_name('update-local-ce.py'))
ce = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ce)
TEMP = Path(__file__).resolve().parent.parent / '.task-local-ce-update'


class UpdateTests(unittest.TestCase):
    def setUp(self):
        root_identity = patch.object(ce.os, 'geteuid', return_value=0)
        root_identity.start()
        self.addCleanup(root_identity.stop)
        TEMP.mkdir(exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=TEMP, prefix='test-')
        self.addCleanup(self.temp.cleanup)
        self.repo = Path(self.temp.name)
        (self.repo / 'dist').mkdir()
        (self.repo / 'dist/ce-linux-x64').write_bytes(b'old-binary')
        (self.repo / 'dist/ce-linux-arm64').write_bytes(b'old-arm')
        (self.repo / 'dist/sha256.txt').write_text('old manifest\n')
        (self.repo / 'package.json').write_text('{"version":"1.2.3"}')
        self.up = ce.Updater(self.repo, timeout=1)
        self.up.version = 'v1.2.3'
        self.up.original_hash = ce.digest(self.up.binary)
        self.up.original = ((10, 'start-old'), {'argv': []}, Path('/unused'), {})
        self.up.guard = ((20, 'protected-start'), ('bun',), '/safe')
        self.up.preflight = Mock()
        self.up.revalidate = Mock()
        self.output = io.StringIO()
        self.redirect = contextlib.redirect_stdout(self.output)
        self.redirect.__enter__()
        self.addCleanup(self.redirect.__exit__, None, None, None)

    @contextlib.contextmanager
    def redirect_servers(self, payload):
        source_requests, target_requests = [], []

        class Target(BaseHTTPRequestHandler):
            def do_GET(self):
                target_requests.append(self.headers.get('Authorization'))
                body = json.dumps(payload).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        target = ThreadingHTTPServer(('127.0.0.1', 0), Target)

        class Redirect(BaseHTTPRequestHandler):
            def do_GET(self):
                source_requests.append(self.headers.get('Authorization'))
                self.send_response(302)
                self.send_header('Location', f'http://127.0.0.1:{target.server_port}/api/status')
                self.send_header('Content-Length', '0')
                self.end_headers()

            def log_message(self, *args):
                pass

        source = ThreadingHTTPServer(('127.0.0.1', 0), Redirect)
        servers = (target, source)
        threads = [threading.Thread(target=server.serve_forever,
                                    kwargs={'poll_interval': 0.01}, daemon=True) for server in servers]
        for thread in threads:
            thread.start()
        try:
            yield f'http://127.0.0.1:{source.server_port}', source_requests, target_requests
        finally:
            for server in servers:
                server.shutdown()
                server.server_close()
            for thread in threads:
                thread.join(timeout=2)

    def test_dry_run_performs_no_mutation_or_restart(self):
        before = sorted(p.relative_to(self.repo) for p in self.repo.rglob('*'))
        self.up.build = Mock(side_effect=AssertionError('must not build'))
        self.up.restart = Mock(side_effect=AssertionError('must not restart'))
        self.up.run('dry-run')
        self.assertEqual(before, sorted(p.relative_to(self.repo) for p in self.repo.rglob('*')))

    def test_build_failure_never_installs_or_restarts(self):
        self.up.install, self.up.restart = Mock(), Mock()
        with patch.object(ce.subprocess, 'run', return_value=Mock(returncode=1)):
            with self.assertRaisesRegex(ce.Failure, '构建失败'):
                self.up.run('apply')
        self.up.install.assert_not_called()
        self.up.restart.assert_not_called()
        self.assertEqual(b'old-binary', self.up.binary.read_bytes())

    def test_build_timeout_never_installs_or_restarts(self):
        self.up.install, self.up.restart = Mock(), Mock()
        with patch.object(ce.subprocess, 'run', side_effect=subprocess.TimeoutExpired('bun', 180)):
            with self.assertRaisesRegex(ce.Failure, '180 秒'):
                self.up.run('apply')
        self.up.install.assert_not_called()
        self.up.restart.assert_not_called()

    def test_native_build_uses_only_one_target_and_local_caches(self):
        def build(command, **kwargs):
            self.assertEqual(['bun', 'build', 'src/cli/main.ts', '--compile'], command[:4])
            self.assertIn('--target=bun-linux-x64', command)
            self.assertEqual(['CE_VERSION="v1.2.3"'], command[-1:])
            output = Path(next(a.split('=', 1)[1] for a in command if a.startswith('--outfile=')))
            header = bytearray(20)
            header[:6], header[18:20] = b'\x7fELF\x02\x01', b'\x3e\x00'
            output.write_bytes(header + b'v1.2.3')
            for name in ('TMPDIR', 'BUN_TMPDIR', 'BUN_INSTALL_CACHE_DIR', 'XDG_CACHE_HOME'):
                self.assertTrue(Path(kwargs['env'][name]).is_relative_to(self.repo))
            return Mock(returncode=0)
        self.up.protected = Mock(return_value=self.up.guard)
        self.up.install, self.up.restart = Mock(), Mock()
        with patch.object(ce.subprocess, 'run', side_effect=build) as run:
            self.up.run('build-only')
        self.assertEqual(1, run.call_count)
        self.up.install.assert_not_called()
        self.up.restart.assert_not_called()

    def test_install_backs_up_and_refreshes_manifest_without_touching_other_platform(self):
        self.up.stage = self.repo / 'stage'
        self.up.stage.mkdir()
        staged = self.up.stage / 'ce-linux-x64'
        staged.write_bytes(b'new-binary')
        expected = ce.digest(staged)
        with patch.object(ce.os, 'geteuid', return_value=0):
            self.up.install(staged, expected)
        self.assertEqual(b'new-binary', self.up.binary.read_bytes())
        self.assertEqual(b'old-binary', (self.up.stage / 'previous-ce-linux-x64').read_bytes())
        self.assertEqual('old manifest\n', (self.up.stage / 'previous-sha256.txt').read_text())
        lines = (self.repo / 'dist/sha256.txt').read_text().splitlines()
        self.assertIn(expected + '  ce-linux-x64', lines)
        self.assertIn(ce.digest(self.repo / 'dist/ce-linux-arm64') + '  ce-linux-arm64', lines)
        self.assertEqual(b'old-arm', (self.repo / 'dist/ce-linux-arm64').read_bytes())
        self.assertTrue(self.up.installed)

    def test_identity_change_after_build_blocks_install_and_restart(self):
        self.up.revalidate.side_effect = [None, ce.Failure('进程变更')]
        self.up.build = Mock(return_value=(Path('fake'), 'hash'))
        self.up.install, self.up.restart = Mock(), Mock()
        with self.assertRaisesRegex(ce.Failure, '进程变更'):
            self.up.run('apply')
        self.up.install.assert_not_called()
        self.up.restart.assert_not_called()

    def test_revalidate_rejects_real_identity_and_disk_changes(self):
        self.up.revalidate = ce.Updater.revalidate.__get__(self.up)
        self.up.current = Mock(return_value=((99, 'other'), *self.up.original[1:]))
        self.up.protected = Mock(return_value=self.up.guard)
        with self.assertRaisesRegex(ce.Failure, '身份'):
            self.up.revalidate()
        self.up.current.return_value = self.up.original
        self.up.binary.write_bytes(b'concurrent-change')
        with self.assertRaisesRegex(ce.Failure, '被其他操作替换'):
            self.up.revalidate()

    def test_apply_orders_install_restart_health_and_preserves_failure_state(self):
        staged = self.repo / 'candidate'
        staged.write_bytes(b'new')
        self.up.build = Mock(return_value=(staged, 'hash'))
        calls = []
        def install(*args):
            self.up.installed = True
            calls.append('install')
        self.up.install = Mock(side_effect=install)
        self.up.restart = Mock(side_effect=lambda: calls.append('restart'))
        self.up.wait_healthy = Mock(side_effect=lambda _: calls.append('healthy'))
        self.up.run('apply')
        self.assertEqual(['install', 'restart', 'healthy'], calls)
        calls.clear()
        self.up.restart.side_effect = ce.Failure('restart failed')
        self.up.wait_healthy.reset_mock()
        with self.assertRaisesRegex(ce.Failure, 'restart failed'):
            self.up.run('apply')
        self.up.wait_healthy.assert_not_called()
        self.assertTrue(self.up.installed)

    def test_restart_targets_exact_unit(self):
        self.up.protected = Mock(return_value=self.up.guard)
        self.up.systemctl = Mock()
        self.up.restart()
        self.up.systemctl.assert_called_once_with('restart', 'ce-daemon.service', timeout=75)

    def test_protected_change_blocks_restart(self):
        self.up.protected = Mock(return_value='changed')
        self.up.systemctl = Mock()
        with self.assertRaisesRegex(ce.Failure, 'ce-new'):
            self.up.restart()
        self.up.systemctl.assert_not_called()

    def test_runtime_checks_reject_hash_version_connection_and_protected_changes(self):
        state = {'version': self.up.version, 'wsConnected': True}
        self.up.current = Mock(return_value=((11, 'new-start'), {}, Path('/unused'), state))
        self.up.jupyter = Mock()
        self.up.protected = Mock(return_value=self.up.guard)
        with patch.object(ce, 'digest', return_value='expected'):
            self.assertEqual(11, self.up.verify('expected', self.up.version, self.up.original[0]))
            with self.assertRaisesRegex(ce.Failure, 'SHA256'):
                self.up.verify('wrong', self.up.version)
            with self.assertRaisesRegex(ce.Failure, '版本'):
                self.up.verify('expected', 'v-other')
            state['wsConnected'] = False
            with self.assertRaisesRegex(ce.Failure, '中继'):
                self.up.verify('expected', self.up.version)
            state['wsConnected'] = True
            self.up.protected.return_value = 'changed'
            with self.assertRaisesRegex(ce.Failure, 'ce-new'):
                self.up.verify('expected', self.up.version)

    def test_health_timeout_returns_failure(self):
        self.up.protected = Mock(return_value=self.up.guard)
        self.up.verify = Mock(side_effect=ce.Failure('中继未连接'))
        with patch.object(ce.time, 'monotonic', side_effect=[0, 2]):
            with self.assertRaisesRegex(ce.Failure, '超时.*中继未连接'):
                self.up.wait_healthy('hash')

    def test_changed_launcher_binary_is_rejected(self):
        launcher = self.repo / 'launch.py'
        launcher.with_name('process.json').write_text(json.dumps({
            'binary': '/wrong/ce', 'cwd': str(self.repo), 'argv': []}))
        service = {'ExecStart': '{ path=/usr/bin/python3 ; argv[]=/usr/bin/python3 ' + str(launcher) + ' ; }'}
        with self.assertRaisesRegex(ce.Failure, '未指向本仓库'):
            self.up.launch_config(service)

    def test_inactive_service_is_not_started(self):
        self.up.systemctl = Mock(return_value='MainPID=0\nActiveState=inactive\n')
        with self.assertRaisesRegex(ce.Failure, 'active'):
            self.up.service()
        self.assertEqual(1, self.up.systemctl.call_count)

    def test_jupyter_failure_does_not_expose_token(self):
        secret = 'sensitive-fixture'
        self.up.http.open = Mock(side_effect=RuntimeError(secret))
        with self.assertRaisesRegex(ce.Failure, 'HTTP 200') as result:
            self.up.jupyter({'argv': ['--jupyter=http://127.0.0.1:8888', '--jupyter-token=' + secret]},
                            {'jupyter': 'http://127.0.0.1:8888'})
        self.assertNotIn(secret, str(result.exception))
        request = self.up.http.open.call_args[0][0]
        self.assertNotIn(secret, request.full_url)
        self.assertEqual('token ' + secret, request.get_header('Authorization'))

    def test_jupyter_redirect_is_not_followed_or_forwarded_authorization(self):
        secret = 'redirect-test-fixture'
        with self.redirect_servers({}) as (url, source_requests, target_requests):
            failure = None
            try:
                self.up.jupyter({'argv': ['--jupyter=' + url, '--jupyter-token=' + secret]},
                                {'jupyter': url})
            except ce.Failure as error:
                failure = error
            self.assertEqual(['token ' + secret], source_requests)
            self.assertEqual([], target_requests, 'redirect destination must receive no request or token')
            self.assertIsInstance(failure, ce.Failure)
            self.assertTrue(failure.__context__.closed, 'rejected redirect response must be closed')
            self.assertNotIn(secret, str(failure))

    def test_control_state_redirect_is_not_followed(self):
        with self.redirect_servers({'running': True, 'pid': 10}) as (url, source_requests, target_requests):
            port = int(url.rsplit(':', 1)[1])
            ce_dir = self.up.protected_home / '.ce'
            ce_dir.mkdir(parents=True)
            (ce_dir / 'daemon.json').write_text(json.dumps({'pid': 10, 'port': port, 'starting': False}))
            failure = None
            try:
                self.up.state(self.up.protected_home, 10)
            except ce.Failure as error:
                failure = error
            self.assertEqual([None], source_requests)
            self.assertEqual([], target_requests, 'control health checks must not follow redirects')
            self.assertIsInstance(failure, ce.Failure)
            self.assertTrue(failure.__context__.closed, 'rejected redirect response must be closed')

    def test_remote_or_credential_url_and_outside_write_are_rejected(self):
        for url in ('http://remote:8888', 'http://token@localhost:8888',
                    'http://localhost:8888/?token=secret', 'https://localhost:8888'):
            with self.subTest(url=url), self.assertRaises(ce.Failure):
                ce.local_url(url)
        with self.assertRaises(ce.Failure):
            ce.inside(self.repo / '..' / 'outside', self.repo)

    def test_unknown_error_output_is_sanitized_and_nonzero(self):
        secret = 'sensitive-fixture'
        self.up.run = Mock(side_effect=RuntimeError(secret))
        stderr = io.StringIO()
        with patch.object(ce, 'Updater', return_value=self.up), patch.object(sys, 'argv', ['script']), \
                contextlib.redirect_stderr(stderr):
            self.assertEqual(1, ce.main())
        self.assertNotIn(secret, stderr.getvalue())


if __name__ == '__main__':
    unittest.main()
