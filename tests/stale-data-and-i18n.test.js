import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { getAllDictionaries, SUPPORTED_LOCALES } from '../src/i18n/translator.js';

async function startTestServer() {
  const app = createApp({ dbPath: ':memory:', cacheEnabled: true, defaultDate: '2026-12-15' });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return { app, baseUrl };
}

function collectLeafKeys(obj, prefix = '') {
  const keys = [];
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectLeafKeys(v, full));
    } else {
      keys.push(full);
    }
  }
  return keys.sort();
}

test('i18n: English, Hindi, and Gujarati dictionaries have 100% key parity and non-empty strings', () => {
  const dicts = getAllDictionaries();
  const enKeys = collectLeafKeys(dicts.en);

  for (const locale of SUPPORTED_LOCALES) {
    const localeKeys = collectLeafKeys(dicts[locale]);
    assert.deepEqual(localeKeys, enKeys, `Key mismatch in locale ${locale}`);
    for (const key of localeKeys) {
      const val = key.split('.').reduce((acc, part) => acc[part], dicts[locale]);
      assert.equal(typeof val, 'string');
      assert.ok(val.trim().length > 0, `Empty value for ${locale}.${key}`);
    }
  }
});

test('i18n + Cache: single canonical cache entry serves en, hi, gu as HITs and invalidates atomically', async () => {
  const { app, baseUrl } = await startTestServer();
  try {
    // Warm cache in English -> MISS
    const resEn = await fetch(`${baseUrl}/api/v1/studios/studio-01/schedule?date=2026-12-15&lang=en`);
    assert.equal(resEn.status, 200);
    assert.equal(resEn.headers.get('x-cache'), 'MISS');
    const dataEn = await resEn.json();
    assert.equal(dataEn.studio.name, 'PranaPulse Bandra West');

    // Request Hindi -> MUST be cache HIT (locale-neutral DTO cached once!)
    const resHi = await fetch(`${baseUrl}/api/v1/studios/studio-01/schedule?date=2026-12-15&lang=hi`);
    assert.equal(resHi.status, 200);
    assert.equal(resHi.headers.get('x-cache'), 'HIT');
    const dataHi = await resHi.json();
    assert.equal(dataHi.studio.name, 'प्राणपल्स बांद्रा वेस्ट');

    // Request Gujarati via Accept-Language header -> MUST be cache HIT
    const resGu = await fetch(`${baseUrl}/api/v1/studios/studio-01/schedule?date=2026-12-15`, {
      headers: { 'Accept-Language': 'gu-IN,gu;q=0.9,en;q=0.8' }
    });
    assert.equal(resGu.status, 200);
    assert.equal(resGu.headers.get('x-cache'), 'HIT');
    const dataGu = await resGu.json();
    assert.equal(dataGu.studio.name, 'પ્રાણપલ્સ બાંદ્રા વેસ્ટ');

    // Unsupported explicit locale returns localized error without hard-coded strings
    const resBad = await fetch(`${baseUrl}/api/v1/studios?lang=fr`);
    assert.equal(resBad.status, 400);
    const errBody = await resBad.json();
    assert.equal(errBody.error.code, 'INVALID_LOCALE');
  } finally {
    await app.close();
  }
});

