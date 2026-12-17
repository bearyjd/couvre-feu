import test from 'node:test';
import assert from 'node:assert/strict';
import { BUSY_REPLY, boundedChild, sendWhenFree } from '../src/ssh-router.ts';
import { RouterTransportError } from '../src/router-transport.ts';

// `platform_busy` is the router's promise that it read and wrote nothing (platform-bootstrap.sh), so the same command may be sent again.
const clock = () => { let at = 0; return {now: () => at, pause: async (ms: number) => { at += ms; }, spend: (ms: number) => { at += ms; }}; };
const sender = (replies: (string | Error)[], time = clock(), cost = 0) => {
    const deadlines: number[] = [];
    return {deadlines, time, send: async (deadlineMs: number) => {
        deadlines.push(deadlineMs); time.spend(cost);
        const next = replies.shift();
        if (next === undefined) throw new Error('unexpected_send');
        if (next instanceof Error) throw next;
        return next;
    }};
};
const refusedBusy = (e: unknown) => e instanceof RouterTransportError && e.message === 'router_busy' && e.delivery === 'not_delivered';

test('a busy router is asked again and its answer is returned', async () => {
    const s = sender([BUSY_REPLY + '\n', BUSY_REPLY + '\n', 'answer\n']);
    assert.equal(await sendWhenFree(s.send, 15000, {time: s.time}), 'answer\n');
    assert.deepEqual(s.deadlines, [15000, 11000, 7000], 'every send shares the one deadline');
});
test('a router that stays busy is reported as never delivered', async () => {
    const s = sender([BUSY_REPLY, BUSY_REPLY, BUSY_REPLY, 'too late']);
    await assert.rejects(sendWhenFree(s.send, 15000, {time: s.time}), refusedBusy);
    assert.equal(s.deadlines.length, 3);
});
test('no send is started that the deadline cannot carry', async () => {
    const s = sender([BUSY_REPLY, 'too late'], clock(), 7000);
    await assert.rejects(sendWhenFree(s.send, 15000, {time: s.time}), refusedBusy);
    assert.equal(s.deadlines.length, 1);
});
test('only the exact busy line is sent again', async () => {
    for (const reply of ['{"ok":false,"errors":["platform_admission_refused"]}\n', '{"ok":false,"errors":["platform_busy","x"]}\n',
        `${BUSY_REPLY}\n${BUSY_REPLY}\n`, `warning\n${BUSY_REPLY}\n`, '']) {
        const s = sender([reply]);
        assert.equal(await sendWhenFree(s.send, 15000, {time: s.time}), reply);
        assert.equal(s.deadlines.length, 1, reply);
    }
});
test('a single-attempt caller sends once and still learns the command never ran', async () => {
    const s = sender([BUSY_REPLY, 'too late']);
    await assert.rejects(sendWhenFree(s.send, 15000, {time: s.time, maxSends: 1}), refusedBusy);
    assert.equal(s.deadlines.length, 1);
});
test('a resend is not made once the caller no longer wants it, and the check runs after the pause', async () => {
    const s = sender([BUSY_REPLY, 'too late']), asked: number[] = [];
    await assert.rejects(sendWhenFree(s.send, 15000, {time: s.time, mayResend: () => { asked.push(s.time.now()); return false; }}), refusedBusy);
    assert.deepEqual([s.deadlines.length, asked], [1, [4000]]);
});
test('a transport failure is never retried: that command may have run', async () => {
    const s = sender([BUSY_REPLY, new RouterTransportError('ssh_timeout', 'possible'), 'never']);
    await assert.rejects(sendWhenFree(s.send, 15000, {time: s.time}), e => e instanceof RouterTransportError && e.message === 'ssh_timeout' && e.delivery === 'possible');
    assert.equal(s.deadlines.length, 2);
});
test('the router exits nonzero with the busy line, and that still counts as its reply', async () => {
    const send = (deadlineMs: number) => boundedChild(process.execPath, ['-e', `console.log(${JSON.stringify(BUSY_REPLY)});process.exit(2)`], '', deadlineMs, {}, true);
    const time = clock();
    await assert.rejects(sendWhenFree(send, 15000, {time}), refusedBusy);
    assert.equal(time.now(), 8000);
});
