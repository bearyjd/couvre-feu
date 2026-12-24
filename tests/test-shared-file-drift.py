#!/usr/bin/env python3
"""Shared-file drift during cfctl changes: real installer and router scripts, modelled kernel. No packet proof.

A change that must rewrite the cf_sched_* sections is refused before anything is saved when /etc/config/firewall,
/etc/crontabs/root or /etc/sysupgrade.conf no longer matches the install journal; the installed rules stay in force.
"""
import datetime
import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time
import unittest

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent / 'fixtures'))
from harness import KID, OTHER_KID, PROTECTED, REPO, RouterFixture, policy
from pinned_helper import fixture_source

TEST_ROUTER = fixture_source(REPO) / 'router'
spec = importlib.util.spec_from_file_location('core_model', Path(__file__).with_name('test-core.py'))
model = importlib.util.module_from_spec(spec)
spec.loader.exec_module(model)

COMMAND_SECONDS = 240  # one router command under shared CI load
THIRD = '02:00:00:00:00:03'
NEW = '02:00:00:00:00:04'
FIREWALL, CRONTAB, SYSUPGRADE = 'etc/config/firewall', 'etc/crontabs/root', 'etc/sysupgrade.conf'
FOREIGN = {FIREWALL: b"\nconfig rule 'vendor_rule'\n\toption name 'Vendor'\n\toption src 'wan'\n",
           CRONTAB: b'0 4 * * * /usr/bin/vendor-job\n', SYSUPGRADE: b'/etc/vendor.conf\n'}
NIGHT = {'person': 'alice', 'id': 'night', 'weekdays': ['Mon'], 'start': '22:00', 'stop': '06:30'}  # CF_NOW is Monday 23:00
ADDRESSES = {KID: ('192.168.1.20', '2001:db8::20'), OTHER_KID: ('192.168.1.22', '2001:db8::22'), THIRD: ('192.168.1.23', '2001:db8::23')}


