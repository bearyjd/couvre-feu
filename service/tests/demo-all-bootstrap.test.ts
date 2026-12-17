import test from 'node:test';
import assert from 'node:assert/strict';
import { bootstrapOutcome } from '../src/demo-all-bootstrap.ts';

test('a token process that exited 0 is ok', () => {
    assert.deepEqual(bootstrapOutcome({ status: 0, signal: null, stderr: '' }, 'bryn', '/d'), { kind: 'ok' });
});
test('Ctrl-C or a stop signal during token creation is an interruption, not a failure', () => {
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        assert.deepEqual(bootstrapOutcome({ status: null, signal, stderr: '' }, 'bryn', '/d'), { kind: 'interrupted' });
    }
});
test('an enrolled account says to use --fresh; any other failure says the token could not be created', () => {
    assert.deepEqual(bootstrapOutcome({ status: 1, signal: null, stderr: 'account_already_enrolled' }, 'jd', '/d'),
        { kind: 'failed', message: 'jd is already enrolled in /d. Run again with --fresh to reset the fictional demo data.' });
    assert.deepEqual(bootstrapOutcome({ status: 1, signal: null, stderr: 'boom' }, 'jd', '/d'), { kind: 'failed', message: 'the enrollment token could not be created' });
    assert.deepEqual(bootstrapOutcome({ status: null, signal: 'SIGKILL', stderr: '' }, 'jd', '/d'), { kind: 'failed', message: 'the enrollment token could not be created' });
});
test('a timeout (SIGTERM with an error) is a failure', () => {
    assert.equal(bootstrapOutcome({ status: null, signal: 'SIGTERM', stderr: '', error: new Error('spawnSync ETIMEDOUT') }, 'jd', '/d').kind, 'failed');
});
