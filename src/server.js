import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { openDatabase } from './db/schema.js';
import { seedDatabase, DEFAULT_DB_PATH } from './db/seed.js';
import { InMemoryCacheStore } from './cache/InMemoryCacheStore.js';
import { FitnessService, DomainError } from './services/fitnessService.js';
import { resolveLocale, t, DEFAULT_LOCALE } from './i18n/translator.js';

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new DomainError(400, 'INVALID_REQUEST', { reason: 'malformed JSON body' });
  }
}

export function createApp({
  dbPath = DEFAULT_DB_PATH,
  cacheEnabled = process.env.CACHE_ENABLED !== 'false',
  maxEntries = Number(process.env.CACHE_MAX_ENTRIES || 5000),
  defaultDate = '2026-12-15',
  autoSeed = true
} = {}) {
  const db = openDatabase(dbPath);
  if (autoSeed) {
    seedDatabase(db, { baseDate: defaultDate });
  }

  const cache = new InMemoryCacheStore({ maxEntries, defaultTtlMs: 60_000 });
  const service = new FitnessService({ db, cache, cacheEnabled, defaultDate });

  const server = http.createServer(async (req, res) => {
    let locale = DEFAULT_LOCALE;
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;
      const bypassCache = url.searchParams.get('cache') === 'off' || req.headers['x-bypass-cache'] === 'true';

      locale = resolveLocale({
        queryLang: url.searchParams.get('lang'),
        acceptLanguage: req.headers['accept-language']
      });

      if (req.method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, { ok: true, cacheEnabled, locale });
      }

      if (req.method === 'GET' && pathname === '/metrics/cache') {
        return sendJson(res, 200, { cacheEnabled, metrics: cache.getMetrics() });
      }

      if (req.method === 'POST' && pathname === '/metrics/cache/reset') {
        cache.resetMetrics();
        await cache.clear();
        return sendJson(res, 200, { reset: true });
      }

      if (req.method === 'GET' && pathname === '/api/v1/studios') {
        const result = await service.getStudiosDirectory(locale, { bypassCache });
        return sendJson(res, 200, result, {
          'X-Cache': result.cacheStatus,
          'Content-Language': locale
        });
      }

      const studioScheduleMatch = pathname.match(/^\/api\/v1\/studios\/([^/]+)\/schedule$/);
      if (req.method === 'GET' && studioScheduleMatch) {
        const studioId = decodeURIComponent(studioScheduleMatch[1]);
        const date = url.searchParams.get('date') || defaultDate;
        const result = await service.getStudioSchedule(studioId, date, locale, { bypassCache });
        return sendJson(res, 200, result, {
          'X-Cache': result.cacheStatus,
          'Content-Language': locale
        });
      }

      const studioDetailMatch = pathname.match(/^\/api\/v1\/studios\/([^/]+)$/);
      if (req.method === 'GET' && studioDetailMatch) {
        const studioId = decodeURIComponent(studioDetailMatch[1]);
        const result = await service.getStudioDetail(studioId, locale, { bypassCache });
        return sendJson(res, 200, result, {
          'X-Cache': result.cacheStatus,
          'Content-Language': locale
        });
      }

      const memberDashMatch = pathname.match(/^\/api\/v1\/members\/([^/]+)\/dashboard$/);
      if (req.method === 'GET' && memberDashMatch) {
        const memberId = decodeURIComponent(memberDashMatch[1]);
        const result = await service.getMemberDashboard(memberId, locale, { bypassCache });
        return sendJson(res, 200, result, {
          'X-Cache': result.cacheStatus,
          'Content-Language': locale
        });
      }

      if (req.method === 'POST' && pathname === '/api/v1/bookings') {
        const body = await readJsonBody(req);
        const result = await service.createBooking({
          memberId: body.memberId,
          classId: body.classId,
          locale
        });
        return sendJson(res, 201, result, { 'Content-Language': locale });
      }

      const bookingDeleteMatch = pathname.match(/^\/api\/v1\/bookings\/([^/]+)$/);
      if (req.method === 'DELETE' && bookingDeleteMatch) {
        const bookingId = decodeURIComponent(bookingDeleteMatch[1]);
        const result = await service.cancelBooking({ bookingId, locale });
        return sendJson(res, 200, result, { 'Content-Language': locale });
      }

      const classPatchMatch = pathname.match(/^\/api\/v1\/classes\/([^/]+)$/);
      if (req.method === 'PATCH' && classPatchMatch) {
        const classId = decodeURIComponent(classPatchMatch[1]);
        const body = await readJsonBody(req);
        const result = await service.updateClass({
          classId,
          capacity: body.capacity,
          status: body.status,
          locale
        });
        return sendJson(res, 200, result, { 'Content-Language': locale });
      }

      const checkInMatch = pathname.match(/^\/api\/v1\/studios\/([^/]+)\/check-in$/);
      if (req.method === 'POST' && checkInMatch) {
        const studioId = decodeURIComponent(checkInMatch[1]);
        const body = await readJsonBody(req);
        const result = await service.recordStudioCheckEvent({
          studioId,
          delta: body.delta ?? 1,
          locale
        });
        return sendJson(res, 200, result, { 'Content-Language': locale });
      }

      return sendJson(
        res,
        404,
        { error: { code: 'INVALID_REQUEST', message: t(locale, 'errors.INVALID_REQUEST', { reason: pathname }) } },
        { 'Content-Language': locale }
      );
    } catch (err) {
      if (err instanceof DomainError) {
        return sendJson(res, err.statusCode, err.toLocalizedJSON(locale), { 'Content-Language': locale });
      }
      if (err && err.code === 'INVALID_LOCALE') {
        return sendJson(
          res,
          400,
          { error: { code: 'INVALID_LOCALE', message: t(DEFAULT_LOCALE, 'errors.INVALID_LOCALE', err.params) } },
          { 'Content-Language': DEFAULT_LOCALE }
        );
      }
      return sendJson(
        res,
        500,
        { error: { code: 'INTERNAL_ERROR', message: t(locale, 'errors.INTERNAL_ERROR') } },
        { 'Content-Language': locale }
      );
    }
  });

  return {
    server,
    db,
    cache,
    service,
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          db.close();
          resolve();
        });
      })
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 3000);
  const app = createApp();
  app.server.listen(port, '127.0.0.1', () => {
    console.log(
      `PranaPulse Fitness API listening on http://127.0.0.1:${port} (cacheEnabled=${app.service.cacheEnabled})`
    );
  });
}
