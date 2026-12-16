---
title: "When the router is busy the parent service resends the command, the router never waits for its own lock"
author: Bearyjd
date: 2026-12-15
branch: fix/retry-busy-router
cost: { minutes: 8, tokens: 185167 }
id: l-1e162f04
scope: repo
status: active
src: agent
touches:
  - router/lib/platform-bootstrap.sh
  - service/src/ssh-router.ts
  - service/src/integration-dispatch.ts
---

## Decided
The router answers a distinct busy reply when one of its locks is held, and only the parent service resends, on that exact reply, inside the original deadline. It was found live: a device change sent just after the minute collided with the every-minute expiry job and was refused. From reading the worker code, the same collision on a pause would have left it in an unknown state that blocks later actions.

In the code: `platform_busy` in router/lib/platform-bootstrap.sh, `sendWhenFree` in service/src/ssh-router.ts. The reviewed dispatcher (service/src/integration-dispatch.ts) is built with one send because its permit promises a single attempt.

## Tried and ruled out
- A waiting lock on the router: admission has a 13 second deadline before the first write, so time spent waiting eats it.
- Retrying only in the service: the old refusal was the same reply for contention and for real refusals, so the router had to tell them apart.
- Treating a stderr message as the signal: the service only trusts the reply on stdout.

## Watch out
A resend is a new send. The worker checks a change's authority when it claims it, so a resend has to ask again (`resendGate` in service/src/integration-worker.ts); the independent review caught that the first version did not.

Withholding a resend is not enough after a stop: the stop has already written `unknown`, and nothing that only reads can ever settle a command that never ran. The claim has to record "not delivered" itself (`settleNeverSent`). Tests of this must check the stored records, not only what the resend check answers.

The busy reply is a promise that nothing changed. A new lock or a new lock site that can refuse after a change must not use it.
