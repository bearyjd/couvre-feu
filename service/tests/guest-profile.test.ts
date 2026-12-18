import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { actor, integrationFixture, testConfig } from './fixtures/integration.ts';
import { integrationConfig } from '../src/integration-config.ts';
import { validateManagedPolicy, withDevice, withDevices, withGuests, withoutProtectedGuests } from '../src/integration-children.ts';
import { MAX_GUESTS, normalizePolicy } from '../../shared/src/router-schema.ts';
import { canonicalPolicyRecords } from '../../shared/src/router-rpc.ts';
import type { RouterPolicy } from '../../shared/src/router-schema.ts';
import type { InventoryDevice } from '../../shared/src/router-inventory.ts';

// Placeholder, locally administered or documentation-range unicast MACs only.
const SEED = '02:10:20:30:40:50', PROTECTED = '02:10:20:30:40:51', G1 = '02:00:5e:00:00:01', G2 = '02:00:5e:00:00:02';
const many = Array.from({length: MAX_GUESTS + 2}, (_, i) => `02:00:5e:00:01:${i.toString(16).padStart(2, '0')}`);
const policy = (over: Partial<RouterPolicy> = {}): RouterPolicy => normalizePolicy({version: 1, revision: 1, people: [{id: 'pilot', macs: [SEED]}], pauses: [], schedules: [], ...over});
const dev = (mac: string): InventoryDevice => ({mac, ipv4: ['192.0.2.9'], hostname: 'host', source: 'both'});

function world(guest: {enabled: boolean} | undefined) {
    const f = integrationFixture();
    f.config.inventoryUi = {triage: true, wizard: false, installReadiness: false};
    if (guest) f.config.guest = guest;
    const inventory = f.worker.inventory;
    const see = (macs: string[]) => inventory.ingest({inventory_version: 1, generation: f.config.router.generation, routerTime: f.now(), devices: macs.map(dev), truncated: false, errors: []}, f.now());
    const id = (mac: string) => f.store.get<{id: number}>('SELECT rowid id FROM inventory_devices WHERE mac=?', mac)!.id;
    const mark = (mac: string, role = 'guest') => inventory.classify(actor, id(mac), role);
    const pausePayload = async () => {
        await f.observe();
        const out = f.pause(0);
        return JSON.parse(f.store.get<{payload_json: string}>('SELECT payload_json FROM operations WHERE id=?', out.result.operation.id)!.payload_json) as RouterPolicy;
    };
    return {f, see, mark, pausePayload};
}

for (const [name, flag] of [['absent', undefined], ['false', {enabled: false}]] as const) {
    test(`guest ${name}: nothing is sent, and a list the router holds is removed`, async () => {
        const w = world(flag);
        try {
            w.see([G1]); w.mark(G1);
            w.f.router.policy = policy();
            assert.ok(!('guests' in await w.pausePayload()));
            assert.deepEqual(withGuests(policy({guests: [{mac: G2, until: 0}]}), w.f.config, w.f.store).policy, policy());
        } finally { w.f.cleanup(); }
    });
}

test('guest.enabled: only devices a parent marked guest are sent, with no time limit; a new device is left alone', async () => {
    const w = world({enabled: true});
    try {
        w.see([G1, G2]); w.mark(G1);
        w.f.router.policy = policy();
        assert.deepEqual((await w.pausePayload()).guests, [{mac: G1, until: 0}]);
        w.mark(G1, 'home');
        assert.equal(withGuests(policy({guests: [{mac: G1, until: 0}]}), w.f.config, w.f.store).policy.guests, undefined);
    } finally { w.f.cleanup(); }
});

