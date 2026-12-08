import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openEvidenceStore } from './evidence-store.mjs';
import { readTraces } from './trace-view.mjs';
import { formatTraceOtlp } from '../src/otlp-export.mjs';

const CONTAINER = 'c'.repeat(64);
const SESSION = 'rtp-' + '3'.repeat(32);
const NS = (ms) => String(BigInt(ms) * 1_000_000n);

function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'raytace-facts-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  return Promise.resolve()
    .then(() => fn(store))
    .finally(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
}

const networkFact = (overrides = {}) => ({
  fact_id: 'net-1', container_id: CONTAINER, kind: 'network', count: 1,
  first_ns: NS(1_700_000_000_000), last_ns: NS(1_700_000_001_000),
  pid: 4242, process: 'curl', command: 'curl https://example.com', call_id: 'call_net',
  ip: '93.184.216.34', port: 443, host: 'example.com', addresses: [],
  effect: 'connect', outcomes: {}, basis: { syscall: 'connect' },
  ...overrides,
});

const fileFact = (overrides = {}) => ({
  fact_id: 'file-1', container_id: CONTAINER, kind: 'file', count: 2,
  first_ns: NS(1_700_000_000_500), last_ns: NS(1_700_000_002_000),
  pid: 4242, process: 'python', call_id: 'call_file',
  path: '/workspace/app.py', effect: 'read', certainty: 'confirmed', intent: 'read', guard: 'project',
  ...overrides,
});

test('a fact the forwarder recorded is returned to its call in the shape every reader expects', () => withStore((store) => {
  store.recordActivityFact({ containerId: CONTAINER, sessionId: SESSION, fact: networkFact() });
  store.recordActivityFact({ containerId: CONTAINER, sessionId: SESSION, fact: fileFact() });

  const byCall = store.activityFactsForCalls(['call_net', 'call_file', 'call_missing'], { sessionId: SESSION });
  assert.deepEqual([...byCall.keys()].sort(), ['call_file', 'call_net']);

  const [net] = byCall.get('call_net');
  assert.equal(net.kind, 'network');
  assert.equal(net.subject, 'example.com:443', 'the host the program asked for, not the bare IP');
  assert.equal(net.effect, 'connect');
  assert.equal(net.pid, 4242);
  assert.equal(net.process, 'curl');
  assert.equal(net.call_id, 'call_net');
  assert.equal(net.timestamp, new Date(1_700_000_001_000).toISOString());

  const [file] = byCall.get('call_file');
  assert.equal(file.kind, 'file');
  assert.equal(file.subject, '/workspace/app.py');
  assert.equal(file.path, '/workspace/app.py');
  assert.equal(file.effect, 'read');
  assert.equal(file.intent, 'read', 'the file policy reads the intent of an attempted access');
}));

test('a fact that grew replaces its row instead of duplicating it', () => withStore((store) => {
  store.recordActivityFact({ containerId: CONTAINER, sessionId: SESSION, fact: networkFact() });
  store.recordActivityFact({ containerId: CONTAINER, sessionId: SESSION, fact: networkFact({ count: 7, effect: 'connect', port: 443 }) });

  const rows = store.db.prepare('SELECT count(*) n FROM activity_facts').get();
  assert.equal(rows.n, 1, 'the viewer re-serves a grown fact under a new id with the same fact_id');
  const [net] = store.activityFactsForCalls(['call_net'], { sessionId: SESSION }).get('call_net');
  assert.equal(net.count, 7, 'the latest body wins');
}));

test('facts are scoped to the session or sandbox the reader asks for', () => withStore((store) => {
  store.recordActivityFact({ containerId: CONTAINER, sessionId: SESSION, fact: networkFact() });
  assert.equal(store.activityFactsForCalls(['call_net'], { sessionId: 'rtp-' + '9'.repeat(32) }).size, 0);
  assert.equal(store.activityFactsForCalls(['call_net'], { sessionId: CONTAINER }).size, 1, 'the container id matches too');
  assert.equal(store.activityFactsForCalls([], { sessionId: SESSION }).size, 0, 'no call ids means no query');
}));

