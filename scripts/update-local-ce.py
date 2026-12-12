#!/usr/bin/env python3
"""本机 Linux x64 CE 更新：默认只预检；--apply 才构建、替换、重启。"""
import argparse
import fcntl
import hashlib
import json
import mmap
import os
from pathlib import Path
import platform
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request


UNIT = 'ce-daemon.service'
TARGET = 'bun-linux-x64'
BINARIES = ('ce-linux-x64', 'ce-linux-arm64', 'ce-darwin-x64',
            'ce-darwin-arm64', 'ce-windows-x64.exe')


class Failure(Exception):
    pass


def require(condition, message):
    if not condition:
        raise Failure(message)


def read_json(path):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        raise Failure(f'无法读取 JSON：{path}') from None


def digest(path):
    h = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def identity(pid):
    """PID + Linux start ticks，避免 PID 重用被视为同一进程。"""
    try:
        fields = Path(f'/proc/{pid}/stat').read_text().rpartition(') ')[2].split()
        require(fields[0] != 'Z', '进程已退出')
        return int(pid), fields[19]
    except (OSError, IndexError, ValueError):
        raise Failure('进程不存在或身份不可读取') from None


def inside(path, root):
    resolved = path.resolve()
    require(resolved.is_relative_to(root), f'写入路径越界：{path}')
    return resolved


def local_url(value):
    """健康检查只访问本机，禁止 URL 携带认证信息或绕到远端。"""
    url = urllib.parse.urlsplit(value)
    require(url.scheme == 'http' and url.hostname in ('127.0.0.1', 'localhost', '::1')
            and url.username is None and url.password is None
            and not url.query and not url.fragment, 'Jupyter URL 必须是无凭据的本机 HTTP 地址')
    return value.rstrip('/') + '/api/status'


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        fp.close()
        return None


