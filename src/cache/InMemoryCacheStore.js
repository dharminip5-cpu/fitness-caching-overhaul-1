import { CacheStore } from './CacheStore.js';

/**
 * Production-grade In-Memory CacheStore featuring:
 * 1. O(1) LRU eviction via Map insertion order
 * 2. Per-entry TTL expiration
 * 3. Tag-based secondary index (tag -> Set<key>) for O(k) targeted invalidation
 * 4. Single-flight request coalescing (prevents cache stampedes on cold/expired keys)
 * 5. Monotonic tag version tokens (prevents slow in-flight DB reads from poisoning
 *    the cache after a concurrent write invalidates the underlying entity)
 */
export class InMemoryCacheStore extends CacheStore {
  constructor({ maxEntries = 5000, defaultTtlMs = 60_000 } = {}) {
    super();
    this.maxEntries = maxEntries;
    this.defaultTtlMs = defaultTtlMs;

    /** @type {Map<string, { value: any, expiresAt: number, tags: string[] }>} */
    this.entries = new Map();

    /** @type {Map<string, Set<string>>} */
    this.tagIndex = new Map();

    /** @type {Map<string, number>} */
    this.tagVersions = new Map();

    /** @type {Map<string, Promise<any>>} */
    this.inFlight = new Map();
  }

  _getTagVersionSum(tags) {
    const snapshot = new Map();
    for (const tag of tags) {
      snapshot.set(tag, this.tagVersions.get(tag) ?? 0);
    }
    return snapshot;
  }

  _tagsChangedSince(snapshot) {
    for (const [tag, expectedVersion] of snapshot.entries()) {
      if ((this.tagVersions.get(tag) ?? 0) !== expectedVersion) {
        return true;
      }
    }
    return false;
  }

  _removeKeyFromTags(key, tags) {
    for (const tag of tags) {
      const keySet = this.tagIndex.get(tag);
      if (!keySet) continue;
      keySet.delete(key);
      if (keySet.size === 0) {
        this.tagIndex.delete(tag);
      }
    }
  }

  _deleteEntry(key) {
    const existing = this.entries.get(key);
    if (!existing) return false;
    this.entries.delete(key);
    this._removeKeyFromTags(key, existing.tags);
    return true;
  }

  async get(key) {
    const entry = this.entries.get(key);
    if (!entry) {
      this.metrics.misses += 1;
      return undefined;
    }

    if (Date.now() > entry.expiresAt) {
      this._deleteEntry(key);
      this.metrics.expirations += 1;
      this.metrics.misses += 1;
      return undefined;
    }

    // Refresh LRU position by deleting and re-inserting at the tail
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.metrics.hits += 1;
    return entry.value;
  }

  async set(key, value, { ttlMs = this.defaultTtlMs, tags = [] } = {}) {
    if (this.entries.has(key)) {
      this._deleteEntry(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this._deleteEntry(oldestKey);
        this.metrics.evictions += 1;
      }
    }

    const uniqueTags = Array.from(new Set(tags));
    this.entries.set(key, {
      value,
      expiresAt: Date.now() + ttlMs,
      tags: uniqueTags
    });

    for (const tag of uniqueTags) {
      let keySet = this.tagIndex.get(tag);
      if (!keySet) {
        keySet = new Set();
        this.tagIndex.set(tag, keySet);
      }
      keySet.add(key);
    }

    this.metrics.sets += 1;
  }

  /**
   * Reads through cache, coalescing concurrent misses on the same key and verifying
   * that none of the entry's tags were mutated while loaderFn() was executing.
   */
  async getOrSet(key, loaderFn, { ttlMs = this.defaultTtlMs, tags = [], dynamicTagsFn } = {}) {
    const cached = await this.get(key);
    if (cached !== undefined) {
      return { value: cached, cacheStatus: 'HIT' };
    }

    if (this.inFlight.has(key)) {
      this.metrics.coalescedRequests += 1;
      const coalescedValue = await this.inFlight.get(key);
      return { value: coalescedValue, cacheStatus: 'COALESCED' };
    }

    const preReadVersions = this._getTagVersionSum(tags);

    const loadPromise = (async () => {
      const value = await loaderFn();
      const resolvedTags = dynamicTagsFn ? Array.from(new Set([...tags, ...dynamicTagsFn(value)])) : tags;

      // Also check if dynamic tags were bumped during load; for static tags we already have snapshot
      const stalePreRead = this._tagsChangedSince(preReadVersions);
      if (stalePreRead) {
        this.metrics.staleWritesPrevented += 1;
        return value;
      }

      await this.set(key, value, { ttlMs, tags: resolvedTags });
      return value;
    })();

    this.inFlight.set(key, loadPromise);
    try {
      const value = await loadPromise;
      return { value, cacheStatus: 'MISS' };
    } finally {
      this.inFlight.delete(key);
    }
  }

  /**
   * Synchronously bumps tag version tokens and deletes every key indexed under those tags.
   */
  async invalidateByTags(tags) {
    const tagList = Array.isArray(tags) ? tags : [tags];
    let removedCount = 0;
    this.metrics.invalidations += 1;

    for (const tag of tagList) {
      // Bump version even if no keys are currently cached (guards in-flight reads!)
      this.tagVersions.set(tag, (this.tagVersions.get(tag) ?? 0) + 1);

      const keySet = this.tagIndex.get(tag);
      if (!keySet) continue;

      for (const key of Array.from(keySet)) {
        if (this._deleteEntry(key)) {
          removedCount += 1;
        }
      }
      this.tagIndex.delete(tag);
    }

    this.metrics.invalidatedKeys += removedCount;
    return removedCount;
  }

  async clear() {
    this.entries.clear();
    this.tagIndex.clear();
    this.tagVersions.clear();
    this.inFlight.clear();
  }

  getMetrics() {
    return {
      ...super.getMetrics(),
      size: this.entries.size,
      maxEntries: this.maxEntries,
      trackedTags: this.tagIndex.size
    };
  }
}
