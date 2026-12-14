#!/usr/bin/env python3
# timeout-ok-file: UNMEASURED: fixture shard (too long to time here); 10 s bounds on single shell runs, follow-up expires: 2026-12-31
"""M1d: admin-only scope-preview / scope-add / scope-remove and the per-admin cfctl-scope wrapper.

Isolated fixtures only (no SSH, Dropbear, router or packets). All MACs and admin names are fictional.

Mutation checks (each applied to a COPY of the repository, re-frozen, and required to turn this suite red):
  Plan M1d list (.omc/plans/tier1-build-plan-20261020.md): drop the protected check; drop the in-use check;
    add scope-add to cfctl-ssh; drop the --base CAS; drop the floor refusal; invert cf_mac_local.
  The original author's full list of 12 was not recorded in the repository; the six above are the recorded ones.
  Security review: m1 last-4-digit confirmation compare; m2 empty --base accepted; m3 cf_unlock before the
    write; m4 cfctl-scope admits a 3-token scope-preview.
  Review fixes: logger failure not refused; early confirmation block moved after the entry tick; output
    printed while cf_lock is held; cfctl-scope test-mode ownership guard removed; cf_file_has failing open
    on a read error; router interface MAC not refused; job-control stop signals not ignored.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pty
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import termios
import time
import unittest

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent / 'fixtures'))
from harness import KID, OTHER_KID, PROTECTED, REPO, RouterFixture, drain_full_stdout, policy, start_with_full_stdout  # noqa: E402
from pinned_helper import fixture_source

TEST_ROUTER = fixture_source(REPO) / "router"

NEW = '02:00:00:00:00:03'
NEW2 = '02:00:00:00:00:04'
GHOST = '02:00:00:00:00:05'
ADMIN = 'alpha'
SHA_ZERO = '0' * 64
ROUTER_MAC = '02:00:00:00:00:fe'  # fixture router interface (sysfs double)
BUSYBOX = shutil.which('busybox') or str(Path.home() / '.local/bin/busybox')  # CI installs it on PATH


def scope_sha(macs):
    """Independent digest: C-sorted newline-terminated list via sort(1) and hashlib."""
    listing = ''.join(mac + '\n' for mac in macs).encode()
    ordered = subprocess.run(['sort'], input=listing, capture_output=True, env=dict(os.environ, LC_ALL='C'), check=True).stdout
    return hashlib.sha256(ordered).hexdigest()


def tail6(mac):
    return mac.replace(':', '')[-6:]


def last_json(text):
    lines = [line for line in text.splitlines() if line.startswith('{')]
    if not lines:
        raise AssertionError('no JSON result line in: ' + text)
    return json.loads(lines[-1])


class ScopeCommon:
    def setUp(self):
        self.f = RouterFixture()
        self.live = self.f.root / 'etc/couvrefeu/rpc-allowed'
        self.runtime = self.f.root / 'etc/couvrefeu/runtime'
        self.install()
        self.attach(NEW, '192.168.1.40', 'phone-a')
        self.attach(NEW2, '192.168.1.41', 'tablet-b')
        # The router's own interfaces, read as $CF_BASE/sys/class/net/*/address.
        for name, mac in (('lo', '00:00:00:00:00:00'), ('br-lan', ROUTER_MAC), ('eth0', ROUTER_MAC)):
            interface = self.f.root / 'sys/class/net' / name
            interface.mkdir(parents=True)
            (interface / 'address').write_text(mac + '\n')

    def tearDown(self):
        self.f.close()

    def script(self, name, *args, env=None):
        script_env = env or self.f.env
        if name == 'uninstall.sh':
            script_env = dict(script_env, CF_TEST_INSTALL_KERNEL='1')
        return subprocess.run(self.f.shell + [str(TEST_ROUTER / name), *args],
                              env=script_env, capture_output=True, text=True, timeout=120)

    def install(self, *floor, unscoped=False):
        args = ['--activate', '--protect', PROTECTED]
        if not unscoped:
            for mac in floor or (KID,):
                args += ['--rpc-allow', mac]
        result = self.script('install.sh', *args)
        self.assertEqual(result.returncode, 0, result.stderr)

    def attach(self, mac, ip, hostname='*', state='REACHABLE', lease=True, neighbour=True, expiry='0'):
        if neighbour:
            backend = self.f.backend()
            self.f.update_backend(neighbors=backend['neighbors'] + [{'ip': ip, 'mac': mac, 'state': state}])
        if lease:
            leases = self.f.root / 'tmp/dhcp.leases'
            leases.write_text(leases.read_text() + '{} {} {} {} *\n'.format(expiry, mac, ip, hostname))

    def status(self):
        result = self.f.run('rpc-status', '--json')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return json.loads(result.stdout)

    def base(self):
        return self.status()['scopeSha']

    def scope(self, *args, confirm=None, tty=True, env=None, timeout=120):
        """Run cfctl with a pseudo-terminal as stdin; `confirm` is typed (with a newline) before the read.

        The pty makes `[ -t 0 ]` true as under `ssh -t`. The answer is queued in the line discipline before
        the child starts, so the read returns at once; stdout/stderr stay pipes so output is captured whole.
        It is not the child's controlling terminal (no job control, no XOFF): those are tested separately.
        """
        command = self.f.shell + [str(TEST_ROUTER / 'cfctl'), *args]
        if not tty:
            return subprocess.run(command, env=env or self.f.env, input=(confirm or '') + '\n',
                                  capture_output=True, text=True, timeout=timeout)
        master, slave = pty.openpty()
        try:
            if confirm is not None:
                os.write(master, (confirm + '\n').encode())
            return subprocess.run(command, env=env or self.f.env, stdin=slave, capture_output=True, text=True, timeout=timeout)
        finally:
            os.close(slave)
            os.close(master)

    def add(self, mac, base=None, **kwargs):
        return self.scope('scope-add', mac, '--base', base or self.base(), confirm=kwargs.pop('confirm', tail6(mac)), **kwargs)

    def remove(self, mac, base=None, **kwargs):
        return self.scope('scope-remove', mac, '--base', base or self.base(), confirm=kwargs.pop('confirm', tail6(mac)), **kwargs)

    def core_shell(self, body, *args, env=None, tty=True):
        """Source the real router modules over this fixture and run `body`, bypassing cfctl's early block."""
        prelude = ('set -f;PATH=/usr/sbin:/usr/bin:/sbin:/bin;LC_ALL=C;umask 077;CF_LOCAL_TEST=1;CF_BASE=$CF_ROOT\n'
                   'CF_LIB=' + str(TEST_ROUTER / 'lib') + '\n. "$CF_LIB/platform-bootstrap.sh"\n'
                   'platform_entry_root_validate;platform_choose runtime "$CF_BASE"\n. "$CF_LIB/core.sh"\n'
                   'platform_admit runtime "$CF_BASE" "$CF_LIB"\n. "$CF_LIB/rpc.sh";. "$CF_LIB/firewall.sh";. "$CF_LIB/activity.sh"\n')
        command = self.f.shell + ['-c', prelude + body, 'core', *args]
        if not tty:
            return subprocess.run(command, env=env or self.f.env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=120)
        master, slave = pty.openpty()
        try:
            return subprocess.run(command, env=env or self.f.env, stdin=slave, capture_output=True, text=True, timeout=120)
        finally:
            os.close(slave)
            os.close(master)

    def ok(self, result):
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        reply = last_json(result.stdout)
        self.assertTrue(reply['ok'], reply)
        return reply

    def logger_lines(self):
        return [' '.join(call['argv']) for call in self.f.calls() if call['command'] == 'logger']

    def refused(self, result, code, before, commits=0):
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        reply = last_json(result.stdout)
        self.assertFalse(reply['ok'], reply)
        self.assertEqual(reply['errors'], [code], result.stdout + result.stderr)
        self.assertEqual(self.f.durable_snapshot(), before)
        self.assertEqual(sum('phase=commit' in line for line in self.logger_lines()), commits)
        self.assertFalse((self.runtime / 'lock').exists())
        self.assertEqual(sorted(p.name for p in self.runtime.glob('.scope.*')), [])

    def tree(self):
        result = {}
        for top in ('etc', 'usr'):
            for path in sorted((self.f.root / top).rglob('*')):
                if path.is_file():
                    result[str(path.relative_to(self.f.root))] = (path.read_bytes(), path.stat().st_mode & 0o7777)
        return result

    def enroll(self, *macs):
        """Accept a policy whose one person uses `macs` (all must be in scope and attached)."""
        current = self.status()
        document = policy(current['acceptedPolicy']['revision'] + 1)
        document['people'][0]['macs'] = list(macs)
        request = dict(rpc_version=1, generation=current['generation'], operation_id='op_enroll',
                       expected_revision=current['acceptedPolicy']['revision'], expected_digest=current['policyDigest'],
                       policy=document)
        result = self.f.run('rpc-sync', document=request)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


class ScopeAddRemoveTests(ScopeCommon, unittest.TestCase):
    def test_add_grows_scope_reported_by_rpc_status_with_correct_sha_and_logs(self):
        old = self.base()
        self.assertEqual(old, scope_sha([KID]))
        result = self.add(NEW, old, env=dict(self.f.env, CF_SCOPE_ADMIN=ADMIN, SSH_CLIENT='192.168.1.10 40000 22',
                                             SSH_CONNECTION='192.168.1.10 40000 192.168.1.1 22'))
        reply = self.ok(result)
        self.assertEqual(reply['oldScopeSha'], old)
        self.assertEqual(reply['scopeSha'], scope_sha([KID, NEW]))
        self.assertIn(old, result.stdout)
        observed = self.status()
        self.assertEqual(observed['scope'], [KID, NEW])
        self.assertEqual(observed['scopeSha'], scope_sha([KID, NEW]))
        self.assertEqual(self.live.read_bytes(), (KID + '\n' + NEW + '\n').encode())
        self.assertEqual(self.live.stat().st_mode & 0o7777, 0o600)
        lines = self.logger_lines()
        self.assertEqual(len(lines), 2, lines)
        for line, phase in zip(lines, ('intent', 'commit')):
            self.assertTrue(line.startswith('-t couvrefeu '), line)
            for token in ('scope-add', 'phase=' + phase, 'admin=' + ADMIN, 'client=192.168.1.10:40000', 'mac=' + NEW,
                          'old=' + old, 'new=' + scope_sha([KID, NEW])):
                self.assertIn(token, line.split(), line)
            self.assertRegex(line, r' ppid=[1-9][0-9]* ')
        self.assertEqual(sorted(p.name for p in self.runtime.glob('.scope.*')), [])
        # The immutable floor is never touched.
        backup = self.f.root / 'etc/couvrefeu/backup'
        self.assertEqual((backup / 'etc_couvrefeu_rpc-allowed.staged').read_bytes(), (KID + '\n').encode())

    def test_add_then_remove_restores_floor_bytes(self):
        self.ok(self.add(NEW))
        self.ok(self.add(NEW2))
        self.assertEqual(self.status()['scope'], [KID, NEW, NEW2])
        reply = self.ok(self.remove(NEW))
        self.assertEqual(reply['scopeSha'], scope_sha([KID, NEW2]))
        self.ok(self.remove(NEW2))
        self.assertEqual(self.live.read_bytes(), (KID + '\n').encode())
        self.assertEqual(self.status()['scopeSha'], scope_sha([KID]))

    def test_remove_works_without_current_evidence(self):
        self.ok(self.add(NEW))
        backend = self.f.backend()
        self.f.update_backend(neighbors=[row for row in backend['neighbors'] if row['mac'] != NEW])
        leases = self.f.root / 'tmp/dhcp.leases'
        leases.write_text(''.join(line + '\n' for line in leases.read_text().splitlines() if NEW not in line))
        self.ok(self.remove(NEW))
        self.assertEqual(self.status()['scope'], [KID])

    def test_add_then_uninstall_restores_exact_tree_without_remove(self):
        self.assertEqual(self.script('uninstall.sh').returncode, 0)
        pristine = self.tree()
        self.install()
        self.ok(self.add(NEW))
        self.ok(self.add(NEW2))
        result = self.script('uninstall.sh')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.tree(), pristine)

    def test_enrolled_scope_added_mac_can_be_used_by_policy(self):
        self.ok(self.add(NEW))
        self.enroll(KID, NEW)
        self.assertIn(NEW, self.status()['acceptedPolicy']['people'][0]['macs'])


