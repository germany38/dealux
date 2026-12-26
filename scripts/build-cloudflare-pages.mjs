// Rebuilds .cloudflare-pages/, the folder Cloudflare Pages publishes for dealuxapp.com (see wrangler.toml).
//
// Cloudflare's free plan allows 20,000 files per deploy. The site now fits under that, so every
// section is copied in as a real file and Cloudflare serves it itself:
//  - Real copies, not symlinks: Cloudflare's build doesn't follow symlinks, so they failed the deploy.
//    Static files are free and unlimited, so they don't count toward the 100,000 requests/day limit.
//  - The PROXIED mechanism below is kept for headroom: if the site grows past the limit, the
//    lowest-traffic sections in PROXY_ORDER are forwarded to Netlify (functions/[[path]].js) one by
//    one until it fits, so a growing site never fails the build.
//
// Cloudflare runs `node scripts/build-cloudflare-pages.mjs` as its build command on every push.
// The output folder is generated, so it is git-ignored and not committed.
// It fails if the deploy would exceed MAX_FILES. Netlify ignores the folder because its name starts with a dot.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

// Keep the sitemaps in sync with the deployed data: validated against the same
// shards the product renderer reads, so broken URLs never reach search engines.
const sitemaps = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-sitemaps.mjs')], { stdio: 'inherit' });
if (sitemaps.status) process.exit(sitemaps.status);

const OUT = path.join(ROOT, '.cloudflare-pages');
// Set the Cloudflare build environment variable CF_PAGES_PLAN=paid after upgrading. The paid plan
// allows 100,000 files per deploy, so every section is published as static files: static requests
// are free and unlimited, and only /shop/<product> and /.netlify/* still run Functions.
const PAID = String(process.env.CF_PAGES_PLAN || '').toLowerCase() === 'paid';
const MAX_FILES = PAID ? 99000 : 19900; // Plan limits are 100,000 / 20,000; keep headroom.
// Cloudflare Pages rejects any single asset larger than 25 MiB, so a file above that limit
// fails the whole upload (and leaves the previous deployment live). Keep every published file
// under it and fail the build with a clear message instead of an opaque upload error.
const MAX_FILE_BYTES = 25 * 1024 * 1024;

// Sections served through the forwarder instead of as Cloudflare files (free plan only).
// The forwarder fetches them from Netlify (functions/[[path]].js), and functions/_middleware.js
// edge-caches that HTML for an hour so repeat visits don't re-hit Netlify.
// BASE_PROXIED is always forwarded on the free plan. If the deploy would still exceed the free-plan
// file limit, the lowest-traffic sections in PROXY_ORDER are forwarded one by one until it fits, so a
// growing site never fails the build. The Journal joined them when the Awin article imports pushed the
// site past the limit: its pages are static on Netlify and edge-cached for an hour, so readers still
// get every article (Shop and /data stay as real files because Cloudflare's own Functions read
// the data shards with env.ASSETS.fetch, which only sees files published with the deploy).
// /exclusive/, /deals/ and /videos/ are no longer forwarded: their detail pages live in data
// shards and are rendered by Cloudflare Functions (functions/exclusive/[slug].js,
// functions/deals/[slug].js, functions/deals/promotions/[store].js, functions/videos/[slug].js),
// so they stay up even when the Netlify origin is down.
const BASE_PROXIED = PAID ? [] : [];
const PROXY_ORDER = PAID ? [] : ['jobs', 'journal'];

// Never published on Cloudflare: private, build-only or tooling files.
const PRIVATE = new Set([
  'exclusive-files', 'netlify', 'db', 'scripts', 'edge-functions', 'functions', 'node_modules',
  'cloudflare-pages', 'netlify.toml', 'wrangler.toml', 'package.json', 'package-lock.json',
  'deno.lock', 'fetch-products.js', 'dealux_products (1).csv', '_routes.json',
  // Legacy copy of the product list, kept in the repo for the import scripts only.
  // The site reads data/products.txt, so this duplicate is never published.
  'products.txt',
]);

// Always forwarded: Netlify functions (login, coins, Stripe downloads, etc.) and images.
const ALWAYS_PROXIED = ['/.netlify/*'];

function countFiles(p) {
  const st = fs.statSync(p);
  if (!st.isDirectory()) return 1;
  let n = 0;
  for (const name of fs.readdirSync(p)) {
    if (name === '.DS_Store' || name === 'node_modules' || name === '.git') continue;
    n += countFiles(path.join(p, name));
  }
  return n;
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT);

// _redirects/_headers are config, not counted as assets.
const countable = (name) => name !== '_redirects' && name !== '_headers';

// Decide which sections to forward before copying, so the free-plan file limit is never exceeded.
const entries = fs.readdirSync(ROOT).sort().filter((name) => !name.startsWith('.') && !PRIVATE.has(name));
const counts = {};
for (const name of entries) counts[name] = countable(name) ? countFiles(path.join(ROOT, name)) : 0;
const proxied = new Set(BASE_PROXIED.filter((name) => entries.includes(name)));
let total = entries.reduce((sum, name) => sum + (proxied.has(name) ? 0 : counts[name]), 0);
for (const name of PROXY_ORDER) {
  if (total <= MAX_FILES) break;
  if (!entries.includes(name) || proxied.has(name)) continue;
  proxied.add(name);
  total -= counts[name];
}
const PROXIED = [...proxied];

