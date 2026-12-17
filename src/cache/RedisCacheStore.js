import { CacheStore } from './CacheStore.js';

/**
 * Distributed Redis CacheStore Adapter.
 * Uses Redis Sets (`tag:{name}`) for O(k) targeted invalidation and a Lua script
 * for atomic multi-tag version bumps + key deletion across multi-instance API fleets.
 *
 * Accepts any Redis client (e.g. `redis` / `ioredis`) implementing:
 *   get, set, del, sadd, smembers, incr, eval
 */
const ATOMIC_TAG_INVALIDATE_LUA = `
local deleted = 0
for i, tagKey in ipairs(KEYS) do
  local verKey = "ver:" .. tagKey
  redis.call("INCR", verKey)
  local members = redis.call("SMEMBERS", tagKey)
  if #members > 0 then
    deleted = deleted + redis.call("DEL", unpack(members))
  end
  redis.call("DEL", tagKey)
end
return deleted
`;

export class RedisCacheStore extends CacheStore {
  constructor(redisClient, { prefix = 'pranapulse:', defaultTtlMs = 60_000 } = {}) {
    super();
    if (!redisClient) {
      throw new Error('RedisCacheStore requires a connected redisClient instance');
    }
    this.redis = redisClient;
    this.prefix = prefix;
    this.defaultTtlMs = defaultTtlMs;
    this.localInFlight = new Map();
  }

  _k(key) {
    return `${this.prefix}${key}`;
  }

  _tagKey(tag) {
    return `${this.prefix}tag:${tag}`;
  }

  async get(key) {
    const raw = await this.redis.get(this._k(key));
    if (raw == null) {
      this.metrics.misses += 1;
      return undefined;
    }
    this.metrics.hits += 1;
    return JSON.parse(raw);
  }

  async set(key, value, { ttlMs = this.defaultTtlMs, tags = [] } = {}) {
    const fullKey = this._k(key);
    const ttlSeconds = Math.max(1, Math.ceil(ttlMs / 1000));
    await this.redis.set(fullKey, JSON.stringify(value), { EX: ttlSeconds });

    for (const tag of new Set(tags)) {
      const tKey = this._tagKey(tag);
      await this.redis.sAdd(tKey, fullKey);
      // Tag index expires slightly after the longest entry to prevent orphan sets
      await this.redis.expire(tKey, ttlSeconds + 60);
    }
    this.metrics.sets += 1;
  }

  async _getTagVersions(tags) {
    const snapshot = new Map();
    for (const tag of tags) {
      const ver = await this.redis.get(`ver:${this._tagKey(tag)}`);
      snapshot.set(tag, ver ? Number.parseInt(ver, 10) : 0);
    }
    return snapshot;
  }

  async getOrSet(key, loaderFn, { ttlMs = this.defaultTtlMs, tags = [], dynamicTagsFn } = {}) {
    const cached = await this.get(key);
    if (cached !== undefined) {
      return { value: cached, cacheStatus: 'HIT' };
    }

    if (this.localInFlight.has(key)) {
      this.metrics.coalescedRequests += 1;
      const coalescedValue = await this.localInFlight.get(key);
      return { value: coalescedValue, cacheStatus: 'COALESCED' };
    }

    const preReadVersions = await this._getTagVersions(tags);

    const loadPromise = (async () => {
      const value = await loaderFn();
      const postReadVersions = await this._getTagVersions(tags);

      for (const [tag, expected] of preReadVersions.entries()) {
        if (postReadVersions.get(tag) !== expected) {
          this.metrics.staleWritesPrevented += 1;
          return value;
        }
      }

      const resolvedTags = dynamicTagsFn ? Array.from(new Set([...tags, ...dynamicTagsFn(value)])) : tags;
      await this.set(key, value, { ttlMs, tags: resolvedTags });
      return value;
    })();

    this.localInFlight.set(key, loadPromise);
    try {
      const value = await loadPromise;
      return { value, cacheStatus: 'MISS' };
    } finally {
      this.localInFlight.delete(key);
    }
  }

  async invalidateByTags(tags) {
    const tagKeys = (Array.isArray(tags) ? tags : [tags]).map((t) => this._tagKey(t));
    if (tagKeys.length === 0) return 0;

    this.metrics.invalidations += 1;
    const deleted = await this.redis.eval(ATOMIC_TAG_INVALIDATE_LUA, { keys: tagKeys, arguments: [] });
    this.metrics.invalidatedKeys += Number(deleted || 0);
    return Number(deleted || 0);
  }

  async clear() {
    this.localInFlight.clear();
  }
}
