#!/usr/bin/env node
/**
 * normalize-statuses.mjs: rewrite statuses in applications.md to canonical labels
 *
 * Canonical labels and aliases (including the older Spanish ones) come from
 * templates/states.yml. Bold and dates are stripped from the status column.
 * Unknown statuses are reported and left alone.
 *
 * Run: node normalize-statuses.mjs [--dry-run]
 */

import { existsSync } from 'fs';
import { APPS_FILE, canonicalStatus, formatRow, parseRow, readLines, writeTracker } from './lib/tracker.mjs';

const DRY_RUN = process.argv.includes('--dry-run');

if (!existsSync(APPS_FILE)) {
  console.log('No applications.md found. Nothing to normalize.');
  process.exit(0);
}

const lines = readLines();
const unknowns = [];
let changes = 0;

lines.forEach((line, i) => {
  const row = parseRow(line);
  if (!row) return;

  const status = canonicalStatus(row.status);
  if (!status) {
    unknowns.push(`  #${row.num} (line ${i + 1}): "${row.status}"`);
    return;
  }
  const score = row.score.replace(/\*\*/g, '');
  if (status === row.status && score === row.score) return;

  // "Duplicado #12", "Repost #12" and trailing dates carry details worth keeping
  const old = row.status.replace(/\*\*/g, '').trim();
  const notes = /\d/.test(old) && !row.notes.includes(old) ? [old, row.notes].filter(Boolean).join('. ') : row.notes;
  lines[i] = formatRow({ ...row, status, score, notes });
  changes++;
  console.log(`#${row.num}: "${row.status}" -> "${status}"`);
});

if (unknowns.length > 0) {
  console.log(`\n⚠️  ${unknowns.length} unknown statuses, left unchanged:\n${unknowns.join('\n')}`);
}

console.log(`\n📊 ${changes} rows ${DRY_RUN ? 'to normalize' : 'normalized'}`);
if (DRY_RUN) {
  console.log('(dry-run, no changes written)');
} else if (changes > 0) {
  writeTracker(lines.join('\n'));
  console.log('✅ Written to applications.md (backup: applications.md.bak)');
}
