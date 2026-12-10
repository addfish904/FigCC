import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { retryPreflight } from '../bridge/preflight-retry.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// Runs scheduled callbacks on the next tick and records the requested delays,
// so the retry schedule can be checked without waiting minutes.
function fakeScheduler() {
  const delays = [];
  const schedule = (fn, delay) => {
    delays.push(delay);
    setImmediate(fn);
  };
  return { delays, schedule };
}

function settle() {
  return new Promise((resolve) => setTimeout(resolve, 50));
}

test('a preflight that fails at startup keeps retrying until it comes up', async () => {
  let calls = 0;
  let ready = false;
  const events = [];
  const { delays, schedule } = fakeScheduler();
  retryPreflight({
    name: 'Claude',
    ensure: async () => {
      calls += 1;
      // The catalog times out twice -- as right after logon -- then succeeds.
      if (calls < 3) throw new Error('Claude model catalog timed out.');
      ready = true;
    },
    isReady: () => ready,
    onReady: (event) => events.push(['ready', event]),
    onGiveUp: (event) => events.push(['gave up', event]),
    delays: [10, 20, 30, 40],
    schedule,
  });
  await settle();
  assert.equal(calls, 3);
  assert.deepEqual(delays, [10, 20, 30]);
  assert.deepEqual(events, [['ready', { name: 'Claude', attempt: 3 }]]);
});

test('retrying stops after the schedule runs out instead of probing forever', async () => {
  let calls = 0;
  const events = [];
  const { schedule } = fakeScheduler();
  retryPreflight({
    name: 'Codex',
    ensure: async () => {
      calls += 1;
      throw new Error('Codex CLI was not found.');
    },
    isReady: () => false,
    onReady: () => events.push('ready'),
    onGiveUp: ({ attempts }) => events.push(`gave up after ${attempts}`),
    delays: [10, 20, 30],
    schedule,
  });
  await settle();
  assert.equal(calls, 3);
  assert.deepEqual(events, ['gave up after 3']);
});

test('a provider that came up some other way is not retried', async () => {
  let calls = 0;
  const { schedule } = fakeScheduler();
  retryPreflight({
    name: 'Claude',
    ensure: async () => { calls += 1; },
    isReady: () => true,
    delays: [10],
    schedule,
  });
  await settle();
  assert.equal(calls, 0);
});

test('the bridge retries failed preflights and tells connected panels', async () => {
  const server = await readFile(path.join(root, 'bridge', 'server.js'), 'utf8');
  assert.ok(server.includes("import { retryPreflight } from './preflight-retry.js';"));
  assert.ok(server.includes("if (!claudeProvider) {\n  retryPreflight({ name: 'Claude'"));
  assert.ok(server.includes("if (!codex?.started) {\n  retryPreflight({ name: 'Codex'"));
  // One builder for the ready payload, so a retry's broadcast cannot drift
  // from what a fresh connection receives.
  assert.equal(server.match(/type: 'bridge\.ready'/g).length, 1);
  assert.ok(server.includes('if (socket.figcodexAuthenticated) send(socket, readyMessage());'));
});
