import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Opens and initializes the SQLite database schema.
 * Supports `:memory:` for fast isolated unit/integration tests or a file path.
 */
export function openDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS studios (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      floor_capacity INTEGER NOT NULL,
      current_occupancy INTEGER NOT NULL DEFAULT 0,
      amenities_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS instructors (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      specialty TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS classes (
      id TEXT PRIMARY KEY,
      studio_id TEXT NOT NULL REFERENCES studios(id),
      instructor_id TEXT NOT NULL REFERENCES instructors(id),
      template_key TEXT NOT NULL,
      category TEXT NOT NULL,
      class_date TEXT NOT NULL,
      start_time TEXT NOT NULL,
      duration_min INTEGER NOT NULL,
      capacity INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'SCHEDULED',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS members (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      home_studio_id TEXT NOT NULL REFERENCES studios(id),
      tier_key TEXT NOT NULL,
      credits_remaining INTEGER,
      preferred_locale TEXT NOT NULL DEFAULT 'en'
    );

    CREATE TABLE IF NOT EXISTS bookings (
      id TEXT PRIMARY KEY,
      class_id TEXT NOT NULL REFERENCES classes(id),
      member_id TEXT NOT NULL REFERENCES members(id),
      status TEXT NOT NULL, -- CONFIRMED | WAITLISTED | CANCELLED
      waitlist_position INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_classes_studio_date ON classes(studio_id, class_date, start_time);
    CREATE INDEX IF NOT EXISTS idx_classes_instructor ON classes(instructor_id);
    CREATE INDEX IF NOT EXISTS idx_bookings_class_status ON bookings(class_id, status, waitlist_position);
    CREATE INDEX IF NOT EXISTS idx_bookings_member_status ON bookings(member_id, status);
  `);

  return db;
}