test('guest list: protected, assigned and enrolled MACs are never sent; the list stops at the router limit', () => {
    const w = world({enabled: true});
    try {
        w.see([G1, PROTECTED, SEED, ...many]);
        // Rows the decision routes would not create: written directly, to prove the filter does not rely on them.
        for (const mac of [PROTECTED, SEED]) w.f.store.run("INSERT OR REPLACE INTO inventory_decisions(generation,mac,role,decided_by,decided_at) VALUES(?,?,'guest',?,?)", w.f.config.router.generation, mac, actor.id, w.f.now());
        const none = withGuests(policy(), w.f.config, w.f.store);
        assert.equal(none.policy.guests, undefined);
        for (const mac of many) { w.f.advance(2); w.mark(mac); }
        const full = withGuests(policy(), w.f.config, w.f.store);
        assert.equal(full.tag, 'guest_list_truncated');
        assert.deepEqual(full.policy.guests!.map(g => g.mac), many.slice(0, MAX_GUESTS));
    } finally { w.f.cleanup(); }
});

test('giving a guest device to a child takes it off the list in the same step', () => {
    const w = world({enabled: true});
    try {
        const base = policy({guests: [{mac: G1, until: 0}, {mac: G2, until: 0}]});
        assert.deepEqual(withDevice(base, w.f.config, 'pilot', G1, w.f.store).guests, [{mac: G2, until: 0}]);
        assert.equal(withDevices(base, w.f.config, [{person: 'pilot', mac: G1}, {person: 'pilot', mac: G2}], w.f.store).guests, undefined);
    } finally { w.f.cleanup(); }
});

test('canonical records order guest rows as the router sorts them; absent and empty lists change nothing', () => {
    assert.equal(canonicalPolicyRecords(policy({guests: []})), canonicalPolicyRecords(policy()));
    assert.equal(canonicalPolicyRecords(policy({guests: [{mac: G2, until: 7}, {mac: G1, until: 0}]})),
        `V\t1\nR\t1\nGUEST\t${G1}\t0\nGUEST\t${G2}\t7\nP\tpilot\t${SEED}\n`);
    for (const guests of [[{mac: SEED, until: 0}], [{mac: G1, until: 0}, {mac: G1, until: 1}], [{mac: G1}], [{mac: G1, until: -1}], [{mac: G1, until: 0, name: 'x'}], many.map(mac => ({mac, until: 0}))])
        assert.throws(() => policy({guests: guests as RouterPolicy['guests']}), JSON.stringify(guests));
    assert.throws(() => normalizePolicy(policy({guests: [{mac: PROTECTED, until: 0}]}), [PROTECTED]), {message: 'protected_mac_overlap'});
});

test('manifest guest: absent is off; strict {enabled: boolean}; on needs inventory triage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cf-guest-config-test-')), sample = testConfig(dir), socket = createServer();
    socket.listen(sample.router.agentSocket); await once(socket, 'listening'); chmodSync(sample.router.agentSocket, 0o600);
    const data = Buffer.concat([Buffer.from([0,0,0,11]), Buffer.from('ssh-ed25519'), Buffer.from([0,0,0,32]), Buffer.alloc(32, 1)]), blob = data.toString('base64'), fp = 'SHA256:' + createHash('sha256').update(data).digest('base64').replace(/=+$/, '');
    writeFileSync(sample.router.knownHosts, `192.168.1.1 ssh-ed25519 ${blob}\n`, {mode: 0o600});
    writeFileSync(sample.router.publicIdentity, `ssh-ed25519 ${blob} test-public-key\n`, {mode: 0o600});
    const {origin: _o, host: _h, manifestDigest: _m, targetDigest: _t, provenance: _p, ...manifest} = sample;
    manifest.router.hostFingerprint = fp; manifest.router.publicKeyFingerprint = fp;
    const path = join(dir, 'manifest.json');
    const save = (value: unknown) => writeFileSync(path, JSON.stringify(value), {mode: 0o600});
    const triage = {inventoryUi: {triage: true}};
    try {
        save(manifest);
        const base = integrationConfig(path);
        assert.equal(base.guest, undefined, 'the guest profile is off unless explicitly enabled');
        save({...manifest, guest: {enabled: false}});
        assert.deepEqual(integrationConfig(path).guest, {enabled: false});
        save({...manifest, ...triage, guest: {enabled: true}});
        const on = integrationConfig(path);
        assert.deepEqual(on.guest, {enabled: true});
        assert.equal(on.targetDigest, base.targetDigest, 'the flag does not change the router target digest');
        save({...manifest, guest: {enabled: true}});
        assert.throws(() => integrationConfig(path), {message: 'guest_requires_inventory_triage'});
        // The "Keep as guest" chip says it does not limit the device (inventoryUi.guest), which is false once the router restricts guests.
        save({...manifest, inventoryUi: {triage: true, guest: true}, guest: {enabled: true}});
        assert.throws(() => integrationConfig(path), {message: 'guest_enabled_conflicts_with_label_only_guest'});
        save({...manifest, inventoryUi: {triage: true, guest: true}, guest: {enabled: false}});
        assert.equal(integrationConfig(path).inventoryUi?.guest, true, 'the label-only chip stays valid while the profile is off');
        for (const guest of [{enabled: 'true'}, {},{enabled: true, extra: 1}, true, null, []]) { save({...manifest, ...triage, guest}); assert.throws(() => integrationConfig(path)); }
    } finally { socket.close(); rmSync(dir, {recursive: true, force: true}); }
});

