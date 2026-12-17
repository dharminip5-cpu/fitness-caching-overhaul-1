/**
 * Abstract CacheStore contract and shared telemetry structure.
 * Both InMemoryCacheStore and RedisCacheStore implement this interface.
 */
export class CacheStore {
  constructor() {
    this.metrics = {
      hits: 0,
      misses: 0,
      sets: 0,
      invalidations: 0,
      invalidatedKeys: 0,
      evictions: 0,
      expirations: 0,
      coalescedRequests: 0,
      staleWritesPrevented: 0
    };
  }

  /** @returns {Promise<any|undefined>} */
  async get(_key) {
    throw new Error('Not implemented');
  }

  /** @returns {Promise<void>} */
  async set(_key, _value, _options = {}) {
    throw new Error('Not implemented');
  }

  /**
   * Cache-aside helper with stampede coalescing and version-token anti-stale protection.
   */
  async getOrSet(_key, _loaderFn, _options = {}) {
    throw new Error('Not implemented');
  }

  /**
   * Invalidates all keys associated with any of the provided tags.
   * @returns {Promise<number>} Count of invalidated cache keys
   */
  async invalidateByTags(_tags) {
    throw new Error('Not implemented');
  }

  async clear() {
    throw new Error('Not implemented');
  }

  getMetrics() {
    const totalReads = this.metrics.hits + this.metrics.misses;
    return {
      ...this.metrics,
      totalReads,
      hitRate: totalReads > 0 ? Number(((this.metrics.hits / totalReads) * 100).toFixed(2)) : 0
    };
  }

  resetMetrics() {
    for (const k of Object.keys(this.metrics)) {
      this.metrics[k] = 0;
    }
  }
}
