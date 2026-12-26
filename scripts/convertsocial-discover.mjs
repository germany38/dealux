#!/usr/bin/env node
// Discovers brands for ConvertSocial-only Journal articles.
//
// Everything comes from the ConvertSocial API: the merchant catalogue
// (GET /v1/public/merchants) is the single source of brand names and store URLs,
// and PUT /v1/public/resolve turns those store URLs into ConvertSocial deep links.
// No other affiliate network is consulted.
//
//   node scripts/convertsocial-discover.mjs [--pages 12] [--limit 500] [--count 100]
//                                               [--out data/convertsocial-brands-batch3.json]
//
// Raw merchant pages are cached in .cache/convertsocial-merchants.json so a re-run
// does not repeat the catalogue calls. The script writes a {brand, iri} pair file
// that scripts/convertsocial-articles.mjs turns into /journal articles.
//
// Selection rules
//   1. the merchant must be active for the Dealux adspace (the catalogue only
//      publishes a deep link for approved merchants);
//   2. inappropriate merchants are dropped (adult, gambling, nicotine, weapons,
//      counterfeit, medical claims, ...);
//   3. brands that Dealux already features (brand directory entry, brand landing
//      page or an existing Journal guide) are only used when there are not enough
//      unseen brands to fill the batch.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE_DIR = path.join(ROOT, '.cache');
const CACHE_FILE = path.join(CACHE_DIR, 'convertsocial-merchants.json');
const API_BASE = 'https://api.convertsocial.net/v1/public';

const COUNTRY_SUFFIXES = [
  'AT', 'AU', 'BE', 'BG', 'BR', 'CA', 'CH', 'CN', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI',
  'FR', 'GB', 'GR', 'HK', 'HU', 'ID', 'IE', 'IN', 'IT', 'JP', 'LT', 'LU', 'LV', 'MX',
  'MY', 'NL', 'NO', 'NZ', 'PH', 'PL', 'PT', 'RO', 'RS', 'SE', 'SG', 'SI', 'SK', 'TH',
  'TR', 'TW', 'UA', 'US', 'VN', 'ZA',
];

// Categories that never belong in a shopping guide for this audience.
const INAPPROPRIATE_RE = new RegExp([
  '\\b(?:adult|erotic|erotica|sexual|porn|porno|dildo|dildos|lingerie|underwear|thong|bra|bikini|nude|nudity|escort|escorts|webcam|camgirl|sex\\s?shop|sexshop|sex\\s?dolls?|torso\\s?dolls?|head\\s?shop|smoke\\s?shop|dispensary)',
  'casino|casinos|gambling|gambler|betting|sportsbook|bookmaker|racecourse|race\\s?track|jockey|lottery|lotto|lotto|lotterie|lotteria|keno|bingo|poker|jackpot|roulette|slot\\s?machine|scratch\\s?card|bet\\b|bets\\b',
  'caesars|caesar\\b|harrah\\b|betfair|pokerstars|888\\b|unibet|bwin|betsafe|ladbrokes|coral\\b|williamhill|neds?|ladbroke\\b',
  'vape|vaping|vapes|smoke|smoking|tobacco|cigar|cigars|hookah|shisha|pipe|nicotine|e\\s?cig|e-cig|cbd|cannab|hemp|marijuana|weed\\w*|kratom',
  'firearm|firearms|gun|guns|gunshop|ammunition|ammo|weapon|weapons|knife|knives|blade|machete|sword|swords|holster|ammunition',
  'counterfeit|replica|replicas|bootleg|bootlegs|fake\\s?sneak|clone\\s+of',
  'pharmaceutical|prescription|peptide|peptides|steroid|steroids|anabolic|hormone|hormones|glp-?1|telehealth|clinic\\b|diagnostic|insulin\\b',
  'iv\\s?drip|detox\\b|ketamine|psilocybin|research\\s+chemical|reagent\\b',
].join('|'), 'i');

