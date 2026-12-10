import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { NightWatch } from '../src/watch.js';

const night = JSON.parse(fs.readFileSync(new URL('../fixtures/Night_Watch_Night_0.json', import.meta.url)));
const eventOfType = type => structuredClone(night.deliveries.find(entry => entry.event.type === type).event);
const normal = { decision: 'APPROVE', reason: 'NONE' };

function makeRule(condition, id = 'R-1') {
  return {
    id, priority: 1, enabled: true,
    text: `If ${condition}, then decline it as mule activity and keep checking the rest.`
  };
}

function startWith(rules, fallback = normal) {
  const start = eventOfType('SESSION_START');
  start.config.rules = { version: 'test', default: fallback, rules };
  return start;
}

function transfer(seq = 2) {
  return { ...eventOfType('TRANSFER'), seq };
}

async function decideOne(condition, edit = {}) {
  const watch = new NightWatch();
  const start = await watch.decide(startWith([makeRule(condition)]));
  assert.equal(start.status, 200, condition);
  const response = await watch.decide({ ...transfer(), ...edit });
  assert.equal(response.status, 200);
  return response.body;
}

const cases = [
  ['the rail is not equal to RTGS', {}, true],
  ['the rail is something other than RTGS', {rail:'RTGS'}, false],
  ['the transfer is sent by RTGS', {rail:'RTGS'}, true],
  ['the transfer is sent by RTGS', {}, false],
  ['the amount is at least 17001 Taka', {}, false],
  ['the amount is at least 15000 Taka', {}, true],
  ['it is not the case that the rail is RTGS', {}, true],
  ['it is not the case that both the rail is NPSB and the amount is at least 15000 Taka', {}, false],
  ['it is not the case that either the rail is RTGS or the rail is BEFTN', {}, true],
  ['the rail is one of these: RTGS, NPSB', {}, true],
  ['the rail is one of these: RTGS, BEFTN', {}, false],
  ['the rail is none of these: RTGS, BEFTN', {}, true],
  ['the memo is none of these: "TEST"', {memo:null}, false],
  ['the memo is none of these: the number 7, "Cash"', {memo:'cash'}, true],
  ['the memo is one of these: "Cash", "A, B", "and decline it"', {memo:'A, B'}, true],
  ['the memo is one of these: "Cash", "A, B"', {memo:'cash'}, false],
  ['the memo contains any of these, ignoring case: ["", "নগদ"]', {memo:'abc'}, true],
  ['the rail is one of these: RTGS, NPSB and the amount is less than 50', {}, false],
  ['all of an empty list of conditions are met, which is always true', {}, true],
  ['any one of an empty list of conditions is met, which is never true', {}, false],
  ['the rail is one of an empty list of values, which is never true', {}, false],
  ['the rail is none of an empty list of values, which is always true', {}, true],
  ['all of these: the rail is NPSB, the amount is at least 10 Taka, and the memo is missing or null', {memo:null}, true],
  ['any one of these: the rail is RTGS, the amount is less than 5 Taka, or the memo is missing or null', {}, false],
  ['it is not the case that it is not the case that the rail is NPSB', {}, true]
];
for (const [condition, edit, matched] of cases) {
  test(`${condition} with ${JSON.stringify(edit)}`, async () => {
    const body = await decideOne(condition, edit);
    assert.equal(body.decision, matched ? 'DECLINE' : 'APPROVE');
    assert.deepEqual(body.matched_rules, matched ? ['R-1'] : []);
  });
}

test('unknown event type returns 400 UNKNOWN_TYPE without consuming its sequence', async () => {
  const watch = new NightWatch();
  await watch.decide(startWith([]));
  await assert.rejects(watch.decide({...transfer(), type:'UNKNOWN_EVENT'}), {status:400, code:'UNKNOWN_TYPE'});
  assert.equal((await watch.decide(transfer())).body.decision, 'APPROVE');
});

test('equal-priority IDs use code-point ordering', async () => {
  const watch = new NightWatch();
  const ids = ['a', '😀', 'Z', '\uE001'];
  await watch.decide(startWith(ids.map(id => makeRule('the rail is NPSB', id))));
  assert.deepEqual((await watch.decide(transfer())).body.matched_rules, ['Z', 'a', '\uE001', '😀']);
});

test('failed start retains its default, duplicates replay the error, and a valid update replaces it', async () => {
  const watch = new NightWatch();
  const start = startWith([makeRule('unrecognized condition')], {decision:'HOLD', reason:'ACCOUNT_TAKEOVER'});
  for (const delivery of [start, structuredClone(start)]) {
    assert.deepEqual(await watch.decide(delivery), {status:422, body:{error:'COMPILATION_FAILED'}});
  }
  const result = await watch.decide(transfer());
  assert.equal(result.body.decision, 'HOLD');
  assert.deepEqual(result.body.reason_codes, ['ACCOUNT_TAKEOVER']);
  assert.deepEqual(result.body.matched_rules, []);
  assert.equal(result.body.balance_after, 65000);

  const update = eventOfType('RULES_UPDATE');
  update.seq = 3;
  update.ts = update.received_at = '2026-12-10T23:21:00+06:00';
  update.rules = startWith([makeRule('the transfer is sent by NPSB')]).config.rules;
  assert.equal((await watch.decide(update)).body.decision, 'ACK');
  const next = transfer(4);
  next.ts = next.received_at = '2026-12-10T23:22:00+06:00';
  assert.equal((await watch.decide(next)).body.decision, 'DECLINE');
});

test('failed update leaves the prior active rules in place', async () => {
  const watch = new NightWatch();
  await watch.decide(startWith([makeRule('the transfer is sent by NPSB')]));
  const update = eventOfType('RULES_UPDATE');
  update.seq = 2;
  update.rules = startWith([makeRule('unrecognized condition')]).config.rules;
  assert.equal((await watch.decide(update)).status, 422);
  assert.deepEqual((await watch.decide(transfer(3))).body.matched_rules, ['R-1']);
});
