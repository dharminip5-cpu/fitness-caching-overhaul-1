# Caching Layer Overhaul — Fitness (`PranaPulse` Gym & Yoga Chain)

**Stage 3 · System Design & Performance**  
**Stack:** Node.js (v26 ESM), SQLite (`node:sqlite` WAL), In-Memory Tag-Indexed Cache + Pluggable Redis Adapter, `en`/`hi`/`gu` i18n Engine, Artillery Load Testing

---

## 1. Problem Statement & Hot Screens

`PranaPulse` operates a chain of 12 gyms and yoga studios across India. During morning and evening booking rushes, the three highest-traffic read screens suffer severe latency and database CPU contention because every request executes multi-table relational `JOIN`s and `COUNT`/`SUM` aggregations across thousands of classes and tens of thousands of bookings:

1. **Studio Class Schedule & Live Spots** (`GET /api/v1/studios/:studioId/schedule?date=YYYY-MM-DD`) — ~50% of all read traffic; aggregates confirmed bookings and waitlist counts per class alongside instructor and studio floor occupancy.
2. **Member Dashboard & Upcoming Bookings** (`GET /api/v1/members/:memberId/dashboard`) — ~25% of read traffic; joins active/waitlisted bookings with class schedules, instructors, studio metadata, and membership credit balances.
3. **Studio Directory & Live Occupancy** (`GET /api/v1/studios` and `GET /api/v1/studios/:studioId`) — ~20% of read traffic; computes live headcount percentages and daily class/booking counts across all 12 branches.

At the same time, ~5% of traffic mutates state (booking classes, cancelling + auto-promoting waitlists, updating class capacities/cancellations, and gym floor check-ins/check-outs), where **serving stale availability or booking status is unacceptable**.

**Special Constraint:** Full English (`en`), Hindi (`hi`), and Gujarati (`gu`) localisation from day one with **zero hard-coded user-facing strings**.

---

## 2. System Architecture

```mermaid
flowchart LR
    C["Mobile / Web Clients<br/>(?lang=en|hi|gu / Accept-Language)"] --> HTTP["Node.js HTTP API<br/>src/server.js"]
    HTTP --> I18N_NEG["Locale Negotiator<br/>src/i18n/translator.js"]
    I18N_NEG --> SVC["FitnessService<br/>src/services/fitnessService.js"]

    subgraph CACHE["Caching Layer (CacheStore Contract)"]
        direction TB
        MEM["InMemoryCacheStore<br/>- O(1) LRU + TTL<br/>- Tag Index (tag -> Set&lt;key&gt;)<br/>- Single-Flight Coalescing<br/>- Version-Token Race Guard"]
        RED["RedisCacheStore (Horizontal Scale)<br/>- SET EX + Redis Sets<br/>- Atomic Lua Tag Invalidation<br/>- Distributed Version Epochs"]
    end

    SVC -->|"Read: getOrSet(canonicalKey, tags)"| CACHE
    CACHE -->|"Cache MISS (1 flight per key)"| DB[("SQLite (WAL) / Postgres<br/>studios, classes, bookings, members")]
    SVC -->|"Write: BEGIN IMMEDIATE -> COMMIT"| DB
    SVC -->|"Sync Post-Commit Invalidation<br/>invalidateByTags(tags)"| CACHE

    SVC -->|"Canonical Locale-Neutral DTO"| FMT["i18n Boundary Formatter<br/>locales/{en,hi,gu}.json"]
    FMT -->|"Localized JSON + X-Cache Header"| C
```

---

## 3. Core Design Decisions & Trade-Offs

### 3.1 In-Memory Cache vs. Distributed Redis (Adapter Pattern)
We defined a unified `CacheStore` interface ([CacheStore.js](../src/cache/CacheStore.js)) with two interchangeable implementations:
- **`InMemoryCacheStore`** ([InMemoryCacheStore.js](../src/cache/InMemoryCacheStore.js)): Default for single-instance deployment and sub-millisecond reads.
- **`RedisCacheStore`** ([RedisCacheStore.js](../src/cache/RedisCacheStore.js)): Drop-in distributed implementation using Redis `SET EX` and an atomic Lua script for multi-tag key deletion + version bumps when scaling horizontally across multiple API pods.

