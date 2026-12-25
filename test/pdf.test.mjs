import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(join(tmpdir(), 'cv pdf '));
after(() => rmSync(dir, { recursive: true, force: true }));
const run = (...args) => spawnSync(process.execPath, [join(REPO, 'generate-pdf.mjs'), ...args], { encoding: 'utf-8' });
const template = readFileSync(join(REPO, 'templates/cv-template.html'), 'utf-8');

test('the CV uses the bundled fonts', () => {
  writeFileSync(join(dir, 'cv.html'), template.replace('{{PAGE_WIDTH}}', '210mm').replaceAll('./fonts/dm', '../fonts/dm').replace(/\{\{(\w+)\}\}/g, 'Sample'));
  const out = join(dir, 'new folder', 'cv.pdf');
  const r = run(join(dir, 'cv.html'), out);
  assert.equal(r.status, 0, r.stderr);
  const pdf = readFileSync(out).toString('latin1');
  assert.match(pdf, /SpaceGrotesk/);
  assert.match(pdf, /DMSans/);
});

test('a CV with unfilled placeholders is refused', () => {
  const r = run(join(REPO, 'templates/cv-template.html'), join(dir, 'x.pdf'));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Unfilled template placeholders: .*\{\{NAME\}\}/);
});
