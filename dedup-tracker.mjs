#!/usr/bin/env node
/**
 * dedup-tracker.mjs: remove duplicate rows from applications.md
 *
 * Two rows are duplicates only when company and role match (see sameOffer in
 * lib/tracker.mjs). The highest score is kept, the most advanced status wins,
 * and notes from removed rows are carried over.
 *
 * Run: node dedup-tracker.mjs [--dry-run]
 */

import { existsSync } from 'fs';
import {
  APPS_FILE, canonicalStatus, formatRow, parseRow, parseScore, readLines, sameOffer, writeTracker,
} from './lib/tracker.mjs';

const DRY_RUN = process.argv.includes('--dry-run');

// Higher = further along. An active application outranks a terminal state.
const STATUS_RANK = {
  SKIP: 0, Discarded: 0, Rejected: 1, Evaluated: 2, Applied: 3, Responded: 4, Interview: 5, Offer: 6,
};
const rank = row => STATUS_RANK[canonicalStatus(row.status)] ?? 0;

if (!existsSync(APPS_FILE)) {
  console.log('No applications.md found. Nothing to dedup.');
  process.exit(0);
}

const lines = readLines();
const clusters = [];
lines.forEach((line, index) => {
  const row = parseRow(line);
  if (!row) return;
  const cluster = clusters.find(c => sameOffer(c[0].row, row));
  if (cluster) cluster.push({ row, index });
  else clusters.push([{ row, index }]);
});

const remove = new Set();
for (const cluster of clusters) {
  if (cluster.length < 2) continue;
  cluster.sort((a, b) => parseScore(b.row.score) - parseScore(a.row.score));
  const [keeper, ...dups] = cluster;
  const furthest = cluster.reduce((best, e) => (rank(e.row) > rank(best.row) ? e : best));

  if (furthest !== keeper) {
    console.log(`📝 #${keeper.row.num}: status set to "${furthest.row.status}" (from #${furthest.row.num})`);
  }
  const notes = [...new Set(cluster.map(e => e.row.notes).filter(Boolean))].join(' / ');
  const pdf = cluster.some(e => e.row.pdf.includes('✅')) ? '✅' : keeper.row.pdf;
  lines[keeper.index] = formatRow({ ...keeper.row, status: furthest.row.status, pdf, notes });

  for (const { row, index } of dups) {
    remove.add(index);
    console.log(`🗑️  Remove #${row.num} (${row.company} - ${row.role}, ${row.score}), kept #${keeper.row.num} (${keeper.row.score})`);
  }
}

console.log(`\n📊 ${remove.size} duplicates ${DRY_RUN ? 'found' : 'removed'}`);
if (DRY_RUN) {
  console.log('(dry-run, no changes written)');
} else if (remove.size > 0) {
  writeTracker(lines.filter((_, i) => !remove.has(i)).join('\n'));
  console.log('✅ Written to applications.md (backup: applications.md.bak)');
}
