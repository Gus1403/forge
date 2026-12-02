import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncTaskSamples, taskStore } from '../../web/src/components/tasks.ts';

test('sidebar task samples from 22 cards in two tabs make no task HTTP requests', () => {
  const cards = Array.from({ length: 22 }, (_, index) => ({ id: `sample-${index}`, tasks: [{ id: `job-${index}`, kind: 'agent', status: 'running', label: `Job ${index}`, toolEventId: null, startedAt: '2026-11-19T00:00:00Z', elapsedMs: 0, outputBytes: null, childId: null }] }));
  let requests = 0;
  const original = globalThis.fetch;
  globalThis.fetch = () => { requests++; throw new Error('task request'); };
  try {
    syncTaskSamples(cards, 'sample-0');
    syncTaskSamples(cards, 'sample-1');
    assert.equal(requests, 0);
    assert.equal(taskStore.get('sample-21')?.[0].label, 'Job 21');
  } finally { globalThis.fetch = original; }
});