| Dimension | In-Memory LRU (`InMemoryCacheStore`) | Distributed Redis (`RedisCacheStore`) |
|---|---|---|
| **Read Latency** | ~0.02–0.05 ms (in-process RAM) | ~0.5–2.0 ms (localhost/VPC TCP + JSON parse) |
| **Multi-Instance Consistency** | Node-local only (requires sticky sessions or pub/sub invalidation) | Globally consistent across all API replicas |
| **Operational Footprint** | Zero external infra | Requires managed Redis cluster + monitoring |
| **Chosen Approach** | Active default in this implementation; swap via `CacheStore` injection | Ready-to-use adapter with atomic Lua invalidation |

**Why this trade-off works:** Isolating `CacheStore` behind `getOrSet` and `invalidateByTags` lets the application run with zero network hop today while enabling a 1-line switch to Redis (or L1+L2 tiered caching) when horizontal replicas are added.

---

### 3.2 Locale-Neutral Canonical Caching vs. Per-Locale Cache Entries
Because every screen supports English, Hindi, and Gujarati:
- **Rejected Option:** Caching fully translated JSON per locale (`v1:schedule:studio-01:2026-12-15:en`, `:hi`, `:gu`). That triples cache memory, splits cache warm-up across 3x as many keys, and creates risk of cross-language staleness if one locale key is missed during invalidation.
- **Chosen Option:** Cache **locale-neutral canonical DTOs** (containing `templateKey`, `statusKey`, `occupancyKey`, numeric counts, and timestamps) under a single key (`v1:schedule:studio-01:2026-12-15`). Localization runs in-memory (`O(1)` map lookup + `{token}` interpolation) at the response boundary.
- **Result:** 3× higher memory efficiency, a Hindi user request warms the cache for English and Gujarati users (`X-Cache: HIT`), and a single tag invalidation refreshes all three languages atomically.

---

### 3.3 Cache-Aside + Synchronous Tag Invalidation vs. Pure TTL / Write-Through
- **Pure TTL** (e.g., 60s expiry without invalidation) is unacceptable for class bookings: if the last mat in Sunrise Vinyasa Flow is booked, subsequent users would see `"1 spot remaining"` for up to 60 seconds and hit booking failures.
- **Wildcard `KEYS *` / prefix scans** degrade to $O(N)$ over the entire keyspace under load.
- **Chosen Option — Tag Secondary Index (`tag -> Set<cacheKey>`) + Post-Commit Invalidation:** Every cached entry registers domain tags (e.g., `schedule:studio-01:2026-12-15`, `member:member-0042:dashboard`). Mutations commit to SQLite first, then synchronously call `invalidateByTags(tags)` before returning HTTP `200`/`201`, guaranteeing **read-your-own-writes** and $O(k)$ invalidation where $k$ is only the affected keys.
- **Bounded Safety-Net TTLs** (45s–120s) remain active as defense-in-depth in case an out-of-band admin/DB migration modifies rows directly.

---

### 3.4 Stampede Protection & Read-vs-Write Race Prevention
Two subtle failure modes break naive cache-aside implementations under concurrency:
1. **Cache Stampede (Thundering Herd):** When a hot schedule key expires or is invalidated during peak rush, 50 concurrent arrivals simultaneously miss cache and hammer the database.
   - *Solution:* **Single-flight request coalescing** (`inFlight` Map). Only the first miss executes the DB query; the other 49 await the exact same promise (`X-Cache: COALESCED`).
2. **In-Flight Read vs. Concurrent Write Race Condition (Stale Poisoning):**
   - *Scenario:* Request A misses cache and starts a slow DB query (reading `spots = 5`). While Request A is mid-query, Request B books a spot (`spots = 4`) and invalidates the tag. If Request A then writes `spots = 5` into cache, **stale data is poisoned into cache until TTL expires**.
   - *Solution:* **Monotonic Tag Version Tokens.** `getOrSet` snapshots `tagVersions` *before* calling `loaderFn()`. `invalidateByTags` increments `tagVersions` even if no key is currently cached. Before calling `set()`, `getOrSet` verifies `tagVersions` has not changed; if it changed, the stale result is discarded (`staleWritesPrevented++`) and never written to cache.

