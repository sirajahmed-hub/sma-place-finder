/**
 * Run with: npm test
 *
 * 3 December 2026: Openverse's Cloudflare front answered every request with
 * 429 and "Retry-After: 110". Each place slept 15 s on it and retried, every
 * lookup slot ended up asleep, and a photo search took 110 s instead of 35.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { fetchJson, resetHttpPolicy } from './http.ts';

const realFetch = globalThis.fetch;
let sent = [];

function answerWith(status, headers = {}) {
  globalThis.fetch = async (url) => {
    sent.push(String(url));
    return new Response(status === 200 ? '{"ok":true}' : 'rate limited', { status, headers });
  };
}

beforeEach(() => {
  sent = [];
  resetHttpPolicy();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  resetHttpPolicy();
});

describe('a host that asks for a long pause', () => {
  it('fails a request that will not wait that long at once, without retrying', async () => {
    answerWith(429, { 'Retry-After': '110' });
    const started = Date.now();
    await assert.rejects(
      fetchJson('https://photos.example/search?q=1', { retries: 1, maxWaitMs: 2_000 }),
      (error) => error.status === 429,
    );
    assert.equal(sent.length, 1);
    assert.ok(Date.now() - started < 2_000, 'did not sleep before giving up');
  });

  it('sends nothing more to that host until the pause is over', async () => {
    answerWith(429, { 'Retry-After': '110' });
    await assert.rejects(fetchJson('https://photos.example/search?q=1', { retries: 1, maxWaitMs: 2_000 }));
    answerWith(200);
    sent = [];
    await assert.rejects(
      fetchJson('https://photos.example/search?q=2', { retries: 1, maxWaitMs: 2_000 }),
      /asked for a pause of 1\d\d s/,
    );
    assert.equal(sent.length, 0);
  });

  it('leaves other hosts alone', async () => {
    answerWith(429, { 'Retry-After': '110' });
    await assert.rejects(fetchJson('https://photos.example/search?q=1', { retries: 1, maxWaitMs: 2_000 }));
    answerWith(200);
    assert.deepEqual(await fetchJson('https://other.example/search?q=1', { maxWaitMs: 2_000 }), { ok: true });
  });

  it('still retries a request that will wait, after a short pause', async () => {
    let calls = 0;
    globalThis.fetch = async (url) => {
      sent.push(String(url));
      calls += 1;
      return calls === 1
        ? new Response('busy', { status: 429, headers: { 'Retry-After': '1' } })
        : new Response('{"ok":true}', { status: 200 });
    };
    assert.deepEqual(await fetchJson('https://photos.example/search?q=1', { retries: 1, maxWaitMs: 2_000 }), { ok: true });
    assert.equal(sent.length, 2);
  });
});