class Updater:
    def __init__(self, repo, timeout=60):
        self.repo = repo.resolve()
        self.binary = self.repo / 'dist/ce-linux-x64'
        self.protected_home = self.repo / '.task-ce-new-home'
        self.timeout = timeout
        self.http = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
        self.stage = None
        self.installed = False
        self.restart_requested = False

    def systemctl(self, *args, timeout=10):
        try:
            result = subprocess.run(['systemctl', *args], capture_output=True,
                                    text=True, timeout=timeout, check=False)
        except (OSError, subprocess.TimeoutExpired):
            raise Failure(f'systemctl {args[0]} 执行失败或超时') from None
        require(result.returncode == 0, f'systemctl {args[0]} 失败（退出 {result.returncode}）')
        return result.stdout.strip()

    def service(self):
        text = self.systemctl('show', UNIT, '-p', 'MainPID', '-p', 'ActiveState',
                              '-p', 'ControlGroup', '-p', 'ExecStart')
        data = dict(line.split('=', 1) for line in text.splitlines() if '=' in line)
        require(data.get('ActiveState') == 'active', f'{UNIT} 未处于 active，拒绝猜测或拉起其他服务')
        require(data.get('ControlGroup') == '/system.slice/' + UNIT, '服务 cgroup 与指定 CE unit 不符')
        require(data.get('MainPID', '').isdigit() and int(data['MainPID']) > 0, '服务 MainPID 无效')
        return data

    def launch_config(self, service):
        # 复用 install-ce-supervision.py 已安装的 launcher；不执行它，也不打印 argv/env。
        match = re.search(r'argv\[\]=(.*?) ;', service.get('ExecStart', ''))
        require(match is not None, '无法识别服务 ExecStart')
        argv = shlex.split(match.group(1))
        require(len(argv) == 2 and Path(argv[0]).name.startswith('python3')
                and Path(argv[1]).name == 'launch.py', '服务已更换启动方式，请先人工核实')
        launch = Path(argv[1])
        config = read_json(launch.with_name('process.json'))
        require(Path(config['binary']) == self.binary and Path(config['cwd']).resolve() == self.repo,
                'launcher 未指向本仓库 dist/ce-linux-x64')
        require(config['argv'][0] == str(self.binary) and '--daemon' in config['argv'],
                'launcher 参数不是预期 daemon')
        require(any(a.startswith('--jupyter=') for a in config['argv']),
                '必须复用显式配置的 Jupyter，禁止意外启动新实例')
        ce_home = Path(config['env']['HOME']).resolve()
        require(ce_home != self.protected_home.resolve(), '主 CE HOME 与 ce-new 重叠，拒绝操作')
        return config, ce_home

    def process(self, pid, binary, argv=None, home=None):
        proc = Path(f'/proc/{pid}')
        before = identity(pid)
        require(os.readlink(proc / 'exe').removesuffix(' (deleted)') == str(binary),
                '运行 exe 路径不符，拒绝操作')
        if argv is not None:
            actual = [os.fsdecode(x) for x in (proc / 'cmdline').read_bytes().split(b'\0') if x]
            require(actual == argv, '运行参数与 launcher 不符，拒绝操作')
        if home is not None:
            env = dict(os.fsdecode(x).split('=', 1) for x in
                       (proc / 'environ').read_bytes().split(b'\0') if x)
            require(Path(env.get('HOME', '')).resolve() == home, '运行 HOME 不符')
        require(identity(pid) == before, '检查期间进程发生变化')
        return before

    def state(self, home, pid):
        daemon = read_json(home / '.ce/daemon.json')
        require(daemon.get('pid') == pid and daemon.get('starting') is False, 'daemon 元信息尚未就绪或 PID 不符')
        port = daemon.get('port')
        require(type(port) is int and 0 < port < 65536, 'daemon 控制端口无效')
        try:
            with self.http.open(f'http://127.0.0.1:{port}/control/state', timeout=3) as response:
                state = json.load(response)
        except Exception:
            raise Failure('本机 CE 控制接口不可用') from None
        require(state.get('running') is True and state.get('pid') == pid, '控制接口身份不符')
        # 响应包含 PIN/连接码；仅在内存使用，禁止落盘或整包输出。
        return state

    def protected(self):
        daemon = read_json(self.protected_home / '.ce/daemon.json')
        pid = daemon['pid']
        proc = Path(f'/proc/{pid}')
        before = identity(pid)
        argv = [os.fsdecode(x) for x in (proc / 'cmdline').read_bytes().split(b'\0') if x]
        require(str(self.repo / '.task-native-pty/src/cli/main.ts') in argv
                and '--daemon' in argv, 'ce-new 启动入口与预期不符')
        group = (proc / 'cgroup').read_text()
        require('/' + UNIT not in group, 'ce-new 属于将重启的 cgroup，拒绝操作')
        self.process(pid, Path(os.readlink(proc / 'exe')), argv, self.protected_home.resolve())
        require(self.state(self.protected_home, pid).get('wsConnected') is True, 'ce-new 中继未连接')
        require(identity(pid) == before, 'ce-new 在检查中发生变化')
        # 还记录原始参数和 cgroup，后续只比较，不打印。
        return before, tuple(argv), group

    def current(self):
        service = self.service()
        config, home = self.launch_config(service)
        pid = int(service['MainPID'])
        ident = self.process(pid, self.binary, config['argv'], home)
        require(Path(f'/proc/{pid}/cwd').resolve() == self.repo, '运行工作目录不符')
        cgroups = Path(f'/proc/{pid}/cgroup').read_text().splitlines()
        require(any(line.endswith(':' + service['ControlGroup']) for line in cgroups),
                'MainPID 不属于指定 unit 的 cgroup')
        return ident, config, home, self.state(home, pid)

    def jupyter(self, config, state):
        url = local_url(state['jupyter'])
        configured = next(a.split('=', 1)[1] for a in config['argv'] if a.startswith('--jupyter='))
        require(local_url(configured) == url, '控制接口 Jupyter 与 launcher 不符')
        # 优先使用实际运行参数中的 token；不调用 CLI、不将 token 放进 URL/日志。
        token = next((a.split('=', 1)[1] for a in config['argv'] if a.startswith('--jupyter-token=')), None)
        if token is None:
            raise Failure('launcher 无显式 Jupyter token，请人工核实认证方式')
        request = urllib.request.Request(url, headers={'Authorization': 'token ' + token})
        try:
            with self.http.open(request, timeout=3) as response:
                require(response.status == 200 and isinstance(json.load(response), dict), 'Jupyter 健康响应无效')
        except Exception:
            raise Failure('Jupyter /api/status 未返回有效 HTTP 200') from None

    def preflight(self):
        require(platform.system() == 'Linux' and platform.machine() == 'x86_64', '仅支持本机 Linux x64')
        require(shutil.which('bun') is not None, '找不到 Bun；不会自动安装依赖')
        require((self.repo / 'node_modules').is_dir(), '缺少 node_modules，请先在仓库准备依赖')
        require(not self.binary.is_symlink() and self.binary.is_file(), '本机产物必须是常规文件')
        inside(self.binary, self.repo)
        inside(self.repo / '.task-local-ce-update', self.repo)
        require('/' + UNIT not in Path('/proc/self/cgroup').read_text(),
                '更新脚本自身位于主 CE cgroup；请从 ce-new 或独立终端执行')
        require(Path('/usr/local/bin/ce').is_symlink()
                and Path('/usr/local/bin/ce').resolve() == self.binary,
                'ce 命令未链接到本仓库产物')
        package = read_json(self.repo / 'package.json')
        require(isinstance(package.get('version'), str)
                and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9.+_-]*', package['version']), 'package version 无效')
        self.version = 'v' + package['version']
        self.original = self.current()
        self.guard = self.protected()
        require(self.original[3].get('wsConnected') is True, '主 CE 中继尚未连接，请先处理现有故障')
        self.jupyter(self.original[1], self.original[3])
        self.original_hash = digest(self.binary)
        require(digest(Path(f'/proc/{self.original[0][0]}/exe')) == self.original_hash,
                '磁盘产物与运行 exe 不同；请先核实上次未完成的更新')
        print(f'[预检通过] {UNIT} PID={self.original[0][0]}；ce-new PID={self.guard[0][0]}；目标版本 {self.version}')

    def verify(self, expected_hash, expected_version, previous=None):
        ident, config, home, state = self.current()
        require(previous is None or ident != previous, '服务尚未切换到新进程')
        require(digest(self.binary) == expected_hash
                and digest(Path(f'/proc/{ident[0]}/exe')) == expected_hash, '运行 exe / 磁盘产物 SHA256 不符')
        require(state.get('version') == expected_version, '控制接口版本不符')
        require(state.get('wsConnected') is True, '主 CE 中继尚未连接')
        self.jupyter(config, state)
        require(self.protected() == self.guard, 'ce-new 身份、启动参数或 cgroup 发生变化')
        return ident[0]

    def build(self):
        root = inside(self.repo / '.task-local-ce-update', self.repo)
        root.mkdir(mode=0o700, exist_ok=True)
        self.stage = Path(tempfile.mkdtemp(prefix='run-', dir=root))
        for name in ('tmp', 'cache'):
            (self.stage / name).mkdir()
        environment = dict(os.environ, TMPDIR=str(self.stage / 'tmp'), BUN_TMPDIR=str(self.stage / 'tmp'),
                           BUN_INSTALL_CACHE_DIR=str(self.stage / 'cache'), XDG_CACHE_HOME=str(self.stage / 'cache'))
        output = self.stage / 'ce-linux-x64'
        command = ['bun', 'build', 'src/cli/main.ts', '--compile', '--target=' + TARGET,
                   '--outfile=' + str(output), '--define', 'CE_VERSION=' + json.dumps(self.version)]
        print(f'[构建] 仅 {TARGET}；记录目录 {self.stage}', flush=True)
        with (self.stage / 'build.log').open('wb') as log:
            try:
                result = subprocess.run(command, cwd=self.repo, env=environment,
                                        stdout=log, stderr=log, timeout=180, check=False)
            except (OSError, subprocess.TimeoutExpired):
                raise Failure('本机构建失败或超过 180 秒，未替换产物、未重启') from None
        require(result.returncode == 0, f'本机构建失败（退出 {result.returncode}），未替换产物、未重启')
        with output.open('rb') as stream:
            header = stream.read(20)
            require(header[:6] == b'\x7fELF\x02\x01' and header[18:20] == b'\x3e\x00', '构建产物不是 Linux x64 ELF')
            with mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as binary:
                require(binary.find(self.version.encode()) >= 0, '产物缺少目标版本；禁止启动产物做探测')
        output.chmod(0o755)
        return output, digest(output)

    def revalidate(self):
        require(self.current()[:3] == self.original[:3], '构建期间主 CE 身份或 launcher 发生变化')
        require(self.protected() == self.guard, '构建期间 ce-new 发生变化')
        require(digest(self.binary) == self.original_hash, '构建期间磁盘产物被其他操作替换')
        require('v' + read_json(self.repo / 'package.json')['version'] == self.version, '构建期间版本被修改')

    def install(self, output, expected_hash):
        require(os.geteuid() == 0, '--apply 需要 root（不会自动调用 sudo）')
        inside(self.binary, self.repo)
        manifest = self.binary.parent / 'sha256.txt'
        require(not manifest.is_symlink(), '校验清单不能是符号链接')
        require(self.stage.stat().st_dev == self.binary.parent.stat().st_dev, '暂存和 dist 不在同一文件系统')
        shutil.copy2(self.binary, self.stage / 'previous-ce-linux-x64')
        if manifest.exists():
            shutil.copy2(manifest, self.stage / 'previous-sha256.txt')
        lines = []
        for name in BINARIES:
            item = self.binary.parent / name
            if item.exists():
                require(not item.is_symlink(), 'dist 平台产物不能是符号链接')
                lines.append(f'{expected_hash if item == self.binary else digest(item)}  {name}\n')
        staged_manifest = self.stage / 'sha256.txt'
        staged_manifest.write_text(''.join(lines))
        staged_manifest.chmod(0o644)
        require(digest(output) == expected_hash, '暂存产物在安装前发生变化')
        self.revalidate()
        os.replace(output, self.binary)
        self.installed = True
        os.replace(staged_manifest, manifest)
        print(f'[已替换] SHA256={expected_hash}；旧产物保留在 {self.stage}')

    def restart(self):
        require(self.protected() == self.guard, '重启前 ce-new 发生变化，停止后续操作')
        self.restart_requested = True
        # 唯一服务变更命令；不用 pkill/killall、控制接口 restart/update 或 ce-new。
        self.systemctl('restart', UNIT, timeout=75)

    def wait_healthy(self, expected_hash):
        deadline = time.monotonic() + self.timeout
        while True:
            # ce-new 保护失败立即结束，不能作为主服务启动中的短暂状态吞掉。
            require(self.protected() == self.guard, 'ce-new 保护检查失败')
            try:
                return self.verify(expected_hash, self.version, self.original[0])
            except Failure as error:
                if time.monotonic() >= deadline:
                    raise Failure(f'重启后健康验证超时：{error}') from None
            time.sleep(1)

    def run(self, mode):
        self.preflight()
        if mode == 'dry-run':
            print('[dry-run] 将仅构建 Linux x64 → 暂存校验 → 备份/原子替换 dist → '
                  'systemctl restart ce-daemon.service → 校验哈希/版本/中继/Jupyter/ce-new；未写入、未重启')
            return
        if mode == 'check-only':
            pid = self.verify(self.original_hash, self.version)
            print(f'[健康通过] PID={pid}；运行版本/产物 SHA256 一致；中继连接；Jupyter HTTP 200；ce-new 未变')
            return
        require(mode != 'apply' or os.geteuid() == 0, '--apply 需要 root（不会自动调用 sudo）')
        root = inside(self.repo / '.task-local-ce-update', self.repo)
        root.mkdir(mode=0o700, exist_ok=True)
        lock = root / 'update.lock'
        require(not lock.is_symlink(), '锁文件不能是符号链接')
        with lock.open('a') as stream:
            try:
                fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise Failure('已有本机更新/构建正在进行') from None
            self.revalidate()
            output, expected_hash = self.build()
            self.revalidate()
            if mode == 'build-only':
                require(self.protected() == self.guard, 'ce-new 发生变化')
                print(f'[仅构建通过] {output}；SHA256={expected_hash}；未替换 dist、未重启')
                return
            self.install(output, expected_hash)
            self.restart()
            pid = self.wait_healthy(expected_hash)
            print(f'[更新通过] PID={pid}；{self.version}；运行/磁盘 SHA256 一致；'
                  '中继连接；Jupyter HTTP 200；ce-new 身份未变且连接正常')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    for name, help_text in [('dry-run', '只读预检并展示计划（默认）'),
                            ('check-only', '只读验证运行产物、连接与 Jupyter'),
                            ('build-only', '本机实际构建至暂存，不替换、不重启'),
                            ('apply', '本机构建、替换并精确重启主 CE')]:
        modes.add_argument('--' + name, dest='mode', action='store_const', const=name, help=help_text)
    parser.add_argument('--timeout', type=int, default=60, help='重启后健康重试窗口，默认 60 秒')
    args = parser.parse_args()
    if not 1 <= args.timeout <= 300:
        parser.error('--timeout 必须在 1..300 秒')
    os.umask(0o077)
    updater = Updater(Path(__file__).resolve().parent.parent, args.timeout)
    try:
        updater.run(args.mode or 'dry-run')
    except (Exception, KeyboardInterrupt) as error:
        # 不输出未知异常的字符串，避免来自网络/参数的凭据进入错误日志。
        message = str(error) if isinstance(error, Failure) else type(error).__name__
        print('[失败] ' + message, file=sys.stderr)
        if updater.installed:
            print('[需处理] 已替换磁盘产物；重启请求=' + str(updater.restart_requested)
                  + f'。旧产物/清单：{updater.stage}；不自动回滚或再次重启，请核实后恢复。', file=sys.stderr)
        elif updater.stage:
            print(f'[保留] 构建记录：{updater.stage}；未替换产物、未重启', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