class DriftCommon:
    def setUp(self):
        self.f = RouterFixture()
        self.addCleanup(self.f.close)
        self.now = int(self.f.env['CF_NOW'])
        backend = self.f.backend()
        self.f.update_backend(neighbors=backend['neighbors'] + [{'ip': '2001:db8::22', 'mac': OTHER_KID}, {'ip': '192.168.1.23', 'mac': THIRD}])
        leases = self.f.root / 'tmp/dhcp.leases'
        leases.write_text(leases.read_text() + f'0 {THIRD} 192.168.1.23 fixture3 *\n')
        args = ['--activate', '--protect', PROTECTED]
        for mac in (KID, OTHER_KID, THIRD):
            args += ['--rpc-allow', mac]
        result = subprocess.run(self.f.shell + [str(TEST_ROUTER / 'install.sh'), *args], env=self.f.env,
                                capture_output=True, text=True, timeout=COMMAND_SECONDS)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.ids = 0
        self.saved = {}

    # --- documents and commands
    def document(self, alice=(KID,), bob=(OTHER_KID,), schedules=(NIGHT,), **extra):
        result = policy()
        result['people'] = [{'id': 'alice', 'macs': list(alice)}, {'id': 'bob', 'macs': list(bob)}]
        result['schedules'] = [dict(row) for row in schedules]
        result.update(extra)
        return result

    def run_cf(self, *args, **kwargs):
        return self.f.run(*args, timeout=COMMAND_SECONDS, **kwargs)

    def envelope(self, document):
        base = json.loads(self.run_cf('rpc-status', '--json').stdout)
        self.ids += 1
        revision = base['acceptedPolicy']['revision']
        return dict(rpc_version=1, generation=base['generation'], operation_id=f'op_{self.ids}', expected_revision=revision,
                    expected_digest=base['policyDigest'], policy=dict(document, revision=revision + 1))

    def accept(self, document):
        result = self.run_cf('rpc-sync', document=self.envelope(document))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        reply = json.loads(result.stdout)
        self.assertTrue(reply['status']['ok'], reply)
        return reply

    def local(self, *args):
        result = self.run_cf(*args)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return json.loads(result.stdout)

    def status(self):
        return json.loads(self.run_cf('status', '--json').stdout)

    # --- drift
    def drift(self, rel, content=None):
        path = self.f.root / rel
        self.saved[rel] = path.read_bytes()
        path.write_bytes(self.saved[rel] + FOREIGN[rel] if content is None else content)

    def restore(self):
        for rel, content in self.saved.items():
            (self.f.root / rel).write_bytes(content)
        self.saved = {}

    # --- enforcement
    def in_force(self):
        state = self.f.backend()
        return state['tables'], state['sets'], (self.f.root / 'etc/config/firewall').read_bytes()

    def blocked(self, mac, at=None, state=None):
        """The verdicts of both families and directions for one child device; refuses a mixed answer."""
        state = state or self.f.backend()
        moment = datetime.datetime.fromtimestamp(self.now if at is None else at, datetime.timezone.utc)
        verdicts = set()
        for family, address, remote in (('iptables', ADDRESSES[mac][0], '198.51.100.1'), ('ip6tables', ADDRESSES[mac][1], '2001:db8:ffff::1')):
            for reverse in (False, True):
                packet = {'in': 'eth0' if reverse else 'br-lan', 'out': 'br-lan' if reverse else 'eth0', 'src': remote if reverse else address,
                          'dst': address if reverse else remote, 'mac': '02:ff:ff:ff:ff:01' if reverse else mac, 'protocol': 'udp', 'dport': '5000',
                          'weekday': moment.strftime('%a'), 'time': moment.strftime('%H:%M:%S'), 'datetime': moment.strftime('%Y-%m-%dT%H:%M:%S'), 'ctstate': 'ESTABLISHED'}
                verdicts.add(model.evaluate_fixture_chain(state['tables'][family]['filter'], 'FORWARD', packet, state['sets']) in ('DROP', 'REJECT'))
        self.assertEqual(len(verdicts), 1, f'{mac}: the families or directions disagree')
        return verdicts.pop()

    def guarded(self):
        tables = self.f.backend()['tables']
        return any(target.endswith('_g') for family in ('iptables', 'ip6tables')
                   for row in tables[family]['filter'].get('cf_fwd', []) for target in row[-1:])

    def assert_refused_untouched(self, act):
        """act() is refused as shared_file_drift; no file, rule, set, receipt or connection changed."""
        before, durable, mutations = self.in_force(), self.f.durable_snapshot(), len(self.f.mutation_calls())
        result = act()
        self.assertNotEqual(result.returncode, 0, result.stdout)
        reply = json.loads(result.stdout)
        self.assertEqual(reply['errors'], ['shared_file_drift'], result.stdout + result.stderr)
        self.assertEqual(self.in_force(), before)
        self.assertEqual(self.f.durable_snapshot(), durable)
        self.assertEqual(len(self.f.mutation_calls()), mutations)
        self.assertFalse(self.guarded())
        return reply

    def refuse(self, document):
        request = self.envelope(document)
        reply = self.assert_refused_untouched(lambda: self.run_cf('rpc-sync', document=request))
        self.assertIsNone(reply['receipt'])
        self.assertEqual(reply['policyDigest'], request['expected_digest'])
        self.assertEqual(reply['acceptedPolicy']['revision'], request['expected_revision'])


