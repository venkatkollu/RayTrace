-- Host-observed activity facts (worker/sandbox/engine.py), as the sandbox's
-- viewer serves them on /facts: file, network, identity and package facts the
-- engine drew from the sandbox's own kernel view, each named with the tool
-- call that carried RAYTRACE_CALL_ID when it had one. The proxy replaces a
-- row when a fact grows, exactly as the viewer re-serves a grown fact under a
-- new id, so a reader sees one row per fact with its latest body. Times are
-- the engine's nanosecond stamps converted to epoch milliseconds.
CREATE TABLE activity_facts (
 fact_id TEXT NOT NULL PRIMARY KEY,
 sandbox_id TEXT NOT NULL REFERENCES runtime_sandboxes(id),
 session_id TEXT,
 kind TEXT NOT NULL,
 call_id TEXT,
 body_json TEXT NOT NULL CHECK (json_valid(body_json)),
 first_ms INTEGER NOT NULL CHECK (typeof(first_ms)='integer'),
 last_ms INTEGER NOT NULL CHECK (typeof(last_ms)='integer'),
 received_ms INTEGER NOT NULL CHECK (typeof(received_ms)='integer')
);
CREATE INDEX activity_facts_call ON activity_facts(call_id);
CREATE INDEX activity_facts_sandbox ON activity_facts(sandbox_id);
CREATE INDEX activity_facts_session ON activity_facts(session_id);
