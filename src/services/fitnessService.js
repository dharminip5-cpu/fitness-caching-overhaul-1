import { randomUUID } from 'node:crypto';
import { t, DEFAULT_LOCALE } from '../i18n/translator.js';

export class DomainError extends Error {
  constructor(statusCode, code, params = {}) {
    super(t(DEFAULT_LOCALE, `errors.${code}`, params));
    this.statusCode = statusCode;
    this.code = code;
    this.params = params;
  }

  toLocalizedJSON(locale) {
    return {
      error: {
        code: this.code,
        message: t(locale, `errors.${this.code}`, this.params)
      },
      locale
    };
  }
}

function deriveClassStatusKey(status, spotsRemaining, capacity) {
  if (status === 'CANCELLED') return 'CANCELLED';
  if (spotsRemaining <= 0) return 'FULL';
  if (spotsRemaining <= Math.max(3, Math.ceil(capacity * 0.2))) return 'ALMOST_FULL';
  return 'OPEN';
}

function deriveOccupancyKey(current, capacity) {
  const ratio = capacity > 0 ? current / capacity : 0;
  if (ratio >= 0.9) return 'CROWDED';
  if (ratio >= 0.7) return 'HIGH';
  if (ratio >= 0.4) return 'MODERATE';
  return 'LOW';
}

/**
 * Core Fitness Domain Service for the gym & yoga studio chain.
 *
 * Caching strategy:
 * - Stores ONLY locale-neutral canonical DTOs in CacheStore (maximizes hit rate & avoids 3x RAM duplication).
 * - Formats all user-facing strings at the response boundary via i18n `t(locale, ...)`.
 * - Every write path synchronously invalidates affected cache tags after DB commit.
 */
export class FitnessService {
  constructor({ db, cache, cacheEnabled = true, defaultDate = '2026-12-15' }) {
    this.db = db;
    this.cache = cache;
    this.cacheEnabled = cacheEnabled;
    this.defaultDate = defaultDate;

    this._prepareStatements();
  }