// Merchants whose storefront is a service rather than something a reader can shop.
const SERVICE_RE = /\b(?:software|saas|subscription|streaming|showtime|app\b|apps\b|crm|hosting|domain|domains|vpn\b|antivirus|backup|seo\b|marketing|template|templates|theme\b|themes|plugin|plugins|course|courses|training|coaching|membership|agency|studio\b|gift\s?cards?|top\s?up|prepaid\s?card|utility|bill\b|insurance|loan|loans|crypto|bitcoin|mining\b|mining\s?rig|forex|trading\b|betting\b|webhosting|email\s?marketing|newsletter|scheduler|calendar|booking|reservations?|tickets?|event\s?tickets|cinema\b|theater|theatre)\b/i;

// Storefronts that are link trackers or feed domains rather than a shop.
const TRACKER_RE = /(^|\.)(?:trackmytarget|clickbank|linkvertise|deeplink|redirect|linkshare|shareasale|awin|tradedoubler|impactradius|partnerize|postaffiliate|admitad|guru(?:\.com)?|zeropark|awin1|awin2|t2\.|a2d\.|linksdo|2u\.|track\.)\./i;

function arg(flag, fallback) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}

function norm(text) {
  return String(text).normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]/g, '');
}

function slug(text) {
  return String(text).normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function domainOf(merchant) {
  const raw = (merchant.domains && merchant.domains[0]) || merchant.url || '';
  let host = String(raw).replace(/^https?:\/\//, '').replace(/\/.*$/, '').trim().toLowerCase();
  host = host.replace(/^www\./, '');
  return host;
}

function cleanName(name) {
  let out = String(name).trim();
  // The catalogue appends the market to the merchant name ("Hive GB", "Bosch DE").
  const parts = out.split(/\s+/);
  if (parts.length > 1 && COUNTRY_SUFFIXES.includes(parts[parts.length - 1].toUpperCase())) {
    parts.pop();
    out = parts.join(' ');
  }
  return out.replace(/\s+/g, ' ').trim();
}

async function apiGet(pathname, params) {
  const url = new URL(`${API_BASE}${pathname}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${process.env.CONVERTSOCIAL_KEY}` },
  });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`GET ${pathname} returned ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function getAdspaceId() {
  const override = process.env.CONVERTSOCIAL_ADSPACE_ID;
  if (override) return override;
  const payload = await apiGet('/website', {});
  const list = Array.isArray(payload) ? payload : (payload.data || []);
  const match = list.find((a) => String(a?.name || '').toLowerCase().includes('dealux'));
  if (!match) throw new Error('No Dealux adspace found on this ConvertSocial account.');
  return match.id;
}

// --- Featured-brand index (what Dealux already shows) -------------------------

function loadFeatured() {
  const names = new Set();
  const domains = new Set();
  const slugs = new Set();
  const readJson = (file) => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  };
  const addName = (raw) => {
    const name = String(raw || '').trim();
    if (!name) return;
    names.add(norm(name));
    const s = slug(name);
    slugs.add(s);
    const key = s.split('-')[0];
    if (key.length > 2) slugs.add(key);
  };
  for (const file of ['brands.json', 'data/brands.json']) {
    const doc = readJson(path.join(ROOT, file));
    if (!Array.isArray(doc)) continue;
    for (const entry of doc) {
      addName(entry?.[0]);
      const url = String(entry?.[1] || '');
      let host = '';
      try {
        const u = new URL(url.replace(/&amp;/g, '&'));
        host = u.hostname.toLowerCase().replace(/^www\./, '');
      } catch { /* not a URL */ }
      const ued = /[?&]ued=([^&]+)/.exec(url.replace(/&amp;/g, '&'))?.[1];
      if (ued) {
        try {
          host = new URL(decodeURIComponent(ued)).hostname.toLowerCase().replace(/^www\./, '');
        } catch { /* not a URL */ }
      }
      if (host) domains.add(host);
    }
  }
  // Brands already used by the ConvertSocial-only articles.
  const dataDir = path.join(ROOT, 'data');
  for (const name of fs.readdirSync(dataDir)) {
    if (!/^convertsocial-brands.*\.json$/.test(name)) continue;
    const doc = readJson(path.join(dataDir, name));
    for (const entry of doc?.brands || []) {
      addName(entry?.brand);
      let host = '';
      try { host = new URL(String(entry?.iri || '')).hostname.toLowerCase().replace(/^www\./, ''); } catch { /* not a URL */ }
      if (host) domains.add(host);
    }
  }
  const shopDir = path.join(ROOT, 'shop', 'brand');
  if (fs.existsSync(shopDir)) {
    for (const name of fs.readdirSync(shopDir)) {
      slugs.add(name);
      const key = name.split('-')[0];
      if (key.length > 2) slugs.add(key);
    }
  }
  const journalDir = path.join(ROOT, 'journal');
  const journalSlugs = [];
  if (fs.existsSync(journalDir)) {
    for (const name of fs.readdirSync(journalDir)) {
      if (fs.existsSync(path.join(journalDir, name, 'index.html'))) journalSlugs.push(name);
    }
  }
  // Any brand slug that already appears in a Journal URL counts as featured.
  const journalTokens = new Set();
  for (const s of journalSlugs) for (const t of s.split('-')) if (t.length > 2) journalTokens.add(t);
  for (const s of journalSlugs) {
    if (s.startsWith('cs-')) {
      const brand = s.slice(3).replace(/-shopping-guide$/, '');
      slugs.add(brand);
      const key = brand.split('-')[0];
      if (key.length > 2) slugs.add(key);
    }
  }
  return { names, domains, slugs, journalTokens };
}

function isFeatured(merchant, name, brandSlug, featured) {
  if (featured.names.has(norm(name))) return true;
  if (featured.slugs.has(brandSlug)) return true;
  const key = brandSlug.split('-')[0];
  if (key.length > 2 && featured.slugs.has(key)) return true;
  const host = domainOf(merchant);
  if (host && featured.domains.has(host)) return true;
  const core = host.replace(/^www\./, '').split('.').slice(0, -1).join('');
  if (core.length > 3) {
    for (const token of core.split(/[-_]/)) {
      if (token.length > 3 && featured.journalTokens.has(token)) return true;
    }
  }
  return false;
}

function inappropriate(merchant, name) {
  const host = domainOf(merchant);
  const hay = `${name} ${host}`;
  if (INAPPROPRIATE_RE.test(hay)) return true;
  if (SERVICE_RE.test(hay)) return true;
  return false;
}

async function main() {
  if (!process.env.CONVERTSOCIAL_KEY) {
    console.error('CONVERTSOCIAL_KEY is not set.');
    process.exit(1);
  }
  const pages = Number(arg('--pages', 12));
  const limit = Number(arg('--limit', 500));
  const count = Number(arg('--count', 100));
  const outFile = arg('--out', 'data/convertsocial-brands-batch3.json');

  const adspaceId = await getAdspaceId();
  let cache = { version: 1, adspaceId, pages: {} };
  try { cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch { /* fresh cache */ }
  if (cache.adspaceId !== adspaceId) cache = { version: 1, adspaceId, pages: {} };

  const merchants = new Map();
  for (let p = 0; p < pages; p++) {
    const offset = p * limit;
    const key = String(offset);
    if (!cache.pages[key]) {
      const payload = await apiGet('/merchants', { adspaceId, limit, offset });
      cache.pages[key] = payload.data || [];
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      fs.writeFileSync(CACHE_FILE, JSON.stringify(cache));
      console.log(`fetched merchants offset=${offset} n=${(payload.data || []).length}`);
    } else {
      console.log(`cached merchants offset=${offset}`);
    }
    for (const m of cache.pages[key]) merchants.set(m.id, m);
  }

  const featured = loadFeatured();
  const excluded = new Set();
  const excludeFile = arg('--exclude-file', '');
  if (excludeFile) {
    const raw = fs.readFileSync(path.join(ROOT, excludeFile), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const value = line.split('#')[0].trim().toLowerCase();
      if (!value) continue;
      excluded.add(value);
    }
  }
  const seenDomains = new Set();
  const candidates = [];
  const skippedInappropriate = [];
  const skippedFeatured = [];
  const skippedExcluded = [];
  for (const m of merchants.values()) {
    if (!m.active || !m.deeplink) continue;
    const host = domainOf(m);
    if (!host || !host.includes('.')) continue;
    if (TRACKER_RE.test(host)) { skippedInappropriate.push(`${m.name} (${host}, tracking domain)`); continue; }
    if (seenDomains.has(host)) continue;
    seenDomains.add(host);
    const name = cleanName(m.name);
    if (!name) continue;
    const brandSlug = slug(name);
    if (!brandSlug) continue;
    if (excluded.has(name.toLowerCase()) || excluded.has(host.toLowerCase())) {
      skippedExcluded.push(`${name} (${host})`);
      continue;
    }
    if (inappropriate(m, name)) { skippedInappropriate.push(`${name} (${host})`); continue; }
    const iri = `https://${host}/`;
    const entry = { brand: name, iri, domain: host, brandSlug, featured: isFeatured(m, name, brandSlug, featured) };
    if (entry.featured) skippedFeatured.push(`${name} (${host})`);
    candidates.push(entry);
  }

  const unseen = candidates.filter((c) => !c.featured);
  const seen = candidates.filter((c) => c.featured);
  if (process.argv.includes('--print-candidates')) {
    console.log(`\n${unseen.length} not-yet-featured candidate(s):`);
    for (const c of unseen) console.log(`  ${c.brand} | ${c.domain}`);
    console.log(`\n${seen.length} already-featured candidate(s):`);
    for (const c of seen) console.log(`  ${c.brand} | ${c.domain}`);
    return;
  }
  const chosen = [];
  const usedBrands = new Set();
  const usedSlugs = new Set();
  for (const c of [...unseen, ...seen]) {
    if (chosen.length >= count) break;
    if (usedBrands.has(norm(c.brand)) || usedSlugs.has(c.brandSlug)) continue;
    usedBrands.add(norm(c.brand));
    usedSlugs.add(c.brandSlug);
    chosen.push(c);
  }
  if (chosen.length < count) {
    console.error(`Only ${chosen.length} suitable brand(s) found in ${pages} catalogue page(s); need ${count}.`);
    process.exit(1);
  }

  const brands = chosen.map((c) => ({ brand: c.brand, iri: c.iri }));
  const doc = {
    version: 1,
    batch: `convertsocial-merchants-${new Date().toISOString().slice(0, 10)}`,
    expectedCount: brands.length,
    affiliateSource: 'convertsocial',
    source: 'convertsocial merchants catalogue (GET /v1/public/merchants)',
    brands,
  };
  const outPath = path.join(ROOT, outFile);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(doc, null, 2)}\n`);

  console.log(`merchants scanned: ${merchants.size}`);
  console.log(`active + unique domain: ${candidates.length + skippedInappropriate.length + skippedExcluded.length}`);
  console.log(`dropped as inappropriate: ${skippedInappropriate.length}`);
  console.log(`dropped by review exclusion list: ${skippedExcluded.length}`);
  console.log(`not yet featured: ${unseen.length}, already featured: ${seen.length}`);
  console.log(`selected: ${chosen.length} (${chosen.filter((c) => !c.featured).length} not yet featured)`);
  for (const c of skippedInappropriate.slice(0, 40)) console.log(`  DROP ${c}`);
  for (const c of skippedExcluded) console.log(`  EXCLUDED ${c}`);
  console.log(`\nwrote ${outFile}`);
  for (const b of brands) console.log(`  ${b.brand} -> ${b.iri}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
