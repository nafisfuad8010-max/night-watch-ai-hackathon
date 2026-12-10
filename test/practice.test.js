import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { NightWatch } from '../src/watch.js';

const practice = JSON.parse(fs.readFileSync(new URL('../fixtures/Night_Watch_Night_0.json', import.meta.url)));

test('replays the supplied Night 0 responses exactly', async () => {
  const watch = new NightWatch();
  for (const delivery of practice.deliveries) {
    const actual = await watch.decide(delivery.event);
    assert.equal(actual.status, delivery.status, `seq ${delivery.event.seq}`);
    assert.deepEqual(actual.body, delivery.body, `seq ${delivery.event.seq}`);
  }
});
