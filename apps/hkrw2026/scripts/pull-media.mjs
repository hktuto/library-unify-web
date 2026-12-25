#!/usr/bin/env node
/**
 * pull-media.mjs — download the media referenced by the frozen data snapshot
 * (public/data/*.json) into public/uploads/, so the repo itself carries no
 * media files (only data JSON + code). Deploy flow: pull media once, or copy
 * backend-built public/uploads over on the same machine.
 *
 * - collects every `/uploads/<name>` path referenced in public/data/*.json,
 *   plus literal /uploads/… references in components/pages/utils (e.g.
 *   hardcoded cover fallbacks)
 * - every download is verified: HTTP Content-Length must equal the written
 *   byte size, otherwise retry (up to 3 attempts) — guards against truncated
 *   downloads
 * - files already present with the correct size are skipped (re-runnable,
 *   incremental)
 * - parallel downloads (5 workers), prints a summary at the end
 *
 * Usage:
 *   node scripts/pull-media.mjs              # download (skips correct files)
 *   node scripts/pull-media.mjs --dry-run    # only list what would be fetched
 *   MEDIA_BASE=https://... node scripts/pull-media.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP = path.join(__dirname, '..');
const DATA_DIR = path.join(APP, 'public', 'data');
const UPLOADS_DIR = path.join(APP, 'public', 'uploads');
const SRC_DIRS = ['components', 'pages', 'app.vue', 'layouts', 'composables', 'utils'].map((p) => path.join(APP, p));

const DRY_RUN = process.argv.includes('--dry-run');
const BASE = (
  process.env.MEDIA_BASE ||
  process.env.STRAPI_URL ||
  'https://hkrw2026-admin.readingpromotion.gov.hk'
).replace(/\/+$/, '');
const CONCURRENCY = 6;
const RETRIES = 3;

const UPLOADS_RE = /\/uploads\/[A-Za-z0-9._\-/%]+/g;

function collectFromValue(value, set) {
  if (typeof value === 'string') {
    for (const m of value.matchAll(UPLOADS_RE)) {
      set.add(decodeURIComponent(m[0].replace('/uploads/', '')));
    }
  } else if (Array.isArray(value)) {
    for (const v of value) collectFromValue(v, set);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) collectFromValue(v, set);
  }
}

function collectSources() {
  const set = new Set();
  for (const f of fs.readdirSync(DATA_DIR)) {
    if (f.endsWith('.json')) {
      collectFromValue(JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), 'utf8')), set);
    }
  }
  // literal /uploads/… references in source (e.g. book2 cover fallback);
  // strip comments first so sample paths in comments (e.g. “/uploads/xxx.pdf”)
  // are not collected
  const stripComments = (src) =>
    src
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/\/[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    const st = fs.statSync(dir);
    if (st.isFile()) {
      if (/\.(vue|ts|js)$/.test(dir)) collectFromValue(stripComments(fs.readFileSync(dir, 'utf8')), set);
      return;
    }
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, f.name);
      if (f.isDirectory()) walk(p);
      else if (/\.(vue|ts|js)$/.test(f.name)) {
        collectFromValue(stripComments(fs.readFileSync(p, 'utf8')), set);
      }
    }
  };
  for (const p of SRC_DIRS) walk(p);
  return [...set].sort();
}

async function headContentLength(name) {
  const res = await fetch(`${BASE}/uploads/${encodeURIComponent(name)}`, { method: 'HEAD' });
  if (!res.ok) throw new Error(`HEAD HTTP ${res.status}`);
  const len = Number(res.headers.get('content-length'));
  if (!Number.isFinite(len)) throw new Error('no Content-Length from live server');
  return len;
}

function downloadOnce(name, dest) {
  return new Promise((resolve, reject) => {
    fetch(`${BASE}/uploads/${encodeURIComponent(name)}`)
      .then(async (res) => {
        if (!res.ok) return reject(new Error(`HTTP ${res.status}`));
        const declared = Number(res.headers.get('content-length'));
        const buf = Buffer.from(await res.arrayBuffer());
        if (Number.isFinite(declared) && buf.length !== declared) {
          return reject(new Error(`truncated: got ${buf.length}, expected ${declared}`));
        }
        fs.writeFileSync(dest, buf);
        resolve(buf.length);
      })
      .catch(reject);
  });
}

async function fetchOne(name, stats) {
  const dest = path.join(UPLOADS_DIR, name);
  if (!dest.startsWith(UPLOADS_DIR)) {
    stats.failed.push([name, 'path traversal']);
    return;
  }
  const expected = await headContentLength(name);
  if (fs.existsSync(dest) && fs.statSync(dest).size === expected) {
    stats.skipped++;
    stats.bytesSkipped += expected;
    return;
  }
  let lastErr;
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    try {
      const size = await downloadOnce(name, dest);
      if (size !== expected) throw new Error(`size ${size} != Content-Length ${expected}`);
      stats.downloaded++;
      stats.bytesDownloaded += size;
      return;
    } catch (err) {
      lastErr = err;
    }
  }
  stats.failed.push([name, `${lastErr.message} (after ${RETRIES} tries)`]);
}

const mb = (b) => (b / 1024 / 1024).toFixed(1) + ' MB';

async function main() {
  const names = collectSources();
  console.log(`Media base: ${BASE}`);
  console.log(`Referenced media files: ${names.length}`);
  if (DRY_RUN) {
    for (const n of names) console.log('  ' + n);
    console.log(`\n(dry-run) ${names.length} files would be fetched to public/uploads/`);
    return;
  }
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });

  const stats = { downloaded: 0, skipped: 0, bytesDownloaded: 0, bytesSkipped: 0, failed: [] };
  const queue = [...names];
  async function worker() {
    while (queue.length) {
      const name = queue.shift();
      try {
        await fetchOne(name, stats);
      } catch (err) {
        stats.failed.push([name, err.message]);
      }
      const done = names.length - queue.length;
      if (done % 50 === 0) console.log(`  ${done}/${names.length}`);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const ok = stats.downloaded + stats.skipped;
  console.log(`\nSummary: ${names.length} referenced — ${ok} ok (downloaded ${stats.downloaded}, already correct ${stats.skipped}) — failed ${stats.failed.length}`);
  console.log(`Bytes: downloaded ${mb(stats.bytesDownloaded)}, verified-already-present ${mb(stats.bytesSkipped)}`);
  if (stats.failed.length) {
    console.log('Failed:');
    for (const [n, m] of stats.failed) console.log(`  ${n}: ${m}`);
    fs.writeFileSync(path.join(APP, 'scripts', 'pull-media-failed.txt'), stats.failed.map(([n, m]) => `${n}\t${m}`).join('\n') + '\n');
    process.exit(1);
  }
  console.log('All media present and size-verified.');
}

main().catch((err) => { console.error(err); process.exit(1); });
