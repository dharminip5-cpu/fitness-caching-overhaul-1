import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCALES_DIR = path.resolve(__dirname, '../../locales');

export const SUPPORTED_LOCALES = ['en', 'hi', 'gu'];
export const DEFAULT_LOCALE = 'en';

/**
 * Loads all locale JSON files into memory at startup.
 */
function loadDictionaries() {
  const dicts = {};
  for (const locale of SUPPORTED_LOCALES) {
    const filePath = path.join(LOCALES_DIR, `${locale}.json`);
    dicts[locale] = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  }
  return dicts;
}

const dictionaries = loadDictionaries();

/**
 * Resolves a dotted key (e.g. "classes.vinyasa_flow.title") from a nested dictionary.
 */
function lookupKey(dict, key) {
  const parts = key.split('.');
  let current = dict;
  for (const part of parts) {
    if (current == null || typeof current !== 'object') return undefined;
    current = current[part];
  }
  return typeof current === 'string' ? current : undefined;
}

/**
 * Replaces {placeholder} tokens with values from params.
 */
function interpolate(template, params = {}) {
  return template.replace(/\{(\w+)\}/g, (match, token) =>
    Object.prototype.hasOwnProperty.call(params, token) ? String(params[token]) : match
  );
}

/**
 * Translates a key for the given locale with optional interpolation params.
 * Falls back to DEFAULT_LOCALE if a key is missing.
 */
export function t(locale, key, params = {}) {
  const safeLocale = SUPPORTED_LOCALES.includes(locale) ? locale : DEFAULT_LOCALE;
  const template = lookupKey(dictionaries[safeLocale], key) ?? lookupKey(dictionaries[DEFAULT_LOCALE], key);
  if (!template) {
    throw new Error(`Missing i18n key "${key}" for locale "${safeLocale}"`);
  }
  return interpolate(template, params);
}

/**
 * Negotiates locale from explicit query parameter or Accept-Language header.
 * Throws a structured DomainError when an explicit unsupported lang is passed.
 */
export function resolveLocale({ queryLang, acceptLanguage } = {}) {
  if (queryLang) {
    const normalized = String(queryLang).trim().toLowerCase().split(/[-_]/)[0];
    if (SUPPORTED_LOCALES.includes(normalized)) {
      return normalized;
    }
    const err = new Error(t(DEFAULT_LOCALE, 'errors.INVALID_LOCALE', { locale: queryLang }));
    err.code = 'INVALID_LOCALE';
    err.statusCode = 400;
    err.params = { locale: queryLang };
    throw err;
  }

  if (acceptLanguage) {
    const candidates = String(acceptLanguage)
      .split(',')
      .map((part) => {
        const [tag, qPart] = part.trim().split(';');
        const q = qPart && qPart.startsWith('q=') ? Number.parseFloat(qPart.slice(2)) : 1;
        return { lang: tag.toLowerCase().split(/[-_]/)[0], q: Number.isFinite(q) ? q : 0 };
      })
      .sort((a, b) => b.q - a.q);

    for (const candidate of candidates) {
      if (SUPPORTED_LOCALES.includes(candidate.lang)) {
        return candidate.lang;
      }
    }
  }

  return DEFAULT_LOCALE;
}

/**
 * Exposes loaded dictionaries for completeness validation in tests.
 */
export function getAllDictionaries() {
  return dictionaries;
}
