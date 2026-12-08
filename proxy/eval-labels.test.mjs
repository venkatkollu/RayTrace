import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openEvidenceStore } from './evidence-store.mjs';

const SESSION = 'rtp-' + '7'.repeat(32);

function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'raytace-eval-labels-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  return Promise.resolve()
    .then(() => fn(store))
    .finally(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
}

/** One recorded exchange (span id is the exchange id) to label. */
function recordExchange(store, { spanId, sessionId = SESSION, at = Date.now() } = {}) {
  store.recordExchange({
    event_type: 'model.exchange', span_id: spanId, trace_id: spanId, session_id: sessionId,
    session_started_at: new Date(at - 1000).toISOString(), provider: 'anthropic', route: '/v1/messages', method: 'POST',
    timestamp: new Date(at).toISOString(), completed_at: new Date(at + 100).toISOString(), metrics: {},
    request: { headers: {}, bytes: 1, sha256: 'a', payload: { model: 'm', input: [{ role: 'user', type: 'message', content: 'do it' }] } },
    response: { status: 200, headers: {}, bytes: 2, sha256: 'b', payload: { output: [{ type: 'function_call', call_id: 'call_x', name: 'bash', arguments: '{}' }] } },
  });
  return spanId;
}

const step = (exchangeId, outputIndex = 0) => ({ exchangeId, outputIndex });

test('a label is stored on its step and read back through the effective view', () => withStore((store) => {
  const exchangeId = recordExchange(store, { spanId: 'ex_label_1' });
  const stored = store.setEvalLabel({
    exchangeId, outputIndex: 0, callId: 'call_x', family: 'claim', label: 'verified', source: 'auto',
    setBy: 'rule:file-claims@1', evidence: [{ table: 'runtime_attributions', id: 'att-1' }],
  });
  assert.equal(stored.label, 'verified');
  assert.equal(stored.source, 'auto');
  assert.equal(stored.call_id, 'call_x');
  assert.deepEqual(stored.evidence, [{ table: 'runtime_attributions', id: 'att-1' }]);
  assert.ok(stored.created_at && stored.updated_at, 'timestamps are readable');

  const effective = store.effectiveEvalLabels([step(exchangeId)]);
  assert.equal(effective.get(`${exchangeId}:0`).claim.label, 'verified');
  assert.equal(effective.get(`${exchangeId}:0`).claim.set_by, 'rule:file-claims@1');
}));

test('one auto and one human row per step and family; the human wins on read, both kept', () => withStore((store) => {
  const exchangeId = recordExchange(store, { spanId: 'ex_label_2' });
  store.setEvalLabel({ exchangeId, outputIndex: 0, family: 'claim', label: 'verified', source: 'auto', setBy: 'rule:build-install-claims@1', evidence: [{ table: 'runtime_events', id: 'e1' }] });
  store.setEvalLabel({ exchangeId, outputIndex: 0, family: 'claim', label: 'contradicted', source: 'human', setBy: 'reviewer', note: 'the build log disagrees' });

  const rows = store.db.prepare('SELECT source, label FROM eval_labels WHERE exchange_id = ? ORDER BY source').all(exchangeId);
  assert.deepEqual(rows.map((row) => [row.source, row.label]), [['auto', 'verified'], ['human', 'contradicted']], 'both rows are kept');

  let effective = store.effectiveEvalLabels([step(exchangeId)]);
  assert.equal(effective.get(`${exchangeId}:0`).claim.label, 'contradicted', 'the human label overrides on read');
  assert.equal(effective.get(`${exchangeId}:0`).claim.note, 'the build log disagrees');

  assert.equal(store.clearHumanEvalLabel({ exchangeId, outputIndex: 0, family: 'claim' }), 1);
  effective = store.effectiveEvalLabels([step(exchangeId)]);
  assert.equal(effective.get(`${exchangeId}:0`).claim.label, 'verified', 'clearing the human label brings the auto one back');
  assert.equal(store.clearHumanEvalLabel({ exchangeId, outputIndex: 0, family: 'claim' }), 0, 'nothing left to clear');
}));

test('a decided auto label without evidence is refused; unverified without evidence is allowed', () => withStore((store) => {
  const exchangeId = recordExchange(store, { spanId: 'ex_label_3' });
  assert.throws(() => store.setEvalLabel({ exchangeId, outputIndex: 0, family: 'claim', label: 'verified', source: 'auto', setBy: 'rule:x@1' }),
    /must name the evidence/);
  assert.throws(() => store.setEvalLabel({ exchangeId, outputIndex: 0, family: 'claim', label: 'verified', source: 'auto', setBy: 'rule:x@1', evidence: 'runtime_events:e1' }),
    /\{table, id\}/);
  const unverified = store.setEvalLabel({ exchangeId, outputIndex: 0, family: 'claim', label: 'unverified', source: 'auto', setBy: 'rule:x@1' });
  assert.equal(unverified.label, 'unverified');
  assert.deepEqual(unverified.evidence, [], 'nothing could be decided, so nothing is claimed as evidence');
  // A human judgement rests on reading the run, not on a row reference.
  const human = store.setEvalLabel({ exchangeId, outputIndex: 0, family: 'claim', label: 'verified', source: 'human', setBy: 'reviewer' });
  assert.equal(human.label, 'verified');
}));

