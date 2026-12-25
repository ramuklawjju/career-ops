import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HEADER = readFileSync(join(REPO, 'lib/tracker.mjs'), 'utf-8').match(/EMPTY_TRACKER = `([^`]*)`/)[1];
const temps = [];
after(() => temps.forEach(d => rmSync(d, { recursive: true, force: true })));

function workspace(rows = null) {
  const root = mkdtempSync(join(tmpdir(), 'career ops ')); // the space is on purpose
  temps.push(root);
  for (const d of ['data', 'reports', 'batch/tracker-additions']) mkdirSync(join(root, d), { recursive: true });
  if (rows) writeFileSync(join(root, 'data/applications.md'), HEADER + rows.map(r => `| ${r.join(' | ')} |\n`).join(''));
  return {
    root,
    path: p => join(root, p),
    tsv: (name, ...cols) => writeFileSync(join(root, 'batch/tracker-additions', name), cols.join('\t') + '\n'),
    tracker: () => readFileSync(join(root, 'data/applications.md'), 'utf-8'),
    run: (script, ...args) => {
      const r = spawnSync(process.execPath, [join(REPO, script), ...args], {
        env: { ...process.env, CAREER_OPS_ROOT: root }, encoding: 'utf-8',
      });
      return { code: r.status, out: r.stdout + r.stderr };
    },
  };
}
const row = (num, company, role, status = 'Evaluated', score = '4.0/5', notes = 'n') =>
  [num, '2026-01-01', company, role, score, status, '❌', '-', notes];

// ---- merge ----

test('merge keeps English statuses and creates a missing tracker', () => {
  const w = workspace();
  ['Evaluated', 'Applied', 'Interview', 'Rejected', 'SKIP'].forEach((status, i) =>
    w.tsv(`${i + 1}.tsv`, i + 1, '2026-01-01', `Co${i}`, 'Data Engineer', status, '4.0/5', '✅', `[00${i + 1}](reports/x.md)`, 'n'));
  assert.equal(w.run('merge-tracker.mjs').code, 0);
  for (const s of ['Evaluated', 'Applied', 'Interview', 'Rejected', 'SKIP']) assert.match(w.tracker(), new RegExp(`\\| ${s} \\|`));
});

test('merge does not drop a different offer that reuses a tracker number', () => {
  const w = workspace([row(2, 'Acme', 'Data Engineer')]);
  w.tsv('1.tsv', 2, '2026-01-01', 'Gamma', 'Data Engineer', 'Evaluated', '3.0/5', '❌', '[009](reports/009.md)', 'n');
  w.tsv('2.tsv', 2, '2026-01-01', 'Delta', 'Data Engineer', 'Evaluated', '3.0/5', '❌', '[010](reports/010.md)', 'n');
  w.run('merge-tracker.mjs');
  assert.match(w.tracker(), /\| 3 \| 2026-01-01 \| Gamma/);
  assert.match(w.tracker(), /\| 4 \| 2026-01-01 \| Delta/);
});

test('merge updates a re-evaluated offer, keeping its status and number', () => {
  const w = workspace([row(1, 'Acme', 'Sr. Data Engineer (Remote)', 'Applied', '3.0/5', 'old note')]);
  w.tsv('1.tsv', 5, '2026-02-01', 'ACME', 'Senior Data Engineer', 'Evaluated', '4.5/5', '✅', '[005](reports/005.md)', 'a | b');
  w.run('merge-tracker.mjs');
  const rows = w.tracker().split('\n').filter(l => /^\| \d/.test(l));
  assert.equal(rows.length, 1);
  assert.match(rows[0], /^\| 1 \|.*\| 4\.5\/5 \| Applied \| ✅ \|.*a \/ b.*old note \|$/);
});

test('merge leaves unreadable files in place and never overwrites merged ones', () => {
  const w = workspace([]);
  mkdirSync(w.path('batch/tracker-additions/merged'));
  writeFileSync(w.path('batch/tracker-additions/merged/1.tsv'), 'earlier batch');
  w.tsv('1.tsv', 1, '2026-01-01', 'Acme', 'Data Engineer', 'Evaluated', '3.0/5', '❌', '-', 'n');
  w.tsv('bad.tsv', 'only', 'three', 'columns');
  assert.match(w.run('merge-tracker.mjs').out, /1 rejected/);
  assert.ok(existsSync(w.path('batch/tracker-additions/bad.tsv')));
  assert.equal(readFileSync(w.path('batch/tracker-additions/merged/1.tsv'), 'utf-8'), 'earlier batch');
  assert.ok(existsSync(w.path('batch/tracker-additions/merged/1-2.tsv')));
});

test('merge dry run changes nothing', () => {
  const w = workspace([]);
  const before = w.tracker();
  w.tsv('1.tsv', 1, '2026-01-01', 'Acme', 'Data Engineer', 'Evaluated', '3.0/5', '❌', '-', 'n');
  w.run('merge-tracker.mjs', '--dry-run');
  assert.equal(w.tracker(), before);
  assert.ok(existsSync(w.path('batch/tracker-additions/1.tsv')));
});

// ---- dedup, normalize, verify ----

test('dedup never removes different roles at one company', () => {
  const w = workspace([
    row(1, 'Acme', 'Senior Software Engineer Backend'), row(2, 'Acme', 'Senior Software Engineer Frontend'),
    row(3, 'Acme', 'Software Engineer II'), row(4, 'Acme', 'Software Engineer'),
    row(5, '株式会社', 'Data Engineer'), row(6, '有限公司', 'Data Engineer'),
  ]);
  const before = w.tracker();
  w.run('dedup-tracker.mjs');
  assert.equal(w.tracker(), before);
});

test('dedup keeps the best score, the furthest status and all notes', () => {
  const w = workspace([
    row(1, 'Acme', 'Data Engineer', 'Interview', '3.5/5', 'talked to Ana'), row(2, 'Acme', 'Data Engineer', 'Evaluated', '4.5/5', 're-eval'),
  ]);
  w.run('dedup-tracker.mjs');
  const rows = w.tracker().split('\n').filter(l => /^\| \d/.test(l));
  assert.equal(rows.length, 1);
  assert.match(rows[0], /^\| 2 .*4\.5\/5 \| Interview .*re-eval.*talked to Ana/);
});

test('normalize maps Spanish to English and verify then passes', () => {
  const w = workspace([
    row(1, 'A', 'X', '**Aplicado** 2026-03-12'), row(2, 'B', 'X', 'Evaluada'), row(3, 'C', 'X', 'NO APLICAR'), row(4, 'D', 'X', 'Duplicado #2'),
  ]);
  w.run('normalize-statuses.mjs');
  const statuses = w.tracker().split('\n').filter(l => /^\| \d/.test(l)).map(l => l.split(' | ')[5]);
  assert.deepEqual(statuses, ['Applied', 'Evaluated', 'SKIP', 'Discarded']);
  assert.match(w.tracker(), /Duplicado #2\. n/);
  const verify = w.run('verify-pipeline.mjs');
  assert.equal(verify.code, 0, verify.out);
  assert.match(verify.out, /0 errors, 0 warnings/);
});

test('verify reports real problems', () => {
  const w = workspace([row(1, 'A', 'X', 'Nonsense'), row(1, 'B', 'X', 'Applied', '7/5')]);
  const { code, out } = w.run('verify-pipeline.mjs');
  assert.equal(code, 1);
  for (const msg of [/Unknown status "Nonsense"/, /#1 is used by more than one/, /Invalid score "7\/5"/]) assert.match(out, msg);
});

// ---- scanner ----

test('scanner filter matches whole words', async () => {
  const { buildTitleFilter, detectProvider, normalizeUrl, addToPipeline } = await import('../scan-portals.mjs');
  const ok = buildTitleFilter({ positive: ['AI', 'Internal Tools', 'Solutions Architect', '.NET'], negative: ['Intern', 'Java '] });
  for (const t of ['Senior AI Engineer', 'Internal Tools Lead', 'Solutions Architects, EMEA', 'AI/JavaScript Engineer']) assert.ok(ok(t), t);
  for (const t of ['Retail Manager', 'AI Intern', 'AI Java Engineer']) assert.ok(!ok(t), t);

  assert.equal(detectProvider({ careers_url: 'https://job-boards.eu.greenhouse.io/polyai' }).url, 'https://boards-api.greenhouse.io/v1/boards/polyai/jobs');
  assert.equal(detectProvider({ careers_url: 'https://jobs.eu.lever.co/x' }).url, 'https://api.eu.lever.co/v0/postings/x?mode=json');
  assert.equal(detectProvider({ careers_url: 'https://example.com/careers' }), null);
  assert.equal(normalizeUrl('https://x.co/job?gh_jid=1&utm_source=a#top'), 'https://x.co/job?gh_jid=1');

  const offer = { url: 'https://x.co/2', company: 'B', title: 'T' };
  assert.equal(addToPipeline('## Pendientes\n- [ ] https://x.co/1\n\n## Procesadas\n', [offer]),
    '## Pendientes\n- [ ] https://x.co/1\n- [ ] https://x.co/2 | B | T\n\n## Procesadas\n');
});

// ---- batch runner ----

function batchProject(offers, worker) {
  const w = workspace([]);
  for (const p of ['batch/batch-runner.sh', 'batch/batch-prompt.md', 'lib', 'merge-tracker.mjs', 'verify-pipeline.mjs', 'templates']) {
    cpSync(join(REPO, p), w.path(p), { recursive: true });
  }
  symlinkSync(join(REPO, 'node_modules'), w.path('node_modules'));
  mkdirSync(w.path('bin'));
  writeFileSync(w.path('bin/claude'), `#!/usr/bin/env bash\n${worker}\n`);
  chmodSync(w.path('bin/claude'), 0o755);
  writeFileSync(w.path('batch/batch-input.tsv'), offers); // no trailing newline on purpose
  w.batch = (...args) => {
    const env = { ...process.env, PATH: w.path('bin') + delimiter + process.env.PATH };
    delete env.CAREER_OPS_ROOT;
    const r = spawnSync('bash', [w.path('batch/batch-runner.sh'), ...args], { env, encoding: 'utf-8', cwd: tmpdir() });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  w.state = () => readFileSync(w.path('batch/batch-state.tsv'), 'utf-8').trim().split('\n').slice(1).map(l => l.split('\t'));
  return w;
}
const offers = n => ['id\turl\tsource\tnotes', ...Array.from({ length: n }, (_, i) => `${i + 1}\thttps://x.co/${i + 1}?a=1&b=2\ts\tn`)].join('\n');
const GOOD_WORKER = `
args="$*"; num=$(sed -E 's/.*Report number: ([0-9]+).*/\\1/' <<< "$args"); id=$(sed -E 's/.*Batch ID: ([0-9]+).*/\\1/' <<< "$args")
printf '%s\\n' "$args" > "args-$id.txt"; cp "batch/.resolved-prompt-$id.md" "prompt-$id.txt"
echo "**URL:** x" > "reports/$num-co$id.md"
printf '1\\t2026-01-01\\tCo%s\\tEngineer\\tEvaluated\\t4.0/5\\t❌\\t[%s](reports/%s-co%s.md)\\tn\\n' "$id" "$num" "$num" "$id" > "batch/tracker-additions/$id.tsv"
echo '{"status": "completed", "score": 4.0}'`;

