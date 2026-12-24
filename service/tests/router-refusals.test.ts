import test from 'node:test';
import assert from 'node:assert/strict';
import { KNOWN_ROUTER_CODES } from '../src/integration-router-codes.ts';
// The page's own modules, untyped: imported by a computed path, as in alert-journal.test.ts.
const page = (name: string) => import(`../../web/public/${name}.js`);
const {routerRefusal, plainReason} = await page('router-refusals'), {effectText} = await page('children');

const failed = (error: string | null, extra = {}) => ({state: 'failed', error, ...extra});
// Codes that service/src/admin-accounts.ts and the step-up in service/src/auth.ts send without a sentence of their own.
const ACCOUNT_CODES = ['invalid_person_scope', 'invalid_display_name', 'step_up_rate_limited', 'step_up_unavailable', 'step_up_required', 'step_up_mismatch', 'invalid_challenge', 'passkey_verification_failed',
    'credential_not_bound', 'credential_account_mismatch', 'credential_changed', 'credential_revoked', 'authentication_required', 'session_expired', 'permissions_changed', 'account_disabled', 'account_not_found',
    'passkey_not_found', 'passkey_not_pending', 'admin_required', 'outside_scope', 'scope_all_required', 'owner_account_protected', 'owner_self_lockout'];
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
test('every refusal of a passkey or account change that the service sends as a bare code has its own sentence', () => {
    for (const code of ACCOUNT_CODES) { const text = plainReason({code, message: code}); assert.notEqual(text, 'The service gave no reason.', code); assert.match(text, /^[A-Z].*\.$/, code); assert.doesNotMatch(text, RAW, code); }
});
test('a service answer is shown in plain words: a known code, its own sentence, or a neutral line, never a bare code', () => {
    assert.match(plainReason({code: 'revision_conflict', message: 'revision_conflict'}), /^The status changed/);
    assert.equal(plainReason({code: 'step_up_refused', message: 'Step-up is not available.'}), 'Step-up is not available.');
    for (const error of [{code: 'zz_odd', message: 'zz_odd'}, {code: 'constructor', message: 'constructor'}, {message: ''}, {}]) assert.equal(plainReason(error), 'The service gave no reason.');
});
