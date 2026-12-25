import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { KNOWN_ROUTER_CODES } from '../src/integration-router-codes.ts';
// The page's own modules, untyped: imported by a computed path, as in alert-journal.test.ts.
const page = (name: string) => import(`../../web/public/${name}.js`);
const {routerRefusal, plainReason} = await page('router-refusals'), {effectText} = await page('children');

const failed = (error: string | null, extra = {}) => ({state: 'failed', error, ...extra});
const source = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const between = (text: string, from: string, to: string) => {
    const start = text.indexOf(from), end = text.indexOf(to, start);
    assert.ok(start >= 0 && end > start, `${from} .. ${to}`);
    return text.slice(start, end);
};
/** The codes thrown without a sentence of their own, read from the source so that a new one cannot be forgotten here. */
const bareCodes = (text: string) => [...text.matchAll(/new AppError\(\d+, '([a-z_]+)'\)|\btext\(.*?'([a-z_]+)', \d+\)/g)].map(match => match[1] ?? match[2]);
const RAW = /\b[a-z]+_[a-z_]+\b/;

test('a shared-file drift refusal says what happened, why, and who can check it, without a raw code', () => {
    const text = routerRefusal(failed('shared_file_drift'));
    assert.match(text, /router refused this request/); assert.match(text, /Nothing changed because of it/);
    assert.match(text, /settings file on the router was changed outside Couvre-feu/);
    assert.match(text, /Ask the person who runs Couvre-feu to follow docs\/runbooks\/shared-file-drift\.md/);
    assert.doesNotMatch(text, RAW);
    assert.doesNotMatch(text, /blocked|online|offline|edit|restore|uninstall/i, 'no claim about a child and no instruction to touch the router');
});
test('only a failed operation with a known code gets a reason; everything else keeps its generic text', () => {
    for (const state of ['pending', 'unknown', 'conflict', 'confirmed']) assert.equal(routerRefusal({state, error: 'shared_file_drift'}), null, state);
    for (const error of [null, 'zz_odd', 'constructor', '__proto__', 'router_error_unrecognized', 'router_refused_before_write']) assert.equal(routerRefusal(failed(error)), null, String(error));
    assert.equal(routerRefusal(null), null);
});
test('bulk text: the reported effect stays, a lost answer stays unknown, and no code is ever shown raw', () => {
    const block = effectText(failed('shared_file_drift', {effect: 'not_blocking'}), 'Block all');
    assert.match(block, /^Block all: Not in force\. The router refused this request\./); assert.doesNotMatch(block, /Blocking/);
    const lift = effectText(failed('shared_file_drift', {effect: 'unchanged'}), 'Unblock all');
    assert.match(lift, /^Unblock all: The router refused this request\. Nothing changed because of it\./); assert.doesNotMatch(lift, /Not in force/);
    assert.equal(effectText(failed('zz_odd', {effect: 'not_blocking'}), 'Block all'), 'Block all: The router did not apply it. Not in force.');
    assert.equal(effectText({state: 'unknown', error: 'shared_file_drift', effect: 'not_blocking'}, 'Block all'), 'Block all: Outcome unknown. Not in force.');
    for (const code of KNOWN_ROUTER_CODES) assert.doesNotMatch(effectText(failed(code, {effect: 'not_blocking'}), 'Block all'), RAW, code);
});
test('every bare code thrown by the account changes and by the session and step-up checks has its own sentence', () => {
    const auth = source('service/src/auth.ts');
    const codes = new Set([
        ...bareCodes(source('service/src/admin-accounts.ts')),
        ...bareCodes(between(auth, 'export function tokenText(', '\n}')),
        ...bareCodes(between(auth, '    session(token: string | undefined', '    logout(session:')),
        ...bareCodes(between(source('shared/src/json.ts'), 'export function object(', '\n}'))
    ]);
    // One from each place and form, so that a changed source style cannot empty the list unnoticed.
    for (const code of ['invalid_role', 'invalid_action', 'invalid_target', 'invalid_label', 'invalid_display_name', 'invalid_active', 'invalid_person_scope', 'owner_self_lockout', 'invalid_token', 'session_expired', 'step_up_mismatch', 'csrf_rejected', 'invalid_fields']) assert.ok(codes.has(code), code);
    const without = [...codes].filter(code => plainReason({code, message: code}) === 'The service gave no reason.');
    assert.deepEqual(without, []);
    for (const code of codes) { const text = plainReason({code, message: code}); assert.match(text, /^[A-Z].*\.$/, code); assert.doesNotMatch(text, RAW, code); }
});
test('a service answer is shown in plain words: a known code, its own sentence, or a neutral line, never a bare code', () => {
    assert.match(plainReason({code: 'revision_conflict', message: 'revision_conflict'}), /^The status changed/);
    assert.equal(plainReason({code: 'step_up_refused', message: 'Step-up is not available.'}), 'Step-up is not available.');
    for (const error of [{code: 'zz_odd', message: 'zz_odd'}, {code: 'constructor', message: 'constructor'}, {message: ''}, {}]) assert.equal(plainReason(error), 'The service gave no reason.');
});