class RefusalTests(DriftCommon, unittest.TestCase):
    def each_file(self, documents):
        """Every change is refused for every drifted file, and the first one passes once the file is back."""
        for rel in FOREIGN:
            self.drift(rel)
            for name, document in documents.items():
                with self.subTest(file=rel, change=name):
                    self.refuse(document)
            self.restore()
        self.accept(next(iter(documents.values())))

    def test_schedule_and_allowance_changes(self):
        self.accept(self.document())
        self.assertTrue(self.blocked(KID))
        soon = [{'person': 'alice', 'until': self.now + 1800}]
        self.each_file({'window edited (schedule, focus)': self.document(schedules=[dict(NIGHT, stop='07:00')]),
                        'window added': self.document(schedules=[NIGHT, dict(NIGHT, person='bob')]),
                        'window removed': self.document(schedules=[]),
                        'extra time started (request, grant, reward)': self.document(allowances=soon)})

    def test_device_and_child_changes(self):
        self.accept(self.document())
        one = self.document()
        one['people'] = one['people'][:1]
        self.each_file({'device added': self.document(alice=(KID, THIRD)), 'device replaced': self.document(alice=(THIRD,)),
                        'device moved in': self.document(alice=(KID, OTHER_KID), bob=()),
                        'device moved out': self.document(alice=(), bob=(KID, OTHER_KID)),
                        'child removed': dict(one, people=[{'id': 'bob', 'macs': [OTHER_KID]}], schedules=[])})

    def test_plain_pause_and_resume_keep_working(self):
        self.accept(self.document(schedules=[dict(NIGHT, start='01:00', stop='02:00')]))
        for rel in FOREIGN:
            with self.subTest(file=rel):
                self.drift(rel)
                self.assertTrue(self.local('pause', 'alice')['ok'])
                self.assertTrue(self.blocked(KID))
                self.assertFalse(self.blocked(OTHER_KID))
                self.assertTrue(self.local('expire')['ok'])
                self.assertTrue(self.blocked(KID), 'a paused child stays paused')
                self.assertTrue(self.local('resume', 'alice')['ok'])
                self.assertFalse(self.blocked(KID))
                self.assertFalse(self.guarded())
                self.restore()

    def test_scope_change_keeps_working_and_touches_no_rule(self):
        self.accept(self.document())
        self.f.update_backend(neighbors=self.f.backend()['neighbors'] + [{'ip': '192.168.1.40', 'mac': NEW}])
        leases = self.f.root / 'tmp/dhcp.leases'
        leases.write_text(leases.read_text() + f'0 {NEW} 192.168.1.40 fixture4 *\n')
        interface = self.f.root / 'sys/class/net/br-lan'
        interface.mkdir(parents=True)
        (interface / 'address').write_text('02:00:00:00:00:f1\n')
        service = dict(self.f.env, CF_SERVICE_FORCED_COMMAND='1', SSH_CLIENT='192.168.1.10 40000 22',
                       SSH_CONNECTION='192.168.1.10 40000 192.168.1.1 22')
        for rel in FOREIGN:
            self.drift(rel)
        before = self.in_force()
        for verb in ('rpc-scope-add', 'rpc-scope-remove'):
            scope = json.loads(self.run_cf('rpc-status', '--json').stdout)['scopeSha']
            result = self.run_cf(verb, NEW, '--base', scope, env=service)
            self.assertEqual(json.loads(result.stdout)['errors'], [], result.stdout + result.stderr)
        self.assertEqual(self.in_force(), before)
        self.refuse(self.document(alice=(KID, THIRD)))

    def test_local_pause_that_ends_extra_time_and_local_sync(self):
        self.accept(self.document(allowances=[{'person': 'alice', 'until': self.now + 1800}]))
        self.assertFalse(self.blocked(KID))
        self.drift(CRONTAB)
        self.assert_refused_untouched(lambda: self.run_cf('pause', 'alice'))
        self.assert_refused_untouched(lambda: self.run_cf('sync', document=dict(self.document(), revision=9)))
        # Another child has no section to rewrite.
        self.assertTrue(self.local('pause', 'bob')['ok'])
        self.assertTrue(self.blocked(OTHER_KID))
        self.restore()
        self.assertTrue(self.local('pause', 'alice')['ok'])
        self.assertTrue(self.blocked(KID))

    def test_only_metadata_differs_or_file_is_missing(self):
        self.accept(self.document())
        changed = self.document(schedules=[])
        path = self.f.root / FIREWALL
        mode = path.stat().st_mode & 0o777
        path.chmod(0o640 if mode != 0o640 else 0o600)
        self.refuse(changed)
        path.chmod(mode)
        crontab = self.f.root / CRONTAB
        content, mode = crontab.read_bytes(), crontab.stat().st_mode & 0o777
        crontab.unlink()  # absent is the recorded pre-install state of this file, which the strict check accepts too
        self.accept(changed)
        crontab.write_bytes(content)
        crontab.chmod(mode)