test('a guest MAC added to protectedMacs while the router holds it: observations stay valid, pause and resume work, and the guest is dropped', async () => {
    const w = world({enabled: true});
    try {
        w.f.router.policy = policy({guests: [{mac: G1, until: 0}]});
        w.f.config.protectedMacs = [...w.f.config.protectedMacs, G1];
        assert.ok(!('guests' in await w.pausePayload()), 'protection wins: the next policy no longer lists the protected guest');
        assert.equal(validateManagedPolicyOf(w.f), undefined, 'the held guest does not invalidate the observation');
        assert.equal(withoutProtectedGuests(policy({guests: [{mac: G1, until: 0}, {mac: G2, until: 0}]}), [G1]).guests?.map(g => g.mac).join(), G2);
        assert.equal(withoutProtectedGuests(policy({guests: [{mac: G1, until: 0}]}), [G1]).guests, undefined);
        // The accepted policy is not rewritten when nothing is protected: same object, so digests are untouched.
        const same = policy({guests: [{mac: G2, until: 0}]});
        assert.equal(withoutProtectedGuests(same, [G1]), same);
    } finally { w.f.cleanup(); }
});
function validateManagedPolicyOf(f: ReturnType<typeof world>['f']): void {
    validateManagedPolicy(f.store.observation().value!.acceptedPolicy, f.config, f.store);
}

test('inventory reports a count of guests past the router limit: 16 none, 17 one, names never', () => {
    const w = world({enabled: true});
    try {
        w.see(many);
        for (const mac of many.slice(0, MAX_GUESTS)) { w.f.advance(2); w.mark(mac); }
        const at16 = w.f.worker.inventory.list(actor);
        assert.ok(!('guestsOverLimit' in at16));
        w.f.advance(2); w.mark(many[MAX_GUESTS]);
        const at17 = w.f.worker.inventory.list(actor);
        assert.equal(at17.guestsOverLimit, 1);
        w.f.advance(2); w.mark(many[MAX_GUESTS + 1]);
        assert.equal(w.f.worker.inventory.list(actor).guestsOverLimit, 2);
        assert.ok(!JSON.stringify({guestsOverLimit: at17.guestsOverLimit}).includes(many[0]));
    } finally { w.f.cleanup(); }
});

for (const [name, flag] of [['absent', undefined], ['false', {enabled: false}]] as const) {
    test(`guest ${name}: the inventory never carries guestsOverLimit`, () => {
        const w = world(flag);
        try {
            w.see(many);
            for (const mac of many) { w.f.advance(2); w.mark(mac); }
            assert.ok(!('guestsOverLimit' in w.f.worker.inventory.list(actor)));
        } finally { w.f.cleanup(); }
    });
}
