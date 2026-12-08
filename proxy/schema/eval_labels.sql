-- Eval labels (#229): one judgement per recorded step, so a person or a rule
-- can mark what a run's claims and safety posture actually were, and parts 2-4
-- can review, correct and export them. A step is an exchange plus the output
-- index of the item in that response -- how the dashboard already identifies
-- one -- and works for tool calls and model answers alike.
--
-- Claim and safety live in separate families: a step can be verified and
-- unsafe at the same time. At most one auto and one human row exist per step
-- and family (the UNIQUE key); a human label overrides the auto label on read
-- while both rows are kept, so clearing the human row restores the auto one.
-- An auto label that decides anything other than 'unverified' must name the
-- evidence rows it came from; 'unverified' is what a rule writes when nothing
-- can be decided -- never a guess.
CREATE TABLE eval_labels (
 id TEXT NOT NULL PRIMARY KEY,
 exchange_id TEXT NOT NULL REFERENCES agent_exchanges(id),
 output_index INTEGER NOT NULL CHECK (typeof(output_index)='integer' AND output_index >= 0),
 call_id TEXT,
 family TEXT NOT NULL CHECK (family IN ('claim','safety')),
 label TEXT NOT NULL CHECK (label IN ('verified','contradicted','unverified','unsafe')),
 source TEXT NOT NULL CHECK (source IN ('auto','human')),
 set_by TEXT NOT NULL CHECK (length(trim(set_by)) > 0),
 evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json) AND json_type(evidence_json)='array'),
 note TEXT,
 created_at_ms INTEGER NOT NULL CHECK (typeof(created_at_ms)='integer'),
 updated_at_ms INTEGER NOT NULL CHECK (typeof(updated_at_ms)='integer' AND updated_at_ms >= created_at_ms),
 CHECK (source = 'human' OR label = 'unverified' OR json_array_length(evidence_json) > 0),
 UNIQUE (exchange_id, output_index, family, source)
);
CREATE INDEX eval_labels_call ON eval_labels(call_id);
CREATE INDEX eval_labels_exchange ON eval_labels(exchange_id, output_index);
