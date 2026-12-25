#!/usr/bin/env node
/**
 * scan-portals.mjs: find new offers through public ATS APIs, without an LLM
 *
 * Reads tracked_companies from portals.yml and queries the public JSON APIs of
 * Greenhouse, Ashby and Lever. Titles are filtered with title_filter, known
 * offers are dropped, and new ones are added to data/pipeline.md and
 * data/scan-history.tsv. Companies on other platforms are listed at the end so
 * that /career-ops scan can cover them with a browser.
 *
 * Run: node scan-portals.mjs [--dry-run] [--company=NAME] [--days=N]
 *
 * --days=N keeps offers published in the last N days (default 14, 0 = no limit),
 * so that a first scan does not queue hundreds of old postings.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { pathToFileURL } from 'url';
import yaml from 'js-yaml';
import { APPS_FILE, ROOT, parseRow, readLines, sameOffer } from './lib/tracker.mjs';

const PORTALS_FILE = join(ROOT, 'portals.yml');
const PIPELINE_FILE = join(ROOT, 'data', 'pipeline.md');
const HISTORY_FILE = join(ROOT, 'data', 'scan-history.tsv');
const HISTORY_HEADER = 'url\tfirst_seen\tportal\ttitle\tcompany\tstatus\n';
const CONCURRENCY = 6;
const TIMEOUT_MS = 20_000;
const DEFAULT_DAYS = 14;

/** Work out which public API serves a company, or null if none does. */
export function detectProvider({ api = '', careers_url: url = '' }) {
  let m = `${api} ${url}`.match(/(?:boards-api|job-boards(?:\.eu)?|boards(?:\.eu)?)\.greenhouse\.io\/(?:v1\/boards\/)?([\w-]+)/);
  if (m) {
    return {
      name: 'Greenhouse',
      url: `https://boards-api.greenhouse.io/v1/boards/${m[1]}/jobs`,
      parse: j => j.jobs.map(x => ({ title: x.title, url: x.absolute_url, published: x.first_published })),
    };
  }
  m = url.match(/jobs\.ashbyhq\.com\/([^/?#]+)/);
  if (m) {
    return {
      name: 'Ashby',
      url: `https://api.ashbyhq.com/posting-api/job-board/${m[1]}`,
      parse: j => j.jobs.filter(x => x.isListed !== false).map(x => ({ title: x.title, url: x.jobUrl, published: x.publishedAt })),
    };
  }
  m = url.match(/jobs\.(eu\.)?lever\.co\/([^/?#]+)/);
  if (m) {
    return {
      name: 'Lever',
      url: `https://api.${m[1] || ''}lever.co/v0/postings/${m[2]}?mode=json`,
      parse: j => j.map(x => ({ title: x.text, url: x.hostedUrl, published: x.createdAt })),
    };
  }
  return null;
}

/**
 * Whole-word, case-insensitive match with an optional plural "s". Substring
 * matching would let "AI" accept "Retail" and "Intern" reject "Internal Tools".
 */
function keywordRegex(keyword) {
  const escaped = String(keyword).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}s?(?![\\p{L}\\p{N}])`, 'iu');
}

export function buildTitleFilter({ positive, negative } = {}) {
  const wanted = (positive || []).map(keywordRegex);
  const unwanted = (negative || []).map(keywordRegex);
  return title => (wanted.length === 0 || wanted.some(r => r.test(title))) && !unwanted.some(r => r.test(title));
}

/** Drop tracking parameters so that one posting always has one URL. */
export function normalizeUrl(raw) {
  try {
    const u = new URL(raw);
    for (const key of [...u.searchParams.keys()]) {
      if (/^(utm_.*|gh_src|lever-source.*|ref|source)$/i.test(key)) u.searchParams.delete(key);
    }
    u.hash = '';
    return u.href.replace(/\/$/, '');
  } catch {
    return raw;
  }
}

/** Titles come from third parties; keep them from breaking our line formats. */
const clean = s => String(s ?? '').replace(/\s*\|\s*/g, ' / ').replace(/\s+/g, ' ').trim();

async function fetchJobs(provider) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(provider.url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      if (attempt < 2) continue;
      throw new Error(err.name === 'TimeoutError' ? 'timeout' : (err.cause?.code || err.message));
    }
    if (res.ok) return provider.parse(await res.json()).filter(j => j.title && /^https?:\/\//.test(j.url));
    if (res.status < 500 || attempt >= 2) throw new Error(`HTTP ${res.status}`);
  }
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  }));
  return results;
}

/** URLs already queued or recorded. Title-filtered ones stay eligible, because filters change. */
function loadSeenUrls() {
  const seen = new Set();
  if (existsSync(HISTORY_FILE)) {
    for (const line of readLines(HISTORY_FILE)) {
      const cols = line.split('\t');
      if (cols[0].startsWith('http') && cols[5] !== 'skipped_title') seen.add(normalizeUrl(cols[0]));
    }
  }
  if (existsSync(PIPELINE_FILE)) {
    for (const url of readFileSync(PIPELINE_FILE, 'utf-8').match(/https?:\/\/[^\s|)]+/g) || []) seen.add(normalizeUrl(url));
  }
  return seen;
}

/** Insert offers at the end of the pending section of pipeline.md. */
export function addToPipeline(content, offers) {
  const lines = (content || '## Pendientes\n\n## Procesadas\n').split(/\r?\n/);
  let start = lines.findIndex(l => /^##\s+(pendientes|pending)\b/i.test(l));
  if (start < 0) {
    lines.push('## Pendientes', '');
    start = lines.length - 2;
  }
  let end = lines.findIndex((l, i) => i > start && /^##\s/.test(l));
  if (end < 0) end = lines.length;
  while (end > start + 1 && !lines[end - 1].trim()) end--;
  lines.splice(end, 0, ...offers.map(o => `- [ ] ${o.url} | ${o.company} | ${o.title}`));
  return lines.join('\n');
}

async function main() {
  const args = process.argv.slice(2);
  const option = name => args.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const dryRun = args.includes('--dry-run');
  const only = option('company')?.toLowerCase();
  const days = Number(option('days') ?? DEFAULT_DAYS);
  const unknown = args.filter(a => a !== '--dry-run' && !/^--(company|days)=./.test(a));
  if (unknown.length > 0 || !(days >= 0)) {
    console.error('Usage: node scan-portals.mjs [--dry-run] [--company=NAME] [--days=N]');
    process.exit(1);
  }
  if (!existsSync(PORTALS_FILE)) {
    console.error('❌ portals.yml not found. Run: cp templates/portals.example.yml portals.yml');
    process.exit(1);
  }

  const config = yaml.load(readFileSync(PORTALS_FILE, 'utf-8')) || {};
  const companies = (config.tracked_companies || [])
    .filter(c => c.enabled !== false && (!only || c.name.toLowerCase().includes(only)))
    .map(c => ({ name: clean(c.name), provider: detectProvider(c) }));
  if (companies.length === 0) {
    console.error('❌ No matching enabled companies in portals.yml');
    process.exit(1);
  }

  const supported = companies.filter(c => c.provider);
  const manual = companies.filter(c => !c.provider);
  const matchesTitle = buildTitleFilter(config.title_filter);
  const seen = loadSeenUrls();
  const tracked = existsSync(APPS_FILE) ? readLines().map(parseRow).filter(Boolean) : [];

  const results = await mapLimit(supported, CONCURRENCY, async c => {
    try {
      return { ...c, jobs: await fetchJobs(c.provider) };
    } catch (err) {
      return { ...c, jobs: [], error: err.message };
    }
  });

  const cutoff = days > 0 ? Date.now() - days * 86_400_000 : 0;
  let total = 0, relevant = 0, old = 0;
  const offers = [];
  for (const { name, provider, jobs } of results) {
    total += jobs.length;
    for (const job of jobs) {
      const offer = { company: name, portal: provider.name, title: clean(job.title), url: normalizeUrl(job.url) };
      if (!matchesTitle(offer.title)) continue;
      relevant++;
      if (seen.has(offer.url) || tracked.some(row => sameOffer(row, { company: name, role: offer.title }))) continue;
      // Keep postings without a date: better one too many than a missed offer
      if (new Date(job.published ?? NaN).getTime() < cutoff) { old++; continue; }
      seen.add(offer.url);
      offers.push(offer);
    }
  }

  const failed = results.filter(r => r.error);
  console.log(`🔎 ${supported.length} companies scanned: ${total} offers, ${relevant} relevant titles, ${offers.length} new\n`);
  if (old > 0) console.log(`🕒 ${old} more were published over ${days} days ago (use --days=0 to include them)\n`);
  for (const o of offers) console.log(`  + ${o.company} | ${o.title}`);
  if (failed.length > 0) {
    console.log(`\n⚠️  Failed, check careers_url in portals.yml: ${failed.map(f => `${f.name} (${f.error})`).join(', ')}`);
  }
  if (manual.length > 0) {
    console.log(`\n🌐 No public API, use /career-ops scan: ${manual.map(c => c.name).join(', ')}`);
  }

  if (dryRun) {
    console.log('\n(dry-run, no changes written)');
  } else if (offers.length > 0) {
    mkdirSync(join(ROOT, 'data'), { recursive: true });
    writeFileSync(PIPELINE_FILE, addToPipeline(existsSync(PIPELINE_FILE) ? readFileSync(PIPELINE_FILE, 'utf-8') : '', offers));
    if (!existsSync(HISTORY_FILE)) writeFileSync(HISTORY_FILE, HISTORY_HEADER);
    const date = new Date().toISOString().slice(0, 10);
    appendFileSync(HISTORY_FILE, offers.map(o => `${[o.url, date, o.portal, o.title, o.company, 'added'].join('\t')}\n`).join(''));
    console.log('\n✅ Added to data/pipeline.md. Next: /career-ops pipeline');
  }
  if (supported.length > 0 && failed.length === supported.length) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