  _prepareStatements() {
    this.stmts = {
      getStudioById: this.db.prepare('SELECT * FROM studios WHERE id = ?'),
      listStudios: this.db.prepare(`
        SELECT s.*,
          (SELECT COUNT(*) FROM classes c WHERE c.studio_id = s.id AND c.class_date = ? AND c.status = 'SCHEDULED') AS classes_today,
          (SELECT COUNT(*) FROM bookings b
             JOIN classes c2 ON c2.id = b.class_id
             WHERE c2.studio_id = s.id AND c2.class_date = ? AND b.status = 'CONFIRMED') AS bookings_today,
          (SELECT ROUND(AVG(sub.fill_pct), 1)
             FROM (
               SELECT (COUNT(CASE WHEN b3.status = 'CONFIRMED' THEN 1 END) * 100.0 / c3.capacity) AS fill_pct
               FROM classes c3
               LEFT JOIN bookings b3 ON b3.class_id = c3.id
               WHERE c3.studio_id = s.id AND c3.status = 'SCHEDULED'
               GROUP BY c3.id
             ) sub
          ) AS avg_fill_pct
        FROM studios s
        ORDER BY s.id ASC
      `),
      getScheduleForStudioDate: this.db.prepare(`
        SELECT
          c.id,
          c.studio_id,
          c.template_key,
          c.category,
          c.class_date,
          c.start_time,
          c.duration_min,
          c.capacity,
          c.status,
          c.updated_at,
          i.id AS instructor_id,
          i.name AS instructor_name,
          (SELECT COUNT(*)
             FROM bookings b_hist
             JOIN classes c_hist ON c_hist.id = b_hist.class_id
             WHERE c_hist.instructor_id = i.id AND b_hist.status = 'CONFIRMED'
          ) AS instructor_total_attendees,
          COALESCE(SUM(CASE WHEN b.status = 'CONFIRMED' THEN 1 ELSE 0 END), 0) AS booked_count,
          COALESCE(SUM(CASE WHEN b.status = 'WAITLISTED' THEN 1 ELSE 0 END), 0) AS waitlist_count
        FROM classes c
        JOIN instructors i ON i.id = c.instructor_id
        LEFT JOIN bookings b ON b.class_id = c.id AND b.status IN ('CONFIRMED', 'WAITLISTED')
        WHERE c.studio_id = ? AND c.class_date = ?
        GROUP BY c.id
        ORDER BY c.start_time ASC
      `),
      getMemberById: this.db.prepare(`
        SELECT m.*, s.slug AS home_studio_slug,
          (SELECT COUNT(*) FROM bookings b_all
             JOIN classes c_all ON c_all.id = b_all.class_id
             WHERE b_all.member_id = m.id AND b_all.status = 'CONFIRMED' AND c_all.class_date < ?
          ) AS past_classes_attended
        FROM members m
        JOIN studios s ON s.id = m.home_studio_id
        WHERE m.id = ?
      `),
      getMemberByIdSimple: this.db.prepare('SELECT id FROM members WHERE id = ?'),
      getMemberUpcomingBookings: this.db.prepare(`
        SELECT
          b.id AS booking_id,
          b.status AS booking_status,
          b.waitlist_position,
          c.id AS class_id,
          c.studio_id,
          s.slug AS studio_slug,
          c.template_key,
          c.category,
          c.class_date,
          c.start_time,
          c.duration_min,
          c.status AS class_status,
          i.name AS instructor_name
        FROM bookings b
        JOIN classes c ON c.id = b.class_id
        JOIN studios s ON s.id = c.studio_id
        JOIN instructors i ON i.id = c.instructor_id
        WHERE b.member_id = ? AND b.status IN ('CONFIRMED', 'WAITLISTED') AND c.class_date >= ?
        ORDER BY c.class_date ASC, c.start_time ASC
        LIMIT 25
      `),
      getClassById: this.db.prepare('SELECT * FROM classes WHERE id = ?'),
      getActiveBookingForMemberClass: this.db.prepare(`
        SELECT id, status FROM bookings
        WHERE class_id = ? AND member_id = ? AND status IN ('CONFIRMED', 'WAITLISTED')
      `),
      countClassBookings: this.db.prepare(`
        SELECT
          COALESCE(SUM(CASE WHEN status = 'CONFIRMED' THEN 1 ELSE 0 END), 0) AS confirmed_count,
          COALESCE(SUM(CASE WHEN status = 'WAITLISTED' THEN 1 ELSE 0 END), 0) AS waitlist_count
        FROM bookings
        WHERE class_id = ?
      `),
      insertBooking: this.db.prepare(`
        INSERT INTO bookings (id, class_id, member_id, status, waitlist_position, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `),
      getBookingById: this.db.prepare(`
        SELECT b.*, c.studio_id, c.class_date, c.template_key, c.start_time, c.capacity, c.status AS class_status
        FROM bookings b
        JOIN classes c ON c.id = b.class_id
        WHERE b.id = ?
      `),
      cancelBookingById: this.db.prepare(`
        UPDATE bookings SET status = 'CANCELLED', waitlist_position = NULL, updated_at = ?
        WHERE id = ?
      `),
      getNextWaitlistedBooking: this.db.prepare(`
        SELECT b.id, b.member_id, m.name AS member_name
        FROM bookings b
        JOIN members m ON m.id = b.member_id
        WHERE b.class_id = ? AND b.status = 'WAITLISTED'
        ORDER BY b.waitlist_position ASC, b.created_at ASC
        LIMIT 1
      `),
      promoteWaitlistedBooking: this.db.prepare(`
        UPDATE bookings SET status = 'CONFIRMED', waitlist_position = NULL, updated_at = ?
        WHERE id = ?
      `),
      updateClassCapacityAndStatus: this.db.prepare(`
        UPDATE classes SET capacity = ?, status = ?, updated_at = ?
        WHERE id = ?
      `),
      getBookedMembersForClass: this.db.prepare(`
        SELECT DISTINCT member_id FROM bookings
        WHERE class_id = ? AND status IN ('CONFIRMED', 'WAITLISTED')
      `),
      updateStudioOccupancy: this.db.prepare(`
        UPDATE studios SET current_occupancy = ?, updated_at = ?
        WHERE id = ?
      `)
    };
  }

  async _readThrough(key, loaderFn, { ttlMs, tags, bypassCache = false }) {
    if (!this.cacheEnabled || bypassCache || !this.cache) {
      const value = await loaderFn();
      return { value, cacheStatus: 'BYPASS' };
    }
    return this.cache.getOrSet(key, loaderFn, { ttlMs, tags });
  }

  async _invalidate(tags) {
    if (this.cache) {
      await this.cache.invalidateByTags(tags);
    }
  }

  // ==================== READ SCREENS ====================

