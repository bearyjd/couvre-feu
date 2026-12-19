#!/usr/bin/env python3
# timeout-ok-file: measured: shell snippets <0.1 s against 3-10 s limits (load 3-6)
"""Native ash integration fixtures. No root writes, vendor payload or live router.

Vendor adapter fixtures substitute the pinned payload/attestation boundary,
inside an independently generated private module. Direct native helper fixtures
also cover bounded comm parsing and credential classification. Other adapter
fixtures measure admission call counts, serialization and cleanup ordering;
none establish actual platform trust or router latency.
"""
import fcntl
import hashlib
import json
import importlib.util
import os
from pathlib import Path
import shlex
import shutil
import signal
import subprocess
import tempfile
import tarfile
import sys
import time
import unittest

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO / 'tests/fixtures'))
from pinned_helper import fixture_environment, fixture_source
import partition
BB = shutil.which('busybox')
if not BB and not os.environ.get('CF_TEST_SHELL'):
    raise SystemExit('Native BusyBox ash required: set CF_TEST_SHELL to its absolute binary and ash')
SHELL = shlex.split(os.environ.get('CF_TEST_SHELL', (BB or '') + ' ash'))
PROFILE = 'gl-xe3000-4.8.3-logd-011-v1'
spec = importlib.util.spec_from_file_location('install_fixtures', REPO / 'tests/test-install.py')
fixtures = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixtures)