class ExpiryTests(DriftCommon, unittest.TestCase):
    def extra_time(self, **extra):
        self.until = self.now + 600
        self.accept(self.document(allowances=[{'person': 'alice', 'until': self.until}], **extra))
        self.assertFalse(self.blocked(KID))

    def tick(self, action='expire', at=None):
        self.f.env['CF_NOW'] = str(self.until + 30 if at is None else at)
        return self.run_cf(action)

    def restart(self):
        """Every owned chain, set and hook is gone, as after a reboot; the include runs separately, as the caller's own apply-fw."""
        self.f.update_backend(full_restart=True, reload_include=False)
        subprocess.run([str(self.f.bin / 'fw3'), '-q', 'reload'], env=self.f.env, check=True, timeout=COMMAND_SECONDS)
        self.f.update_backend(full_restart=False, reload_include=True, sets={})
        self.assertNotIn('cf_fwd', self.f.backend()['tables']['iptables']['filter'])

    def assert_held(self, result):
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout)['errors'], ['shared_file_drift'], result.stdout + result.stderr)
        self.assertFalse(self.guarded())
        self.assertFalse((self.f.root / 'etc/couvrefeu/runtime/firewall.intent').exists())
        self.assertTrue(self.blocked(KID, self.until + 30), 'extra time ended: blocked again')
        self.assertFalse(self.blocked(OTHER_KID, self.until + 30), 'another child stays online')

    def test_end_of_extra_time_reblocks_without_cutting_anyone_else_off(self):
        # A pause under the extra time as well as a schedule: both must be back.
        self.extra_time(pauses=[{'person': 'alice', 'until': 0}])
        for rel in FOREIGN:
            with self.subTest(file=rel):
                self.drift(rel)
                flows = [{'src': ADDRESSES[KID][0], 'dst': '198.51.100.1'}, {'src': ADDRESSES[OTHER_KID][0], 'dst': '198.51.100.1'}]
                self.f.update_backend(flows=flows)
                before = self.in_force()
                self.assert_held(self.tick())
                self.assertEqual(self.in_force(), before)
                self.assertEqual(self.f.backend()['flows'], flows[1:], 'accelerated flows of the blocked child are evicted')
                self.assertTrue(self.blocked(KID, self.until + 7200 * 6), 'the pause holds outside the window')
                self.assertEqual(self.status()['errors'], ['shared_file_drift'])
                self.restore()
        self.drift(FIREWALL)
        # A firewall reload while held: the include runs apply-fw, and hooks it lost come back without a guard.
        tables = self.f.backend()['tables']
        for family in tables.values():
            for chain in ('forwarding_rule', 'input_rule', 'prerouting_rule'):
                for table in family.values():
                    if chain in table:
                        table[chain] = []
        self.f.update_backend(tables=tables)
        self.assertFalse(self.blocked(KID, self.until + 30))
        self.assert_held(self.tick('apply-fw'))
        # Nobody can be paused now without a rewrite; the refusal still changes nothing.
        self.assert_refused_untouched(lambda: self.run_cf('pause', 'bob'))
        self.restore()
        result = json.loads(self.tick().stdout)
        self.assertTrue(result['ok'], result)
        self.assertEqual(self.status()['errors'], [])
        self.assertIn(b'cf_sched_alice', (self.f.root / FIREWALL).read_bytes())
        self.assertTrue(self.blocked(KID, self.until + 30))
        self.assertFalse(self.blocked(OTHER_KID, self.until + 30))

    def test_change_matching_the_installed_sections_passes_while_expiry_is_held(self):
        self.until = self.now + 600
        windows = [NIGHT, dict(NIGHT, person='bob')]
        both = [{'person': name, 'until': self.until} for name in ('alice', 'bob')]
        again = [{'person': 'alice', 'until': self.until + 3600}]
        self.accept(self.document(schedules=windows, allowances=both))
        self.drift(FIREWALL)
        self.assertEqual(json.loads(self.tick().stdout)['errors'], ['shared_file_drift'])
        held = self.until + 30
        self.assertTrue(self.blocked(KID, held) and self.blocked(OTHER_KID, held))
        # bob's sections are still missing, so extra time for alice alone needs a rewrite.
        self.refuse(self.document(schedules=windows, allowances=again))
        # No windows want no sections, which is what the file holds: accepted, and it unblocks.
        self.accept(self.document(schedules=[]))
        self.assertFalse(self.blocked(KID, held) or self.blocked(OTHER_KID, held))
        # The same for new extra time of the only child with a window; its end is held again.
        self.accept(self.document(allowances=again))
        self.assertFalse(self.blocked(KID, held))
        self.until = again[0]['until']
        self.assert_held(self.tick())
        self.restore()
        self.assertTrue(json.loads(self.tick().stdout)['ok'])
        self.assertTrue(self.blocked(KID, self.until + 30))

    def test_backward_clock_jump_after_a_held_expiry_fails_closed(self):
        self.extra_time()
        self.drift(SYSUPGRADE)
        self.assert_held(self.tick())
        # The kernel gate reads the wall clock and would open again; the latched expiry must not.
        early = self.until - 300
        self.assertFalse(self.blocked(KID, early))
        self.assertNotEqual(self.tick(at=early).returncode, 0)
        self.assertTrue(self.guarded())
        self.assertTrue(self.blocked(KID, early))
        self.restore()
        self.assertTrue(json.loads(self.tick(at=early).stdout)['ok'])
        self.assertTrue(self.blocked(KID, early))
        self.assertFalse(self.guarded())

    def test_restart_without_a_kernel_keeps_the_fail_closed_repair(self):
        self.extra_time()
        self.drift(FIREWALL)
        self.assert_held(self.tick())
        self.restart()
        self.assertNotEqual(self.tick('apply-fw').returncode, 0)
        self.assertTrue(self.guarded())
        self.assertTrue(self.blocked(KID, self.until + 30))
        self.restore()
        self.assertTrue(json.loads(self.tick().stdout)['ok'])
        self.assertTrue(self.blocked(KID, self.until + 30))
        self.assertFalse(self.blocked(OTHER_KID, self.until + 30))

    def test_restart_with_nothing_to_rewrite_rebuilds_during_drift(self):
        self.until = self.now
        self.accept(self.document())
        self.drift(FIREWALL)
        self.restart()
        self.assertTrue(json.loads(self.tick('apply-fw').stdout)['ok'])
        self.assertTrue(self.blocked(KID))
        self.assertFalse(self.guarded())

    def test_own_section_change_keeps_todays_guard_from_the_minute_job(self):
        self.until = self.now
        self.accept(self.document())
        content = (self.f.root / FIREWALL).read_bytes()
        self.drift(FIREWALL, content.replace(b'22:00:00', b'23:30:00'))
        self.assertNotEqual(content, (self.f.root / FIREWALL).read_bytes())
        # A parent change is refused before it is saved, even a plain pause: the sections must be written.
        self.assert_refused_untouched(lambda: self.run_cf('pause', 'bob'))
        result = self.tick(at=self.now)
        self.assertEqual(json.loads(result.stdout)['errors'], ['native_journal_failed'])
        self.assertTrue(self.guarded())
        self.assertTrue(self.blocked(KID))
        self.assertIn('firewall_transition_incomplete', self.run_cf('pause', 'bob').stdout)
        self.restore()
        self.assertTrue(json.loads(self.tick(at=self.now).stdout)['ok'])
        self.assertFalse(self.guarded())


