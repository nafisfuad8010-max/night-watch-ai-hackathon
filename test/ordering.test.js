import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { NightWatch, HttpError } from '../src/watch.js';

const fixture = JSON.parse(fs.readFileSync(new URL('../fixtures/Night_Watch_Night_0.json', import.meta.url)));
const event = seq => structuredClone(fixture.deliveries.find(d => d.event.seq === seq).event);

test('buffers an out-of-order wave and processes it by sequence number', async () => {
  const watch = new NightWatch();
  await watch.decide(event(1));
  await watch.decide(event(2));
  const fourth = watch.decide(event(4));
  const third = watch.decide(event(3));
  assert.deepEqual((await third).body, { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] });
  assert.deepEqual((await fourth).body, { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] });
  assert.equal((await watch.decide(event(5))).status, 200);
});

test('returns the original response for an exact duplicate', async () => {
  const watch = new NightWatch();
  await watch.decide(event(1));
  await watch.decide(event(2));
  const original = await watch.decide(event(3));
  assert.deepEqual(await watch.decide(event(3)), original);
  const changed = event(3);
  changed.geo = 'Rajshahi';
  await assert.rejects(() => watch.decide(changed), error => error instanceof HttpError && error.status === 409 && error.code === 'PAYLOAD_MISMATCH');
});

test('gives up a missing slot after the configured timeout and rejects its late arrival', async () => {
  const watch = new NightWatch();
  const start = event(1);
  start.config.gap_timeout_ms = 5;
  await watch.decide(start);
  const response = await watch.decide(event(3));
  assert.equal(response.status, 200);
  await assert.rejects(() => watch.decide(event(2)), error => error instanceof HttpError && error.status === 409 && error.code === 'STALE_SEQ');
});