class StrictEntryTests(unittest.TestCase):
    def setUp(self):
        self.expected_profile = 'strict'
        self.tmp = tempfile.TemporaryDirectory(prefix='couvre-feu-platform-entry-')
        self.root = Path(self.tmp.name)
        self.env = fixture_environment(dict(os.environ, CF_TEST_MODE='1', CF_ROOT=str(self.root)))
        for key in ['SSH_CONNECTION', 'SSH_CLIENT', 'LD_LIBRARY_PATH', 'LD_PRELOAD', 'LD_AUDIT']:
            self.env.pop(key, None)
        self.source = self.root / 'release'
        shutil.copytree(fixture_source(REPO) / 'router', self.source)
        self.backend = self.root / 'backend'
        self.backend.mkdir(mode=0o700)
        (self.backend / '.couvrefeu-test-backend').touch()
        for name in ['iptables', 'ip6tables', 'ipset', 'uci', 'conntrack', 'ip', 'fw3', 'sync']:
            p = self.backend / name
            p.write_text('#!/bin/sh\nexit 0\n')
            p.chmod(0o700)
        self.env['CF_BACKEND_DIR'] = str(self.backend)

    def tearDown(self):
        self.tmp.cleanup()

    def run_entry(self, name='install.sh', args=(), env=None):
        return subprocess.run(SHELL + [str(self.source / name), *args], env=env or self.env, capture_output=True, text=True)

    def install(self):
        result = self.run_entry(args=['--protect', '02:00:00:00:00:01', '--activate'])
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_strict_first_install_uses_verified_source_modules(self):
        self.assertFalse((self.root / 'usr/lib/couvrefeu').exists())
        self.install()
        self.assertEqual((self.root / 'etc/couvrefeu/platform-profile').read_bytes(), b'strict\n')
        self.assertIn(str('platform-bootstrap.sh'), (self.root / 'etc/couvrefeu/backup/usr_lib_couvrefeu_platform-bootstrap.sh.after').name)
        self.assertIn('/etc/.couvrefeu-release-', (self.root / 'etc/sysupgrade.conf').read_text())
        result = self.run_entry('uninstall.sh')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.root / 'etc/couvrefeu').exists())
        self.assertFalse((self.root / '.couvrefeu-recovery.done').exists())

    def test_actual_scoped_activation_preserves_scope_inventory_and_restoration(self):
        args=['--protect','02:00:00:00:00:aa','--rpc-allow','02:00:00:00:00:01','--activate']
        result=self.run_entry(args=args)
        self.assertEqual(result.returncode,0,result.stderr+result.stdout)
        private=self.root/'etc/couvrefeu'
        self.assertEqual((private/'rpc-allowed').read_bytes(),b'02:00:00:00:00:01\n')
        self.assertTrue((private/'backup/etc_couvrefeu_rpc-allowed.after').exists())
        self.assertIn(b'X\t1\nG\t',(private/'state').read_bytes())
        result=self.run_entry('uninstall.sh')
        self.assertEqual(result.returncode,0,result.stderr+result.stdout)
        self.assertFalse(private.exists())

    def test_environment_cannot_supply_admission_or_pins(self):
        for key in ['CF_PLATFORM_ADMITTED', 'CF_PLATFORM_PROFILE', 'CF_PLATFORM_LOCKED', 'CF_PLATFORM_NESTED', 'CF_PLATFORM_CALLER_PID', 'CF_PLATFORM_OWNER', 'CF_PLATFORM_LIB', 'CF_RELEASE_ID', 'CF_RELEASE_MODULES', 'CF_VENDOR_PROFILE', 'CF_OS_TRUST_PROFILE', 'CF_PLATFORM_ENTRY_TICK', 'CF_PLATFORM_INITIAL_WRITE', 'vp_profile', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT']:
            with self.subTest(key=key):
                result = self.run_entry(args=['--protect', '02:00:00:00:00:01', '--activate'], env=dict(self.env, **{key:'injected'}))
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse((self.root / 'etc/couvrefeu').exists())

    def test_fixture_flags_refuse_real_root_before_platform_bootstrap(self):
        # A copied and freshly pinned inert bootstrap records any entry into the
        # vendor payload boundary. Invalid fixture flags must precede that call.
        marker = self.root / 'bootstrap-entered'
        bootstrap = self.source / 'lib/platform-bootstrap.sh'
        source = bootstrap.read_text()
        start = source.index('platform_bootstrap_vendor() {')
        stop = source.index('platform_verify_modules()', start)
        source = source[:start] + f'platform_bootstrap_vendor() {{ touch "{marker}"; exit 99; }}\n' + source[stop:]
        bootstrap.write_text(source)
        compiler = (REPO / 'tools/freeze-router-release.py').read_text().replace("Path(__file__).resolve().parent / 'strip-test-mode.py'", 'Path(' + repr(str(REPO / 'tools/strip-test-mode.py')) + ')').replace("router = Path(__file__).resolve().parents[1] / 'router'", 'router = Path(' + repr(str(self.source)) + ')')
        subprocess.run(['python3', '-c', compiler], check=True, capture_output=True)
        for mode, root in [('1', '/'), ('1', '/tmp'), ('2', str(self.root)), ('0', str(self.root))]:
            for name in ['install.sh', 'uninstall.sh']:
                args = ['--platform-profile', PROFILE] if name == 'install.sh' else []
                result = self.run_entry(name, args=args, env=dict(self.env, CF_TEST_MODE=mode, CF_ROOT=root))
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(marker.exists())

    def test_substituted_source_refuses_before_managed_changes(self):
        (self.source / 'lib/core.sh').write_text('exit 0\n')
        result = self.run_entry(args=['--protect', '02:00:00:00:00:01', '--activate'])
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.root / 'etc/couvrefeu').exists())

    def test_unknown_duplicate_and_changed_selection_refuse(self):
        for args in [['--platform-profile', 'unknown'], ['--platform-profile', 'strict', '--platform-profile', 'strict']]:
            self.assertNotEqual(self.run_entry(args=args).returncode, 0)
        self.install()
        profile = self.root / 'etc/couvrefeu/platform-profile'
        for content in [b'strict\n\n', b'strict\x00\n', b'strict\n'+b'\n'*1048576, b'strict\n'+b'\x00'*1048576, (PROFILE+'\n').encode()]:
            profile.write_bytes(content)
            self.assertNotEqual(self.run_entry('uninstall.sh').returncode, 0)
            self.assertTrue((self.root / 'etc/couvrefeu/backup').exists())

    def test_private_profile_metadata_refuses(self):
        self.install()
        profile = self.root / 'etc/couvrefeu/platform-profile'
        profile.chmod(0o640)
        self.assertNotEqual(self.run_entry('uninstall.sh').returncode, 0)
        self.assertTrue((self.root / 'etc/couvrefeu/backup').exists())

    def test_completion_fifo_and_symlink_fifo_refuse_before_attestation(self):
        done = self.root / '.couvrefeu-recovery.done'
        fifo = self.root / 'completion-pipe'
        os.mkfifo(fifo, 0o600)
        for symlink in [False, True]:
            with self.subTest(symlink=symlink):
                done.unlink(missing_ok=True)
                if symlink: done.symlink_to(fifo)
                else: os.mkfifo(done, 0o600)
                result = subprocess.run(SHELL+[str(self.source/'uninstall.sh')],
                    env=self.env, capture_output=True, text=True, timeout=3)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('regular_file', result.stderr)
                self.assertFalse((self.root/'.couvrefeu-install.lock').exists())
                self.assertTrue(done.is_symlink() or done.exists())
                done.unlink()

    def test_scoped_done3_survives_each_cleanup_delete_and_restores_exact_original(self):
        private = self.root/'etc/couvrefeu'
        private.mkdir(parents=True, mode=0o700)
        scope = private/'rpc-allowed'
        scope.write_bytes(b'02:00:00:00:00:09\n'); scope.chmod(0o600)
        original = fixtures.exact_signature(scope)
        args=['--protect','02:00:00:00:00:aa','--rpc-allow','02:00:00:00:00:01','--activate']
        # Reuse the complete deletion-boundary proof with actual scoped install.
        def scoped_install():
            result=self.run_entry(args=args)
            self.assertEqual(result.returncode,0,result.stderr+result.stdout)
        self.install=scoped_install
        # The original private directory remains after exact restoration.
        self._cleanup_boundary_proof(expect_base=True)
        self.assertEqual(scope.read_bytes(), b'02:00:00:00:00:09\n')
        self.assertEqual(fixtures.exact_signature(scope), original)

    def test_done_binding_survives_every_cleanup_boundary(self):
        self._cleanup_boundary_proof()

    def _cleanup_boundary_proof(self, expect_base=False):
        # These are exact restoration transactions with actual source modules.
        # Every deletion position includes staged profile and both new helpers.
        self.install()
        result = self.run_entry('uninstall.sh', env=dict(self.env, CF_TEST_UNINSTALL_CLEANUP_FAIL_AFTER='1'))
        self.assertNotEqual(result.returncode, 0)
        done = self.root / '.couvrefeu-recovery.done'
        self.assertTrue(done.exists())
        self.assertEqual(done.read_text().splitlines()[:2], ['3', self.expected_profile])
        self.assertEqual(done.stat().st_mode & 0o777, 0o600)
        recovery = self.root / '.couvrefeu-recovery'
        # Resume the actual cleanup once per surviving entry. DONE must survive
        # deletion of the helper/profile records and the final journal removal.
        while recovery.exists() and list(recovery.iterdir()):
            previous = len(list(recovery.iterdir()))
            result = self.run_entry('uninstall.sh', env=dict(self.env, CF_TEST_UNINSTALL_CLEANUP_FAIL_AFTER='1'))
            self.assertNotEqual(result.returncode, 0, result.stderr)
            self.assertTrue(done.exists())
            self.assertLess(len(list(recovery.iterdir())), previous, result.stderr)
        result = self.run_entry('uninstall.sh', env=dict(self.env, CF_TEST_UNINSTALL_CLEANUP_FAIL_AT='journal'))
        self.assertNotEqual(result.returncode, 0, result.stderr)
        self.assertFalse(recovery.exists())
        self.assertTrue(done.exists())
        result = self.run_entry('uninstall.sh', env=dict(self.env, CF_TEST_UNINSTALL_CLEANUP_FAIL_AT='done'))
        self.assertNotEqual(result.returncode, 0, result.stderr)
        self.assertTrue(done.exists())
        self.assertFalse((self.root / '.couvrefeu-install.lock').exists())
        self.assertEqual(self.run_entry('uninstall.sh').returncode, 0)
        self.assertFalse(done.exists())
        self.assertEqual((self.root / 'etc/couvrefeu').exists(), expect_base)

    def test_completion_profile_and_release_conflict_refuse(self):
        self.install()
        self.run_entry('uninstall.sh', env=dict(self.env, CF_TEST_UNINSTALL_CLEANUP_FAIL_AT='journal'))
        done = self.root / '.couvrefeu-recovery.done'
        lines = done.read_text().splitlines()
        for tail in [b'\n'*1048576,b'\x00'*1048576]:
            done.write_bytes(('\n'.join(lines)+'\n').encode()+tail)
            self.assertNotEqual(self.run_entry('uninstall.sh').returncode,0)
            self.assertTrue(done.exists())
        for replacement in [['3', PROFILE, lines[2]], ['3', 'strict', '0'*64], ['2', 'strict', lines[2]]]:
            done.write_text('\n'.join(replacement)+'\n')
            self.assertNotEqual(self.run_entry('uninstall.sh').returncode, 0)
            self.assertTrue(done.exists())

    def _session_fds(self, sid):
        # Every fd of every process in the stalled command's session (cfctl, timeout, dd).
        targets = set()
        for proc in Path('/proc').iterdir():
            if not proc.name.isdigit():
                continue
            try:
                if os.getsid(int(proc.name)) != sid:
                    continue
                for fd in (proc / 'fd').iterdir():
                    try:
                        info = fd.stat()
                        targets.add((info.st_dev, info.st_ino))
                    except OSError:
                        pass
            except OSError:
                pass
        return targets

    def test_open_stdin_sync_holds_no_lock_and_expire_proceeds(self):
        # Behavioural: real installed cfctl, EOF withheld, under this class's profile.
        self.install()
        tmp = self.root / 'tmp'
        tmp.mkdir(exist_ok=True)
        tmp.chmod(0o1777)  # Unconditional: a pre-existing tmp must also be the sticky stand-in.
        cfctl = str(self.root / 'usr/sbin/cfctl')
        baseline = subprocess.run(SHELL + [cfctl, 'expire'], env=self.env, capture_output=True, text=True, timeout=60)
        baseline_errors = json.loads(baseline.stdout)['errors']
        # Only lock-free work reaches this backend error: expire got past every lock.
        self.assertIn('invalid_lan_address', baseline_errors, baseline.stdout + baseline.stderr)
        mutex = (self.root / '.couvrefeu-mutex').stat()
        # Negative control: a held transaction mutex that creates none of the named lock
        # files must make expire diverge from baseline, so the equality below discriminates.
        with open(self.root / '.couvrefeu-mutex', 'rb') as held:
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
            contended = subprocess.run(SHELL + [cfctl, 'expire'], env=self.env, capture_output=True,
                                       text=True, timeout=60)
        self.assertNotEqual((contended.returncode, contended.stdout), (baseline.returncode, baseline.stdout),
                            contended.stdout + contended.stderr)
        self.assertIn('transaction_contention', contended.stdout + contended.stderr)
        for command in ('sync', 'rpc-sync'):
            with self.subTest(command=command):
                child = subprocess.Popen(SHELL + [cfctl, command], env=self.env, stdin=subprocess.PIPE,
                                         stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                         start_new_session=True)
                try:
                    child.stdin.write('{"version":1')
                    child.stdin.flush()  # EOF withheld.
                    deadline = time.monotonic() + 8
                    staged = []
                    while not staged:
                        self.assertIsNone(child.poll(), 'stalled command exited before staging')
                        self.assertLess(time.monotonic(), deadline, 'stdin stage never began')
                        staged = [p for p in tmp.iterdir() if p.name.startswith('couvrefeu-input.')
                                  and (p / 'input').exists() and (p / 'input').stat().st_size]
                        time.sleep(0.01)
                    for lock in ('tmp/couvrefeu-platform.lock', 'etc/couvrefeu/runtime/lock',
                                 '.couvrefeu-install.lock'):
                        self.assertFalse((self.root / lock).exists(), lock)
                    self.assertNotIn((mutex.st_dev, mutex.st_ino), self._session_fds(child.pid),
                                     'stalled stdin holds the transaction mutex')
                    # Liveness is sampled as expire starts: the stall has only a 10s input
                    # deadline, which a loaded host may outlast during expire itself.
                    self.assertIsNone(child.poll(), 'stalled command exited before expire started')
                    expire = subprocess.run(SHELL + [cfctl, 'expire'], env=self.env, capture_output=True,
                                            text=True, timeout=60)
                    self.assertEqual(json.loads(expire.stdout)['errors'], baseline_errors, expire.stdout + expire.stderr)
                    self.assertEqual(expire.returncode, baseline.returncode)
                    if child.poll() is not None:
                        # Exited meanwhile: only the stalled stdin's own input deadline is acceptable.
                        out, err = child.communicate(timeout=10)
                        self.assertIn('input_deadline_or_read_failure', out + err)
                finally:
                    if child.poll() is None:
                        os.killpg(child.pid, signal.SIGKILL)
                    child.communicate(timeout=10)


