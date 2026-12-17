import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from './schema.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_DB_PATH = path.resolve(__dirname, '../../data/pranapulse.db');

const STUDIO_DEFINITIONS = [
  { id: 'studio-01', slug: 'bandra_west', floorCapacity: 85, currentOccupancy: 52, amenities: ['sauna', 'yoga_props', 'showers', 'cafe'] },
  { id: 'studio-02', slug: 'navrangpura', floorCapacity: 70, currentOccupancy: 31, amenities: ['yoga_props', 'showers', 'parking'] },
  { id: 'studio-03', slug: 'indiranagar', floorCapacity: 90, currentOccupancy: 64, amenities: ['sauna', 'steam', 'yoga_props', 'showers', 'cafe'] },
  { id: 'studio-04', slug: 'koramangala', floorCapacity: 80, currentOccupancy: 47, amenities: ['yoga_props', 'showers', 'cafe'] },
  { id: 'studio-05', slug: 'vesu', floorCapacity: 65, currentOccupancy: 22, amenities: ['steam', 'yoga_props', 'showers', 'parking'] },
  { id: 'studio-06', slug: 'connaught_place', floorCapacity: 95, currentOccupancy: 79, amenities: ['sauna', 'steam', 'yoga_props', 'showers', 'cafe', 'parking'] },
  { id: 'studio-07', slug: 'koregaon_park', floorCapacity: 75, currentOccupancy: 41, amenities: ['yoga_props', 'showers', 'cafe'] },
  { id: 'studio-08', slug: 'jayanagar', floorCapacity: 60, currentOccupancy: 19, amenities: ['yoga_props', 'showers'] },
  { id: 'studio-09', slug: 'alkapuri', floorCapacity: 60, currentOccupancy: 27, amenities: ['yoga_props', 'showers', 'parking'] },
  { id: 'studio-10', slug: 'lower_parel', floorCapacity: 100, currentOccupancy: 84, amenities: ['sauna', 'steam', 'yoga_props', 'showers', 'cafe'] },
  { id: 'studio-11', slug: 'cyber_hub', floorCapacity: 90, currentOccupancy: 68, amenities: ['sauna', 'yoga_props', 'showers', 'cafe', 'parking'] },
  { id: 'studio-12', slug: 'satellite', floorCapacity: 70, currentOccupancy: 35, amenities: ['steam', 'yoga_props', 'showers', 'parking'] }
];

const INSTRUCTOR_NAMES = [
  'Aarav Mehta', 'Diya Nair', 'Rohan Kulkarni', 'Ananya Deshmukh',
  'Kabir Sharma', 'Meera Patel', 'Vikram Joshi', 'Neha Kapoor',
  'Siddharth Rao', 'Ishita Shah', 'Arjun Verma', 'Kavya Iyer',
  'Devansh Bhatt', 'Priya Menon', 'Karan Malhotra', 'Sneha Trivedi',
  'Aditya Sengupta', 'Ritu Chatterjee', 'Nikhil Bansal', 'Pooja Parekh',
  'Varun Hegde', 'Tanvi Gokhale', 'Manav Khanna', 'Shruti Acharya'
];

const CLASS_TEMPLATES = [
  { key: 'vinyasa_flow', category: 'yoga', durationMin: 60, capacity: 24, startTime: '06:30' },
  { key: 'hiit_burn', category: 'hiit', durationMin: 45, capacity: 20, startTime: '07:45' },
  { key: 'reformer_pilates', category: 'pilates', durationMin: 50, capacity: 14, startTime: '09:30' },
  { key: 'ashtanga_primary', category: 'yoga', durationMin: 75, capacity: 22, startTime: '17:30' },
  { key: 'power_spin', category: 'spin', durationMin: 45, capacity: 26, startTime: '18:45' },
  { key: 'kettlebell_strength', category: 'strength', durationMin: 50, capacity: 18, startTime: '19:45' },
  { key: 'restorative_yin', category: 'yoga', durationMin: 60, capacity: 24, startTime: '20:45' }
];

const TIERS = [
  { key: 'GOLD_UNLIMITED', credits: null },
  { key: 'YOGA_FLEX_10', credits: 8 },
  { key: 'TRIAL_PASS', credits: 3 }
];

const LOCALES = ['en', 'hi', 'gu'];

/**
 * Populates a fresh SQLite database with deterministic realistic gym chain data.
 */