  async getStudiosDirectory(locale = DEFAULT_LOCALE, { bypassCache = false } = {}) {
    const key = `v1:studios:list:${this.defaultDate}`;
    const { value: canonical, cacheStatus } = await this._readThrough(
      key,
      () => {
        const rows = this.stmts.listStudios.all(this.defaultDate, this.defaultDate);
        return rows.map((r) => {
          const percent = r.floor_capacity > 0 ? Math.round((r.current_occupancy / r.floor_capacity) * 100) : 0;
          return {
            id: r.id,
            slug: r.slug,
            floorCapacity: r.floor_capacity,
            currentOccupancy: r.current_occupancy,
            occupancyPercent: percent,
            occupancyKey: deriveOccupancyKey(r.current_occupancy, r.floor_capacity),
            amenities: JSON.parse(r.amenities_json),
            classesToday: r.classes_today,
            bookingsToday: r.bookings_today,
            avgFillPercent: r.avg_fill_pct ?? 0,
            updatedAt: r.updated_at
          };
        });
      },
      {
        ttlMs: 120_000,
        tags: ['studios:list', `schedule:date:${this.defaultDate}`],
        bypassCache
      }
    );

    return {
      cacheStatus,
      locale,
      studios: canonical.map((s) => this._localizeStudioSummary(s, locale))
    };
  }

  async getStudioDetail(studioId, locale = DEFAULT_LOCALE, { bypassCache = false } = {}) {
    const key = `v1:studio:${studioId}`;
    const { value: canonical, cacheStatus } = await this._readThrough(
      key,
      () => {
        const r = this.stmts.getStudioById.get(studioId);
        if (!r) {
          throw new DomainError(404, 'STUDIO_NOT_FOUND', { studioId });
        }
        const percent = r.floor_capacity > 0 ? Math.round((r.current_occupancy / r.floor_capacity) * 100) : 0;
        return {
          id: r.id,
          slug: r.slug,
          floorCapacity: r.floor_capacity,
          currentOccupancy: r.current_occupancy,
          occupancyPercent: percent,
          occupancyKey: deriveOccupancyKey(r.current_occupancy, r.floor_capacity),
          amenities: JSON.parse(r.amenities_json),
          updatedAt: r.updated_at
        };
      },
      {
        ttlMs: 120_000,
        tags: [`studio:${studioId}`, `studio:${studioId}:occupancy`],
        bypassCache
      }
    );

    return {
      cacheStatus,
      locale,
      studio: this._localizeStudioSummary(canonical, locale)
    };
  }

  async getStudioSchedule(studioId, date = this.defaultDate, locale = DEFAULT_LOCALE, { bypassCache = false } = {}) {
    const key = `v1:schedule:${studioId}:${date}`;
    const { value: canonical, cacheStatus } = await this._readThrough(
      key,
      () => {
        const studio = this.stmts.getStudioById.get(studioId);
        if (!studio) {
          throw new DomainError(404, 'STUDIO_NOT_FOUND', { studioId });
        }

        const rows = this.stmts.getScheduleForStudioDate.all(studioId, date);
        return {
          studio: {
            id: studio.id,
            slug: studio.slug,
            floorCapacity: studio.floor_capacity,
            currentOccupancy: studio.current_occupancy,
            occupancyPercent: studio.floor_capacity > 0 ? Math.round((studio.current_occupancy / studio.floor_capacity) * 100) : 0,
            occupancyKey: deriveOccupancyKey(studio.current_occupancy, studio.floor_capacity)
          },
          date,
          classes: rows.map((row) => {
            const spotsRemaining = Math.max(0, row.capacity - row.booked_count);
            return {
              id: row.id,
              templateKey: row.template_key,
              category: row.category,
              date: row.class_date,
              startTime: row.start_time,
              durationMin: row.duration_min,
              instructor: {
                id: row.instructor_id,
                name: row.instructor_name,
                totalAttendeesServed: row.instructor_total_attendees
              },
              capacity: row.capacity,
              bookedCount: row.booked_count,
              waitlistCount: row.waitlist_count,
              spotsRemaining,
              statusKey: deriveClassStatusKey(row.status, spotsRemaining, row.capacity),
              rawStatus: row.status,
              updatedAt: row.updated_at
            };
          })
        };
      },
      {
        ttlMs: 60_000,
        tags: [`schedule:${studioId}:${date}`, `studio:${studioId}:occupancy`, `schedule:date:${date}`],
        bypassCache
      }
    );

    return {
      cacheStatus,
      locale,
      studio: {
        id: canonical.studio.id,
        name: t(locale, `studios.${canonical.studio.slug}.name`),
        city: t(locale, `studios.${canonical.studio.slug}.city`),
        currentOccupancy: canonical.studio.currentOccupancy,
        floorCapacity: canonical.studio.floorCapacity,
        occupancyLabel: t(locale, `occupancy.${canonical.studio.occupancyKey}`),
        occupancySummary: t(locale, 'messages.occupancy_updated', {
          current: canonical.studio.currentOccupancy,
          capacity: canonical.studio.floorCapacity,
          percent: canonical.studio.occupancyPercent
        })
      },
      date: canonical.date,
      classes: canonical.classes.map((c) => ({
        id: c.id,
        title: t(locale, `classes.${c.templateKey}.title`),
        description: t(locale, `classes.${c.templateKey}.description`),
        categoryKey: c.category,
        categoryLabel: t(locale, `categories.${c.category}`),
        date: c.date,
        startTime: c.startTime,
        durationMin: c.durationMin,
        instructor: c.instructor,
        capacity: c.capacity,
        bookedCount: c.bookedCount,
        waitlistCount: c.waitlistCount,
        spotsRemaining: c.spotsRemaining,
        statusKey: c.statusKey,
        statusLabel: t(locale, `status.${c.statusKey}`),
        availabilityText:
          c.waitlistCount > 0
            ? t(locale, 'messages.waitlist_count', { count: c.waitlistCount })
            : t(locale, 'messages.spots_remaining', { count: c.spotsRemaining }),
        updatedAt: c.updatedAt
      }))
    };
  }