const copied = [];
for (const name of entries) {
  if (proxied.has(name)) continue;
  fs.cpSync(path.join(ROOT, name), path.join(OUT, name), {
    recursive: true,
    dereference: true,
    filter: (src) => !['.DS_Store', 'node_modules', '.git'].includes(path.basename(src)),
  });
  copied.push(name);
}

// The shop's client-side product index is a single big file. Cloudflare rejects any
// asset above 25 MiB, so it is published as shards plus a manifest that the browser
// reads first (see assets/app.js). The repo keeps one canonical file, so the shards
// are always in step with the catalogue.
const PRODUCT_LIST = 'data/products.txt';
const SHARD_BYTES = 20 * 1024 * 1024;
function splitProductList() {
  const src = path.join(OUT, PRODUCT_LIST);
  if (!fs.existsSync(src)) return 0;
  const lines = fs.readFileSync(src, 'utf8').split('\n').filter(Boolean);
  const shards = [];
  let chunk = [];
  let size = 0;
  for (const line of lines) {
    const len = Buffer.byteLength(line) + 1;
    if (size + len > SHARD_BYTES && chunk.length) {
      shards.push(chunk);
      chunk = [];
      size = 0;
    }
    chunk.push(line);
    size += len;
  }
  if (chunk.length) shards.push(chunk);
  shards.forEach((part, i) => {
    fs.writeFileSync(path.join(OUT, `data/products-${i + 1}.txt`), part.join('\n') + '\n');
  });
  fs.writeFileSync(path.join(OUT, 'data/products-shards.json'),
    JSON.stringify({ shards: shards.map((_, i) => `products-${i + 1}.txt`), count: lines.length }) + '\n');
  fs.rmSync(src);
  return shards.length;
}
const productShards = splitProductList();

// A forwarded section still needs its landing page to answer when the Function is not
// running, so the section index is published as a real file and that exact path is
// excluded from the forwarder. The detail pages keep being forwarded to Netlify.
const forwardedIndexes = [];
for (const name of PROXIED) {
  const index = path.join(ROOT, name, 'index.html');
  if (!fs.existsSync(index)) continue;
  fs.mkdirSync(path.join(OUT, name), { recursive: true });
  fs.copyFileSync(index, path.join(OUT, name, 'index.html'));
  forwardedIndexes.push(`/${name}/`);
}

// Guard the per-file limit: one oversized asset fails the whole upload, which leaves
// the previous deployment live and the newest sections unreachable. Fail the build with
// a clear message instead, so the cause is obvious.
const oversized = [];
(function scan(dir) {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) scan(p);
    else if (st.size > MAX_FILE_BYTES) oversized.push(`${path.relative(OUT, p)} (${st.size} bytes)`);
  }
})(OUT);
if (oversized.length) {
  console.error(`Files above Cloudflare's 25 MiB limit would fail the upload:\n  ${oversized.join('\n  ')}`);
  process.exit(1);
}

const routes = {
  version: 1,
  description: 'Generated by scripts/build-cloudflare-pages.mjs',
  include: [
    ...ALWAYS_PROXIED,
    ...PROXIED.flatMap((d) => [`/${d}`, `/${d}/*`]),
    '/shop/*',
    '/ads/*',
    '/exclusive/*',
    '/deals/*',
    '/videos/*',
  ],
  exclude: [
    '/ads/', '/ads/page/*',
    // The landing page of a forwarded section is a real file, so it opens even when
    // the forwarder is down; the pages below it are still forwarded.
    ...forwardedIndexes,
    '/shop/', '/shop/brand/*', '/shop/department/*', '/shop/type/*',
    // The shared product shell is a static template, not a page: excluding it keeps
    // crawlers and prefetches (it used to draw ~275k requests a day) from burning
    // Function invocations. Legacy /shop/product/?p=<slug> URLs then render the
    // product client-side instead of via SSR — the shell's own script handles that.
    '/shop/product', '/shop/product/', '/shop/product/*',
    '/exclusive/', '/exclusive/previews/*', '/exclusive/success/*',
    '/exclusive/exclusive.css', '/exclusive/exclusive.js', '/exclusive/success.js',
    '/deals/', '/deals/promotions/',
    '/videos/',
  ],
};
fs.writeFileSync(path.join(OUT, '_routes.json'), JSON.stringify(routes, null, 2) + '\n');

console.log(`Copied ${copied.length} entries, ${total} files (limit ${MAX_FILES}).`);
console.log(`Plan: ${PAID ? 'paid' : 'free'}. Forwarded to Netlify: ${PROXIED.map((d) => `/${d}/`).join(', ') || 'none'}`);
if (productShards) console.log(`Published the product list as ${productShards} shards (Cloudflare caps single files at 25 MiB).`);
if (total > MAX_FILES) {
  console.error(`Too many files for Cloudflare Pages (${PAID ? 'paid' : 'free'} plan). Add another section to PROXIED.`);
  process.exit(1);
}