class BlockAllTests(DriftCommon, unittest.TestCase):
    """The parent app sends "Block all" as ONE rpc-sync that pauses every child and ends their extra time (bulkPolicy).

    alice: a window in force and running extra time; bob: a window that is closed now; carol: no window.
    """
    KIDS = {'alice': KID, 'bob': OTHER_KID, 'carol': THIRD}
    CLOSED = dict(NIGHT, person='bob', id='morning', start='08:00', stop='09:00')

    def setUp(self):
        super().setUp()
        self.f.update_backend(neighbors=self.f.backend()['neighbors'] + [{'ip': '2001:db8::23', 'mac': THIRD}])
        self.until = self.now + 600
        self.accept(self.family())
        self.assertEqual(self.offline(), [])

    def family(self, paused=(), until=None):
        """until: the end of alice's extra time (default: as accepted in setUp); 0: she has none."""
        until = self.until if until is None else until
        document = self.document(schedules=[NIGHT, self.CLOSED], pauses=[{'person': name, 'until': 0} for name in paused],
                                 allowances=[{'person': 'alice', 'until': until}] if until else [])
        document['people'].append({'id': 'carol', 'macs': [THIRD]})
        return document

    def offline(self, at=None):
        return [name for name, mac in self.KIDS.items() if self.blocked(mac, at)]

    def test_block_all_without_drift(self):
        self.accept(self.family(self.KIDS, until=0))
        self.assertEqual(self.offline(), list(self.KIDS))

    def test_block_all_is_refused_as_a_whole_but_the_others_can_be_paused_one_by_one(self):
        for rel in FOREIGN:
            with self.subTest(file=rel):
                self.drift(rel)
                self.refuse(self.family(self.KIDS, until=0))
                self.assertEqual(self.offline(), [], 'nobody was paused')
                self.refuse(self.family(['alice'], until=0))
                self.accept(self.family(['bob']))
                self.assertEqual(self.offline(), ['bob'])
                self.accept(self.family(['bob', 'carol']))
                self.assertEqual(self.offline(), ['bob', 'carol'])
                self.assertEqual(self.status()['errors'], [])
                self.accept(self.family())
                self.restore()

    def test_after_the_extra_time_ended_nobody_can_be_paused(self):
        self.drift(CRONTAB)
        self.assertEqual(self.offline(self.until + 1), ['alice'], 'the kernel gate opens without any command')
        self.f.env['CF_NOW'] = str(self.until + 30)
        result = self.run_cf('expire')
        self.assertEqual(json.loads(result.stdout)['errors'], ['shared_file_drift'], result.stdout + result.stderr)
        self.assertFalse(self.guarded())
        self.assertEqual(self.offline(self.until + 30), ['alice'])
        for paused in (['bob'], ['carol'], self.KIDS):
            before = self.in_force()
            reply = json.loads(self.run_cf('rpc-sync', document=self.envelope(self.family(paused, until=0 if 'alice' in paused else None))).stdout)
            self.assertEqual(reply['errors'], ['shared_file_drift'])
            self.assertIsNone(reply['receipt'])
            self.assertEqual(self.in_force(), before)
        self.restore()
        self.accept(self.family(self.KIDS, until=0))
        self.assertEqual(self.offline(self.until + 30), list(self.KIDS))

    def test_one_change_that_keeps_or_shortens_the_extra_time_passes(self):
        """No section is rewritten while alice's extra time runs, so her own pause can wait behind its end."""
        self.drift(FIREWALL)
        self.accept(self.family(self.KIDS))
        self.assertEqual(self.offline(), ['bob', 'carol'])
        self.assertEqual(self.offline(self.until + 1), list(self.KIDS))
        soon = self.now + 60
        self.accept(self.family(self.KIDS, until=soon))
        self.assertEqual(self.offline(), ['bob', 'carol'])
        self.assertEqual(self.offline(soon + 1), list(self.KIDS), 'the kernel gate opens without any command')
        self.f.env['CF_NOW'] = str(soon + 30)
        result = self.run_cf('expire')
        self.assertEqual(json.loads(result.stdout)['errors'], ['shared_file_drift'], result.stdout + result.stderr)
        self.assertFalse(self.guarded())
        self.assertEqual(self.offline(soon + 7200 * 6), list(self.KIDS), 'outside the window too')
        # The price: with alice's sections missing nothing can be lifted until the file is back.
        reply = json.loads(self.run_cf('rpc-sync', document=self.envelope(self.family(until=soon))).stdout)
        self.assertEqual(reply['errors'], ['shared_file_drift'])
        self.restore()
        self.accept(self.family(until=0))
        self.assertEqual(self.offline(soon + 30), ['alice'], 'only her window is left')