class VendorRecoveryTests(unittest.TestCase):
    # Same actual uninstall/restoration/cleanup code, with an explicitly private
    # inert platform boundary. This also proves selection after profile removal.
    tearDown = StrictEntryTests.tearDown
    run_entry = StrictEntryTests.run_entry
    test_done_binding_survives_every_cleanup_boundary = StrictEntryTests.test_done_binding_survives_every_cleanup_boundary
    _cleanup_boundary_proof = StrictEntryTests._cleanup_boundary_proof
    test_completion_fifo_and_symlink_fifo_refuse_before_attestation = StrictEntryTests.test_completion_fifo_and_symlink_fifo_refuse_before_attestation
    _session_fds = StrictEntryTests._session_fds
    test_open_stdin_sync_holds_no_lock_and_expire_proceeds = StrictEntryTests.test_open_stdin_sync_holds_no_lock_and_expire_proceeds

    def setUp(self):
        StrictEntryTests.setUp(self)
        self.expected_profile = PROFILE
        tmp = self.root / 'tmp'
        tmp.mkdir(mode=0o1777); tmp.chmod(0o1777)
        bootstrap = self.source / 'lib/platform-bootstrap.sh'
        source = bootstrap.read_text()
        start = source.index('platform_bootstrap_vendor() {')
        stop = source.index('platform_verify_modules()', start)
        source = source[:start] + 'platform_bootstrap_vendor() { :; }\n' + source[stop:]
        source = source.replace('/tmp/couvrefeu-platform.lock', str(tmp / 'couvrefeu-platform.lock'))
        source = source.replace("'%u:%g:%a' /tmp)", "'%u:%g:%a' " + str(tmp) + ')').replace('0:0:1777', f'{os.getuid()}:{os.getgid()}:1777')
        source = source.replace('        vp_transaction_check >/dev/null', '        vp_transaction_check() { return 0; }; vp_transaction_check >/dev/null')
        bootstrap.write_text(source)
        compiler = (REPO / 'tools/freeze-router-release.py').read_text()
        compiler = compiler.replace("Path(__file__).resolve().parent / 'strip-test-mode.py'", 'Path(' + repr(str(REPO / 'tools/strip-test-mode.py')) + ')').replace("router = Path(__file__).resolve().parents[1] / 'router'", 'router = Path(' + repr(str(self.source)) + ')')
        result = subprocess.run(['python3', '-c', compiler], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def install(self):
        result = self.run_entry(args=['--platform-profile', PROFILE, '--protect', '02:00:00:00:00:01', '--activate'])
        self.assertEqual(result.returncode, 0, result.stderr)

    # Real SIGKILLs of the actual vendor-profile installer, then the documented
    # single recovery command and ordinary uninstall (subclasses rerun these
    # under the OS-trust profile). The root starts with one exact original.
    PROFILE_KEY = 'etc_couvrefeu_platform-profile'
    PLATFORM_LOCK = 'tmp/couvrefeu-platform.lock'
    RUNTIME_LOCK = 'etc/couvrefeu/runtime/lock'

    def vendor_args(self):
        return ['--platform-profile', self.expected_profile, '--protect', '02:00:00:00:00:01', '--activate']

    def restoration_snapshot(self):
        result = {}
        for path in sorted(self.root.rglob('*')):
            rel = path.relative_to(self.root)
            if rel.parts[0] in ('release', 'backend', 'tmp', '.couvrefeu-mutex', '.couvrefeu-transaction'):
                continue
            info = path.lstat()
            data = path.read_bytes() if path.is_file() and not path.is_symlink() else None
            mtime = None if path.is_dir() and not path.is_symlink() else info.st_mtime_ns
            result[str(rel)] = (info.st_mode, info.st_uid, info.st_gid, mtime, data)
        return result

    def evidence(self):
        return {str(p.relative_to(self.root)): (p.lstat().st_mode, p.read_bytes() if p.is_file() and not p.is_symlink() else os.readlink(p) if p.is_symlink() else None)
                for p in sorted(self.root.rglob('*')) if p.relative_to(self.root).parts[0] not in ('release', 'backend')}

    def killed_vendor(self, crash, value):
        original = self.root / 'etc/sysupgrade.conf'
        if not original.exists():
            original.parent.mkdir(mode=0o755, exist_ok=True)
            original.write_bytes(b'# exact vendor original\n')
            original.chmod(0o644)
        before = self.restoration_snapshot()
        result = self.run_entry(args=self.vendor_args(), env=dict(self.env, **{crash: value}))
        self.assertEqual(result.returncode, -signal.SIGKILL, result.stdout + result.stderr)
        owner = (self.root / '.couvrefeu-transaction').read_text().splitlines()
        self.assertEqual(owner[7], self.expected_profile)
        return before

    def vendor_recover(self):
        return self.run_entry('cfctl', args=['recover-install-lock'])

    def vendor_recover_and_uninstall(self, before):
        recovered = self.vendor_recover()
        self.assertEqual(recovered.returncode, 0, recovered.stdout + recovered.stderr)
        removed = self.run_entry('uninstall.sh')
        self.assertEqual(removed.returncode, 0, removed.stdout + removed.stderr)
        self.assertEqual(self.restoration_snapshot(), before)
        for rel in (self.PLATFORM_LOCK, '.couvrefeu-prepared', '.couvrefeu-recovery-required', '.couvrefeu-recovery.done'):
            self.assertFalse((self.root / rel).exists(), rel)

    def vendor_refused_without_changes(self, operation, message):
        before = self.evidence()
        result = operation()
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(message, result.stdout + result.stderr)
        self.assertEqual(self.evidence(), before, 'refusal changed recovery evidence')
        return result

    def vendor_pre_ready(self, point):
        self.vendor_recover_and_uninstall(self.killed_vendor('CF_TEST_INSTALL_CRASH_AT', point))

    def test_vendor_kill_after_backup_mkdir_before_chmod_restores(self):
        self.vendor_pre_ready('journal-backup-created')

    def test_vendor_kill_after_backup_mkdir_restores(self):
        self.vendor_pre_ready('journal-backup')

    def test_vendor_kill_after_profile_before_record_restores(self):
        self.vendor_pre_ready(f'journal-{self.PROFILE_KEY}.before')

    def test_vendor_kill_after_profile_mtime_record_restores(self):
        self.vendor_pre_ready(f'journal-{self.PROFILE_KEY}.mtime')

    def test_vendor_kill_after_profile_staged_record_restores(self):
        self.vendor_pre_ready(f'journal-{self.PROFILE_KEY}.staged')

    def test_vendor_kill_after_profile_after_record_restores(self):
        self.vendor_pre_ready(f'journal-{self.PROFILE_KEY}.after')

    def test_vendor_kill_between_lib_copy_and_chmod_restores(self):
        self.vendor_pre_ready('journal-usr_lib_couvrefeu_platform-bootstrap.sh.copied')

    def test_vendor_kill_at_linked_restores(self):
        self.vendor_pre_ready('linked')

    def test_vendor_kill_after_prepared_restores(self):
        self.vendor_pre_ready('prepared')

    def test_vendor_torn_profile_staged_restores(self):
        before = self.killed_vendor('CF_TEST_INSTALL_CRASH_AT', f'journal-{self.PROFILE_KEY}.mtime')
        staged = self.root / f'etc/couvrefeu/backup/{self.PROFILE_KEY}.staged'
        self.assertFalse(staged.exists())
        staged.write_bytes(self.expected_profile.encode()[:9])
        staged.chmod(0o600)
        self.vendor_recover_and_uninstall(before)

    def test_vendor_unsafe_torn_profile_staged_refuses(self):
        self.killed_vendor('CF_TEST_INSTALL_CRASH_AT', f'journal-{self.PROFILE_KEY}.mtime')
        staged = self.root / f'etc/couvrefeu/backup/{self.PROFILE_KEY}.staged'
        target = self.root / 'foreign-profile'
        target.write_bytes(b''); target.chmod(0o600)
        for variant in ('symlink', 'mode', 'foreign'):
            with self.subTest(variant=variant):
                if variant == 'symlink':
                    staged.symlink_to(target)
                elif variant == 'mode':
                    staged.write_bytes(b''); staged.chmod(0o644)
                else:
                    staged.write_bytes(b'gl-xe3000-4.8.3-unknown'); staged.chmod(0o600)
                message = {'symlink': 'regular_file', 'mode': 'private_metadata', 'foreign': 'unknown_profile'}[variant]
                try:
                    self.vendor_refused_without_changes(self.vendor_recover, message)
                    self.vendor_refused_without_changes(lambda: self.run_entry('uninstall.sh'), message)
                finally:
                    staged.unlink()

    def vendor_materialize_crash(self, point):
        before = self.killed_vendor('CF_TEST_INSTALL_CRASH_AT', 'prepared')
        recovered = self.vendor_recover()
        self.assertEqual(recovered.returncode, 0, recovered.stdout + recovered.stderr)
        killed = self.run_entry('uninstall.sh', env=dict(self.env, CF_TEST_UNINSTALL_CRASH_AT=point))
        self.assertEqual(killed.returncode, -signal.SIGKILL, killed.stdout + killed.stderr)
        self.assertFalse((self.root / 'etc/couvrefeu/backup/ready').exists())
        self.vendor_recover_and_uninstall(before)

    def test_vendor_kill_after_materialize_clears_profile_restores(self):
        self.vendor_materialize_crash(f'materialize-{self.PROFILE_KEY}.cleared')

    def test_vendor_kill_after_materialized_profile_staged_restores(self):
        self.vendor_materialize_crash(f'materialize-{self.PROFILE_KEY}.staged')

    def assert_lock_window(self, rel, records):
        lock = self.root / rel
        self.assertEqual(lock.stat().st_mode & 0o7777, 0o700)
        self.assertEqual(sorted(p.name for p in lock.iterdir()), sorted(records))
        for name, expected in records.items():
            record = lock / name
            self.assertEqual(record.stat().st_mode & 0o7777, 0o600, name)
            self.assertEqual(record.read_text(), expected + '\n', name)

    def owner_line(self, index):
        return (self.root / '.couvrefeu-transaction').read_text().splitlines()[index]

    def test_vendor_runtime_lock_publication_windows_restore(self):
        # The stub backend never reaches an owned cf_lock (no live tools), so
        # these are the states cf_lock leaves, with its real modes; the real
        # kills run under the modeled kernel in OwnedRuntimeLockKillTests.
        for files in ([], [('token', 0)], [('token', 31)], [('token', None)],
                      [('token', None), ('pid', 0)], [('token', None), ('pid', -1)], [('token', None), ('pid', None)]):
            with self.subTest(files=[(n, l) for n, l in files]):
                if files:
                    self.tearDown(); self.setUp()
                before = self.killed_vendor('CF_TEST_INSTALL_CRASH_AT', 'intent')
                values = {'token': self.owner_line(5) + '\n', 'pid': self.owner_line(3) + '\n'}
                runtime = self.root / 'etc/couvrefeu/runtime'
                if not runtime.exists():
                    runtime.mkdir(mode=0o700)
                lock = runtime / 'lock'
                lock.mkdir(mode=0o700)
                for name, length in files:
                    data = values[name] if length is None else values[name][:length] if length >= 0 else values[name][:-2]
                    (lock / name).write_text(data)
                    (lock / name).chmod(0o600)
                self.vendor_recover_and_uninstall(before)

    def test_vendor_real_kill_platform_lock_publication_windows_restore(self):
        for point in ('platform-mkdir', 'platform-pid', 'platform-token'):
            with self.subTest(point=point):
                if point != 'platform-mkdir':
                    self.tearDown(); self.setUp()
                before = self.killed_vendor('CF_TEST_LOCK_CRASH_AT', point)
                records = {'platform-mkdir': {}, 'platform-pid': {'pid': self.owner_line(3)},
                           'platform-token': {'pid': self.owner_line(3), 'token': self.owner_line(5)}}[point]
                self.assert_lock_window(self.PLATFORM_LOCK, records)
                self.vendor_recover_and_uninstall(before)

    def platform_lock_state(self, records):
        """Replace the killed installer's platform lock records with `records`."""
        lock = self.root / self.PLATFORM_LOCK
        for name in [p.name for p in lock.iterdir()]:
            (lock / name).unlink()
        for name, data in records:
            (lock / name).write_bytes(data)
            (lock / name).chmod(0o600)

    def test_vendor_torn_platform_lock_records_restore(self):
        for torn in ('pid', 'token'):
            with self.subTest(torn=torn):
                if torn == 'token':
                    self.tearDown(); self.setUp()
                before = self.killed_vendor('CF_TEST_INSTALL_CRASH_AT', 'prepared')
                pid, token = self.owner_line(3), self.owner_line(5)
                if torn == 'pid':
                    self.platform_lock_state([('pid', pid.encode()[:-1])])
                else:
                    self.platform_lock_state([('pid', (pid + '\n').encode()), ('token', token.encode()[:20])])
                self.vendor_recover_and_uninstall(before)

    def test_vendor_decimal_prefix_platform_lock_pid_refuses(self):
        self.killed_vendor('CF_TEST_INSTALL_CRASH_AT', 'prepared')
        from harness import dead_prefix
        prefix = dead_prefix(self.owner_line(3))
        if prefix is None:
            self.skipTest('no dead proper decimal prefix of the owner pid')
        self.platform_lock_state([('pid', (prefix + '\n').encode())])
        self.vendor_refused_without_changes(self.vendor_recover, 'recovery lock owner mismatch')

    def test_vendor_live_platform_lock_holder_is_preserved(self):
        self.killed_vendor('CF_TEST_INSTALL_CRASH_AT', 'prepared')
        holder = subprocess.Popen(['sleep', '60'])
        self.addCleanup(holder.wait)
        self.addCleanup(holder.kill)
        self.platform_lock_state([('pid', f'{holder.pid}\n'.encode())])
        self.vendor_refused_without_changes(self.vendor_recover, 'live recovery lock holder')

    def test_vendor_owner_profile_selects_uninstall_after_pre_profile_kill(self):
        # The owner record is the sole profile evidence before the profile
        # journal record; a conflicting staged record still refuses.
        self.killed_vendor('CF_TEST_INSTALL_CRASH_AT', f'journal-{self.PROFILE_KEY}.staged')
        recovered = self.vendor_recover()
        self.assertEqual(recovered.returncode, 0, recovered.stdout + recovered.stderr)
        staged = self.root / f'etc/couvrefeu/backup/{self.PROFILE_KEY}.staged'
        staged.write_text('strict\n')
        self.vendor_refused_without_changes(lambda: self.run_entry('uninstall.sh'), 'changed_profile')

    def test_vendor_legacy_pre_ready_journal_cannot_select_vendor_profile(self):
        self.killed_vendor('CF_TEST_INSTALL_CRASH_AT', 'journal-backup')
        owner = self.root / '.couvrefeu-transaction'
        lines = owner.read_text().splitlines()
        lines[8] = 'none'
        owner.write_text('\n'.join(lines) + '\n')
        shutil.rmtree(self.root / '.couvrefeu-prepared')
        self.vendor_refused_without_changes(self.vendor_recover, 'legacy journal cannot select vendor profile')


class OwnedRuntimeLockKillTests(unittest.TestCase):
    """Real SIGKILLs inside an installation-owned cf_lock publication.

    Strict profile, modeled kernel backend (CF_TEST_INSTALL_KERNEL), so install
    reaches `installed_core apply-fw` under its own transaction. The kill takes
    the installer's whole session, as a power cut would. Vendor recovery of the
    same states is covered by VendorRecoveryTests with the real modes.
    """
    def setUp(self):
        sys.path.insert(0, str(REPO / 'tests/fixtures'))
        from harness import RouterFixture, PROTECTED
        self.fixture = RouterFixture()
        self.root = self.fixture.root
        self.protected = PROTECTED
        private = self.root / 'etc/couvrefeu'
        (private / 'state').unlink(); (private / 'protected').unlink(); private.rmdir()
        self.current = self.root / 'immutable-current-release'
        shutil.copytree(fixture_source(REPO) / 'router', self.current)
        self.current.chmod(0o700); (self.current / 'lib').chmod(0o700)
        self.fixture.env['CF_TEST_INSTALL_KERNEL'] = '1'

    def tearDown(self):
        self.fixture.close()

    def command(self, name, *args, **extra):
        return subprocess.run(SHELL + [str(self.current / name), *args], env=dict(self.fixture.env, **extra),
                              capture_output=True, text=True, timeout=90)

    def originals(self):
        result = {}
        for top in ('etc', 'usr'):
            for path in sorted((self.root / top).rglob('*')):
                info = path.lstat()
                if path.is_dir() and not path.is_symlink():
                    result[str(path.relative_to(self.root))] = ('directory', info.st_mode)
                else:
                    result[str(path.relative_to(self.root))] = (info.st_mode, info.st_mtime_ns, path.read_bytes())
        return result

    def owner(self):
        return (self.root / '.couvrefeu-transaction').read_text().splitlines()

    def test_real_kill_owned_runtime_lock_publication_windows_restore(self):
        for point in ('runtime-mkdir', 'runtime-token', 'runtime-pid'):
            with self.subTest(point=point):
                if point != 'runtime-mkdir':
                    self.tearDown(); self.setUp()
                before = self.originals()
                killed = self.command('install.sh', '--activate', '--protect', self.protected, CF_TEST_LOCK_CRASH_AT=point)
                self.assertEqual(killed.returncode, -signal.SIGKILL, killed.stdout + killed.stderr)
                owner = self.owner()
                self.assertEqual(owner[1], 'active')
                lock = self.root / 'etc/couvrefeu/runtime/lock'
                self.assertEqual(lock.stat().st_mode & 0o7777, 0o700)
                expected = {'runtime-mkdir': [], 'runtime-token': ['token'], 'runtime-pid': ['pid', 'token']}[point]
                self.assertEqual(sorted(p.name for p in lock.iterdir()), expected)
                for name in expected:
                    self.assertEqual((lock / name).stat().st_mode & 0o7777, 0o600, name)
                if expected:
                    self.assertEqual((lock / 'token').read_text(), owner[5] + '\n')
                if point == 'runtime-pid':
                    self.assertRegex((lock / 'pid').read_text(), r'^[1-9][0-9]*\n$')
                recovered = self.command('cfctl', 'recover-install-lock')
                self.assertEqual(recovered.returncode, 0, recovered.stdout + recovered.stderr)
                removed = self.command('uninstall.sh')
                self.assertEqual(removed.returncode, 0, removed.stdout + removed.stderr)
                self.assertEqual(self.originals(), before)

    def test_owned_lock_pid_write_error_leaves_no_token_only_lock(self):
        result = self.command('install.sh', '--activate', '--protect', self.protected, CF_TEST_LOCK_FAULT='pid')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('unsafe_lock', result.stdout + result.stderr)
        lock = self.root / 'etc/couvrefeu/runtime/lock'
        self.assertFalse(lock.exists(), sorted(p.name for p in lock.iterdir()) if lock.exists() else '')


class SyntheticLegacyDowngradeRefusalTests(unittest.TestCase):
    """A new digest-bound install cannot be rewritten into a legacy journal.

    Genuine historical byte restoration is covered separately by the pinned,
    inert test-install-legacy-recovery.py fixture. These deliberately conflicting
    states must preserve every byte and backend object on refusal.
    """
    def setUp(self):
        sys.path.insert(0, str(REPO / 'tests/fixtures'))
        from harness import RouterFixture, PROTECTED
        self.fixture = RouterFixture()
        self.root = self.fixture.root
        private = self.root / 'etc/couvrefeu'
        (private/'state').unlink(); (private/'protected').unlink(); private.rmdir()
        self.firewall = self.root / 'etc/config/firewall'
        self.original = fixtures.exact_signature(self.firewall)
        self.current = self.root / 'immutable-current-release'
        shutil.copytree(fixture_source(REPO)/'router', self.current)
        self.current.chmod(0o700); (self.current/'lib').chmod(0o700)
        self.fixture.env['CF_TEST_INSTALL_KERNEL'] = '1'
        options=['--activate','--protect',PROTECTED]
        if self._testMethodName == 'test_scoped_downgrade_refuses_before_cleanup':
            options += ['--rpc-allow','02:00:00:00:00:01']
        result = self.command('install.sh', *options)
        self.assertEqual(result.returncode, 0, result.stdout+result.stderr)
        self.assertTrue(self.fixture.backend()['sets'], 'owned kernel objects must exist')
        crond = self.fixture.backend()['crond']
        self.assertTrue(crond['running'])
        expiry_lines = [line for line in crond['tables']['root'].splitlines()
                        if line.startswith('* * * * * ')]
        self.assertEqual(len(expiry_lines), 1, crond['tables']['root'])
        self.assertRegex(expiry_lines[0],
                         r'^\* \* \* \* \* /etc/\.couvrefeu-release-[0-9a-f]{64}/cfctl '
                         r'--installation-generation [0-9a-f]{64} expire$')
        command = expiry_lines[0].split(' ', 5)[5]
        self.assertEqual((self.root/'etc/firewall.couvrefeu').read_text(),
                         '#!/bin/sh\nexec '+command.removesuffix(' expire')+' apply-fw\n')
        backup = private/'backup'
        archive = REPO/'tests/fixtures/legacy-router-5c45e3e.tar.gz'
        manifest = json.loads((REPO/'tests/fixtures/legacy-router-5c45e3e.json').read_text())
        self.assertEqual(hashlib.sha256(archive.read_bytes()).hexdigest(), manifest['archiveSHA256'])
        with tarfile.open(archive) as tar:
            members=tar.getmembers()
            self.assertEqual({m.name for m in members}, set(manifest['files']))
            for member in members:
                self.assertTrue(member.isfile())
                content=tar.extractfile(member).read()
                self.assertEqual(hashlib.sha256(content).hexdigest(),manifest['files'][member.name])
                if member.name in ['install.sh','uninstall.sh']: continue
                rel='usr/lib/couvrefeu/'+member.name[4:] if member.name.startswith('lib/') else 'usr/sbin/'+member.name
                installed=self.root/rel
                installed.write_bytes(content); installed.chmod(member.mode)
                key=rel.replace('/','_')
                staged=backup/(key+'.staged')
                shutil.copy2(installed,staged)
                (backup/(key+'.after')).write_text(fixtures.signature(staged)+'\n')
                (backup/(key+'.after')).chmod(0o600)
        for rel in ['usr/lib/couvrefeu/platform-bootstrap.sh','usr/lib/couvrefeu/vendor-platform.sh','etc/couvrefeu/platform-profile','usr/lib/couvrefeu/activity.sh']:
            (self.root/rel).unlink()
            for suffix in ['before','after','mtime','staged','original']:
                path=backup/(rel.replace('/','_')+'.'+suffix)
                if path.exists(): path.unlink()
        self.assertNotEqual((self.root/'usr/lib/couvrefeu/core.sh').read_bytes(),(self.current/'lib/core.sh').read_bytes())
        self.assertNotEqual((self.root/'usr/lib/couvrefeu/firewall.sh').read_bytes(),(self.current/'lib/firewall.sh').read_bytes())
        self.assertFalse((private/'platform-profile').exists())

    def tearDown(self): self.fixture.close()

    def command(self, name, *args):
        return subprocess.run(SHELL+[str(self.current/name),*args], env=self.fixture.env, capture_output=True, text=True, timeout=90)

    def assert_refused_without_changes(self, expected='missing manifest: usr/lib/couvrefeu/platform-bootstrap.sh'):
        before = fixtures.full_snapshot(self.root)
        result = self.command('uninstall.sh')
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(expected, result.stderr)
        self.assertEqual(fixtures.full_snapshot(self.root), before,
                         'contradictory new-format provenance must remain entirely unchanged')
        self.assertTrue((self.root / '.couvrefeu-prepared').is_dir())
        self.assertTrue((self.root / '.couvrefeu-transaction').is_file())
        self.assertFalse((self.root / '.couvrefeu-recovery.done').exists())

    def test_removed_manifest_records_refuse_with_new_prepared_baseline(self):
        self.assert_refused_without_changes()

    def test_scoped_downgrade_refuses_before_cleanup(self):
        self.fixture.env['CF_TEST_UNINSTALL_CLEANUP_FAIL_AFTER'] = '1'
        self.assert_refused_without_changes()

    def test_downgrade_with_module_drift_preserves_all_evidence(self):
        installed = self.root / 'usr/lib/couvrefeu/core.sh'
        installed.write_bytes(installed.read_bytes() + b'# drift\n')
        self.assert_refused_without_changes('drift at /usr/lib/couvrefeu/core.sh')

    def test_downgrade_with_invalid_record_preserves_all_evidence(self):
        record = self.root / 'etc/couvrefeu/backup/usr_lib_couvrefeu_core.sh.after'
        record.write_text('invalid\n')
        self.assert_refused_without_changes('invalid signature record: usr/lib/couvrefeu/core.sh')

    def test_downgrade_with_foreign_chain_preserves_all_evidence(self):
        state = self.fixture.backend()
        slot = self.fixture.slot()
        state['tables']['iptables']['filter'][f'cf2_{slot}_f'].append(['-j', 'ACCEPT'])
        self.fixture.update_backend(tables=state['tables'])
        self.assert_refused_without_changes()


class VendorAdmissionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='couvre-feu-platform-native-')
        self.root = Path(self.tmp.name)
        self.lib = self.root / 'lib'
        self.lib.mkdir(mode=0o700)
        shutil.copytree(fixture_source(REPO) / 'router/lib', self.lib, dirs_exist_ok=True)
        (self.root / 'tmp').mkdir(mode=0o1777)
        (self.root / 'tmp').chmod(0o1777)
        calls_dir = tempfile.TemporaryDirectory(prefix='couvre-feu-admission-calls-')
        self.addCleanup(calls_dir.cleanup)
        self.calls = Path(calls_dir.name) / 'calls'
        self.adapter = self.root / 'independent-adapter.sh'
        source = (fixture_source(REPO) / 'router/lib/platform-bootstrap.sh').read_text()
        # Explicit fixture boundary changes are private to this copied adapter.
        # Production has no root/path/payload/attestation override variable.
        source = source.replace('/tmp/couvrefeu-platform.lock', str(self.root/'tmp/couvrefeu-platform.lock'))
        source = source.replace("'%u:%g:%a' /tmp)", "'%u:%g:%a' " + str(self.root / 'tmp') + ")").replace('0:0:1777', f'{os.getuid()}:{os.getgid()}:1777')
        source = source.replace('. "$1/vendor-platform.sh"', '. "$1/fixture-vendor-platform.sh"')
        fixture_helper = self.lib / 'fixture-vendor-platform.sh'
        fixture_helper.write_text(f'. "{self.lib}/vendor-platform.sh"; vp_transaction_check() {{ printf "complete-two-pass-boundary\\n" >> "{self.calls}"; }}\n')
        fixture_helper.chmod(0o600)
        self.adapter.write_text(source)
        self.setup = f'umask 077; . "{self.adapter}"; platform_bootstrap_vendor() {{ :; }}; CF_TEST_MODE=1; CF_ROOT="{self.root}"; platform_entry_root_validate; '

    def tearDown(self):
        self.tmp.cleanup()

    def run_shell(self, body):
        return subprocess.run(SHELL + ['-c', self.setup + body], capture_output=True, text=True)

    def admit(self):
        return f'platform_admit {PROFILE} "{self.root}" "{self.lib}"; '

    def test_one_attestation_nested_reuse_and_fresh_external_call(self):
        result = self.run_shell(self.admit() + f'(CF_PLATFORM_LOCKED=0; platform_verify_modules "{self.lib}"); (CF_PLATFORM_LOCKED=0; platform_verify_modules "{self.lib}"); platform_lock_release')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(self.calls.read_text().splitlines()), 1)
        result = self.run_shell(self.admit() + 'platform_lock_release')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(self.calls.read_text().splitlines()), 2)

    def test_actual_installed_core_subshell_reuses_one_admission(self):
        installed = self.root / 'usr/lib/couvrefeu'
        shutil.copytree(fixture_source(REPO) / 'router/lib', installed)
        installed.chmod(0o700)
        backend = self.root / 'backend'
        backend.mkdir(mode=0o700); (backend / '.couvrefeu-test-backend').touch()
        for name in ['iptables', 'ip6tables', 'ipset', 'uci', 'conntrack', 'ip', 'fw3', 'sync']:
            path = backend / name; path.write_text('#!/bin/sh\nexit 0\n'); path.chmod(0o700)
        body = self.admit() + f'CF_ROOT="{self.root}"; CF_BACKEND_DIR="{backend}"; . "{self.lib}/install-common.sh"; installed_core check; unlock_install; platform_lock_release'
        result = self.run_shell(body)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(self.calls.read_text().splitlines()), 1)
        self.assertFalse((self.root/'tmp/couvrefeu-platform.lock').exists())
        self.assertFalse((self.root/'.couvrefeu-install.lock').exists())

    def test_contention_allows_readonly_attestation_without_policy_mutation(self):
        lock = self.root / 'tmp/couvrefeu-platform.lock'
        lock.mkdir(mode=0o700)
        (lock / 'pid').write_text(str(os.getpid())+'\n')
        (lock / 'pid').chmod(0o600)
        before = fixtures.full_snapshot(self.root)
        result = self.run_shell(self.admit())
        self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
        self.assertIn('transaction_contention', result.stderr)
        self.assertEqual(self.calls.read_text().splitlines(), ['complete-two-pass-boundary'])
        self.assertEqual(fixtures.full_snapshot(self.root), before)

    # Stale-lock visibility (audit: platform-lock-visibility). Nothing is reclaimed: the lock is only observed.
    def contended(self, status_request=False):
        flag = 'platform_status_request=1; ' if status_request else ''
        return subprocess.run(SHELL + ['-c', self.setup + flag + self.admit(), str(self.root / 'cfctl')],
                              capture_output=True, text=True)

    @staticmethod
    def host_uptime():
        return float(Path('/proc/uptime').read_text().split()[0])

    def in_boot_age(self, wanted, floor):
        # The observer reports predates_boot before it looks at the owner, so a fixture lock older than
        # this host's uptime would get the wrong reason on a freshly booted runner. Keep the age inside
        # this boot (30 s margin); skip when the host is too young to hold an age of at least `floor`.
        age = min(wanted, int(self.host_uptime()) - 30)
        if age < floor:
            self.skipTest(f'host uptime too short for a {floor}s in-boot lock age')
        return age

    def make_lock(self, pid=None, age=0, token=False):
        lock = self.root / 'tmp/couvrefeu-platform.lock'
        lock.mkdir(mode=0o700)
        if pid is not None:
            (lock / 'pid').write_text(f'{pid}\n')
            (lock / 'pid').chmod(0o600)
        old = time.time() - age
        os.utime(lock, (old, old))
        return lock

    def dead_pid(self):
        child = subprocess.Popen(['true'])
        child.wait()
        return child.pid

    def test_stale_lock_with_dead_owner_is_reported_not_reclaimed(self):
        age = self.in_boot_age(900, 30)
        lock = self.make_lock(self.dead_pid(), age=age)
        before = fixtures.full_snapshot(self.root)
        result = self.contended(status_request=True)
        self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
        self.assertIn('platform transaction_contention', result.stderr)
        self.assertIn('lock=stale', result.stderr)
        reply = json.loads(result.stdout)
        self.assertEqual(reply['ok'], False)
        self.assertEqual(reply['errors'], ['platform_busy'])
        self.assertEqual(reply['platform_lock']['state'], 'stale')
        self.assertEqual(reply['platform_lock']['reason'], 'owner_dead')
        self.assertGreaterEqual(reply['platform_lock']['ageSeconds'], age)
        self.assertTrue(lock.is_dir())
        self.assertEqual(fixtures.full_snapshot(self.root), before)

    def test_ordinary_command_keeps_the_exact_busy_reply_and_logs_the_state(self):
        self.make_lock(self.dead_pid(), age=self.in_boot_age(900, 30))
        result = self.contended()
        self.assertEqual(result.returncode, 2)
        self.assertEqual(result.stdout, '{"ok":false,"errors":["platform_busy"]}\n')
        self.assertIn('lock=stale', result.stderr)

    def test_live_owner_lock_is_held(self):
        child = subprocess.Popen(['sleep', '60'])
        try:
            self.make_lock(child.pid, age=3)
            result = self.contended(status_request=True)
            reply = json.loads(result.stdout)
            self.assertEqual(result.returncode, 2)
            self.assertEqual(reply['platform_lock']['state'], 'held')
            self.assertEqual(reply['platform_lock']['ownerPid'], child.pid)
            self.assertLess(reply['platform_lock']['ageSeconds'], 120)
        finally:
            child.kill(); child.wait()

    def test_reused_owner_pid_is_stale(self):
        # A live process that began long after the lock was taken cannot be the owner.
        child = subprocess.Popen(['sleep', '60'])
        try:
            self.make_lock(child.pid, age=self.in_boot_age(7200, 90))
            reply = json.loads(self.contended(status_request=True).stdout)
            self.assertEqual(reply['platform_lock']['state'], 'stale')
            self.assertEqual(reply['platform_lock']['reason'], 'owner_pid_reused')
        finally:
            child.kill(); child.wait()

    def test_lock_older_than_this_boot_is_stale_predates_boot(self):
        # Whatever the owner record says (live pid here), a lock older than the current boot is a leftover.
        child = subprocess.Popen(['sleep', '60'])
        try:
            self.make_lock(child.pid, age=int(self.host_uptime()) + 3600)
            result = self.contended(status_request=True)
            reply = json.loads(result.stdout)
            self.assertEqual(result.returncode, 2)
            self.assertEqual(reply['platform_lock']['state'], 'stale')
            self.assertEqual(reply['platform_lock']['reason'], 'predates_boot')
            self.assertTrue((self.root / 'tmp/couvrefeu-platform.lock').is_dir())
        finally:
            child.kill(); child.wait()

    def test_fixture_ages_stay_inside_the_current_boot(self):
        self.assertLessEqual(self.in_boot_age(10**9, 0), int(self.host_uptime()) - 30)

    def test_unpublished_lock_is_held_when_young_and_stale_when_old(self):
        for age, state in ((1, 'held'), (self.in_boot_age(600, 30), 'stale')):
            with self.subTest(age=age):
                self.make_lock(None, age=age)
                reply = json.loads(self.contended(status_request=True).stdout)
                self.assertEqual(reply['platform_lock']['state'], state)
                if state == 'stale':
                    self.assertEqual(reply['platform_lock']['reason'], 'no_owner_record')
                (self.root / 'tmp/couvrefeu-platform.lock').rmdir()

    def test_malformed_owner_record_is_stale_never_trusted(self):
        age = self.in_boot_age(600, 30)
        lock = self.make_lock(None, age=age)
        (lock / 'pid').write_text('12abc\n'); (lock / 'pid').chmod(0o600)
        old = time.time() - age
        os.utime(lock, (old, old))  # writing the record touched the directory; restore its age
        reply = json.loads(self.contended(status_request=True).stdout)
        self.assertEqual(reply['platform_lock']['state'], 'stale')
        self.assertEqual(reply['platform_lock']['reason'], 'owner_record_invalid')

    def test_no_lock_directory_reports_none(self):
        # No platform lock directory (the refusal came from the transaction mutex): state is none.
        result = self.run_shell('platform_lock_observe; printf "%s %s\\n" "$platform_lock_state" "$platform_lock_age"')
        self.assertEqual(result.stdout.strip(), 'none 0', result.stderr)

    def test_observed_stale_lock_is_cleared_only_by_explicit_recovery(self):
        lock = self.make_lock(self.dead_pid(), age=self.in_boot_age(900, 30))
        self.assertEqual(self.contended().returncode, 2)
        self.assertEqual(self.contended().returncode, 2)  # still refused: never auto-reclaimed
        self.assertTrue(lock.is_dir())
        result = self.run_shell('platform_lock_recover')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(lock.exists())
        result = self.run_shell(self.admit() + 'platform_lock_release')
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_failed_input_stage_after_vendor_admission_releases_owned_lock(self):
        # Fallback path only: cfctl stages sync/rpc-sync before platform_admit; the real-cfctl
        # ordering is proven behaviourally by test_open_stdin_sync_holds_no_lock_and_expire_proceeds.
        timeout = SHELL[0] + ' timeout'
        for raw in ['{', ' ' * 65537]:
            with self.subTest(raw=raw[:4]):
                body = self.admit() + (f'CF_BASE="{self.root}"; CF_LOCAL_TEST=1; CF_LIB="{self.lib}"; '
                                       f'CF_TEST_TIMEOUT="{timeout}"; . "{self.lib}/core.sh"; '
                                       '[ -d "$CF_PLATFORM_LOCK" ] || exit 9; cf_sync_stage 0 || exit 1; exit 0')
                result = subprocess.run(SHELL + ['-c', self.setup + body], input=raw, capture_output=True, text=True, timeout=30)
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertFalse((self.root / 'tmp/couvrefeu-platform.lock').exists())
                self.assertEqual(sorted(p.name for p in (self.root / 'tmp').iterdir()), [])

    def test_failed_attestation_releases_owned_lock(self):
        result = self.run_shell('platform_attest_vendor() { return 2; }; ' + self.admit())
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.root/'tmp/couvrefeu-platform.lock').exists())

    def test_empty_lock_left_by_kill_before_pid_publication_is_recovered(self):
        # mkdir succeeded, then KILL before the exclusive pid create: no record claims it.
        lock = self.root / 'tmp/couvrefeu-platform.lock'
        lock.mkdir(mode=0o700)
        result = self.run_shell('platform_lock_recover')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(lock.exists())
        # The next vendor admission then proceeds and releases normally.
        result = self.run_shell(self.admit() + 'platform_lock_release')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(lock.exists())

    def test_partial_or_foreign_unpublished_lock_still_refuses_recovery(self):
        lock = self.root / 'tmp/couvrefeu-platform.lock'
        for name, content in [('pid', ''), ('token', 'a' * 64 + '\n'), ('foreign', '')]:
            with self.subTest(name=name, content=content):
                lock.mkdir(mode=0o700)
                record = lock / name
                record.write_text(content); record.chmod(0o600)
                result = self.run_shell('platform_lock_recover')
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertEqual(record.read_text(), content)
                record.unlink(); lock.rmdir()
        lock.mkdir(mode=0o755)
        self.assertNotEqual(self.run_shell('platform_lock_recover').returncode, 0)
        self.assertTrue(lock.is_dir())

    def test_term_after_mkdir_before_pid_releases_owned_empty_lock(self):
        lock = self.root / 'tmp/couvrefeu-platform.lock'
        body = (f'CF_PLATFORM_LOCK="{lock}"; trap "platform_lock_release" 0; trap "exit 143" TERM; '
                'mkdir -m 700 "$CF_PLATFORM_LOCK"; CF_PLATFORM_LOCKED=1; kill -TERM $$; exit 7')
        result = self.run_shell(body)
        self.assertEqual(result.returncode, 143, result.stderr)
        self.assertFalse(lock.exists())

    def test_dead_owner_recovery_and_foreign_partial_refusal(self):
        lock = self.root / 'tmp/couvrefeu-platform.lock'
        lock.mkdir(mode=0o700)
        (lock / 'pid').write_text('2147483647\n'); (lock / 'pid').chmod(0o600)
        (lock / 'foreign').touch()
        self.assertNotEqual(self.run_shell('platform_lock_recover').returncode, 0)
        (lock / 'foreign').unlink()
        self.assertEqual(self.run_shell('platform_lock_recover').returncode, 0)
        self.assertFalse(lock.exists())

    def test_late_selection_drift_refuses_and_releases_lock(self):
        base = self.root / 'etc/couvrefeu'
        backup = base / 'backup'
        backup.mkdir(parents=True, mode=0o700); base.chmod(0o700)
        content = (PROFILE+'\n').encode()
        for path in [base / 'platform-profile', backup / 'etc_couvrefeu_platform-profile.staged']:
            path.write_bytes(content); path.chmod(0o600)
        after = backup / 'etc_couvrefeu_platform-profile.after'
        after.write_text(hashlib.sha256(content).hexdigest()+f':600:{os.getuid()}:{os.getgid()}\n'); after.chmod(0o600)
        fixture_helper = self.lib / 'fixture-vendor-platform.sh'
        fixture_helper.write_text(f'. "{self.lib}/vendor-platform.sh"; vp_transaction_check() {{ printf "strict\\n" > "{base}/platform-profile"; }}\n')
        fixture_helper.chmod(0o600)
        result = self.run_shell(self.admit())
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.root/'tmp/couvrefeu-platform.lock').exists())

    def test_forged_reload_token_never_grants_admission(self):
        runtime = self.root / 'etc/couvrefeu/runtime/lock'
        runtime.mkdir(parents=True, mode=0o700)
        for name, content in [('pid', str(os.getpid())), ('reload', 'a'*64)]:
            p=runtime/name;p.write_text(content+'\n');p.chmod(0o600)
        body = f'CF_BASE="{self.root}"; CF_LIB="{self.lib}"; . "{self.lib}/core.sh"; CF_RELOAD_TOKEN=forged; if cf_reentrant_include; then exit 99; fi; [ "$CF_PLATFORM_ADMITTED" = 0 ]; CF_RELOAD_TOKEN={"a"*64}; cf_reentrant_include; [ "$CF_PLATFORM_ADMITTED" = 0 ]'
        result = self.run_shell(body)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('"deferred":true', result.stdout)
        self.assertFalse(self.calls.exists())


class VendorCommParserTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='couvre-feu-vendor-comm-')
        self.comm = Path(self.tmp.name) / 'comm'
        self.helper = REPO / 'router/lib/vendor-platform.sh'
        self.harness = '''set -eu
fail() { printf 'REFUSE=%s\n' "$1" >&2; exit 2; }
''' + 'awk() { ' + shlex.quote(SHELL[0]) + ''' awk "$@"; }
. "$1"
'''

    def tearDown(self):
        self.tmp.cleanup()

    def parse(self, value, setup=''):
        self.comm.write_bytes(value)
        return subprocess.run(SHELL + ['-c', self.harness + setup + '\nvp_comm "$2"',
                                       'comm-fixture', str(self.helper), str(self.comm)],
                              capture_output=True, timeout=10)

    def test_actual_workqueue_descriptions_remain_complete(self):
        names = ['kworker/1:2-rcu_gp', 'kworker/1:1-events', 'kworker/0:3-events',
                 'kworker/u4:2-events_power_efficient', 'kworker/0:0-events',
                 'kworker/1:2H-events_highpri', 'kworker/0:1+events',
                 'kworker/0:0H-events_highpri', 'kworker/0:1H-events_highpri',
                 'kworker/u4:1-events_power_efficient', 'kworker/u4:0-events_power_efficient']
        for name in names:
            with self.subTest(name=name):
                result = self.parse((name + '\n').encode())
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout, (name + '\n').encode())

    def test_linux_proc_name_bound_preserves_complete_records(self):
        for count in [15, 16, 63]:
            with self.subTest(count=count):
                value = b'a' * count + b'\n'
                result = self.parse(value)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout, value)
        for value in [b'a' * 64 + b'\n', b'a' * 66, b'a' + b'\n' * 64]:
            with self.subTest(value=value):
                result = self.parse(value)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, b'')

    def test_malformed_names_and_failed_producers_refuse(self):
        for value in [b'', b'\n', b'two\nrecords\n', b'a\x00b\n', b'a\x01b\n',
                      b'a\rb\n', b'a\x7fb\n', b'CF008_DD_END=0\n',
                      b'name\nCF008_READ_END=0\n']:
            with self.subTest(value=value):
                result = self.parse(value)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, b'')
        for setup, producer in [
                ('timeout() { [ "$1:$2:$3:$4" = "-s:KILL:6:dd" ] || return 99; printf "logd\\n"; return 7; };',
                 'timeout -s KILL 6 dd if="$2" bs=1 count=65'),
                ('tr() { cat; return 7; };', 'printf "logd\\n" | tr "\\000" "\\001"')]:
            with self.subTest(setup=setup):
                control = subprocess.run(SHELL + ['-c', self.harness + setup + '\n' + producer,
                                                  'producer-fixture', str(self.helper), str(self.comm)],
                                         capture_output=True, timeout=10)
                self.assertEqual(control.returncode, 7)
                self.assertEqual(control.stdout, b'logd\n')
                result = self.parse(b'logd\n', setup)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, b'')

    def test_long_name_does_not_authorize_nonroot_gid_zero(self):
        command = self.harness + '''
creds='1 7,7,7,7 0,0,0,0 none 1'
comm='kworker/u4:2-events_power_efficient'
vp_classify
'''
        result = subprocess.run(SHELL + ['-c', command, 'classification-fixture', str(self.helper)],
                                capture_output=True, timeout=10)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b'REFUSE=unknown_nonroot_gid0', result.stderr)


if __name__ == '__main__':
    partition.main(sys.argv)
