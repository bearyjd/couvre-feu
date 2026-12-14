-- Web-managed router scope (flag scopeApply, off by default; needs a router release with rpc-scope-add/-remove).
-- Applied in one transaction by IntegrationStore.runMigration (marker: dispatch_steps sql contains 'scope').
-- 1. dispatch_steps admits the `scope` step kind (the 002/006 RENAME-to-_v1 pattern; nothing references dispatch_steps).
ALTER TABLE dispatch_steps RENAME TO dispatch_steps_v1;
CREATE TABLE dispatch_steps (
 batch_id TEXT NOT NULL REFERENCES dispatch_batches(id), ordinal INTEGER NOT NULL CHECK(ordinal=1),
 operation_id TEXT REFERENCES operations(id), kind TEXT NOT NULL CHECK(kind IN ('observe','apply','receipt','activity','inventory','scope')),
 request_digest TEXT NOT NULL, argv_json TEXT NOT NULL, stdin_text TEXT NOT NULL,
 deadline_ms INTEGER NOT NULL CHECK(deadline_ms BETWEEN 1000 AND 30000),
 state TEXT NOT NULL CHECK(state IN ('consumed','resolved','uncertain','revoked')),
 claim_token TEXT NOT NULL, lease_until INTEGER NOT NULL,
 PRIMARY KEY(batch_id,ordinal)
) STRICT;
INSERT INTO dispatch_steps(batch_id,ordinal,operation_id,kind,request_digest,argv_json,stdin_text,deadline_ms,state,claim_token,lease_until)
 SELECT batch_id,ordinal,operation_id,kind,request_digest,argv_json,stdin_text,deadline_ms,state,claim_token,lease_until FROM dispatch_steps_v1;
DROP TABLE dispatch_steps_v1;
CREATE INDEX dispatch_live_claims ON dispatch_steps(state,lease_until);

-- 2. One row per requested router scope change. A scope change is idempotent under the router's compare-and-swap on the base hash and
-- its present/absent refusals, so an unknown outcome is settled by re-reading the scope, never by trusting the transport.
-- states: queued (waiting for a fresh observation), sent (claimed, reply pending), done (router replied ok and the observed scope agrees),
-- refused (router code in `error`), unknown (sent but no valid reply: re-read before any retry), cancelled.
CREATE TABLE IF NOT EXISTS scope_applies (
 id TEXT PRIMARY KEY CHECK(id GLOB 'scope_apply_[0-9a-f]*' AND length(id)=24),
 action TEXT NOT NULL CHECK(action IN ('add','remove')),
 mac TEXT NOT NULL CHECK(length(mac)=17 AND mac GLOB '[0-9a-f][0-9a-f]:[0-9a-f][0-9a-f]:[0-9a-f][0-9a-f]:[0-9a-f][0-9a-f]:[0-9a-f][0-9a-f]:[0-9a-f][0-9a-f]'),
 person_id TEXT REFERENCES people(id),
 requested_by TEXT NOT NULL REFERENCES accounts(id),
 request_id TEXT REFERENCES scope_requests(id),
 state TEXT NOT NULL CHECK(state IN ('queued','sent','done','refused','unknown','cancelled')),
 error TEXT CHECK(error IS NULL OR (length(error) BETWEEN 1 AND 64 AND error NOT GLOB '*[^a-z0-9_]*')),
 attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 3),
 generation TEXT NOT NULL CHECK(length(generation)=64),
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS scope_applies_active ON scope_applies(mac,generation) WHERE state IN ('queued','sent','unknown');
CREATE INDEX IF NOT EXISTS scope_applies_state ON scope_applies(state,created_at);