  async getMemberDashboard(memberId, locale = DEFAULT_LOCALE, { bypassCache = false } = {}) {
    const key = `v1:member:${memberId}:dashboard`;
    const { value: canonical, cacheStatus } = await this._readThrough(
      key,
      () => {
        const member = this.stmts.getMemberById.get(this.defaultDate, memberId);
        if (!member) {
          throw new DomainError(404, 'MEMBER_NOT_FOUND', { memberId });
        }

        const bookings = this.stmts.getMemberUpcomingBookings.all(memberId, this.defaultDate);
        return {
          member: {
            id: member.id,
            name: member.name,
            homeStudioId: member.home_studio_id,
            homeStudioSlug: member.home_studio_slug,
            tierKey: member.tier_key,
            creditsRemaining: member.credits_remaining,
            pastClassesAttended: member.past_classes_attended
          },
          upcomingBookings: bookings.map((b) => ({
            bookingId: b.booking_id,
            bookingStatusKey: b.booking_status,
            waitlistPosition: b.waitlist_position,
            classId: b.class_id,
            studioId: b.studio_id,
            studioSlug: b.studio_slug,
            templateKey: b.template_key,
            category: b.category,
            date: b.class_date,
            startTime: b.start_time,
            durationMin: b.duration_min,
            classStatus: b.class_status,
            instructorName: b.instructor_name
          }))
        };
      },
      {
        ttlMs: 45_000,
        tags: [`member:${memberId}:dashboard`],
        bypassCache
      }
    );

    const m = canonical.member;
    return {
      cacheStatus,
      locale,
      member: {
        id: m.id,
        name: m.name,
        homeStudioId: m.homeStudioId,
        homeStudioName: t(locale, `studios.${m.homeStudioSlug}.name`),
        tierKey: m.tierKey,
        tierLabel: t(locale, `tiers.${m.tierKey}`),
        creditsRemaining: m.creditsRemaining,
        pastClassesAttended: m.pastClassesAttended,
        passSummary:
          m.creditsRemaining === null
            ? t(locale, 'messages.unlimited_access')
            : t(locale, 'messages.credits_remaining', { credits: m.creditsRemaining })
      },
      upcomingBookings: canonical.upcomingBookings.map((b) => ({
        bookingId: b.bookingId,
        classId: b.classId,
        classTitle: t(locale, `classes.${b.templateKey}.title`),
        categoryLabel: t(locale, `categories.${b.category}`),
        studioId: b.studioId,
        studioName: t(locale, `studios.${b.studioSlug}.name`),
        date: b.date,
        startTime: b.startTime,
        durationMin: b.durationMin,
        instructorName: b.instructorName,
        bookingStatusKey: b.bookingStatusKey,
        bookingStatusLabel: t(locale, `status.${b.bookingStatusKey}`),
        waitlistPosition: b.waitlistPosition,
        classCancelled: b.classStatus === 'CANCELLED'
      }))
    };
  }