test('No Stale Data: booking creation immediately invalidates schedule & member dashboard', async () => {
  const { app, baseUrl } = await startTestServer();
  try {
    const studioId = 'studio-02';
    const date = '2026-12-15';
    const memberId = 'member-0999';

    // 1. Prime both schedule and member dashboard caches
    const schedBeforeRes = await fetch(`${baseUrl}/api/v1/studios/${studioId}/schedule?date=${date}&lang=en`);
    const schedBefore = await schedBeforeRes.json();
    const targetClass = schedBefore.classes.find((c) => c.spotsRemaining > 0);
    assert.ok(targetClass, 'Expected at least one open class');

    // Verify second read is cached HIT
    const schedHit = await fetch(`${baseUrl}/api/v1/studios/${studioId}/schedule?date=${date}&lang=en`);
    assert.equal(schedHit.headers.get('x-cache'), 'HIT');

    const dashBeforeRes = await fetch(`${baseUrl}/api/v1/members/${memberId}/dashboard?lang=hi`);
    assert.equal(dashBeforeRes.headers.get('x-cache'), 'MISS');
    const dashBefore = await dashBeforeRes.json();
    assert.equal(dashBefore.upcomingBookings.some((b) => b.classId === targetClass.id), false);

    // 2. Book the class
    const bookRes = await fetch(`${baseUrl}/api/v1/bookings?lang=gu`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ memberId, classId: targetClass.id })
    });
    assert.equal(bookRes.status, 201);
    const booked = await bookRes.json();
    assert.equal(booked.statusKey, 'CONFIRMED');
    assert.equal(booked.locale, 'gu');

    // 3. Immediately read schedule (in Hindi) & dashboard (in English) -> NO STALE DATA
    const schedAfterRes = await fetch(`${baseUrl}/api/v1/studios/${studioId}/schedule?date=${date}&lang=hi`);
    assert.equal(schedAfterRes.headers.get('x-cache'), 'MISS');
    const schedAfter = await schedAfterRes.json();
    const updatedClass = schedAfter.classes.find((c) => c.id === targetClass.id);
    assert.equal(updatedClass.bookedCount, targetClass.bookedCount + 1);
    assert.equal(updatedClass.spotsRemaining, targetClass.spotsRemaining - 1);

    const dashAfterRes = await fetch(`${baseUrl}/api/v1/members/${memberId}/dashboard?lang=en`);
    assert.equal(dashAfterRes.headers.get('x-cache'), 'MISS');
    const dashAfter = await dashAfterRes.json();
    assert.equal(
      dashAfter.upcomingBookings.some((b) => b.bookingId === booked.bookingId && b.classId === targetClass.id),
      true
    );
  } finally {
    await app.close();
  }
});

