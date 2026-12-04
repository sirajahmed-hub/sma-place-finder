/**
 * Run with: npm test
 *
 * 3 December 2026: an "all places" search for Karachi spent 91 s finding
 * places, most of it waiting on Wikidata (timed out after 45 s, then again on
 * a retry) and a busy Overpass, after Nominatim had already answered.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { beforeDeadline } from './search.ts';

const after = (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms));

describe('beforeDeadline', () => {
  it('gives the answer when it comes in time', async () => {
    assert.equal(await beforeDeadline(after(5, 'places'), Date.now() + 1_000), 'places');
  });

  it('gives up on a source that is still busy at the deadline', async () => {
    const started = Date.now();
    assert.equal(await beforeDeadline(after(5_000, 'late'), started + 30), null);
    assert.ok(Date.now() - started < 1_000, 'returned at the deadline, not when the source answered');
  });

  it('takes an answer already in hand even when the deadline has passed', async () => {
    assert.equal(await beforeDeadline(Promise.resolve('ready'), Date.now() - 1_000), 'ready');
  });

  it('passes a failure on rather than calling it late', async () => {
    await assert.rejects(beforeDeadline(Promise.reject(new Error('refused')), Date.now() + 1_000), /refused/);
  });
});
