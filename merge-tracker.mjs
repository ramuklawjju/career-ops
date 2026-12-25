#!/usr/bin/env node
/**
 * merge-tracker.mjs: merge batch/tracker-additions/*.tsv into applications.md
 *
 * Accepted formats, one entry per line:
 * - 9-col TSV: num, date, company, role, status, score, pdf, report, notes
 * - 8-col TSV: same without notes
 * - Markdown table row: | num | date | company | role | score | status | ... |
 *
 * An addition is a duplicate when company and role match an existing row, or when
 * the company and report number match. A higher score updates the row in place.
 * A clash on the tracker number alone is not a duplicate: parallel workers can
 * pick the same number, so the addition gets the next free one.
 *
 * Files that cannot be parsed stay in tracker-additions/ so nothing is lost.
 *
 * Run: node merge-tracker.mjs [--dry-run] [--verify]
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync } from 'fs';
import { execFileSync } from 'child_process';
import { join } from 'path';
import { fileURLToPath } from 'url';
import {
  ADDITIONS_DIR, APPS_FILE, EMPTY_TRACKER, canonicalStatus, formatRow, normalizeCompany,
  parseRow, parseScore, readLines, reportNumber, sameOffer, writeTracker,
} from './lib/tracker.mjs';

const MERGED_DIR = join(ADDITIONS_DIR, 'merged');
const DRY_RUN = process.argv.includes('--dry-run');
const VERIFY = process.argv.includes('--verify');

const isScore = s => /^\d+(\.\d+)?\/5$/.test(s) || s === 'N/A' || s === 'DUP';

function parseAddition(line, file) {
  let entry;
  if (line.startsWith('|')) {
    entry = parseRow(line);
    if (!entry) {
      console.warn(`⚠️  ${file}: malformed table row`);
      return null;
    }
  } else {
    // Workers sometimes write the two characters "\t" instead of a real tab
    const parts = (line.includes('\t') ? line.split('\t') : line.split('\\t')).map(s => s.trim());
    if (parts.length < 8) {
      console.warn(`⚠️  ${file}: expected at least 8 columns, got ${parts.length}`);
      return null;
    }
    const swapped = isScore(parts[4]) && !isScore(parts[5]);
    entry = {
      num: /^\d+$/.test(parts[0]) ? parseInt(parts[0], 10) : 0,
      date: parts[1], company: parts[2], role: parts[3],
      status: swapped ? parts[5] : parts[4],
      score: swapped ? parts[4] : parts[5],
      pdf: parts[6], report: parts[7], notes: parts.slice(8).join(' '),
    };
  }
  if (!entry.num || !entry.company || !entry.role) {
    console.warn(`⚠️  ${file}: missing entry number, company or role`);
    return null;
  }
  const status = canonicalStatus(entry.status);
  if (!status) console.warn(`⚠️  ${file}: unknown status "${entry.status}", using "Evaluated"`);
  return { ...entry, status: status || 'Evaluated' };
}

/** Never overwrite an earlier merged file: batch IDs restart from 1. */
function archivePath(file) {
  let target = join(MERGED_DIR, file);
  for (let i = 2; existsSync(target); i++) {
    target = join(MERGED_DIR, file.replace(/\.tsv$/, `-${i}.tsv`));
  }
  return target;
}

const files = existsSync(ADDITIONS_DIR)
  ? readdirSync(ADDITIONS_DIR)
    .filter(f => f.endsWith('.tsv'))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  : [];
if (files.length === 0) {
  console.log('✅ No pending additions to merge.');
  process.exit(0);
}

const lines = existsSync(APPS_FILE) ? readLines() : EMPTY_TRACKER.split('\n');
const separator = lines.findIndex(l => /^\s*\|[\s:|-]+\|\s*$/.test(l) && l.includes('---'));
if (separator < 0) {
  console.error(`❌ No table header found in ${APPS_FILE}. Nothing merged.`);
  process.exit(1);
}

const existing = [];
lines.forEach((line, index) => {
  const row = parseRow(line);
  if (row) existing.push({ row, index });
});
const newEntries = [];
const usedNums = new Set(existing.map(e => e.row.num));
let maxNum = Math.max(0, ...usedNums);

console.log(`📊 Existing: ${existing.length} entries, max #${maxNum}`);
console.log(`📥 Found ${files.length} pending files`);

let added = 0, updated = 0, skipped = 0;
const done = [], rejected = [];

for (const file of files) {
  const entries = readFileSync(join(ADDITIONS_DIR, file), 'utf-8')
    .split(/\r?\n/).filter(l => l.trim()).map(l => parseAddition(l.trim(), file));
  // All or nothing per file, so a retry after a manual fix cannot half-apply
  if (entries.length === 0 || entries.includes(null)) {
    rejected.push(file);
    continue;
  }

  for (const add of entries) {
    const label = `${add.company} - ${add.role}`;
    const reportNum = reportNumber(add.report);
    const match = [...existing, ...newEntries].find(({ row }) =>
      sameOffer(row, add) ||
      (reportNum !== null && reportNumber(row.report) === reportNum &&
        normalizeCompany(row.company) === normalizeCompany(add.company)));

    if (match) {
      const oldScore = parseScore(match.row.score);
      const newScore = parseScore(add.score);
      if (newScore <= oldScore) {
        console.log(`⏭️  Skip: ${label} (existing #${match.row.num} ${oldScore} >= new ${newScore})`);
        skipped++;
        continue;
      }
      console.log(`🔄 Update: #${match.row.num} ${label} (${oldScore} -> ${newScore})`);
      match.row = {
        ...add,
        num: match.row.num,
        status: match.row.status,
        pdf: add.pdf.includes('✅') ? add.pdf : match.row.pdf,
        notes: [`Re-eval ${add.date} (${oldScore} -> ${newScore}).`, add.notes, match.row.notes].filter(Boolean).join(' '),
      };
      match.changed = true;
      updated++;
    } else {
      const num = usedNums.has(add.num) ? maxNum + 1 : add.num;
      if (num !== add.num) console.log(`🔢 #${add.num} is taken, using #${num} for ${label}`);
      usedNums.add(num);
      maxNum = Math.max(maxNum, num);
      newEntries.push({ row: { ...add, num } });
      console.log(`➕ Add #${num}: ${label} (${add.score})`);
      added++;
    }
  }
  done.push(file);
}

for (const e of existing) {
  if (e.changed) lines[e.index] = formatRow(e.row);
}
lines.splice(separator + 1, 0, ...newEntries.map(e => formatRow(e.row)));

if (!DRY_RUN && done.length > 0) {
  if (added + updated > 0) writeTracker(lines.join('\n'));
  mkdirSync(MERGED_DIR, { recursive: true });
  for (const file of done) renameSync(join(ADDITIONS_DIR, file), archivePath(file));
  console.log(`\n✅ Moved ${done.length} files to merged/`);
}

console.log(`\n📊 Summary: +${added} added, ${updated} updated, ${skipped} skipped, ${rejected.length} rejected`);
if (rejected.length > 0) console.log(`⚠️  Left in tracker-additions/ to fix by hand: ${rejected.join(', ')}`);
if (DRY_RUN) console.log('(dry-run, no changes written)');

if (VERIFY && !DRY_RUN) {
  console.log('\n--- Running verification ---');
  try {
    execFileSync(process.execPath, [fileURLToPath(new URL('verify-pipeline.mjs', import.meta.url))], { stdio: 'inherit' });
  } catch {
    process.exit(1);
  }
}