class RaceTests(DriftCommon, unittest.TestCase):
    def stopped(self, checkpoint, document):
        payload = json.dumps(self.envelope(document))  # runs rpc-status: before Popen, because rpc-sync reads stdin for only 10 s
        (self.f.root / 'rpc-stopped').unlink(missing_ok=True)
        child = subprocess.Popen(self.f.shell + [str(TEST_ROUTER / 'cfctl'), 'rpc-sync'], env=dict(self.f.env, CF_TEST_RPC_STOP=checkpoint),
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True)
        self.addCleanup(lambda: child.poll() is None and (os.killpg(child.pid, signal.SIGKILL), child.communicate()))
        child.stdin.write(payload)
        child.stdin.close()
        child.stdin = None
        marker, deadline = self.f.root / 'rpc-stopped', time.monotonic() + COMMAND_SECONDS
        while not marker.exists() and child.poll() is None and time.monotonic() < deadline:
            time.sleep(.05)
        self.assertTrue(marker.exists(), f'{checkpoint} not reached')
        return child

    def test_file_changed_after_the_early_check_still_fails_closed(self):
        self.accept(self.document())
        child = self.stopped('transition_staged', self.document(schedules=[dict(NIGHT, stop='07:00')]))
        self.drift(CRONTAB)
        os.killpg(child.pid, signal.SIGCONT)
        reply = json.loads(child.communicate(timeout=COMMAND_SECONDS)[0])
        self.assertEqual(reply['errors'], ['native_journal_failed'])
        self.assertEqual(reply['acceptedPolicy']['revision'], 2)
        self.assertTrue(self.guarded())
        self.assertTrue(self.blocked(KID))
        self.restore()
        self.assertTrue(self.local('expire')['ok'])
        self.assertFalse(self.guarded())
        self.assertTrue(self.blocked(KID))
        self.assertFalse(self.blocked(OTHER_KID))

    def crash(self, checkpoint):
        self.accept(self.document())
        child = self.stopped(checkpoint, self.document(schedules=[dict(NIGHT, stop='07:00')]))
        os.killpg(child.pid, signal.SIGKILL)
        child.communicate()
        self.drift(SYSUPGRADE)
        self.assertTrue(self.blocked(KID))
        self.assertFalse(self.guarded())

    def test_crash_before_the_save_then_drift_keeps_the_old_rules(self):
        self.crash('transition_staged')
        self.assertTrue(self.local('expire')['ok'], 'the unsaved change is dropped; nothing needs a rewrite')
        self.assertEqual(self.status()['desiredRevision'], 1)
        self.assertTrue(self.blocked(KID))
        self.assertFalse(self.guarded())
        self.refuse(self.document(schedules=[dict(NIGHT, stop='07:00')]))
        self.restore()
        self.accept(self.document(schedules=[dict(NIGHT, stop='07:00')]))

    def test_crash_after_the_save_then_drift_fails_closed_and_recovers(self):
        self.crash('after_rename')
        self.assertEqual(json.loads(self.run_cf('expire').stdout)['errors'], ['native_journal_failed'])
        self.assertTrue(self.guarded())
        self.assertTrue(self.blocked(KID))
        self.restore()
        status = self.local('expire')
        self.assertTrue(status['ok'])
        self.assertEqual((status['desiredRevision'], status['confirmedRevision']), (2, 2))
        self.assertTrue(self.blocked(KID))
        self.assertFalse(self.guarded())


if __name__ == '__main__':
    unittest.main()