  _localizeStudioSummary(s, locale) {
    return {
      id: s.id,
      slug: s.slug,
      name: t(locale, `studios.${s.slug}.name`),
      city: t(locale, `studios.${s.slug}.city`),
      address: t(locale, `studios.${s.slug}.address`),
      floorCapacity: s.floorCapacity,
      currentOccupancy: s.currentOccupancy,
      occupancyPercent: s.occupancyPercent,
      occupancyKey: s.occupancyKey,
      occupancyLabel: t(locale, `occupancy.${s.occupancyKey}`),
      occupancySummary: t(locale, 'messages.occupancy_updated', {
        current: s.currentOccupancy,
        capacity: s.floorCapacity,
        percent: s.occupancyPercent
      }),
      amenities: s.amenities.map((a) => ({ key: a, label: t(locale, `amenities.${a}`) })),
      classesToday: s.classesToday,
      bookingsToday: s.bookingsToday,
      avgFillPercent: s.avgFillPercent,
      updatedAt: s.updatedAt
    };
  }

  // ==================== WRITE MUTATIONS + SYNCHRONOUS INVALIDATION ====================

  async createBooking({ memberId, classId, locale = DEFAULT_LOCALE }) {
    if (!memberId || !classId) {
      throw new DomainError(400, 'INVALID_REQUEST', { reason: 'memberId, classId' });
    }

    const now = new Date().toISOString();
    let result;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const member = this.stmts.getMemberByIdSimple.get(memberId);
      if (!member) throw new DomainError(404, 'MEMBER_NOT_FOUND', { memberId });

      const cls = this.stmts.getClassById.get(classId);
      if (!cls) throw new DomainError(404, 'CLASS_NOT_FOUND', { classId });
      if (cls.status === 'CANCELLED') throw new DomainError(409, 'CLASS_CANCELLED');

      const existing = this.stmts.getActiveBookingForMemberClass.get(classId, memberId);
      if (existing) throw new DomainError(409, 'ALREADY_BOOKED');

      const counts = this.stmts.countClassBookings.get(classId);
      const isWaitlisted = counts.confirmed_count >= cls.capacity;
      const status = isWaitlisted ? 'WAITLISTED' : 'CONFIRMED';
      const waitlistPosition = isWaitlisted ? counts.waitlist_count + 1 : null;
      const bookingId = `bkg-${randomUUID().slice(0, 12)}`;

      this.stmts.insertBooking.run(bookingId, classId, memberId, status, waitlistPosition, now, now);
      this.db.exec('COMMIT');

      result = {
        bookingId,
        classId,
        memberId,
        studioId: cls.studio_id,
        classDate: cls.class_date,
        templateKey: cls.template_key,
        startTime: cls.start_time,
        status,
        waitlistPosition
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    // Synchronous invalidation after commit & before HTTP response
    await this._invalidate([
      `schedule:${result.studioId}:${result.classDate}`,
      `schedule:date:${result.classDate}`,
      `class:${result.classId}`,
      `member:${result.memberId}:dashboard`,
      'studios:list'
    ]);

    const classTitle = t(locale, `classes.${result.templateKey}.title`);
    return {
      locale,
      bookingId: result.bookingId,
      statusKey: result.status,
      statusLabel: t(locale, `status.${result.status}`),
      waitlistPosition: result.waitlistPosition,
      message:
        result.status === 'CONFIRMED'
          ? t(locale, 'messages.booking_confirmed', { classTitle, startTime: result.startTime })
          : t(locale, 'messages.booking_waitlisted', { classTitle, position: result.waitlistPosition })
    };
  }

  async cancelBooking({ bookingId, locale = DEFAULT_LOCALE }) {
    if (!bookingId) {
      throw new DomainError(400, 'INVALID_REQUEST', { reason: 'bookingId' });
    }

    const now = new Date().toISOString();
    let result;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const booking = this.stmts.getBookingById.get(bookingId);
      if (!booking || booking.status === 'CANCELLED') {
        throw new DomainError(404, 'BOOKING_NOT_FOUND', { bookingId });
      }

      const wasConfirmed = booking.status === 'CONFIRMED';
      this.stmts.cancelBookingById.run(now, bookingId);

      let promoted = null;
      if (wasConfirmed && booking.class_status !== 'CANCELLED') {
        const nextWaitlisted = this.stmts.getNextWaitlistedBooking.get(booking.class_id);
        if (nextWaitlisted) {
          this.stmts.promoteWaitlistedBooking.run(now, nextWaitlisted.id);
          promoted = {
            bookingId: nextWaitlisted.id,
            memberId: nextWaitlisted.member_id,
            memberName: nextWaitlisted.member_name
          };
        }
      }

      this.db.exec('COMMIT');
      result = {
        bookingId,
        memberId: booking.member_id,
        classId: booking.class_id,
        studioId: booking.studio_id,
        classDate: booking.class_date,
        templateKey: booking.template_key,
        promoted
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    const tags = [
      `schedule:${result.studioId}:${result.classDate}`,
      `schedule:date:${result.classDate}`,
      `class:${result.classId}`,
      `member:${result.memberId}:dashboard`,
      'studios:list'
    ];
    if (result.promoted) {
      tags.push(`member:${result.promoted.memberId}:dashboard`);
    }
    await this._invalidate(tags);

    const classTitle = t(locale, `classes.${result.templateKey}.title`);
    return {
      locale,
      bookingId: result.bookingId,
      statusKey: 'CANCELLED',
      statusLabel: t(locale, 'status.CANCELLED'),
      message: t(locale, 'messages.booking_cancelled', { classTitle }),
      promotedMemberMessage: result.promoted
        ? t(locale, 'messages.waitlist_promoted', { memberName: result.promoted.memberName })
        : null
    };
  }

  async updateClass({ classId, capacity, status, locale = DEFAULT_LOCALE }) {
    const now = new Date().toISOString();
    let affectedMemberIds = [];
    let cls;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      cls = this.stmts.getClassById.get(classId);
      if (!cls) throw new DomainError(404, 'CLASS_NOT_FOUND', { classId });

      const nextCapacity = Number.isInteger(capacity) && capacity > 0 ? capacity : cls.capacity;
      const nextStatus = status === 'CANCELLED' || status === 'SCHEDULED' ? status : cls.status;

      this.stmts.updateClassCapacityAndStatus.run(nextCapacity, nextStatus, now, classId);
      affectedMemberIds = this.stmts.getBookedMembersForClass.all(classId).map((r) => r.member_id);
      this.db.exec('COMMIT');

      cls = { ...cls, capacity: nextCapacity, status: nextStatus };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    const tags = [
      `schedule:${cls.studio_id}:${cls.class_date}`,
      `schedule:date:${cls.class_date}`,
      `class:${classId}`,
      'studios:list',
      ...affectedMemberIds.map((id) => `member:${id}:dashboard`)
    ];
    await this._invalidate(tags);

    return {
      locale,
      classId,
      capacity: cls.capacity,
      status: cls.status,
      invalidatedMemberDashboards: affectedMemberIds.length,
      message: t(locale, 'messages.class_updated')
    };
  }

  async recordStudioCheckEvent({ studioId, delta, locale = DEFAULT_LOCALE }) {
    if (!Number.isInteger(delta) || delta === 0) {
      throw new DomainError(400, 'INVALID_REQUEST', { reason: 'delta must be non-zero integer' });
    }

    const now = new Date().toISOString();
    let updated;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const studio = this.stmts.getStudioById.get(studioId);
      if (!studio) throw new DomainError(404, 'STUDIO_NOT_FOUND', { studioId });

      const nextOccupancy = Math.max(0, Math.min(studio.floor_capacity, studio.current_occupancy + delta));
      this.stmts.updateStudioOccupancy.run(nextOccupancy, now, studioId);
      this.db.exec('COMMIT');

      updated = {
        studioId,
        currentOccupancy: nextOccupancy,
        floorCapacity: studio.floor_capacity,
        percent: studio.floor_capacity > 0 ? Math.round((nextOccupancy / studio.floor_capacity) * 100) : 0
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    await this._invalidate([
      'studios:list',
      `studio:${studioId}`,
      `studio:${studioId}:occupancy`
    ]);

    return {
      locale,
      studioId: updated.studioId,
      currentOccupancy: updated.currentOccupancy,
      floorCapacity: updated.floorCapacity,
      occupancyPercent: updated.percent,
      message: t(locale, 'messages.occupancy_updated', {
        current: updated.currentOccupancy,
        capacity: updated.floorCapacity,
        percent: updated.percent
      })
    };
  }
}