class ScopeRefusalTests(ScopeCommon, unittest.TestCase):
    def assert_refused(self, result, code, commits=0):
        self.refused(result, code, self.before, commits)

    def setUp(self):
        super().setUp()
        self.before = self.f.durable_snapshot()

    def test_non_canonical_mac_forms(self):
        for mac in ('02:00:00:00:00:0A', '02-00-00-00-00-03', '020000000003', '2:0:0:0:0:3', '02:00:00:00:00:03:', ' 02:00:00:00:00:03',
                    '02:00:00:00:00:0g', '0200.0000.0003'):
            with self.subTest(mac=mac):
                self.assert_refused(self.scope('scope-add', mac, '--base', SHA_ZERO, confirm='000003'), 'scope_mac_not_canonical')
                self.assert_refused(self.scope('scope-preview', mac), 'scope_mac_not_canonical')

    def test_multicast_and_zero_mac(self):
        for mac in ('03:00:00:00:00:03', 'ff:ff:ff:ff:ff:ff', '00:00:00:00:00:00'):
            with self.subTest(mac=mac):
                self.assert_refused(self.add(mac), 'scope_mac_invalid')

    def test_protected_mac(self):
        self.assert_refused(self.add(PROTECTED), 'scope_mac_protected')

    def test_ssh_client_mac(self):
        env = dict(self.f.env, SSH_CONNECTION='192.168.1.10 40000 192.168.1.1 22', SSH_CLIENT='192.168.1.10 40000 22')
        self.assert_refused(self.add(PROTECTED, env=env), 'scope_mac_is_ssh_client')

    def test_no_current_evidence(self):
        self.assert_refused(self.add(GHOST), 'scope_no_evidence')
        cases = (dict(ip='192.168.1.50', lease=True, neighbour=False, expiry='1000'),  # expired lease
                 dict(ip='192.168.1.51', lease=False, neighbour=True, state='FAILED'),
                 dict(ip='10.9.0.5', lease=True, neighbour=False))  # guest-pool lease is not br-lan evidence
        for case in cases:
            with self.subTest(case=case):
                self.tearDown();ScopeCommon.setUp(self)
                self.attach(GHOST, **case)
                self.before = self.f.durable_snapshot()
                self.assert_refused(self.add(GHOST), 'scope_no_evidence')

    def test_duplicate_add_and_missing_remove(self):
        self.assert_refused(self.add(KID), 'scope_mac_present')
        self.assert_refused(self.remove(NEW), 'scope_mac_absent')

    def test_floor_entry_cannot_be_removed(self):
        self.assert_refused(self.remove(KID), 'scope_mac_in_floor')

    def test_mac_in_use_by_a_person_cannot_be_removed(self):
        self.ok(self.add(NEW))
        self.enroll(KID, NEW)
        self.before = self.f.durable_snapshot()
        self.assert_refused(self.remove(NEW), 'scope_mac_in_use', commits=1)

    def test_more_than_256_entries(self):
        many = sorted({KID} | {'02:00:00:01:{:02x}:{:02x}'.format(i // 256, i % 256) for i in range(255)})
        self.assertEqual(len(many), 256)
        self.live.write_text(''.join(mac + '\n' for mac in many));self.live.chmod(0o600)
        self.before = self.f.durable_snapshot()
        self.assert_refused(self.add(NEW), 'scope_full')

    def test_stale_and_malformed_base(self):
        self.assert_refused(self.add(NEW, SHA_ZERO), 'scope_base_conflict')
        for base in ('', 'abc', 'A' * 64, 'g' * 64, '0' * 65):
            with self.subTest(base=base):
                self.assert_refused(self.scope('scope-add', NEW, '--base', base, confirm=tail6(NEW)), 'scope_base_invalid')

    def test_command_shape(self):
        for args in (('scope-add', NEW), ('scope-add', NEW, '--base'), ('scope-add', NEW, '--sha', SHA_ZERO),
                     ('scope-add', NEW, '--base', SHA_ZERO, 'x'), ('scope-preview',), ('scope-preview', NEW, 'x'),
                     ('scope-remove',)):
            with self.subTest(args=args):
                self.assert_refused(self.scope(*args, confirm=tail6(NEW)), 'invalid_command')

    def test_tty_is_required_for_add_and_remove(self):
        self.assert_refused(self.add(NEW, tty=False), 'scope_tty_required')
        self.assert_refused(self.remove(NEW, tty=False), 'scope_tty_required')

    def test_wrong_confirmation(self):
        # ff0003 and 0003 share only the last 4 digits: a shortened compare must not accept them.
        for typed in ('', '000004', NEW, 'yes', '00000', 'ff0003', '0003'):
            with self.subTest(typed=typed):
                self.assert_refused(self.add(NEW, confirm=typed), 'scope_confirmation_mismatch')

    def test_service_forced_command_marker_refuses_every_scope_verb(self):
        env = dict(self.f.env, CF_SERVICE_FORCED_COMMAND='1')
        self.assert_refused(self.add(NEW, env=env), 'scope_forced_command_refused')
        self.assert_refused(self.remove(NEW, env=env), 'scope_forced_command_refused')
        self.assert_refused(self.scope('scope-preview', NEW, env=env), 'scope_forced_command_refused')

    def test_invalid_admin_label(self):
        for admin in ('Alpha', 'al1', 'a' * 17, 'a b', ''):
            with self.subTest(admin=admin):
                self.assert_refused(self.add(NEW, env=dict(self.f.env, CF_SCOPE_ADMIN=admin)), 'scope_admin_invalid')

    def test_incomplete_installation(self):
        # M4b: a journal that is `ready` without `complete` is an interrupted installation. The
        # transaction gate (platform_transaction_gate, incomplete_installation) refuses every
        # non-owned admitted command at admission, before core's generation check is reached;
        # recovery is the explicit recover-install-lock flow. Premise: ready present, owner complete.
        backup = self.f.root / 'etc/couvrefeu/backup'
        complete = backup / 'complete'
        self.assertEqual((backup / 'ready').read_text(), '1\n')
        self.assertEqual((self.f.root / '.couvrefeu-transaction').read_text().splitlines()[1], 'complete')
        complete.unlink()
        self.before = self.f.durable_snapshot()
        for result in (self.add(NEW, SHA_ZERO), self.scope('scope-preview', NEW)):
            self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
            self.assertIn('platform incomplete_installation', result.stderr)
            self.assert_refused(result, 'platform_admission_refused')
        # The core ready+complete guard stays live behind the gate: a present but wrong `complete`
        # passes the gate's existence test and is refused by core as inactive_generation.
        complete.write_text('0\n')
        complete.chmod(0o600)
        self.before = self.f.durable_snapshot()
        self.assert_refused(self.add(NEW, SHA_ZERO), 'inactive_generation')
        self.assert_refused(self.scope('scope-preview', NEW), 'inactive_generation')

    def test_installation_in_progress(self):
        lock = self.f.root / '.couvrefeu-install.lock'
        lock.mkdir(mode=0o700)
        self.assert_refused(self.add(NEW, SHA_ZERO), 'installation_in_progress')

    def test_legacy_unscoped_install(self):
        self.assertEqual(self.script('uninstall.sh').returncode, 0)
        self.install(unscoped=True)
        self.before = self.f.durable_snapshot()
        self.assert_refused(self.add(NEW, base=SHA_ZERO), 'scope_unscoped_install')
        self.assert_refused(self.scope('scope-preview', NEW), 'scope_unscoped_install')

    def test_scope_verbs_are_not_rpc_verbs(self):
        for args in (('rpc-sync', 'scope-add'), ('rpc-status', 'scope-add'), ('scope-add',)):
            with self.subTest(args=args):
                self.assertNotEqual(self.f.run(*args).returncode, 0)
        self.assertEqual(self.f.durable_snapshot(), self.before)
        for name in ('rpc.sh', 'activity.sh'):
            self.assertNotIn('scope-add', (REPO / 'router/lib' / name).read_text())


class ScopePreviewTests(ScopeCommon, unittest.TestCase):
    def test_preview_prints_evidence_la_bit_sha_and_is_read_only(self):
        self.attach(GHOST, '192.168.1.60', 'bad\x1b[31mname')
        before = self.f.durable_snapshot()
        result = self.scope('scope-preview', NEW, tty=False)
        reply = self.ok(result)
        self.assertEqual(reply['scopeSha'], scope_sha([KID]))
        self.assertEqual(reply['addRefusal'], None)
        self.assertEqual(reply['removeRefusal'], 'scope_mac_absent')
        self.assertTrue(reply['locallyAdministered'])
        self.assertIn('phone-a', result.stdout)
        self.assertIn('192.168.1.40', result.stdout)
        self.assertIn(scope_sha([KID]), result.stdout)
        self.assertEqual(self.f.durable_snapshot(), before)
        self.assertEqual(self.logger_lines(), [])
        hostile = self.ok(self.scope('scope-preview', GHOST, tty=False))
        self.assertEqual(hostile['addRefusal'], None)
        out = self.scope('scope-preview', GHOST, tty=False).stdout
        self.assertIn('(unnamed)', out)
        self.assertNotIn('\x1b', out)
        self.assertNotIn('bad', out)

    def test_preview_flags_refusals_and_global_address(self):
        self.attach('00:11:22:33:44:55', '192.168.1.70', 'vendor')
        vendor = self.ok(self.scope('scope-preview', '00:11:22:33:44:55'))
        self.assertFalse(vendor['locallyAdministered'])
        self.assertEqual(self.ok(self.scope('scope-preview', PROTECTED))['addRefusal'], 'scope_mac_protected')
        floor = self.ok(self.scope('scope-preview', KID))
        self.assertEqual((floor['addRefusal'], floor['removeRefusal']), ('scope_mac_present', 'scope_mac_in_floor'))
        self.assertEqual(self.ok(self.scope('scope-preview', GHOST))['addRefusal'], 'scope_no_evidence')

    def test_preview_warns_when_protected_devices_are_absent(self):
        quiet = self.ok(self.scope('scope-preview', NEW))
        self.assertEqual(quiet['protectedAbsent'], 0)
        backend = self.f.backend()
        self.f.update_backend(neighbors=[row for row in backend['neighbors'] if row['mac'] != PROTECTED])
        result = self.scope('scope-preview', NEW)
        self.assertEqual(self.ok(result)['protectedAbsent'], 1)
        self.assertIn('WARNING', result.stdout)
        self.assertIn(PROTECTED, result.stdout)


def wait_marker(fixture, child, checkpoint):
    marker = fixture.root / 'rpc-stopped'
    deadline = time.monotonic() + 90
    while not (marker.exists() and marker.read_text().strip() == checkpoint) and child.poll() is None and time.monotonic() < deadline:
        time.sleep(.05)
    if not (marker.exists() and marker.read_text().strip() == checkpoint):
        if child.poll() is None:
            os.killpg(child.pid, signal.SIGKILL)
        raise AssertionError('checkpoint %s not reached: %s' % (checkpoint, ''.join(child.communicate(timeout=10))))


class ScopeConcurrencyTests(ScopeCommon, unittest.TestCase):
    def start(self, args, checkpoint, confirm=None, env=None, stdin=None):
        (self.f.root / 'rpc-stopped').unlink(missing_ok=True)
        master = slave = None
        if confirm is not None:
            master, slave = pty.openpty()
            os.write(master, (confirm + '\n').encode())
            self.addCleanup(os.close, master);self.addCleanup(os.close, slave)
        child = subprocess.Popen(self.f.shell + [str(TEST_ROUTER / 'cfctl'), *args],
                                 env=dict(env or self.f.env, CF_TEST_RPC_STOP=checkpoint),
                                 stdin=slave if slave is not None else subprocess.PIPE, stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE, text=True, start_new_session=True)
        if stdin is not None:
            child.stdin.write(stdin);child.stdin.close();child.stdin = None
        self.addCleanup(lambda: child.poll() is None and (os.killpg(child.pid, signal.SIGKILL), child.communicate()))
        wait_marker(self.f, child, checkpoint)
        return child

    def sync_request(self, identifier='op_c'):
        current = self.status()
        document = policy(current['acceptedPolicy']['revision'] + 1)
        document['people'][0]['macs'] = [KID]
        return json.dumps(dict(rpc_version=1, generation=current['generation'], operation_id=identifier,
                               expected_revision=current['acceptedPolicy']['revision'], expected_digest=current['policyDigest'],
                               policy=document))

    def test_scope_add_waits_for_rpc_sync_lock(self):
        base = self.base()
        child = self.start(['rpc-sync'], 'before_write', stdin=self.sync_request())
        before = self.f.durable_snapshot()
        # Both verbs mutate, so the paused rpc-sync already holds the permanent transaction
        # mutex from admission (platform_transaction_gate): the second admin is refused there
        # with transaction_contention, before core's cf_lock ('locked') is ever reached.
        result = self.add(NEW, base)
        self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
        self.assertIn('transaction_contention', result.stderr)
        self.assertEqual(last_json(result.stdout)['errors'], ['platform_admission_refused'])
        self.assertEqual(self.f.durable_snapshot(), before)
        child.send_signal(signal.SIGCONT)
        stdout, stderr = child.communicate(timeout=120)
        self.assertEqual(child.returncode, 0, stdout + stderr)
        self.ok(self.add(NEW, base))
        self.assertEqual(self.status()['scope'], [KID, NEW])

    def test_rpc_sync_waits_for_scope_add_lock(self):
        request = self.sync_request()  # read before the lock is taken; scope-add never changes policy
        child = self.start(['scope-add', NEW, '--base', self.base()], 'scope_before_write', confirm=tail6(NEW))
        before = self.f.durable_snapshot()
        # The paused scope-add holds the transaction mutex from admission, so rpc-sync is
        # refused at its own admission (transaction_contention), not later by cf_lock.
        result = self.f.run('rpc-sync', raw=request)
        self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
        self.assertIn('transaction_contention', result.stderr)
        self.assertEqual(json.loads(result.stdout)['errors'], ['platform_admission_refused'])
        self.assertEqual(self.f.durable_snapshot(), before)
        child.send_signal(signal.SIGCONT)
        stdout, stderr = child.communicate(timeout=120)
        self.assertEqual(child.returncode, 0, stdout + stderr)
        self.assertEqual(self.status()['scope'], [KID, NEW])
        result = self.f.run('rpc-sync', raw=request)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_job_control_stops_are_ignored_before_any_scope_read(self):
        # Structural (a behavioural stop of an orphaned session is discarded by the kernel):
        # TSTP/TTIN/TTOU are ignored before the first cf_scope_load, so no terminal stop can
        # land between reading the scope and taking or holding cf_lock.
        body = (REPO / 'router/lib/core.sh').read_text()
        run = body[body.index('cf_scope_run() {'):body.index('cf_scope_main() {')]
        self.assertEqual(run.count("trap '' TSTP TTIN TTOU"), 1)
        self.assertLess(run.index("trap '' TSTP TTIN TTOU"), run.index('cf_scope_load'))

    def test_two_admins_with_one_base_one_wins_other_is_stale(self):
        base = self.base()
        # scope_before_lock is after admission: the paused admin already holds the
        # transaction mutex, so a concurrent admin is refused and must retry.
        # The old interleaving (second admin commits between the first's pre-lock read and
        # its cf_lock) is impossible now that the mutex is held from admission. The CAS
        # recheck under cf_lock in cf_scope_run (scope_base_conflict) is still exercised by
        # the stale-base retry below and by test_stale_and_malformed_base.
        first = self.start(['scope-add', NEW, '--base', base], 'scope_before_lock', confirm=tail6(NEW),
                           env=dict(self.f.env, CF_SCOPE_ADMIN='alpha'))
        busy = self.add(NEW2, base, env=dict(self.f.env, CF_SCOPE_ADMIN='beta'))
        self.assertEqual(busy.returncode, 2, busy.stdout + busy.stderr)
        self.assertIn('transaction_contention', busy.stderr)
        self.assertEqual(self.status()['scope'], [KID])
        first.send_signal(signal.SIGCONT)
        stdout, stderr = first.communicate(timeout=120)
        self.assertEqual(first.returncode, 0, stdout + stderr)
        self.assertEqual(self.status()['scope'], [KID, NEW])
        stale = self.add(NEW2, base, env=dict(self.f.env, CF_SCOPE_ADMIN='beta'))
        self.assertNotEqual(stale.returncode, 0, stale.stdout + stale.stderr)
        self.assertEqual(last_json(stale.stdout)['errors'], ['scope_base_conflict'])
        self.assertEqual(self.status()['scope'], [KID, NEW])

    def test_stop_and_crash_at_each_write_step_keeps_rpc_and_uninstall_working(self):
        self.assertEqual(self.script('uninstall.sh').returncode, 0)
        pristine = self.tree()
        for checkpoint, committed in (('scope_before_write', False), ('scope_after_write', False),
                                      ('scope_before_rename', False), ('scope_after_rename', True)):
            with self.subTest(checkpoint=checkpoint):
                self.install()
                child = self.start(['scope-add', NEW, '--base', self.base()], checkpoint, confirm=tail6(NEW))
                # While stopped holding the lock, RPC fails closed (busy), never with a half-written scope.
                held = self.f.run('rpc-status', '--json')
                self.assertNotEqual(held.returncode, 0)
                self.assertIn('locked', json.loads(held.stdout)['errors'])
                os.killpg(child.pid, signal.SIGKILL);child.communicate(timeout=30)
                observed = self.status()
                self.assertEqual(observed['scope'], [KID, NEW] if committed else [KID])
                self.assertEqual(observed['scopeSha'], scope_sha([KID, NEW] if committed else [KID]))
                result = self.script('uninstall.sh')
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.tree(), pristine)

    def test_killed_candidate_never_blocks_uninstall(self):
        child = self.start(['scope-add', NEW, '--base', self.base()], 'scope_after_write', confirm=tail6(NEW))
        os.killpg(child.pid, signal.SIGKILL);child.communicate(timeout=30)
        self.assertEqual(len(list(self.runtime.glob('.scope.*'))), 1)
        lock = self.runtime / 'lock'
        for name in ('pid', 'reload'):
            (lock / name).unlink(missing_ok=True)
        lock.rmdir()
        result = self.script('uninstall.sh')
        self.assertEqual(result.returncode, 0, result.stderr)

    def service_env(self):
        return dict(self.f.env, CF_SERVICE_FORCED_COMMAND='1', SSH_CLIENT='192.168.1.10 40000 22', SSH_CONNECTION='192.168.1.10 40000 192.168.1.1 22')

    def service_add(self, mac, base):
        return self.scope('rpc-scope-add', mac, '--base', base, tty=False, env=self.service_env(), confirm=None)

    def test_a_service_add_is_refused_while_rpc_sync_holds_the_transaction_and_succeeds_after(self):
        base = self.base()
        child = self.start(['rpc-sync'], 'before_write', stdin=self.sync_request())
        before = self.f.durable_snapshot()
        result = self.service_add(NEW, base)
        self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
        self.assertIn('transaction_contention', result.stderr)
        self.assertEqual(last_json(result.stdout)['errors'], ['platform_admission_refused'])
        self.assertEqual(self.f.durable_snapshot(), before)
        child.send_signal(signal.SIGCONT)
        stdout, stderr = child.communicate(timeout=120)
        self.assertEqual(child.returncode, 0, stdout + stderr)
        self.ok(self.service_add(NEW, base))
        self.assertEqual(self.status()['scope'], [KID, NEW])

    def test_rpc_sync_and_a_second_service_change_are_refused_while_a_service_add_is_in_flight(self):
        request = self.sync_request()
        base = self.base()
        child = self.start(['rpc-scope-add', NEW, '--base', base], 'scope_before_write', env=self.service_env())
        before = self.f.durable_snapshot()
        for result in (self.f.run('rpc-sync', raw=request), self.service_add(NEW2, base)):
            self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
            self.assertIn('transaction_contention', result.stderr)
            self.assertEqual(last_json(result.stdout)['errors'], ['platform_admission_refused'])
        self.assertEqual(self.f.durable_snapshot(), before)
        child.send_signal(signal.SIGCONT)
        stdout, stderr = child.communicate(timeout=120)
        self.assertEqual(child.returncode, 0, stdout + stderr)
        self.assertEqual(self.status()['scope'], [KID, NEW])
        # The loser retries from a fresh base and wins; nothing was applied twice.
        self.ok(self.service_add(NEW2, self.base()))
        self.assertEqual(self.status()['scope'], sorted([KID, NEW, NEW2]))


class ServiceScopeTests(ScopeCommon, unittest.TestCase):
    """rpc-scope-add / rpc-scope-remove: the service path (cfctl-ssh --rpc-only) for a parent's passkey-approved web action.

    Same checks, same locked compare-and-swap and same audit as the interactive verbs; no TTY and no typed confirmation. It
    runs only under CF_SERVICE_FORCED_COMMAND (set by cfctl-ssh), and the interactive verbs still refuse that marker.
    """
    def setUp(self):
        super().setUp()
        self.svc_env = dict(self.f.env, CF_SERVICE_FORCED_COMMAND='1', SSH_CLIENT='192.168.1.10 40000 22',
                            SSH_CONNECTION='192.168.1.10 40000 192.168.1.1 22')

    def svc(self, action, mac, base=None, **kwargs):
        env = kwargs.pop('env', self.svc_env)
        return self.scope(action, mac, '--base', base or self.base(), tty=False, env=env, confirm=None, **kwargs)

    def test_add_then_remove_without_tty_or_confirmation_logs_the_service(self):
        old = self.base()
        result = self.svc('rpc-scope-add', NEW, old)
        reply = self.ok(result)
        self.assertEqual(reply['oldScopeSha'], old)
        self.assertEqual(reply['scopeSha'], scope_sha([KID, NEW]))
        self.assertEqual(reply['scopeCount'], 2)
        self.assertEqual(result.stdout.count('\n'), 1, 'the service path prints one JSON line and no prose')
        self.assertEqual(self.status()['scope'], [KID, NEW])
        lines = self.logger_lines()
        self.assertEqual(len(lines), 2, lines)
        for line, phase in zip(lines, ('intent', 'commit')):
            for token in ('rpc-scope-add', 'phase=' + phase, 'admin=service', 'mac=' + NEW, 'old=' + old, 'new=' + scope_sha([KID, NEW])):
                self.assertIn(token, line.split(), line)
        self.ok(self.svc('rpc-scope-remove', NEW))
        self.assertEqual(self.live.read_bytes(), (KID + '\n').encode())

    def test_runs_only_under_the_forced_command_marker(self):
        before = self.f.durable_snapshot()
        for action in ('rpc-scope-add', 'rpc-scope-remove'):
            with self.subTest(action=action):
                self.refused(self.svc(action, NEW, env=self.f.env), 'scope_service_only', before)

    def test_only_the_exact_marker_value_counts(self):
        before = self.f.durable_snapshot()
        for value in ('', '0', 'x', '1 ', 'yes'):
            for action in ('rpc-scope-add', 'rpc-scope-remove'):
                with self.subTest(value=value, action=action):
                    self.refused(self.svc(action, NEW, env=dict(self.svc_env, CF_SERVICE_FORCED_COMMAND=value)), 'scope_service_only', before)
        self.assertEqual(self.status()['scope'], [KID])

    def test_every_interactive_refusal_still_applies(self):
        before = self.f.durable_snapshot()
        no_client = {key: value for key, value in self.svc_env.items() if key not in ('SSH_CLIENT', 'SSH_CONNECTION')}
        self.refused(self.svc('rpc-scope-add', PROTECTED, env=no_client), 'scope_mac_protected', before)
        self.refused(self.svc('rpc-scope-add', PROTECTED), 'scope_mac_is_ssh_client', before)  # 192.168.1.10 is that device
        self.refused(self.svc('rpc-scope-add', GHOST), 'scope_no_evidence', before)
        self.refused(self.svc('rpc-scope-add', KID), 'scope_mac_present', before)
        self.refused(self.svc('rpc-scope-remove', NEW), 'scope_mac_absent', before)
        self.refused(self.svc('rpc-scope-remove', KID), 'scope_mac_in_floor', before)
        self.refused(self.svc('rpc-scope-add', NEW, SHA_ZERO), 'scope_base_conflict', before)
        for mac in ('03:00:00:00:00:03', 'ff:ff:ff:ff:ff:ff', '00:00:00:00:00:00'):
            self.refused(self.svc('rpc-scope-add', mac), 'scope_mac_invalid', before)
        for mac in ('02:00:00:00:00:0A', '020000000003', '2:0:0:0:0:3'):
            self.refused(self.svc('rpc-scope-add', mac), 'scope_mac_not_canonical', before)
        for base in ('', 'abc', 'A' * 64, 'g' * 64, '0' * 65):
            self.refused(self.scope('rpc-scope-add', NEW, '--base', base, tty=False, env=self.svc_env), 'scope_base_invalid', before)

    def test_the_service_path_also_refuses_a_router_interface_and_a_full_scope(self):
        self.attach(ROUTER_MAC, '192.168.1.43', 'extender')
        before = self.f.durable_snapshot()
        self.refused(self.svc('rpc-scope-add', ROUTER_MAC), 'scope_mac_is_router_interface', before)
        many = sorted({KID} | {'02:00:00:01:{:02x}:{:02x}'.format(i // 256, i % 256) for i in range(255)})
        self.assertEqual(len(many), 256)
        self.live.write_text(''.join(mac + '\n' for mac in many));self.live.chmod(0o600)
        before = self.f.durable_snapshot()
        self.refused(self.svc('rpc-scope-add', NEW), 'scope_full', before)

    def test_the_service_path_is_refused_when_the_intent_cannot_be_logged(self):
        # The service never trusts an unaudited change: no INTENT line, no write, whichever way the logger is broken.
        self.ok(self.svc('rpc-scope-add', NEW))
        before = self.f.durable_snapshot()
        self.f.update_backend(failures=[{'command': 'logger', 'remaining': 99}])
        self.refused(self.svc('rpc-scope-add', NEW2), 'scope_audit_unavailable', before, commits=1)
        self.refused(self.svc('rpc-scope-remove', NEW), 'scope_audit_unavailable', before, commits=1)
        self.f.update_backend(failures=[])
        (self.f.bin / 'logger').unlink()
        self.refused(self.svc('rpc-scope-add', NEW2), 'scope_audit_unavailable', before, commits=1)

    def test_a_person_using_the_device_blocks_removal(self):
        self.ok(self.svc('rpc-scope-add', NEW))
        self.enroll(KID, NEW)
        before = self.f.durable_snapshot()
        self.refused(self.svc('rpc-scope-remove', NEW), 'scope_mac_in_use', before, commits=1)

    def test_a_stale_base_loses_and_the_scope_stays_whole(self):
        base = self.base()
        self.ok(self.svc('rpc-scope-add', NEW, base))
        before = self.f.durable_snapshot()
        self.refused(self.svc('rpc-scope-add', NEW2, base), 'scope_base_conflict', before, commits=1)
        self.assertEqual(self.status()['scope'], [KID, NEW])

    def test_command_shape(self):
        before = self.f.durable_snapshot()
        for args in (('rpc-scope-add', NEW), ('rpc-scope-add', NEW, '--base'), ('rpc-scope-add', NEW, '--sha', SHA_ZERO),
                     ('rpc-scope-add', NEW, '--base', SHA_ZERO, 'x'), ('rpc-scope-remove',), ('rpc-scope-preview', NEW)):
            with self.subTest(args=args):
                self.refused(self.scope(*args, tty=False, env=self.svc_env), 'invalid_command', before)

    def test_the_interactive_verbs_still_refuse_the_marker_and_still_need_a_tty(self):
        before = self.f.durable_snapshot()
        self.refused(self.add(NEW, env=self.svc_env), 'scope_forced_command_refused', before)
        self.refused(self.add(NEW, tty=False), 'scope_tty_required', before)
        self.refused(self.scope('rpc-scope-add', NEW, '--base', self.base(), tty=False), 'scope_service_only', before)


class FakeTargetMixin:
    """A recording stand-in for /usr/sbin/cfctl, as in test-service-key-entry.py."""

    def fake_target(self):
        self.log = self.f.root / 'target.json'
        fake = self.f.bin / 'cfctl'
        fake.write_text('#!' + sys.executable + '\nimport json,os,sys\n'
                        + 'open(' + repr(str(self.log)) + ",'w').write(json.dumps({'argv': sys.argv[1:], 'env': dict(os.environ)}))\n"
                        + "print('{\"ok\":true}')\n")
        fake.chmod(0o700)

    def wrapper(self, name, command, *argv, env=None):
        self.log.unlink(missing_ok=True)
        environment = dict(env or self.f.env)
        if command is None:
            environment.pop('SSH_ORIGINAL_COMMAND', None)
        else:
            environment['SSH_ORIGINAL_COMMAND'] = command
        return subprocess.run(self.f.shell + [str(TEST_ROUTER / name), *argv], env=environment,
                              text=True, capture_output=True, timeout=10)


class ServiceWrapperRejectsScopeTests(FakeTargetMixin, unittest.TestCase):
    def setUp(self):
        self.f = RouterFixture()
        self.fake_target()

    def tearDown(self):
        self.f.close()

    def test_both_cfctl_ssh_modes_reject_scope_verbs_including_colon_free_macs(self):
        commands = ['cfctl scope-add 020000000003 --base ' + SHA_ZERO, 'cfctl scope-remove 020000000003 --base ' + SHA_ZERO,
                    'cfctl scope-preview 020000000003', 'cfctl scope-add 02:00:00:00:00:03 --base ' + SHA_ZERO,
                    'cfctl scope-preview', 'cfctl scope-add', 'cfctl scope-remove']
        for command in commands:
            for flags in ((), ('--rpc-only',)):
                with self.subTest(command=command, flags=flags):
                    result = self.wrapper('cfctl-ssh', command, *flags)
                    self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
                    self.assertFalse(self.log.exists())

    def test_cfctl_ssh_marks_its_child_as_the_service_forced_command(self):
        result = self.wrapper('cfctl-ssh', 'cfctl rpc-sync', '--rpc-only')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(self.log.read_text())['env'].get('CF_SERVICE_FORCED_COMMAND'), '1')


class ServiceWrapperAdmitsScopeTests(FakeTargetMixin, unittest.TestCase):
    """cfctl-ssh admits exactly `rpc-scope-add|remove <12 hex> --base <64 hex>` and hands cfctl the canonical colon MAC."""
    def setUp(self):
        self.f = RouterFixture()
        self.fake_target()

    def tearDown(self):
        self.f.close()

    def test_exact_grammar_reaches_cfctl_with_a_canonical_mac_only_in_rpc_only_mode(self):
        for verb in ('rpc-scope-add', 'rpc-scope-remove'):
            with self.subTest(verb=verb, flags=('--rpc-only',)):
                result = self.wrapper('cfctl-ssh', 'cfctl %s 020000000003 --base %s' % (verb, 'ab' * 32), '--rpc-only')
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                seen = json.loads(self.log.read_text())
                self.assertEqual(seen['argv'], [verb, NEW, '--base', 'ab' * 32])
                self.assertEqual(seen['env'].get('CF_SERVICE_FORCED_COMMAND'), '1')
            # The wider legacy mode (no --rpc-only) never admits scope control, whatever the grammar.
            self.log.unlink(missing_ok=True)
            with self.subTest(verb=verb, flags=()):
                result = self.wrapper('cfctl-ssh', 'cfctl %s 020000000003 --base %s' % (verb, 'ab' * 32))
                self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
                self.assertFalse(self.log.exists())

    def test_anything_else_is_rejected_before_cfctl_runs(self):
        base = 'ab' * 32
        commands = ['cfctl rpc-scope-add 02:00:00:00:00:03 --base ' + base, 'cfctl rpc-scope-add 02000000000A --base ' + base,
                    'cfctl rpc-scope-add 02000000003 --base ' + base, 'cfctl rpc-scope-add 0200000000033 --base ' + base,
                    'cfctl rpc-scope-add 020000000003 --base ' + base[:-1], 'cfctl rpc-scope-add 020000000003 --base ' + base + 'a',
                    'cfctl rpc-scope-add 020000000003 --base ' + base.upper(), 'cfctl rpc-scope-add 020000000003 --sha ' + base,
                    'cfctl rpc-scope-add 020000000003 ' + base, 'cfctl rpc-scope-add 020000000003 --base ' + base + ' x',
                    'cfctl rpc-scope-add --base ' + base, 'cfctl rpc-scope-add', 'cfctl rpc-scope-preview 020000000003',
                    'cfctl rpc-scope-add 020000000003 --base ' + base + ';id', 'cfctl rpc-scope-add $(id) --base ' + base]
        for command in commands:
            for flags in ((), ('--rpc-only',)):
                with self.subTest(command=command, flags=flags):
                    result = self.wrapper('cfctl-ssh', command, *flags)
                    self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
                    self.assertFalse(self.log.exists())

    def test_the_interactive_verbs_are_still_not_admitted(self):
        for command in ('cfctl scope-add 020000000003 --base ' + 'ab' * 32, 'cfctl scope-remove 020000000003 --base ' + 'ab' * 32):
            for flags in ((), ('--rpc-only',)):
                with self.subTest(command=command, flags=flags):
                    self.assertEqual(self.wrapper('cfctl-ssh', command, *flags).returncode, 2)
                    self.assertFalse(self.log.exists())


class AdminWrapperTests(FakeTargetMixin, unittest.TestCase):
    def setUp(self):
        self.f = RouterFixture()
        self.fake_target()

    def tearDown(self):
        self.f.close()

    def accepted(self):
        return ['cfctl scope-preview ' + NEW, 'cfctl scope-add ' + NEW + ' --base ' + SHA_ZERO,
                'cfctl scope-remove ' + NEW + ' --base ' + 'a' * 64]

    def test_three_forms_are_admitted_with_admin_label_and_clean_environment(self):
        env = dict(self.f.env, SSH_CONNECTION='192.0.2.1 1 192.0.2.2 22', SSH_CLIENT='192.0.2.1 1 22',
                   CF_INHERITED_PROBE='leak', CF_SERVICE_FORCED_COMMAND='1', CF_SCOPE_ADMIN='mallory', ENV='/x', BASH_ENV='/x')
        for command in self.accepted():
            with self.subTest(command=command):
                result = self.wrapper('cfctl-scope', command, ADMIN, env=env)
                self.assertEqual(result.returncode, 0, result.stderr)
                record = json.loads(self.log.read_text())
                self.assertEqual(record['argv'], command.split(' ')[1:])
                child = record['env']
                self.assertEqual(child['CF_SCOPE_ADMIN'], ADMIN)
                for name in ('CF_INHERITED_PROBE', 'CF_SERVICE_FORCED_COMMAND', 'CF_TEST_MODE', 'CF_ROOT', 'CF_BACKEND_DIR',
                             'ENV', 'BASH_ENV', 'HOME', 'SSH_ORIGINAL_COMMAND'):
                    self.assertNotIn(name, child)
                self.assertEqual(child['SSH_CONNECTION'], '192.0.2.1 1 192.0.2.2 22')
                self.assertEqual(child['SSH_CLIENT'], '192.0.2.1 1 22')
                self.assertEqual(child['PATH'], '/usr/sbin:/usr/bin:/sbin:/bin')

    def test_admin_argument_is_validated(self):
        for argv in ((), ('',), ('Alpha',), ('al1',), ('a' * 17,), (ADMIN, 'extra'), ('-x',), ('a-b',), ('../x',)):
            with self.subTest(argv=argv):
                result = self.wrapper('cfctl-scope', self.accepted()[0], *argv)
                self.assertEqual(result.returncode, 2)
                self.assertFalse(self.log.exists())

    def test_everything_else_is_rejected(self):
        mac = NEW
        rejected = [None, '', 'sh', '/bin/sh', 'sh -c id', 'id', 'internal-sftp', 'scp -t /tmp', 'cfctl',
                    'cfctl rpc-sync', 'cfctl rpc-status --json', 'cfctl rpc-activity --json', 'cfctl status --json',
                    'cfctl sync', 'cfctl pause alice', 'cfctl resume alice', 'cfctl expire', 'cfctl apply-fw', 'cfctl remove-fw',
                    'cfctl check', 'cfctl scope-preview', 'cfctl scope-preview ' + mac + ' extra',
                    'cfctl scope-add ' + mac, 'cfctl scope-add ' + mac + ' --base', 'cfctl scope-add ' + mac + ' --base ' + 'a' * 63,
                    'cfctl scope-add ' + mac + ' --base ' + 'a' * 65, 'cfctl scope-add ' + mac + ' --base ' + 'A' * 64,
                    'cfctl scope-add ' + mac + ' --sha ' + SHA_ZERO, 'cfctl scope-add ' + mac + ' --base ' + SHA_ZERO + ' x',
                    'cfctl scope-add 020000000003 --base ' + SHA_ZERO, 'cfctl scope-add 02:00:00:00:00:0A --base ' + SHA_ZERO,
                    'cfctl scope-add 02-00-00-00-00-03 --base ' + SHA_ZERO, 'cfctl scope-preview 02:00:00:00:00:003',
                    'cfctl scope-preview ' + mac + '; id', 'cfctl scope-preview $(id)', 'cfctl scope-preview `id`',
                    'cfctl scope-preview ' + mac + ' | cat', 'cfctl scope-preview ' + mac + '\nid',
                    'cfctl scope-preview ' + mac + ' && id', '/usr/sbin/cfctl scope-preview ' + mac,
                    'CFCTL scope-preview ' + mac, 'scope-preview ' + mac, 'cfctl scope-add ' + mac + ' --base ' + SHA_ZERO + ' ' + 'x' * 200,
                    'cfctl --base ' + SHA_ZERO + ' scope-add ' + mac, 'cfctl scope-add --base ' + SHA_ZERO + ' ' + mac,
                    # MAC-shaped second token: only the verb allow-list rejects these.
                    'cfctl rpc-status ' + mac, 'cfctl pause ' + mac, 'cfctl remove-fw ' + mac + ' --base ' + SHA_ZERO]
        for command in rejected:
            with self.subTest(command=command):
                result = self.wrapper('cfctl-scope', command, ADMIN)
                self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
                self.assertFalse(self.log.exists())

    def test_test_mode_requires_marked_private_root(self):
        outside = self.f.root.parent / 'not-a-couvre-feu-root'
        for name, override in {'root_not_marked_prefix': dict(CF_ROOT=str(outside)),
                               'backend_outside_root': dict(CF_BACKEND_DIR=str(outside / 'bin')),
                               'root_unset': dict(CF_ROOT=''), 'backend_unset': dict(CF_BACKEND_DIR='')}.items():
            with self.subTest(case=name):
                result = self.wrapper('cfctl-scope', self.accepted()[0], ADMIN, env=dict(self.f.env, **override))
                self.assertEqual(result.returncode, 2)
                self.assertFalse(self.log.exists())

    def test_test_mode_requires_caller_owned_unshared_root_backend_and_target(self):
        target = self.f.bin / 'cfctl'
        marker = self.f.bin / '.couvrefeu-test-backend'
        for path, mode in ((self.f.root, 0o755), (self.f.bin, 0o775), (marker, 0o666), (target, 0o720)):
            with self.subTest(path=path.name, mode=oct(mode)):
                original = path.stat().st_mode & 0o7777
                path.chmod(mode)
                try:
                    result = self.wrapper('cfctl-scope', self.accepted()[0], ADMIN)
                    self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
                    self.assertFalse(self.log.exists())
                finally:
                    path.chmod(original)
        self.assertEqual(self.wrapper('cfctl-scope', self.accepted()[0], ADMIN).returncode, 0)


class AdminWrapperEndToEndTests(ScopeCommon, unittest.TestCase):
    """cfctl-scope in front of the real cfctl: the admin name reaches the audit log."""

    def setUp(self):
        super().setUp()
        target = self.f.bin / 'cfctl'
        keep = {k: v for k, v in self.f.env.items() if k.startswith('CF_') and k != 'CF_TEST_RPC_STOP'}
        exports = ''.join('export {}={}\n'.format(k, json.dumps(v)) for k, v in sorted(keep.items()))
        target.write_text('#!/bin/sh\n' + exports + 'exec ' + ' '.join(self.f.shell) + ' ' + str(TEST_ROUTER / 'cfctl') + ' "$@"\n')
        target.chmod(0o700)

    def via_wrapper(self, command, confirm=None):
        env = dict(self.f.env, SSH_ORIGINAL_COMMAND=command)
        master, slave = pty.openpty()
        try:
            if confirm is not None:
                os.write(master, (confirm + '\n').encode())
            return subprocess.run(self.f.shell + [str(TEST_ROUTER / 'cfctl-scope'), ADMIN], env=env, stdin=slave,
                                  capture_output=True, text=True, timeout=120)
        finally:
            os.close(slave);os.close(master)

    def test_preview_then_add_through_the_wrapper_logs_the_admin(self):
        base = self.ok(self.via_wrapper('cfctl scope-preview ' + NEW))['scopeSha']
        self.ok(self.via_wrapper('cfctl scope-add {} --base {}'.format(NEW, base), confirm=tail6(NEW)))
        self.assertEqual(self.status()['scope'], [KID, NEW])
        lines = self.logger_lines()
        self.assertEqual(len(lines), 2)
        self.assertTrue(all(('admin=' + ADMIN) in line.split() for line in lines), lines)


class InstallerTests(ScopeCommon, unittest.TestCase):
    def test_wrapper_is_installed_journaled_preserved_and_removed(self):
        installed = self.f.root / 'usr/sbin/cfctl-scope'
        self.assertEqual(installed.read_bytes(), (REPO / 'router/cfctl-scope').read_bytes())
        self.assertEqual(installed.stat().st_mode & 0o7777, 0o755)
        backup = self.f.root / 'etc/couvrefeu/backup'
        for suffix in ('before', 'after', 'staged', 'mtime'):
            self.assertTrue((backup / ('usr_sbin_cfctl-scope.' + suffix)).exists(), suffix)
        self.assertIn('/usr/sbin/cfctl-scope\n', (self.f.root / 'etc/sysupgrade.conf').read_text())
        result = self.script('uninstall.sh')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(installed.exists())

    def test_drift_in_the_wrapper_refuses_uninstall_until_restored(self):
        installed = self.f.root / 'usr/sbin/cfctl-scope'
        original = installed.read_bytes()
        installed.write_bytes(original + b'# drift\n')
        before = self.tree()
        result = self.script('uninstall.sh')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('drift at /usr/sbin/cfctl-scope', result.stderr)
        self.assertEqual(self.tree(), before)
        installed.write_bytes(original)
        self.assertEqual(self.script('uninstall.sh').returncode, 0)

    def test_interrupted_cleanup_after_the_wrapper_record_is_gone_still_finishes(self):
        # First interruption leaves the completed recovery journal; the second stops right after
        # the wrapper's .after record (C glob order) is deleted while its other records remain.
        result = self.script('uninstall.sh', env=dict(self.f.env, CF_TEST_UNINSTALL_CLEANUP_FAIL_AFTER='1'))
        self.assertNotEqual(result.returncode, 0)
        recovery = self.f.root / '.couvrefeu-recovery'
        names = sorted(os.listdir(recovery))
        index = names.index('usr_sbin_cfctl-scope.after')
        result = self.script('uninstall.sh', env=dict(self.f.env, CF_TEST_UNINSTALL_CLEANUP_FAIL_AFTER=str(index + 1)))
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((recovery / 'usr_sbin_cfctl-scope.after').exists())
        self.assertTrue((recovery / 'usr_sbin_cfctl-scope.before').exists())
        result = self.script('uninstall.sh')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.f.root / 'usr/sbin/cfctl-scope').exists())
        self.assertFalse(recovery.exists())

    def test_release_manifest_lists_the_wrapper_and_is_frozen(self):
        names = [line.split()[1] for line in (REPO / 'router/release.sha256').read_text().splitlines()]
        self.assertIn('cfctl-scope', names)
        self.assertIn('lib/busybox-static', names)
        self.assertEqual(len(names), 16)
        result = subprocess.run([sys.executable, str(REPO / 'tools/freeze-router-release.py'), '--check'], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)


def proc_state(pid):
    return Path('/proc/%d/stat' % pid).read_text().rsplit(')', 1)[1].split()[0]


def wait_for(predicate, seconds, step=.1):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(step)
    return predicate()


class ScopeReviewFixTests(ScopeCommon, unittest.TestCase):
    """M1d review fixes: S-M1 terminal/lock hazard, S-M2/C-M2, S-L2..S-L4, C-M1, C-L."""

    def setUp(self):
        super().setUp()
        self.before = self.f.durable_snapshot()

    def cfctl(self, *args):
        return self.f.shell + [str(TEST_ROUTER / 'cfctl'), *args]

    def test_add_and_remove_are_refused_when_the_intent_cannot_be_logged(self):
        self.ok(self.add(NEW))
        self.before = self.f.durable_snapshot()
        self.f.update_backend(failures=[{'command': 'logger', 'remaining': 99}])
        self.refused(self.add(NEW2), 'scope_audit_unavailable', self.before, commits=1)
        self.refused(self.remove(NEW), 'scope_audit_unavailable', self.before, commits=1)
        self.f.update_backend(failures=[])
        (self.f.bin / 'logger').unlink()
        self.refused(self.add(NEW2), 'scope_audit_unavailable', self.before, commits=1)

    def test_core_refuses_add_and_remove_without_the_early_confirmation(self):
        for verb in ('scope-add', 'scope-remove'):
            with self.subTest(verb=verb):
                self.refused(self.core_shell('cf_main "$@"', verb, NEW, '--base', self.base()), 'scope_confirmation_required', self.before)
        # Control: the same harness commits once the early step is marked done.
        self.ok(self.core_shell('cf_scope_confirmed=1;cf_main "$@"', 'scope-add', NEW, '--base', self.base()))
        self.assertEqual(self.status()['scope'], [KID, NEW])

    def test_early_and_core_refusals_share_exit_codes(self):
        cases = ((('scope-add', '02-00-00-00-00-03', '--base', SHA_ZERO), 'scope_mac_not_canonical', 1, None),
                 (('scope-add', NEW, '--base', 'abc'), 'scope_base_invalid', 1, None),
                 (('scope-preview',), 'invalid_command', 2, None),
                 (('scope-remove', NEW, '--sha', SHA_ZERO), 'invalid_command', 2, None),
                 (('scope-add', NEW, '--base', SHA_ZERO), 'scope_forced_command_refused', 1, dict(self.f.env, CF_SERVICE_FORCED_COMMAND='1')))
        for args, code, status, env in cases:
            with self.subTest(args=args, code=code):
                for result in (self.scope(*args, confirm=tail6(NEW), env=env),
                               self.core_shell('cf_scope_confirmed=1;cf_main "$@"', *args, env=env)):
                    self.assertEqual(result.returncode, status, result.stdout + result.stderr)
                    self.assertEqual(last_json(result.stdout)['errors'], [code])
        for result in (self.add(NEW, tty=False), self.core_shell('cf_scope_confirmed=1;cf_main "$@"', 'scope-add', NEW, '--base', SHA_ZERO, tty=False)):
            self.assertEqual((result.returncode, last_json(result.stdout)['errors']), (1, ['scope_tty_required']))

    def test_output_is_printed_only_after_both_locks_are_released(self):
        probe = ('CF_PLATFORM_LOCKED=1\nplatform_lock_release() { [ "$CF_PLATFORM_LOCKED" = 1 ] || return 0;'
                 '[ ! -d "$CF_RUNTIME/lock" ] || printf "CF_LOCK_HELD\\n";printf "PLATFORM_RELEASED\\n";CF_PLATFORM_LOCKED=0; }\n'
                 'trap "cf_unlock;platform_lock_release" 0\ncf_scope_confirmed=1\ncf_main "$@"\n')
        for args in (('scope-preview', NEW), ('scope-add', NEW, '--base', SHA_ZERO), ('scope-add', NEW, '--base', self.base())):
            with self.subTest(args=args):
                result = self.core_shell(probe, *args)
                lines = result.stdout.splitlines()
                self.assertEqual(lines[0], 'PLATFORM_RELEASED', result.stdout + result.stderr)
                self.assertNotIn('CF_LOCK_HELD', lines)
                self.assertTrue(lines[-1].startswith('{"ok":'), result.stdout)
        self.assertEqual(self.status()['scope'], [KID, NEW])

    def test_commit_output_blocked_on_a_full_pipe_holds_no_lock(self):
        """A terminal that stops reading (XOFF, suspended client) blocks the final write; no lock may be held then."""
        request = ScopeConcurrencyTests.sync_request(self)
        base = self.base()
        read_end, write_end = os.pipe()
        self.addCleanup(os.close, read_end)
        master, slave = pty.openpty()
        self.addCleanup(os.close, master);self.addCleanup(os.close, slave)
        os.write(master, (tail6(NEW) + '\n').encode())
        marker = self.f.root / 'rpc-stopped'
        marker.unlink(missing_ok=True)
        with open(self.f.root / 'child.err', 'w') as err:
            child = subprocess.Popen(self.cfctl('scope-add', NEW, '--base', base), env=dict(self.f.env, CF_TEST_RPC_STOP='scope_before_write'),
                                     stdin=slave, stdout=write_end, stderr=err, start_new_session=True)
        self.addCleanup(lambda: child.poll() is None and (os.killpg(child.pid, signal.SIGKILL), child.wait()))
        filler = os.open('/proc/self/fd/%d' % write_end, os.O_WRONLY | os.O_NONBLOCK)  # own description: child stays blocking
        os.close(write_end)
        self.assertTrue(wait_for(lambda: marker.exists() and proc_state(child.pid) == 'T', 90), 'checkpoint not reached')
        os.set_blocking(read_end, False)
        try:
            while os.read(read_end, 65536):
                pass
        except BlockingIOError:
            pass
        try:
            while True:
                os.write(filler, b'#' * 4096)
        except BlockingIOError:
            pass
        os.close(filler)
        os.killpg(child.pid, signal.SIGCONT)
        self.assertTrue(wait_for(lambda: NEW in self.live.read_text(), 60), 'commit not reached')
        self.assertTrue(wait_for(lambda: self.f.run('rpc-status', '--json').returncode == 0, 20, .3),
                        'cf_lock is still held while the commit output is blocked')
        self.assertIsNone(child.poll())
        self.assertIn('pipe_write', Path('/proc/%d/wchan' % child.pid).read_text())
        os.killpg(child.pid, signal.SIGSTOP)  # the admin's session is wedged; nothing else may be
        for args in (('expire',), ('apply-fw',)):
            result = self.f.run(*args, timeout=120)
            self.assertEqual(result.returncode, 0, args + (result.stdout, result.stderr))
        result = self.f.run('rpc-sync', raw=request, timeout=120)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        os.killpg(child.pid, signal.SIGCONT)
        os.set_blocking(read_end, True)
        chunks = []
        while True:
            data = os.read(read_end, 65536)
            if not data:
                break
            chunks.append(data)
        self.assertEqual(child.wait(timeout=60), 0)
        reply = last_json(b''.join(chunks).decode().replace('#', ''))
        self.assertTrue(reply['ok'], reply)
        self.assertEqual(self.status()['scope'], [KID, NEW])

    def test_job_control_stop_signals_are_ignored_by_every_scope_verb(self):
        for args in (('scope-preview', NEW), ('scope-add', NEW, '--base', SHA_ZERO)):
            with self.subTest(args=args):
                read_end, write_end = os.pipe()
                master, slave = pty.openpty()
                child = None
                try:
                    preview = args[0] == 'scope-preview'
                    if preview:  # blocked on its output
                        os.write(write_end, b'#' * fcntl.fcntl(write_end, fcntl.F_GETPIPE_SZ))
                    # Own process group in this session: not orphaned, so a stop signal would really stop it.
                    child = subprocess.Popen(self.cfctl(*args), env=self.f.env, stdin=slave, stdout=write_end,
                                             stderr=subprocess.DEVNULL, process_group=0)
                    os.close(write_end);write_end = None
                    if preview:
                        ready = wait_for(lambda: 'pipe_write' in Path('/proc/%d/wchan' % child.pid).read_text(), 60)
                    else:  # blocked reading the confirmation after its prompt
                        os.set_blocking(read_end, False)
                        seen = []
                        def prompted():
                            try:
                                seen.append(os.read(read_end, 4096))
                            except BlockingIOError:
                                pass
                            return b'confirm: ' in b''.join(seen)
                        ready = wait_for(prompted, 60)
                    self.assertTrue(ready)
                    for number in (signal.SIGTSTP, signal.SIGTTIN, signal.SIGTTOU):
                        os.kill(child.pid, number)
                    time.sleep(.5)
                    self.assertNotEqual(proc_state(child.pid), 'T')
                finally:
                    if child is not None and child.poll() is None:
                        child.kill();child.wait()
                    for fd in (read_end, write_end, master, slave):
                        if fd is not None:
                            os.close(fd)

    def test_terminal_flow_control_is_disabled_before_admission(self):
        master, slave = pty.openpty()
        try:
            self.assertTrue(termios.tcgetattr(slave)[0] & termios.IXON)
            result = subprocess.run(self.cfctl('scope-preview', NEW), env=self.f.env, stdin=slave, stdout=slave,
                                    stderr=subprocess.PIPE, text=True, timeout=120)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertFalse(termios.tcgetattr(slave)[0] & termios.IXON)
        finally:
            os.close(slave);os.close(master)

    def test_slow_typed_confirmation_still_succeeds(self):
        """Typing takes longer than the ~13 s admission budget: the read must precede the entry tick (see next test)."""
        base = self.base()
        master, slave = pty.openpty()
        try:
            child = subprocess.Popen(self.cfctl('scope-add', NEW, '--base', base), env=self.f.env, stdin=slave,
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            prompt = b''
            while b'confirm: ' not in prompt:
                data = os.read(child.stdout.fileno(), 4096)
                self.assertTrue(data, 'no prompt')
                prompt += data
            time.sleep(14)
            os.write(master, (tail6(NEW) + '\n').encode())
            stdout, stderr = child.communicate(timeout=120)
        finally:
            os.close(slave);os.close(master)
        self.assertEqual(child.returncode, 0, (stdout + stderr).decode())
        self.assertTrue(last_json(stdout.decode())['ok'])

    def test_router_interface_mac_is_refused_and_preview_warns(self):
        self.attach(ROUTER_MAC, '192.168.1.43', 'extender')
        self.before = self.f.durable_snapshot()
        self.refused(self.add(ROUTER_MAC), 'scope_mac_is_router_interface', self.before)
        result = self.scope('scope-preview', ROUTER_MAC)
        self.assertEqual(self.ok(result)['addRefusal'], 'scope_mac_is_router_interface')
        self.assertIn("WARNING: this is one of the router's own interface addresses", result.stdout)
        self.assertNotIn('own interface', self.scope('scope-preview', NEW).stdout)

    def test_unreadable_router_interfaces_refuse(self):
        address = self.f.root / 'sys/class/net/eth0/address'
        address.chmod(0)
        self.refused(self.add(NEW), 'scope_router_interfaces_unreadable', self.before)
        address.chmod(0o644)
        for name in ('lo', 'br-lan', 'eth0'):
            (self.f.root / 'sys/class/net' / name / 'address').unlink()
        self.refused(self.add(NEW), 'scope_router_interfaces_unreadable', self.before)

    def test_file_membership_read_errors_fail_closed(self):
        probe = self.f.root / 'probe'
        probe.write_text(KID + '\n')
        locked = self.f.root / 'probe-locked'
        locked.write_text(KID + '\n');locked.chmod(0)
        body = 'for f in probe probe probe-locked probe-missing;do cf_file_has "$1" "$CF_BASE/$f";printf "%s " "$?";shift;done'
        for runtime in ('', 'awk() { "' + str(BUSYBOX) + '" awk "$@"; };'):
            with self.subTest(busybox=bool(runtime)):
                result = self.core_shell(runtime + body, KID, NEW, KID, KID)
                codes = result.stdout.split()
                self.assertEqual(codes[:2], ['0', '1'], result.stdout + result.stderr)
                self.assertTrue(all(code not in ('0', '1') for code in codes[2:]), codes)
        # The callers refuse on a read error. (End to end, cf_scope_load already refuses an unreadable floor
        # or protected list first; this checks the second line of defence directly, after a good load.)
        self.ok(self.add(NEW))
        assess = ('CF_RPC_REQUIRE_RUNTIME=1;CF_SCOPE_ACTION=scope-$1;cf_scope_load || exit 9;chmod 0 "$2"\n'
                  'cf_scope_assess "$1" "$3";printf "%s %s\\n" "$?" "$CF_ERROR";chmod 600 "$2"')
        for verb, path, mac in (('remove', 'etc/couvrefeu/backup/etc_couvrefeu_rpc-allowed.staged', NEW),
                                ('add', 'etc/couvrefeu/protected', NEW2)):
            with self.subTest(verb=verb):
                result = self.core_shell(assess, verb, str(self.f.root / path), mac)
                self.assertEqual(result.stdout.split(), ['1', 'scope_state_unreadable'], result.stdout + result.stderr)

    def test_preview_marks_stale_and_link_local_evidence_as_weak(self):
        self.attach(GHOST, '192.168.1.60', lease=False, state='STALE')
        link_local = '02:00:00:00:00:06'
        self.attach(link_local, 'fe80::6', lease=False)
        for mac in (GHOST, link_local):
            with self.subTest(mac=mac):
                result = self.scope('scope-preview', mac)
                self.ok(result)
                self.assertIn('(weak evidence', result.stdout)
        self.assertNotIn('weak evidence', self.scope('scope-preview', NEW).stdout)

    def test_scope_add_looks_up_the_ssh_client_once(self):
        def neighbour_reads(mac, env):
            start = len(self.f.calls())
            self.ok(self.add(mac, env=env))
            return sum(call['command'] == 'ip' and call['argv'][:2] == ['-4', 'neigh'] for call in self.f.calls()[start:])
        ssh = dict(self.f.env, SSH_CONNECTION='192.168.1.10 40000 192.168.1.1 22', SSH_CLIENT='192.168.1.10 40000 22')
        # The SSH client is looked up once per add (cf_scope_assess); cf_ssh_guard reuses that lookup.
        self.assertEqual(neighbour_reads(NEW2, ssh) - neighbour_reads(NEW, None), 1)


class NoAwkLibmTests(unittest.TestCase):
    """BusyBox awk may be built without libm: `^`, `**`, sqrt/exp/log/sin/cos/atan2/rand/srand abort at parse time."""
    LIBM = re.compile(r'[0-9A-Za-z_)]\s*\^\s*[0-9A-Za-z_(]|\*\*|(?<![\w.$-])(?:sqrt|exp|log|sin|cos|atan2|srand|rand)\s*\(')

    def hits(self, root):
        found = []
        for path in sorted(Path(root).rglob('*')):
            if not path.is_file():
                continue
            try:
                lines = path.read_text().splitlines()
            except (UnicodeDecodeError, OSError):
                continue
            found += [f'{path}:{n}: {line.strip()[:80]}' for n, line in enumerate(lines, 1)
                      if not line.lstrip().startswith('#') and self.LIBM.search(line)]
        return found

    def test_router_awk_uses_no_libm_operator_or_function(self):
        self.assertEqual(self.hits(REPO / 'router'), [])

    def test_guard_flags_power_operator(self):
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, 'x.sh').write_text("awk 'BEGIN{span=2^(32-prefix)}'\nawk '$1~/^(a|b)$/&&$2!~/[^0-9]/{x=int(y)}'\n")
            self.assertEqual(len(self.hits(tmp)), 1)


class ScopeStaticTests(unittest.TestCase):
    def test_early_block_precedes_admission_clock_and_ignores_job_control(self):
        text = (REPO / 'router/cfctl').read_text()
        read = text.index('IFS= read -r cf_scope_answer')
        self.assertLess(text.index("trap '' TSTP TTIN TTOU"), read)
        self.assertLess(text.index('stty -ixon'), read)
        for later in ('CF_PLATFORM_ENTRY_TICK=$(', '# BEGIN authenticated bootstrap boundary', 'platform_admit runtime'):
            self.assertLess(read, text.index(later), later)

    def test_awk_mac_copies_agree_with_cf_mac_valid(self):
        """cf_scope_evidence/cf_addresses carry an awk copy of cf_mac_valid; all must agree."""
        core = (REPO / 'router/lib/core.sh').read_text()
        copies = [line.strip() for line in core.splitlines() if line.strip().startswith('function mac(')]
        self.assertGreaterEqual(len(copies), 2)
        samples = [NEW, KID, '0a:00:00:00:00:01', '03:00:00:00:00:03', '01:00:5e:00:00:01', '33:33:00:00:00:01',
                   'ff:ff:ff:ff:ff:ff', '00:00:00:00:00:00', '02:00:00:00:00:0A', '02:00:00:00:00:003', '2:00:00:00:00:03',
                   '02-00-00-00-00-03', '02:00:00:00:00', '02:00:00:00:00:03:', '', 'zz:00:00:00:00:00']
        valid = subprocess.run(['sh', '-c', 'CF_BASE=;. "$0";for s;do if cf_mac_valid "$s";then echo 1;else echo 0;fi;done',
                                str(TEST_ROUTER / 'lib/core.sh'), *samples], capture_output=True, text=True, timeout=60)
        expected = valid.stdout.split()
        self.assertEqual(len(expected), len(samples), valid.stderr)
        self.assertEqual(expected[:3], ['1', '1', '1'])
        for runtime in (['awk'], [str(BUSYBOX), 'awk']):
            for copy in copies:
                with self.subTest(runtime=runtime[0], copy=copy[:40]):
                    result = subprocess.run(runtime + [copy + ' {print mac($0)?1:0}'], input=''.join(s + '\n' for s in samples),
                                            capture_output=True, text=True, timeout=30)
                    self.assertEqual(result.stdout.split(), expected, result.stderr)


class OutputBackpressureTests(ScopeCommon, unittest.TestCase):
    """A client that stops reading stdout must never keep ANY lock: the permanent transaction mutex
    (fd 9 flock), cf_lock or the platform lock. Each command blocks on an already full stdout pipe;
    `expire` (which needs the mutex and cf_lock) must then still succeed, and the blocked command
    must finish normally once the pipe is drained. The vendor-profile variant is in test-os-trust.py."""

    def document(self):
        current = self.status()
        document = policy(current['acceptedPolicy']['revision'] + 1)
        document['people'][0]['macs'] = [KID]
        return json.dumps(document, separators=(',', ':'))

    def assert_blocked_output_holds_no_lock(self, args, stdin=None, errors=(), status=0, confirm=None):
        slave = None
        if confirm is not None:
            # The scope verbs need a TTY on stdin (else scope_tty_required before any lock).
            master, slave = pty.openpty()
            self.addCleanup(os.close, master)
            os.write(master, (confirm + '\n').encode())
            stdin = slave
        try:
            child, read_end = start_with_full_stdout(self.f.shell + [str(TEST_ROUTER / 'cfctl'), *args], self.f.env, stdin)
        finally:
            if slave is not None:
                os.close(slave)
        self.addCleanup(lambda: child.poll() is None and (os.killpg(child.pid, signal.SIGKILL), child.wait()))
        probe = self.f.run('expire', timeout=120)
        self.assertEqual(probe.returncode, 0, (args, probe.stdout, probe.stderr))
        self.assertIsNone(child.poll(), 'the blocked command must still be writing')
        exit_status, stdout = drain_full_stdout(child, read_end)
        self.assertEqual(exit_status, status, stdout)
        reply = last_json(stdout)
        if errors is not None:
            self.assertEqual(reply.get('errors'), list(errors), stdout)
        return reply

    def test_apply_fw(self):
        self.assert_blocked_output_holds_no_lock(('apply-fw',))

    def test_remove_fw(self):
        self.assert_blocked_output_holds_no_lock(('remove-fw',), errors=None)

    def test_rpc_activity_and_inventory(self):
        for verb in ('rpc-activity', 'rpc-inventory'):
            with self.subTest(verb=verb):
                self.assert_blocked_output_holds_no_lock((verb, '--json'), errors=None)

    def test_scope_add_and_remove(self):
        reply = self.assert_blocked_output_holds_no_lock(('scope-add', NEW, '--base', self.base()), confirm=tail6(NEW))
        self.assertTrue(reply['ok'], reply)
        reply = self.assert_blocked_output_holds_no_lock(('scope-remove', NEW, '--base', self.base()), confirm=tail6(NEW))
        self.assertTrue(reply['ok'], reply)
        self.assertEqual(self.status()['scope'], [KID])

    def test_refusal_raised_under_a_lock(self):
        # A stale --base is refused under cf_lock (after the CAS read): that refusal is buffered too.
        reply = self.assert_blocked_output_holds_no_lock(('scope-add', NEW, '--base', SHA_ZERO), confirm=tail6(NEW),
                                                         errors=('scope_base_conflict',), status=1)
        self.assertFalse(reply['ok'], reply)
        self.assertEqual(self.status()['scope'], [KID])

    def parked_pause(self, first=True):
        """A `pause alice` stopped at before_write: it holds the transaction mutex and cf_lock."""
        if first:
            synced = self.f.run('sync', raw=self.document(), timeout=180)
            self.assertEqual(synced.returncode, 0, synced.stdout + synced.stderr)
        marker = self.f.root / 'rpc-stopped'
        marker.unlink(missing_ok=True)
        parked = subprocess.Popen(self.f.shell + [str(TEST_ROUTER / 'cfctl'), 'pause', 'alice'],
                                  env=dict(self.f.env, CF_TEST_RPC_STOP='before_write'), stdin=subprocess.DEVNULL,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True)
        self.addCleanup(lambda: parked.poll() is None and (os.killpg(parked.pid, signal.SIGKILL), parked.wait()))
        self.assertTrue(wait_for(lambda: marker.exists() and proc_state(parked.pid) == 'T', 90), 'checkpoint not reached')
        return parked

    def test_signal_while_buffered_under_a_lock_releases_once(self):
        # HUP/TERM delivered while the output is still buffered under the locks: the trap releases cf_lock and the
        # mutex exactly once (no lock_owner_changed/unsafe_lock), writes at most the one buffered reply, and exits
        # with the signal status; the next command is not fenced.
        for signum, code in ((signal.SIGHUP, 129), (signal.SIGTERM, 143)):
            with self.subTest(signal=signum):
                parked = self.parked_pause(first=signum == signal.SIGHUP)
                os.kill(parked.pid, signum)
                os.kill(parked.pid, signal.SIGCONT)
                stdout, stderr = parked.communicate(timeout=60)
                self.assertEqual(parked.returncode, code, stdout + stderr)
                self.assertLessEqual(len([line for line in stdout.splitlines() if line.startswith('{')]), 1, stdout)
                self.assertNotIn('lock_owner_changed', stderr)
                self.assertFalse((self.runtime / 'lock').exists(), 'cf_lock left behind')
                probe = self.f.run('expire', timeout=120)
                self.assertEqual(probe.returncode, 0, probe.stdout + probe.stderr)

    def test_signal_while_output_blocked_never_releases_a_foreign_lock(self):
        # The blocked command has already released everything; another command then takes the mutex and cf_lock.
        # HUP/TERM to the blocked one must not remove the other's cf_lock (nor close its flock).
        for signum, code in ((signal.SIGHUP, 129), (signal.SIGTERM, 143)):
            with self.subTest(signal=signum):
                child, read_end = start_with_full_stdout(self.f.shell + [str(TEST_ROUTER / 'cfctl'), 'expire'], self.f.env)
                self.addCleanup(lambda c=child: c.poll() is None and (os.killpg(c.pid, signal.SIGKILL), c.wait()))
                parked = self.parked_pause(first=signum == signal.SIGHUP)
                held = (self.runtime / 'lock/pid').read_text()
                self.assertEqual(held.strip(), str(parked.pid))
                os.kill(child.pid, signum)
                status, stdout = drain_full_stdout(child, read_end)
                self.assertIn(status, (code, 0), stdout)
                self.assertEqual((self.runtime / 'lock/pid').read_text(), held, 'a foreign cf_lock was released')
                contended = self.f.run('expire', timeout=120)
                self.assertNotEqual(contended.returncode, 0, 'the parked command must still hold the mutex/cf_lock')
                os.kill(parked.pid, signal.SIGCONT)
                stdout, stderr = parked.communicate(timeout=120)
                self.assertEqual(parked.returncode, 0, stdout + stderr)
                self.assertTrue(last_json(stdout)['ok'], stdout)
                self.assertEqual(self.f.run('resume', 'alice', timeout=120).returncode, 0)

    def test_sync(self):
        self.assert_blocked_output_holds_no_lock(('sync',), self.document())
        self.assertEqual(self.status()['acceptedPolicy']['revision'], 1)

    def test_rpc_sync(self):
        self.assert_blocked_output_holds_no_lock(('rpc-sync',), ScopeConcurrencyTests.sync_request(self))
        self.assertEqual(self.status()['acceptedPolicy']['revision'], 1)

    def test_pause_and_resume(self):
        self.assertEqual(self.f.run('sync', raw=self.document()).returncode, 0)
        self.assert_blocked_output_holds_no_lock(('pause', 'alice'))
        self.assert_blocked_output_holds_no_lock(('resume', 'alice'))

    def test_expire(self):
        self.assert_blocked_output_holds_no_lock(('expire',))

    def test_rpc_status(self):
        # rpc-status takes no transaction mutex but does take cf_lock.
        self.assert_blocked_output_holds_no_lock(('rpc-status', '--json'))

    def test_scope_preview(self):
        self.assert_blocked_output_holds_no_lock(('scope-preview', NEW))

    def test_unusable_buffer_parent_never_refuses_enforcement(self):
        # The buffer is a convenience for the client, never a new dependency of enforcement:
        # a tmp that is not sticky 1777 falls back to direct (pre-M4b) output with a warning.
        tmp = self.f.root / 'tmp'
        tmp.chmod(0o755)
        for args in (('apply-fw',), ('expire',), ('rpc-status', '--json')):
            with self.subTest(args=args):
                result = self.f.run(*args, timeout=120)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertEqual(last_json(result.stdout).get('errors'), [], result.stdout)
                self.assertIn('output buffer unavailable', result.stderr)

    def test_status_control(self):
        # Control: strict-profile status takes no lock at all, so a full pipe cannot hold one. It was RED
        # before errors=None: this fixture reports observed_set_read_failed before any apply, which tripped the
        # errors==[] assertion (not a lock). Only the complete status object matters here.
        self.assertIn('drift', self.assert_blocked_output_holds_no_lock(('status', '--json'), errors=None))


class OutputBufferFailureTests(ScopeCommon, unittest.TestCase):
    """cf_output_open must leave no descriptor (6/7/8) or buffer file behind when it fails part-way, and a
    buffer that cannot be read back must be reported on stderr (the command's own exit status is kept)."""

    LEFTOVERS = ('fds() { for n in 6 7 8; do [ ! -e /proc/$$/fd/$n ] || printf "FD%s_OPEN\\n" "$n" >&2; done; }\n'
                 'left() { set +f; for x in "$CF_BASE"/tmp/couvrefeu-output.*; do [ ! -e "$x" ] || printf "LEFT\\n" >&2; done; set -f; }\n')

    def assert_clean_fallback(self, result):
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('output buffer unavailable', result.stderr)
        self.assertNotIn('_OPEN', result.stderr)
        self.assertNotIn('LEFT', result.stderr)
        self.assertEqual(result.stdout, 'DIRECT\n')

    def test_redirection_failure_closes_the_write_descriptor(self):
        # BusyBox 1.33.1 ash (host binary): a failed `command exec 7>ok 8<bad` returns 1, the shell survives,
        # and fd 7 stays open. A write-only buffer makes the `8<` open fail (non-root fixture).
        body = self.LEFTOVERS + 'cf_safe_file() { chmod 200 "$1"; }\nCF_OUTPUT_WANTED=1;cf_output_begin\nfds;left;echo DIRECT\n'
        self.assert_clean_fallback(self.core_shell(body, tty=False))

    def test_unlink_failure_closes_descriptors_and_removes_the_file(self):
        body = self.LEFTOVERS + ('rm() { if [ ! -e "$CF_BASE/rm-failed" ]; then : > "$CF_BASE/rm-failed"; return 1; fi; command rm "$@"; }\n'
                                 'CF_OUTPUT_WANTED=1;cf_output_begin\nfds;left;echo DIRECT\n')
        self.assert_clean_fallback(self.core_shell(body, tty=False))

    def test_lost_buffer_is_reported_and_the_status_is_kept(self):
        for status in (0, 3):
            with self.subTest(status=status):
                body = ('CF_OUTPUT_WANTED=1;cf_output_begin\necho BUFFERED\ncat() { return 1; }\n'
                        '(exit %d);cf_output_release;echo "rc=$?"\n' % status)
                result = self.core_shell(body, tty=False)
                self.assertEqual(result.stdout, 'rc=%d\n' % status, result.stdout + result.stderr)
                self.assertIn('couvre-feu: warning: buffered output lost', result.stderr)
        # Control: a readable buffer is written whole and silently.
        result = self.core_shell('CF_OUTPUT_WANTED=1;cf_output_begin\necho BUFFERED\n(exit 0);cf_output_release;echo "rc=$?"\n', tty=False)
        self.assertEqual((result.stdout, result.stderr), ('BUFFERED\nrc=0\n', ''))


class StrippedScopeWrapperTests(unittest.TestCase):
    def setUp(self):
        self.f = RouterFixture()
        self.addCleanup(self.f.close)

    def test_strip_tool_emits_the_scope_wrapper_without_its_test_block(self):
        stripped = self.f.root / 'cfctl-scope-stripped'
        tool = REPO / 'tools/strip-test-mode.py'
        result = subprocess.run([sys.executable, '-I', str(tool), str(stripped), 'cfctl-scope'], capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), hashlib.sha256(stripped.read_bytes()).hexdigest())
        original = (REPO / 'router/cfctl-scope').read_text().splitlines(keepends=True)
        lines = stripped.read_text().splitlines(keepends=True)
        index = original.index('# The grammar fixture may invoke only a marked private-root executable.\n')
        removed = len(original) - len(lines)
        self.assertEqual(original[index + removed - 1], 'fi\n')
        self.assertEqual(original[:index] + original[index + removed:], lines)
        self.assertNotIn('CF_TEST_MODE', stripped.read_text())
        # In a fixture environment the stripped copy can only exec the production path, never the backend double.
        log = self.f.root / 'ran'
        fake = self.f.bin / 'cfctl'
        fake.write_text('#!/bin/sh\n: > ' + str(log) + '\n');fake.chmod(0o700)
        run = subprocess.run(self.f.shell + [str(stripped), ADMIN], env=dict(self.f.env, SSH_ORIGINAL_COMMAND='cfctl scope-preview ' + NEW),
                             capture_output=True, text=True, timeout=10)
        self.assertFalse(log.exists(), run.stdout + run.stderr)
        for argv in (['cfctl-other'], ['cfctl-scope', 'extra']):
            refused = subprocess.run([sys.executable, '-I', str(tool), str(self.f.root / 'x'), *argv], capture_output=True, text=True, timeout=10)
            self.assertNotEqual(refused.returncode, 0)


if __name__ == '__main__':
    unittest.main()
