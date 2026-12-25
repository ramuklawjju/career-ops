/**
 * lib/tracker.mjs: shared parsing, matching and I/O for data/applications.md.
 *
 * Every script that touches the tracker goes through this module, so statuses,
 * row parsing and duplicate rules cannot drift apart between scripts.
 * Canonical statuses come from templates/states.yml.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import yaml from 'js-yaml';

const CODE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Project root holding the user's data. CAREER_OPS_ROOT overrides it (used by tests). */
export const ROOT = process.env.CAREER_OPS_ROOT ? resolve(process.env.CAREER_OPS_ROOT) : CODE_ROOT;

export const ADDITIONS_DIR = join(ROOT, 'batch', 'tracker-additions');

const LEGACY_APPS_FILE = join(ROOT, 'applications.md');
const DATA_APPS_FILE = join(ROOT, 'data', 'applications.md');

/** data/applications.md is standard; applications.md in the root is the old layout. */
export const APPS_FILE = !existsSync(DATA_APPS_FILE) && existsSync(LEGACY_APPS_FILE)
  ? LEGACY_APPS_FILE
  : DATA_APPS_FILE;

export const EMPTY_TRACKER = `# Applications Tracker

| # | Date | Company | Role | Score | Status | PDF | Report | Notes |
|---|------|---------|------|-------|--------|-----|--------|-------|
`;

// ---- Statuses ----

const { states } = yaml.load(readFileSync(join(CODE_ROOT, 'templates', 'states.yml'), 'utf-8'));

export const CANONICAL_STATUSES = states.map(s => s.label);

const STATUS_LOOKUP = new Map();
for (const s of states) {
  for (const name of [s.id, s.label, ...(s.aliases || [])]) {
    STATUS_LOOKUP.set(String(name).toLowerCase(), s.label);
  }
}

/**
 * Resolve any known spelling (English, Spanish, bold, trailing date) to its
 * canonical label. Returns null when the status is not recognised.
 */
export function canonicalStatus(raw) {
  const clean = raw
    .replace(/\*\*/g, '')
    .replace(/\s+\d{4}-\d{2}-\d{2}.*$/, '')
    .trim()
    .toLowerCase();
  if (STATUS_LOOKUP.has(clean)) return STATUS_LOOKUP.get(clean);
  if (/^(duplicado|duplicate|dup|repost)\b/.test(clean)) return 'Discarded';
  if (/^geo.?blocker\b/.test(clean)) return 'SKIP';
  return null;
}

// ---- Rows ----

/** Parse one table row. Returns null for headers, separators and other lines. */
export function parseRow(line) {
  if (!line.trim().startsWith('|')) return null;
  const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
  if (cells.length < 8 || !/^\d+$/.test(cells[0])) return null;
  const num = parseInt(cells[0], 10);
  if (num === 0) return null;
  const [, date, company, role, score, status, pdf, report] = cells;
  return { num, date, company, role, score, status, pdf, report, notes: cells.slice(8).join(' / ') };
}

/** A pipe or newline inside a cell would shift every column after it. */
function cell(value) {
  return String(value ?? '').replace(/\s*\|\s*/g, ' / ').replace(/[\r\n\t]+/g, ' ').trim();
}

export function formatRow(r) {
  const cells = [r.num, r.date, r.company, r.role, r.score, r.status, r.pdf, r.report, r.notes];
  return `| ${cells.map(cell).join(' | ')} |`;
}

export function parseScore(s) {
  const m = s.replace(/\*\*/g, '').match(/\d+(\.\d+)?/);
  return m ? parseFloat(m[0]) : 0;
}

export function reportNumber(report) {
  const m = report.match(/\[(\d+)\]/);
  return m ? parseInt(m[1], 10) : null;
}

// ---- Matching ----

export function normalizeCompany(name) {
  return name.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]/gu, '');
}

const ROLE_SYNONYMS = { sr: 'senior', jr: 'junior', eng: 'engineer', mgr: 'manager' };
const ROLE_NOISE = new Set(['remote', 'hybrid', 'onsite', 'the', 'of', 'and', 'for']);

function roleKey(role) {
  const words = role.toLowerCase().normalize('NFKD').match(/[\p{L}\p{N}+#]+/gu) || [];
  return words.map(w => ROLE_SYNONYMS[w] || w).filter(w => !ROLE_NOISE.has(w)).sort().join(' ');
}

/**
 * Same posting: same company and same role words, ignoring order, punctuation,
 * common abbreviations and remote/hybrid tags. This is strict on purpose.
 * Matches get merged or deleted, and "Backend Engineer" and "Frontend Engineer"
 * at one company are two applications.
 */
export function sameOffer(a, b) {
  return normalizeCompany(a.company) === normalizeCompany(b.company) && roleKey(a.role) === roleKey(b.role);
}

// ---- I/O ----

export function readLines(file = APPS_FILE) {
  return readFileSync(file, 'utf-8').split(/\r?\n/);
}

/** Back up the current tracker, then replace it atomically. */
export function writeTracker(content) {
  mkdirSync(dirname(APPS_FILE), { recursive: true });
  if (existsSync(APPS_FILE)) copyFileSync(APPS_FILE, `${APPS_FILE}.bak`);
  const tmp = `${APPS_FILE}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, APPS_FILE);
}
