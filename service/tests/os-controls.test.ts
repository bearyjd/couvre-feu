// OS-control coverage matrix (ROADMAP item 13, PRP-006 5.5), behind the manifest key osControls (absent = off). Hand records, counts only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { Auth, issueOperatorBootstrap } from '../src/auth.ts';
import { appServer } from '../src/http.ts';
import { OS_CONTROL_STALE_SECONDS, parseOsControl, readOsControls, writeOsControl } from '../src/os-controls.ts';
import type { OsControlRecord } from '../src/os-controls.ts';
import { auditFor } from '../src/parent-audit.ts';
import { freePort } from './free-port.ts';
import { TestAuthenticator } from './authenticator.ts';
import { actor, integrationFixture } from './fixtures/integration.ts';

const MAC_PATTERN = /[0-9a-f]{2}([:-][0-9a-f]{2}){5}/i;
type Fixture = ReturnType<typeof integrationFixture>;
const admin = {...actor, personIds: ['pilot', 'kid2']};
const full: OsControlRecord = {platform: 'android', osControl: 'family_link', installApproval: true, dnsLocked: true};

function child(f: Fixture, id: string): void { f.store.run("INSERT INTO people(id,name,kind,active,created_at) VALUES(?,?,'child',1,?)", id, `Kid ${id}`, f.now()); }
function device(f: Fixture, person: string, id: string, mac: string, state = 'active'): void {
    f.store.run("INSERT INTO devices(id,person_id,label,identifier_kind,identifier,state,created_at) VALUES(?,?,?,'mac',?,?,?)", id, person, `Label ${id}`, mac, state, f.now());
}
function household(f: Fixture): void {
    child(f, 'kid2');
    device(f, 'kid2', 'd1', '02:10:20:30:40:61'); device(f, 'kid2', 'd2', '02:10:20:30:40:62'); device(f, 'kid2', 'd3', '02:10:20:30:40:63', 'enrolling');
}
const tables = (f: Fixture) => f.store.all<{name: string}>("SELECT name FROM sqlite_master WHERE type='table' AND name='device_os_controls'").length;

test('flag-off state creates no table; a never-recorded child is all gaps, with no guesses', () => {
    const f = integrationFixture();
    try {
        household(f);
        const out = readOsControls(f.policy, admin);
        assert.equal(tables(f), 0, 'a read never creates the table');
        const kid2 = out.children.find(c => c.personId === 'kid2')!;
        assert.deepEqual({devices: kid2.devices, recorded: kid2.recorded, notRecorded: kid2.notRecorded, gaps: kid2.gaps}, {devices: 3, recorded: 0, notRecorded: 3, gaps: 3});
    } finally { f.cleanup(); }
});

test('records are counted per child; none, stale and approval-off are gaps; a device is a gap at most once', () => {
    const f = integrationFixture();
    try {
        household(f);
        writeOsControl(f.policy, admin, 'd1', full);
        writeOsControl(f.policy, admin, 'd2', {platform: 'ios', osControl: 'none', installApproval: false, dnsLocked: false});
        assert.equal(tables(f), 1);
        let kid2 = readOsControls(f.policy, admin).children.find(c => c.personId === 'kid2')!;
        assert.deepEqual(kid2, {personId: 'kid2', devices: 3, recorded: 2, notRecorded: 1, stale: 0, noOsControl: 1, installApprovalOn: 1, dnsLocked: 1,
            byControl: {family_link: 1, screen_time: 0, family_safety: 0, console: 0, none: 1}, gaps: 2});
        f.advance(OS_CONTROL_STALE_SECONDS + 5);
        kid2 = readOsControls(f.policy, admin).children.find(c => c.personId === 'kid2')!;
        assert.equal(kid2.stale, 2);
        assert.equal(kid2.gaps, 3, 'd1 stale, d2 none and stale, d3 unrecorded: one gap each');
    } finally { f.cleanup(); }
});