test('a fact without a call id is stored but never joins to a call', () => withStore((store) => {
  assert.equal(store.recordActivityFact({ containerId: CONTAINER, sessionId: SESSION, fact: networkFact({ call_id: null }) }), 'net-1');
  assert.equal(store.db.prepare('SELECT count(*) n FROM activity_facts').get().n, 1);
  assert.equal(store.activityFactsForCalls(['call_net'], { sessionId: SESSION }).size, 0);
}));

test("a fact's command line is redacted like any other recorded text", () => withStore((store) => {
  const aws = `${'AK' + 'IA'}IOSFODNN7EXAMPLE`;
  store.recordActivityFact({ containerId: CONTAINER, sessionId: SESSION, fact: networkFact({ command: `AWS_ACCESS_KEY_ID=${aws} aws s3 ls` }) });
  const body = store.db.prepare('SELECT body_json FROM activity_facts').get().body_json;
  assert.ok(!body.includes(aws), 'the key reached the database');
  assert.match(body, /\[REDACTED:aws_access_key_id\]/);
}));

test('a malformed fact is ignored rather than stored or thrown', () => withStore((store) => {
  assert.equal(store.recordActivityFact({}), null);
  assert.equal(store.recordActivityFact({ containerId: CONTAINER, fact: null }), null);
  assert.equal(store.recordActivityFact({ containerId: CONTAINER, fact: { kind: 'network' } }), null, 'no fact_id');
  assert.equal(store.recordActivityFact({ containerId: CONTAINER, fact: { fact_id: 'x' } }), null, 'no kind');
  assert.equal(store.recordActivityFact({ containerId: CONTAINER, fact: { fact_id: 'x', kind: 'network', first_ns: 'nope', last_ns: 'nope' } }), null, 'unreadable time');
  assert.equal(store.recordActivityFact({ containerId: '', fact: networkFact() }), null, 'no container');
  assert.equal(store.db.prepare('SELECT count(*) n FROM activity_facts').get().n, 0);
}));

test('a local trace carries its facts into call verification, network destinations and OTLP events', () => withStore(async (store) => {
  const at = Date.now();
  store.recordExchange({
    event_type: 'model.exchange', span_id: 'ex_facts_1', trace_id: 'ex_facts_1', session_id: SESSION,
    session_started_at: new Date(at - 1000).toISOString(), provider: 'anthropic', route: '/v1/messages', method: 'POST',
    timestamp: new Date(at).toISOString(), completed_at: new Date(at + 100).toISOString(), metrics: {},
    request: { headers: {}, bytes: 1, sha256: 'a', payload: { model: 'm', input: [{ role: 'user', type: 'message', content: 'fetch it' }] } },
    response: { status: 200, headers: {}, bytes: 2, sha256: 'b', payload: { output: [{ type: 'function_call', call_id: 'call_net', name: 'bash', arguments: '{"command":"curl https://example.com"}' }] } },
  });
  // The trace's rtp- session is its scope, which is what the forwarder
  // stamps facts with (the project id it discovers them under).
  store.recordActivityFact({ containerId: CONTAINER, sessionId: SESSION, fact: networkFact() });

  const [trace] = await readTraces(store, { includeHistory: true, includeActivity: true });
  const call = trace.callVerifications.find((entry) => entry.call_id === 'call_net');
  assert.deepEqual(call.network, ['example.com:443']);
  assert.equal(call.activity.length, 1);
  assert.equal(call.activity[0].kind, 'network');

  const spans = JSON.parse(formatTraceOtlp(trace)).resourceSpans[0].scopeSpans[0].spans;
  const tool = spans.find((span) => span.name.startsWith('execute_tool'));
  const event = tool.events.find((entry) => entry.name === 'runtime.network');
  assert.ok(event, 'the OTLP export carries the fact as a runtime.network event');
  assert.equal(event.attributes.find((a) => a.key === 'raytrace.activity.subject').value.stringValue, 'example.com:443');
}));