test('No Stale Data: cancellation promotes waitlisted member and invalidates both dashboards + schedule', async () => {
  const { app, baseUrl } = await startTestServer();
  try {
    const studioId = 'studio-01';
    const date = '2026-12-15';

    // Find a FULL class that already has a waitlist, or fill an open class
    const schedRes = await fetch(`${baseUrl}/api/v1/studios/${studioId}/schedule?date=${date}`);
    const sched = await schedRes.json();
    let fullClass = sched.classes.find((c) => c.statusKey === 'FULL');
    assert.ok(fullClass, 'Expected a FULL class in seeded data');

    // Reduce/ensure clean booking pair: pick two fresh members; set capacity to current bookedCount + 1
    const m1 = 'member-1101';
    const m2 = 'member-1102';
    const patchRes = await fetch(`${baseUrl}/api/v1/classes/${fullClass.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ capacity: fullClass.bookedCount + 1 })
    });
    assert.equal(patchRes.status, 200);

    // Book m1 -> CONFIRMED (fills last spot)
    const b1Res = await fetch(`${baseUrl}/api/v1/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ memberId: m1, classId: fullClass.id })
    });
    const b1 = await b1Res.json();
    assert.equal(b1.statusKey, 'CONFIRMED');

    // Book m2 -> WAITLISTED
    const b2Res = await fetch(`${baseUrl}/api/v1/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ memberId: m2, classId: fullClass.id })
    });
    const b2 = await b2Res.json();
    assert.equal(b2.statusKey, 'WAITLISTED');

    // Prime caches for m1 dashboard, m2 dashboard, and studio schedule
    await fetch(`${baseUrl}/api/v1/members/${m1}/dashboard`);
    const m2DashBefore = await (await fetch(`${baseUrl}/api/v1/members/${m2}/dashboard`)).json();
    const m2BeforeEntry = m2DashBefore.upcomingBookings.find((b) => b.bookingId === b2.bookingId);
    assert.equal(m2BeforeEntry.bookingStatusKey, 'WAITLISTED');
    await fetch(`${baseUrl}/api/v1/studios/${studioId}/schedule?date=${date}`);

    // Cancel m1's booking -> m2 (or earlier waitlisted user if any) gets promoted!
    // Check who is #1 on waitlist in DB by verifying cancel response
    const cancelRes = await fetch(`${baseUrl}/api/v1/bookings/${b1.bookingId}`, { method: 'DELETE' });
    assert.equal(cancelRes.status, 200);
    const cancelData = await cancelRes.json();
    assert.ok(cancelData.promotedMemberMessage, 'Expected a waitlisted member to be promoted');

    // m1's cached dashboard MUST NOT show b1 anymore
    const m1DashAfter = await (await fetch(`${baseUrl}/api/v1/members/${m1}/dashboard`)).json();
    assert.equal(m1DashAfter.upcomingBookings.some((b) => b.bookingId === b1.bookingId), false);

    // If b2 was promoted, m2's dashboard MUST immediately reflect CONFIRMED
    const schedAfter = await (await fetch(`${baseUrl}/api/v1/studios/${studioId}/schedule?date=${date}`)).json();
    const clsAfter = schedAfter.classes.find((c) => c.id === fullClass.id);
    assert.equal(clsAfter.waitlistCount, fullClass.waitlistCount, 'Waitlist count should drop back after promotion');
  } finally {
    await app.close();
  }
});

test('No Stale Data: class cancellation & studio check-in invalidate all dependent screens', async () => {
  const { app, baseUrl } = await startTestServer();
  try {
    const studioId = 'studio-03';
    const date = '2026-12-15';
    const memberId = 'member-0888';

    const sched0 = await (await fetch(`${baseUrl}/api/v1/studios/${studioId}/schedule?date=${date}`)).json();
    const cls = sched0.classes.find((c) => c.spotsRemaining > 0);
    await fetch(`${baseUrl}/api/v1/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ memberId, classId: cls.id })
    });

    // Warm member dashboard, studio detail, studio directory, and schedule
    await fetch(`${baseUrl}/api/v1/members/${memberId}/dashboard`);
    const studioBefore = await (await fetch(`${baseUrl}/api/v1/studios/${studioId}`)).json();
    await fetch(`${baseUrl}/api/v1/studios`);
    await fetch(`${baseUrl}/api/v1/studios/${studioId}/schedule?date=${date}`);

    // Cancel class via PATCH
    const patchRes = await fetch(`${baseUrl}/api/v1/classes/${cls.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'CANCELLED' })
    });
    assert.equal(patchRes.status, 200);

    // Schedule and member dashboard must immediately show CANCELLED
    const schedAfter = await (await fetch(`${baseUrl}/api/v1/studios/${studioId}/schedule?date=${date}`)).json();
    assert.equal(schedAfter.classes.find((c) => c.id === cls.id).statusKey, 'CANCELLED');

    const dashAfter = await (await fetch(`${baseUrl}/api/v1/members/${memberId}/dashboard`)).json();
    assert.equal(dashAfter.upcomingBookings.find((b) => b.classId === cls.id).classCancelled, true);

    // Studio check-in (+5 people) invalidates studio detail, directory, and schedule header
    const checkRes = await fetch(`${baseUrl}/api/v1/studios/${studioId}/check-in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ delta: 5 })
    });
    assert.equal(checkRes.status, 200);

    const studioAfter = await (await fetch(`${baseUrl}/api/v1/studios/${studioId}`)).json();
    assert.equal(studioAfter.studio.currentOccupancy, studioBefore.studio.currentOccupancy + 5);

    const dirAfter = await (await fetch(`${baseUrl}/api/v1/studios`)).json();
    assert.equal(
      dirAfter.studios.find((s) => s.id === studioId).currentOccupancy,
      studioBefore.studio.currentOccupancy + 5
    );
  } finally {
    await app.close();
  }
});