test('parallel batch gives each offer its own report and tracker row', () => {
  const w = batchProject(offers(6), GOOD_WORKER);
  const { code, out } = w.batch('--parallel', '6');
  assert.equal(code, 0, out);
  const state = w.state();
  assert.equal(state.length, 6, out);
  assert.ok(state.every(s => s[2] === 'completed' && s[6] === '4.0'));
  assert.deepEqual(state.map(s => s[5]).sort(), ['001', '002', '003', '004', '005', '006']);
  assert.equal(w.tracker().split('\n').filter(l => /^\| \d/.test(l)).length, 6);
  assert.match(out, /0 errors, 0 warnings/);
  assert.match(out, /Average score: 4\.0\/5/);
  assert.ok(!existsSync(w.path('batch/batch-runner.pid')) && !existsSync(w.path('batch/.state.lock')));
  // "&" in a URL survives, and workers are not given unrestricted permissions
  assert.ok(readFileSync(w.path('prompt-1.txt'), 'utf-8').includes('https://x.co/1?a=1&b=2'));
  assert.ok(!readFileSync(w.path('args-1.txt'), 'utf-8').includes('--dangerously-skip-permissions'));
});

test('a worker that fails or writes no report is not marked completed', () => {
  const w = batchProject(offers(2), `[[ "$*" == *"Batch ID: 1"* ]] && echo '{"status": "failed", "error": "JD not found"}' || echo '{"status": "completed", "score": 4}'`);
  assert.equal(w.batch().code, 0);
  const [a, b] = w.state();
  assert.deepEqual([a[2], b[2]], ['failed', 'failed']);
  assert.match(a[7], /JD not found/);
  assert.match(b[7], /without writing report/);
  assert.deepEqual(readdirSync(w.path('reports')), []);
});

test('a second runner leaves the lock of the first one alone', () => {
  const w = batchProject(offers(1), 'exit 0');
  writeFileSync(w.path('batch/batch-runner.pid'), String(process.pid));
  const { code, out } = w.batch();
  assert.equal(code, 1);
  assert.match(out, /already running/);
  assert.ok(existsSync(w.path('batch/batch-runner.pid')));
});