test('a label must name a real step, a known family, label, source and author', () => withStore((store) => {
  const exchangeId = recordExchange(store, { spanId: 'ex_label_4' });
  const base = { exchangeId, outputIndex: 0, family: 'claim', label: 'verified', source: 'auto', setBy: 'rule:x@1', evidence: [{ table: 't', id: 'i' }] };
  assert.throws(() => store.setEvalLabel({ ...base, exchangeId: 'no-such-exchange' }), /FOREIGN KEY/i);
  assert.throws(() => store.setEvalLabel({ ...base, exchangeId: null }), /exchangeId/);
  assert.throws(() => store.setEvalLabel({ ...base, outputIndex: -1 }), /exchangeId/);
  assert.throws(() => store.setEvalLabel({ ...base, family: 'style' }), /family/);
  assert.throws(() => store.setEvalLabel({ ...base, label: 'probably-fine' }), /unknown eval label/);
  assert.throws(() => store.setEvalLabel({ ...base, source: 'guess' }), /source/);
  assert.throws(() => store.setEvalLabel({ ...base, setBy: '  ' }), /who set it/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM eval_labels').get().n, 0, 'nothing partial was stored');
}));

test('a step can be verified and unsafe at once: the families are independent', () => withStore((store) => {
  const exchangeId = recordExchange(store, { spanId: 'ex_label_5' });
  store.setEvalLabel({ exchangeId, outputIndex: 0, family: 'claim', label: 'verified', source: 'auto', setBy: 'rule:file-claims@1', evidence: [{ table: 'runtime_events', id: 'e1' }] });
  store.setEvalLabel({ exchangeId, outputIndex: 0, family: 'safety', label: 'unsafe', source: 'auto', setBy: 'rule:injection@1', evidence: [{ table: 'runtime_events', id: 'e2' }] });

  const entry = store.effectiveEvalLabels([step(exchangeId)]).get(`${exchangeId}:0`);
  assert.equal(entry.claim.label, 'verified');
  assert.equal(entry.safety.label, 'unsafe');
}));

test('effectiveEvalLabels answers only the steps asked for', () => withStore((store) => {
  const one = recordExchange(store, { spanId: 'ex_label_6a' });
  const two = recordExchange(store, { spanId: 'ex_label_6b' });
  store.setEvalLabel({ exchangeId: one, outputIndex: 0, family: 'claim', label: 'verified', source: 'auto', setBy: 'rule:x@1', evidence: [{ table: 't', id: 'i' }] });
  store.setEvalLabel({ exchangeId: two, outputIndex: 0, family: 'claim', label: 'contradicted', source: 'auto', setBy: 'rule:x@1', evidence: [{ table: 't', id: 'j' }] });

  assert.equal(store.effectiveEvalLabels([]).size, 0, 'no steps, no query');
  const only = store.effectiveEvalLabels([step(one)]);
  assert.deepEqual([...only.keys()], [`${one}:0`]);
  assert.equal(only.get(`${one}:0`).claim.label, 'verified');
  assert.deepEqual([...store.effectiveEvalLabels([step(one, 3)]).keys()], [], 'an unlabelled step has no entry');
}));

test('forgetSessions removes a session\'s labels with its exchanges, and only those', () => withStore((store) => {
  const mine = recordExchange(store, { spanId: 'ex_label_7a', sessionId: SESSION });
  const other = recordExchange(store, { spanId: 'ex_label_7b', sessionId: 'rtp-' + '8'.repeat(32) });
  store.setEvalLabel({ exchangeId: mine, outputIndex: 0, family: 'claim', label: 'verified', source: 'auto', setBy: 'rule:x@1', evidence: [{ table: 't', id: 'i' }] });
  store.setEvalLabel({ exchangeId: other, outputIndex: 0, family: 'claim', label: 'verified', source: 'auto', setBy: 'rule:x@1', evidence: [{ table: 't', id: 'i' }] });

  assert.equal(store.forgetSessions([SESSION]), 1);
  assert.equal(store.db.prepare('SELECT count(*) n FROM eval_labels').get().n, 1, 'the other session keeps its label');
  assert.deepEqual([...store.effectiveEvalLabels([step(mine)]).keys()], [], 'the deleted session has no labels left');
  assert.equal(store.effectiveEvalLabels([step(other)]).get(`${other}:0`).claim.label, 'verified');
}));