export function seedDatabase(db, { days = 90, memberCount = 1200, baseDate = '2026-12-15' } = {}) {
  const existingStudios = db.prepare('SELECT COUNT(*) AS cnt FROM studios').get().cnt;
  if (existingStudios > 0) {
    return { skipped: true };
  }

  const now = new Date().toISOString();
  const baseTime = Date.parse(`${baseDate}T00:00:00Z`);

  db.exec('BEGIN');
  try {
    const insertStudio = db.prepare(
      'INSERT INTO studios (id, slug, floor_capacity, current_occupancy, amenities_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    );
    for (const s of STUDIO_DEFINITIONS) {
      insertStudio.run(s.id, s.slug, s.floorCapacity, s.currentOccupancy, JSON.stringify(s.amenities), now);
    }

    const insertInstructor = db.prepare('INSERT INTO instructors (id, name, specialty) VALUES (?, ?, ?)');
    INSTRUCTOR_NAMES.forEach((name, idx) => {
      const cat = CLASS_TEMPLATES[idx % CLASS_TEMPLATES.length].category;
      insertInstructor.run(`inst-${String(idx + 1).padStart(2, '0')}`, name, cat);
    });

    const insertClass = db.prepare(`
      INSERT INTO classes (id, studio_id, instructor_id, template_key, category, class_date, start_time, duration_min, capacity, status, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'SCHEDULED', ?)
    `);

    const classIds = [];
    for (let d = -2; d < days - 2; d += 1) {
      const dateStr = new Date(baseTime + d * 86_400_000).toISOString().slice(0, 10);
      for (let sIdx = 0; sIdx < STUDIO_DEFINITIONS.length; sIdx += 1) {
        const studio = STUDIO_DEFINITIONS[sIdx];
        for (let tIdx = 0; tIdx < CLASS_TEMPLATES.length; tIdx += 1) {
          const tpl = CLASS_TEMPLATES[tIdx];
          const classId = `cls-${studio.id}-${dateStr}-${String(tIdx + 1).padStart(2, '0')}`;
          const instId = `inst-${String(((sIdx * 3 + tIdx + Math.abs(d)) % INSTRUCTOR_NAMES.length) + 1).padStart(2, '0')}`;
          insertClass.run(
            classId,
            studio.id,
            instId,
            tpl.key,
            tpl.category,
            dateStr,
            tpl.startTime,
            tpl.durationMin,
            tpl.capacity,
            now
          );
          classIds.push({ classId, capacity: tpl.capacity, studioIdx: sIdx, dayOffset: d, tplIdx: tIdx });
        }
      }
    }

    const insertMember = db.prepare(
      'INSERT INTO members (id, name, home_studio_id, tier_key, credits_remaining, preferred_locale) VALUES (?, ?, ?, ?, ?, ?)'
    );
    for (let m = 1; m <= memberCount; m += 1) {
      const memberId = `member-${String(m).padStart(4, '0')}`;
      const homeStudio = STUDIO_DEFINITIONS[m % STUDIO_DEFINITIONS.length].id;
      const tier = TIERS[m % TIERS.length];
      const locale = LOCALES[m % LOCALES.length];
      insertMember.run(memberId, `Member ${m}`, homeStudio, tier.key, tier.credits, locale);
    }

    const insertBooking = db.prepare(`
      INSERT INTO bookings (id, class_id, member_id, status, waitlist_position, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    let bookingSeq = 1;
    for (let i = 0; i < classIds.length; i += 1) {
      const c = classIds[i];
      // Leave room on some classes and fill others so tests & load tests see OPEN, ALMOST_FULL, and FULL
      const fillRatio = (i % 5 === 0) ? 1.0 : (i % 3 === 0 ? 0.85 : 0.55);
      const confirmedCount = Math.min(c.capacity, Math.floor(c.capacity * fillRatio));
      const waitlistCount = fillRatio === 1.0 ? 2 : 0;

      for (let b = 0; b < confirmedCount + waitlistCount; b += 1) {
        const memberNum = ((i * 17 + b * 13) % memberCount) + 1;
        const memberId = `member-${String(memberNum).padStart(4, '0')}`;
        const status = b < confirmedCount ? 'CONFIRMED' : 'WAITLISTED';
        const waitlistPos = status === 'WAITLISTED' ? b - confirmedCount + 1 : null;
        insertBooking.run(
          `bkg-${String(bookingSeq++).padStart(6, '0')}`,
          c.classId,
          memberId,
          status,
          waitlistPos,
          now,
          now
        );
      }
    }

    db.exec('COMMIT');
    return {
      skipped: false,
      studios: STUDIO_DEFINITIONS.length,
      classes: classIds.length,
      members: memberCount,
      bookings: bookingSeq - 1
    };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const db = openDatabase(DEFAULT_DB_PATH);
  const result = seedDatabase(db);
  console.log('Seed completed:', result);
  db.close();
}
