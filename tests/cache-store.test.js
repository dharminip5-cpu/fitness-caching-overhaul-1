import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryCacheStore } from '../src/cache/InMemoryCacheStore.js';

test('InMemoryCacheStore: LRU eviction removes least-recently-used entry', async () => {
  const cache = new InMemoryCacheStore({ maxEntries: 2, defaultTtlMs: 10_000 });
  await cache.set('k1', 'v1', { tags: ['t1'] });
  await cache.set('k2', 'v2', { tags: ['t2'] });

  // Touch k1 so k2 becomes least recently used
  assert.equal(await cache.get('k1'), 'v1');

  await cache.set('k3', 'v3', { tags: ['t3'] });
  assert.equal(await cache.get('k1'), 'v1');
  assert.equal(await cache.get('k2'), undefined);
  assert.equal(await cache.get('k3'), 'v3');
  assert.equal(cache.getMetrics().evictions, 1);
});

test('InMemoryCacheStore: TTL expiration evicts expired entry on read', async () => {
  const cache = new InMemoryCacheStore({ maxEntries: 10, defaultTtlMs: 25 });
  await cache.set('short', { ok: true }, { ttlMs: 25, tags: ['ttl'] });
  assert.deepEqual(await cache.get('short'), { ok: true });

  await new Promise((r) => setTimeout(r, 45));
  assert.equal(await cache.get('short'), undefined);
  assert.equal(cache.getMetrics().expirations, 1);
});

test('InMemoryCacheStore: Single-flight coalescing prevents cache stampede', async () => {
  const cache = new InMemoryCacheStore({ maxEntries: 100, defaultTtlMs: 10_000 });
  let dbCalls = 0;

  const loader = async () => {
    dbCalls += 1;
    await new Promise((r) => setTimeout(r, 30));
    return { schedule: ['class-1', 'class-2'] };
  };

  const results = await Promise.all(
    Array.from({ length: 25 }, () =>
      cache.getOrSet('schedule:studio-01:2026-12-15', loader, { tags: ['schedule:studio-01:2026-12-15'] })
    )
  );

  assert.equal(dbCalls, 1);
  assert.equal(results.filter((r) => r.cacheStatus === 'MISS').length, 1);
  assert.equal(results.filter((r) => r.cacheStatus === 'COALESCED').length, 24);
  assert.equal(cache.getMetrics().coalescedRequests, 24);
});

test('InMemoryCacheStore: Version-token guard prevents stale in-flight read from poisoning cache', async () => {
  const cache = new InMemoryCacheStore({ maxEntries: 100, defaultTtlMs: 10_000 });
  let dbValue = 'OLD_SPOTS_5';

  // Start a slow DB read while tag is invalidated mid-flight
  const slowReadPromise = cache.getOrSet(
    'schedule:studio-01:2026-12-15',
    async () => {
      const snapshot = dbValue;
      await new Promise((r) => setTimeout(r, 40));
      return snapshot;
    },
    { tags: ['schedule:studio-01:2026-12-15'] }
  );

  // Concurrent write occurs 10ms after read started
  await new Promise((r) => setTimeout(r, 10));
  dbValue = 'FRESH_SPOTS_4';
  await cache.invalidateByTags(['schedule:studio-01:2026-12-15']);

  await slowReadPromise;

  // Cache MUST NOT contain OLD_SPOTS_5; next read must load FRESH_SPOTS_4
  assert.equal(cache.getMetrics().staleWritesPrevented, 1);
  const nextRead = await cache.getOrSet(
    'schedule:studio-01:2026-12-15',
    async () => dbValue,
    { tags: ['schedule:studio-01:2026-12-15'] }
  );
  assert.equal(nextRead.cacheStatus, 'MISS');
  assert.equal(nextRead.value, 'FRESH_SPOTS_4');
});