test('rewriting replaces the record (one row, last write wins); a removed or removing device drops out of the counts', () => {
    const f = integrationFixture();
    try {
        household(f);
        writeOsControl(f.policy, admin, 'd1', full);
        writeOsControl(f.policy, admin, 'd1', {...full, osControl: 'screen_time', platform: 'ios', dnsLocked: false});
        assert.equal(f.store.all('SELECT 1 FROM device_os_controls').length, 1);
        const c = () => readOsControls(f.policy, admin).children.find(x => x.personId === 'kid2')!;
        assert.equal(c().byControl.screen_time, 1);
        assert.equal(c().byControl.family_link, 0);
        f.store.run("UPDATE devices SET state='removing' WHERE id='d1'");
        assert.equal(c().devices, 2);
        assert.equal(c().recorded, 0, 'a record of a removing device is not counted');
        assert.throws(() => writeOsControl(f.policy, admin, 'd1', full), /device_not_found/);
        f.store.run("DELETE FROM devices WHERE id='d1'");
        assert.equal(c().recorded, 0);
    } finally { f.cleanup(); }
});

test('scope: another child, an unknown device and an inactive child all read as device_not_found', () => {
    const f = integrationFixture();
    try {
        household(f);
        const parent = {...actor, id: 'parent', role: 'parent' as const, personIds: ['pilot']};
        assert.throws(() => writeOsControl(f.policy, parent, 'd1', full), /device_not_found/);
        assert.throws(() => writeOsControl(f.policy, admin, 'nope', full), /device_not_found/);
        f.store.run("UPDATE people SET active=0 WHERE id='kid2'");
        assert.throws(() => writeOsControl(f.policy, admin, 'd1', full), /device_not_found/);
        assert.equal(tables(f), 0, 'a refused write creates nothing');
        assert.deepEqual(readOsControls(f.policy, parent).children.map(c => c.personId), ['pilot']);
    } finally { f.cleanup(); }
});

test('body check: exactly four keys, listed enums, real booleans', () => {
    assert.deepEqual(parseOsControl(full), full);
    for (const bad of [null, [], 'x', {}, {...full, extra: 1}, {...full, platform: 'amiga'}, {...full, osControl: 'parental'}, {...full, installApproval: 1}, {...full, dnsLocked: 'true'},
        {platform: 'ios', osControl: 'none', installApproval: true}]) assert.throws(() => parseOsControl(bad), /invalid_os_control/);
});

test('concurrent writes to one device leave one consistent row', async () => {
    const f = integrationFixture();
    try {
        household(f);
        const writes = Array.from({length: 20}, (_, i) => Promise.resolve().then(() => writeOsControl(f.policy, admin, 'd1', {...full, osControl: i % 2 ? 'screen_time' : 'family_link', installApproval: i % 2 === 0})));
        await Promise.all(writes);
        const rows = f.store.all<{os_control: string; install_approval: number}>('SELECT os_control,install_approval FROM device_os_controls');
        assert.equal(rows.length, 1);
        assert.equal(rows[0]!.os_control === 'screen_time', rows[0]!.install_approval === 0, 'fields come from one write');
    } finally { f.cleanup(); }
});

const auditRows = (f: Fixture) => f.store.all<Record<string, unknown>>('SELECT at,actor_id,action,person_id,operation_id,result FROM parent_audit ORDER BY id').map(r => ({...r}));

test('audit on: each accepted write adds one row with action and child only; refused writes and audit off add none', () => {
    const f = integrationFixture();
    try {
        household(f);
        writeOsControl(f.policy, admin, 'd1', full);
        assert.deepEqual(auditRows(f), [], 'auditLog absent: nothing written');
        f.config.auditLog = {enabled: true};
        writeOsControl(f.policy, admin, 'd1', full);
        writeOsControl(f.policy, admin, 'd2', {...full, osControl: 'none'});
        const row = {at: f.now(), actor_id: admin.id, action: 'os_control_set', person_id: 'kid2', operation_id: null, result: 'applied'};
        assert.deepEqual(auditRows(f), [row, row], 'no device id, platform or control');
        assert.throws(() => writeOsControl(f.policy, admin, 'nope', full), /device_not_found/);
        assert.throws(() => writeOsControl(f.policy, {...actor, id: 'parent', role: 'parent', personIds: ['pilot']}, 'd1', full), /device_not_found/);
        assert.equal(auditRows(f).length, 2);
        assert.equal(auditFor(f.store).list({...actor, id: 'parent', role: 'parent', personIds: ['pilot']}).entries.length, 0, 'scoped like every other row');
    } finally { f.cleanup(); }
});

