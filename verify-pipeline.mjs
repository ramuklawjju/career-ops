#!/usr/bin/env node
/**
 * verify-pipeline.mjs: health check for the application tracker
 *
 * Errors:   unknown status, broken report link, bad score, malformed row,
 *           tracker number used twice
 * Warnings: status alias, duplicate company+role, bold score, report without
 *           a URL header, pending TSVs
 *
 * Run: node verify-pipeline.mjs
 */

import { existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import {
  ADDITIONS_DIR, APPS_FILE, CANONICAL_STATUSES, ROOT, canonicalStatus, parseRow, readLines, sameOffer,
} from './lib/tracker.mjs';

if (!existsSync(APPS_FILE)) {
  console.log('\n📊 No applications.md found. This is normal for a fresh setup.');
  console.log('   The file will be created when you evaluate your first offer.\n');
  process.exit(0);
}

let errors = 0, warnings = 0;

/** Print each finding, or a single OK line when there is none. */
function section(okMessage, findings) {
  for (const { level, msg } of findings) {
    console.log(`${level === 'error' ? '❌' : '⚠️ '} ${msg}`);
    if (level === 'error') errors++; else warnings++;
  }
  if (findings.length === 0) console.log(`✅ ${okMessage}`);
}
const error = msg => ({ level: 'error', msg });
const warn = msg => ({ level: 'warn', msg });

const lines = readLines();
const rows = lines.map(parseRow).filter(Boolean);
console.log(`\n📊 Checking ${rows.length} entries in applications.md\n`);

section('All statuses are canonical', rows.flatMap(r => {
  if (CANONICAL_STATUSES.includes(r.status)) return [];
  const status = canonicalStatus(r.status);
  return [status
    ? warn(`#${r.num}: Status "${r.status}" should be "${status}" (run: node normalize-statuses.mjs)`)
    : error(`#${r.num}: Unknown status "${r.status}"`)];
}));

section('No duplicate offers', rows.flatMap((r, i) => {
  const first = rows.findIndex(other => sameOffer(other, r));
  return first < i ? [warn(`#${rows[first].num} and #${r.num} look like the same offer (${r.company} - ${r.role})`)] : [];
}));

section('Tracker numbers are unique', rows.flatMap((r, i) =>
  rows.findIndex(other => other.num === r.num) < i ? [error(`#${r.num} is used by more than one row`)] : []));

section('All report links valid', rows.flatMap(r => {
  const link = r.report.match(/\]\(([^)]+)\)/)?.[1];
  if (!link) return [];
  const path = join(ROOT, link);
  if (!existsSync(path)) return [error(`#${r.num}: Report not found: ${link}`)];
  return /^\*\*URL:\*\*/m.test(readFileSync(path, 'utf-8').slice(0, 2000))
    ? [] : [warn(`#${r.num}: Report has no **URL:** header: ${link}`)];
}));

section('All scores valid', rows.flatMap(r => {
  const s = r.score.replace(/\*\*/g, '').trim();
  if (s !== 'N/A' && s !== 'DUP' && !(/^\d+(\.\d+)?\/5$/.test(s) && parseFloat(s) <= 5)) {
    return [error(`#${r.num}: Invalid score "${r.score}"`)];
  }
  return r.score.includes('**') ? [warn(`#${r.num}: Score has markdown bold: "${r.score}"`)] : [];
}));

section('All rows properly formatted', lines.flatMap((line, i) => {
  const isTable = line.trim().startsWith('|');
  const isHeader = /^\s*\|\s*#\s*\|/.test(line) || /^[\s|:-]+$/.test(line);
  return isTable && !isHeader && !parseRow(line) ? [error(`Line ${i + 1} is malformed: ${line.slice(0, 80)}`)] : [];
}));

const pending = existsSync(ADDITIONS_DIR) ? readdirSync(ADDITIONS_DIR).filter(f => f.endsWith('.tsv')) : [];
section('No pending TSVs', pending.length
  ? [warn(`${pending.length} unmerged TSVs in tracker-additions/ (run: node merge-tracker.mjs)`)] : []);

console.log('\n' + '='.repeat(50));
console.log(`📊 Pipeline Health: ${errors} errors, ${warnings} warnings`);
console.log(errors ? '🔴 Pipeline has errors, fix before proceeding'
  : warnings ? '🟡 Pipeline OK with warnings' : '🟢 Pipeline is clean!');
process.exit(errors > 0 ? 1 : 0);