---

## 4. Documented Invalidation Strategy Matrix

| Write Operation | Endpoint | DB Mutation | Synchronously Invalidated Tags | Downstream Screens Immediately Fresh |
|---|---|---|---|---|
| **Create Booking** | `POST /api/v1/bookings` | Inserts `CONFIRMED` or `WAITLISTED` booking | `schedule:{studioId}:{date}`, `schedule:date:{date}`, `class:{classId}`, `member:{memberId}:dashboard`, `studios:list` | Studio Schedule, Class Capacity, Member Dashboard, Studio Directory |
| **Cancel Booking (+ Auto-Promote Waitlist)** | `DELETE /api/v1/bookings/:bookingId` | Marks booking `CANCELLED`; promotes #1 `WAITLISTED` member if spot freed | `schedule:{studioId}:{date}`, `schedule:date:{date}`, `class:{classId}`, `member:{ownerId}:dashboard`, `member:{promotedId}:dashboard`, `studios:list` | Studio Schedule, Cancelling Member Dashboard, Promoted Member Dashboard, Studio Directory |
| **Update Class Capacity / Cancel Class** | `PATCH /api/v1/classes/:classId` | Updates `capacity` or `status = 'CANCELLED'` | `schedule:{studioId}:{date}`, `schedule:date:{date}`, `class:{classId}`, `studios:list`, + every booked/waitlisted `member:{id}:dashboard` | Studio Schedule, All Affected Member Dashboards, Studio Directory |
| **Studio Floor Check-In / Check-Out** | `POST /api/v1/studios/:studioId/check-in` | Updates `studios.current_occupancy` | `studios:list`, `studio:{studioId}`, `studio:{studioId}:occupancy` | Studio Directory, Studio Detail, Schedule Studio Occupancy Header |

### Safety-Net TTL Policy
- **Studio Schedule (`v1:schedule:{studioId}:{date}`):** `60s`
- **Member Dashboard (`v1:member:{memberId}:dashboard`):** `45s`
- **Studio Directory & Detail (`v1:studios:list`, `v1:studio:{id}`):** `120s`
- **LRU Capacity Cap:** `5,000` entries (configurable via `CACHE_MAX_ENTRIES`) to bound heap usage.

---

## 5. Localisation Design (`en` / `hi` / `gu`)

- All user-facing strings (studio names, cities, addresses, class titles, descriptions, categories, status badges, occupancy levels, membership tiers, success notifications, and error messages) live exclusively in:
  - [`locales/en.json`](../locales/en.json)
  - [`locales/hi.json`](../locales/hi.json)
  - [`locales/gu.json`](../locales/gu.json)
- [`src/i18n/translator.js`](../src/i18n/translator.js) resolves locale from `?lang=en|hi|gu` or `Accept-Language` header (with `q`-value weighting) and rejects explicit invalid locales using the localized `INVALID_LOCALE` error message.
- Automated tests assert **100% key parity** across all three dictionaries so no untranslated or missing keys can ship.

---

## 6. Before / After Load-Test Results (Artillery)

### Test Environment & Workload
- **Dataset:** 12 studios, 24 instructors, 7,560 scheduled classes (90 days), 1,200 members, 115,920 bookings (`data/pranapulse.db`, SQLite WAL).
- **Artillery Profile (`loadtests/schedule-and-dashboard.yml`):**
  - Phase 1: 8s @ 15 arrivals/sec (warm-up)
  - Phase 2: 15s @ 35 arrivals/sec (morning rush peak)
  - Traffic Mix (across `en`, `hi`, and `gu`): 50% Studio Class Schedule, 25% Member Dashboard, 20% Studio Directory, 5% Floor Check-In (`POST`) + immediate fresh read (`GET`).

### Measured Comparison (`loadtests/results/summary.json`)