test('the record and its audit row are one transaction: neither survives without the other', () => {
    const f = integrationFixture();
    try {
        household(f);
        f.config.auditLog = {enabled: true};
        f.store.run("CREATE TRIGGER audit_fails BEFORE INSERT ON parent_audit BEGIN SELECT RAISE(ABORT,'audit_down'); END");
        assert.throws(() => writeOsControl(f.policy, admin, 'd1', full), /audit_down/);
        assert.equal(tables(f), 0, 'a failed audit row undoes the record, first-use table included');
        f.store.run('DROP TRIGGER audit_fails');
        writeOsControl(f.policy, admin, 'd1', full);
        f.store.run("CREATE TRIGGER record_fails BEFORE INSERT ON device_os_controls BEGIN SELECT RAISE(ABORT,'record_down'); END");
        assert.throws(() => writeOsControl(f.policy, admin, 'd2', full), /record_down/);
        assert.equal(auditRows(f).length, 1);
    } finally { f.cleanup(); }
});

test('HTTP: flag off is 404/405 with no /people field; on, scoped read and write need origin, session and CSRF; response has no address', async () => {
    const f = integrationFixture();
    const port = await freePort(), origin = 'http://localhost:' + port;
    const auth = new Auth(f.store, origin, f.now, {provenance: f.config.provenance, rpName: 'Private integration test'});
    const server = appServer(auth, f.policy, {...f.config, port, origin, host: 'localhost:' + port});
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    try {
        household(f);
        f.store.run("UPDATE accounts SET person_ids=? WHERE id='operator'", '["pilot","kid2"]');
        const cookies = new Map<string, string>();
        const send = async (path: string, init: {method?: string; body?: unknown; csrf?: string; origin?: string | null} = {}) => {
            const response = await fetch(origin + path, {method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
                headers: {...(init.origin === null ? {} : {Origin: init.origin ?? origin}), 'Content-Type': 'application/json', ...(init.csrf ? {'X-CSRF-Token': init.csrf} : {}),
                    Cookie: [...cookies].map(([k, v]) => k + '=' + v).join('; ')}, ...(init.body === undefined ? {} : {body: JSON.stringify(init.body)})});
            for (const entry of response.headers.getSetCookie()) { const [k, v] = entry.split(';')[0].split('='); cookies.set(k, v); }
            return response;
        };
        const options = await send('/auth/register/options', {body: {token: issueOperatorBootstrap(f.store, 'operator', f.now())}});
        const {challengeId, options: credential} = await options.json();
        const verified = await send('/auth/register/verify', {body: {challengeId, response: new TestAuthenticator().register(credential, origin)}});
        assert.equal(verified.status, 200);
        await verified.json();
        const csrf = (await (await send('/auth/session')).json()).csrfToken as string;
        assert.ok(csrf);

        const plain = await (await send('/people')).json();
        assert.equal((await send('/coverage/os-controls')).status, 404);
        const off = await send('/coverage/os-controls/d1', {method: 'PUT', body: full, csrf});
        assert.equal(off.status, 405);
        await off.json();
        assert.equal(tables(f), 0);
        f.config.osControls = {enabled: true};
        assert.deepEqual(await (await send('/people')).json(), {...plain, osControls: true});

        assert.equal((await send('/coverage/os-controls/d1', {method: 'PUT', body: full})).status, 403, 'no CSRF token');
        assert.equal((await send('/coverage/os-controls/d1', {method: 'PUT', body: full, csrf, origin: 'http://evil.example'})).status, 403);
        assert.equal((await send('/coverage/os-controls/d1', {method: 'PUT', body: {...full, extra: 1}, csrf})).status, 400);
        assert.equal((await send('/coverage/os-controls/nope', {method: 'PUT', body: full, csrf})).status, 404);
        assert.equal(tables(f), 0);
        const ok = await send('/coverage/os-controls/d1', {method: 'PUT', body: full, csrf});
        assert.equal(ok.status, 200);
        await ok.json();
        const read = await send('/coverage/os-controls');
        assert.equal(read.status, 200);
        assert.equal(read.headers.get('cache-control'), 'no-store');
        const text = await read.text();
        assert.doesNotMatch(text, MAC_PATTERN);
        assert.doesNotMatch(text, /Label|Kid /);
        assert.equal(JSON.parse(text).children.find((c: {personId: string}) => c.personId === 'kid2').byControl.family_link, 1);
        assert.equal((await fetch(origin + '/coverage/os-controls')).status, 401);
    } finally {
        server.close();
        server.closeAllConnections();
        await once(server, 'close');
        f.cleanup();
    }
});