| Metric | BEFORE (`CACHE_ENABLED=false`) | AFTER (`CACHE_ENABLED=true`) | Delta / Explanation |
|---|---|---|---|
| **HTTP Requests Sent** | 657 | 679 | Same arrival profile |
| **HTTP 200 Responses** | 357 | 679 | **100% success rate** after caching |
| **Errors (`ECONNREFUSED` / `ERR_SOCKET_TIMEOUT`)** | **300** (188 refused, 112 timeouts) | **0** | **100% error elimination** |
| **Effective Throughput** | 24 req/s (saturated) | 30 req/s (100% of demand) | +25% sustained throughput |
| **Min Latency** | 92 ms | **0 ms** | Sub-millisecond RAM lookup |
| **Mean Latency** | 8,339.3 ms | **7.1 ms** | **-99.91%** (~1,175× faster) |
| **Median Latency (`p50`)** | 8,520.7 ms | **1.0 ms** | **-99.99%** (~8,520× faster) |
| **p95 Latency** | 14,621.8 ms | **55.2 ms** | **-99.62%** (~265× faster) |
| **p99 Latency** | 14,917.2 ms | **83.9 ms** | **-99.44%** (~178× faster) |
| **Max Latency** | 14,990 ms | **100 ms** | Even worst-case miss < uncached min |
| **Cache Hit Rate** | 0% | **84.19%** (543 hits / 102 misses) | Single canonical cache serves `en`/`hi`/`gu` |
| **Live Invalidations During Load** | 16 (no-op) | **34** (cleared **81** keys) | Zero stale reads during active mutations |

### Explaining the Numbers
1. **Why Uncached Collapses at 35 req/s:** Single-query profiling shows uncached `getStudiosDirectory` takes **89.41 ms** and `getStudioSchedule` takes **32.96 ms** (computing 90-day fill rates and instructor attendee aggregates across 115,920 bookings), yielding a weighted average of ~36 ms/request—capping single-process uncached capacity at ~27 req/s. Once the 35 req/s peak begins, queries queue synchronously on the event loop, pushing `p50` to **8.52 s**, `p95` to **14.62 s**, and overflowing the TCP backlog (`188` `ECONNREFUSED` + `112` `ERR_SOCKET_TIMEOUT`).
2. **Why `p50` Drops to `1.0 ms` While `p95` is `55.2 ms`:** With caching enabled, `84.19%` of reads are served directly from `InMemoryCacheStore` in ~1 ms across all three locales (`en`, `hi`, `gu`). The remaining `15.81%` (`102` misses) occur on cold keys and right after the `34` live check-in mutations invalidated `81` dependent keys—those isolated misses execute one SQLite query (`33–89 ms`) to repopulate the cache, explaining why `p95` is `55.2 ms` and `max` is `100 ms` with **zero errors**.
3. **Zero Stale Data Under Load:** Every `POST /studios/:studioId/check-in` synchronously invalidated `studios:list`, `studio:{id}`, and `studio:{id}:occupancy`, so the immediate subsequent `GET /studios/:id` in the same virtual-user flow always observed updated floor occupancy.

---

## 7. Verification & Stale-Data Test Suite

Automated tests (`node --test tests/*.test.js`) verify:
1. **LRU Eviction & TTL Expiration** (`tests/cache-store.test.js`)
2. **Stampede Single-Flight Coalescing** (`tests/cache-store.test.js`) — 25 concurrent misses execute 1 DB load (`24` coalesced)
3. **In-Flight Read vs. Concurrent Write Race Guard** (`tests/cache-store.test.js`) — proves stale DB read is rejected from cache (`staleWritesPrevented === 1`)
4. **100% `en`/`hi`/`gu` Dictionary Key Parity & Single-Entry Multilingual Cache Hits** (`tests/stale-data-and-i18n.test.js`)
5. **Booking Creation Invalidation** (`tests/stale-data-and-i18n.test.js`) — schedule spots & member dashboard reflect booking immediately
6. **Cancellation + Waitlist Promotion Invalidation** (`tests/stale-data-and-i18n.test.js`) — both cancelling member and promoted member dashboards update immediately
7. **Class Cancellation & Studio Occupancy Check-In Invalidation** (`tests/stale-data-and-i18n.test.js`) — all dependent screens reflect updates immediately
