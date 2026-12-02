// addon.js — addon Stremio: titolo (da id IMDb) → ricerca sul tuo sito → estrazione link flusso.
// Richiede Node 18+ e la dipendenza: npm i stremio-addon-sdk
// Avvio: node addon.js   (su Render usa la variabile PORT, già gestita)

// ======================= CONFIGURAZIONE (modifica qui) =======================
const SITE = {
  // URL della pagina di ricerca del sito; {query} verrà sostituito dal titolo.
  searchUrl: 'https://streamingcommunityz.racing/it/search?q={query}',
  // (Opzionale) tieni solo i risultati il cui link corrisponde a questa regex.
  // Esempio: /\/film\// per scartare categorie, pagine tag, ecc. Metti null per non filtrare.
  resultLinkFilter: null,
};

// Cosa cercare sul sito. Per i film: il titolo. Per le serie personalizzalo in base al sito.
function buildQuery({ name, season, episode }) {
  if (season && episode) return `${name} ${season}x${String(episode).padStart(2, '0')}`;
  return name;
}

const CACHE_MINUTES = 10; // i link scadono: non tenerli troppo a lungo
// ============================================================================

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// ---------- utilità di rete ----------
async function fetchText(url, referer) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, ...(referer ? { Referer: referer } : {}) },
    redirect: 'follow',
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} su ${url}`);
  return res.text();
}

// ---------- 1) da id Stremio a titolo ----------
async function getMeta(type, stremioId) {
  const [imdb, season, episode] = stremioId.split(':');
  const res = await fetch(`https://v3-cinemeta.strem.io/meta/${type}/${imdb}.json`, {
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Cinemeta HTTP ${res.status}`);
  const { meta } = await res.json();
  if (!meta?.name) throw new Error('Titolo non trovato su Cinemeta');
  const year = String(meta.year || meta.releaseInfo || '').match(/\d{4}/)?.[0] || '';
  return { name: meta.name, year, season, episode };
}

// ---------- 2) ricerca sul sito ----------
const norm = (s) =>
  String(s)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

function decodeEntities(s) {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

// Estrae i link <a> dalla pagina dei risultati, con un "testo" su cui confrontare il titolo.
function parseAnchors(html, base) {
  const out = new Map();
  for (const m of html.matchAll(/<a\b([^>]*?)>([\s\S]*?)<\/a>/gi)) {
    const attrs = m[1];
    const href = attrs.match(/href=["']([^"'#]+)["']/i)?.[1];
    if (!href || /^(javascript:|mailto:)/i.test(href)) continue;
    let abs;
    try {
      abs = new URL(decodeEntities(href), base).href;
    } catch {
      continue;
    }
    const inner = decodeEntities(m[2].replace(/<[^>]+>/g, ' '));
    const titleAttr = attrs.match(/title=["']([^"']+)["']/i)?.[1] || '';
    const slug = decodeURIComponent(new URL(abs).pathname.replace(/[-_/]+/g, ' '));
    const text = `${inner} ${titleAttr} ${slug}`;
    out.set(abs, `${out.get(abs) || ''} ${text}`);
  }
  return [...out].map(([url, text]) => ({ url, text }));
}

// Sceglie il risultato più somigliante al titolo cercato (0..1 + bonus anno).
function pickBest(anchors, { name, year }) {
  const want = norm(name).split(' ').filter(Boolean);
  if (!want.length) return null;
  let best = null;
  for (const a of anchors) {
    if (SITE.resultLinkFilter && !SITE.resultLinkFilter.test(a.url)) continue;
    const have = new Set(norm(a.text).split(' '));
    const hit = want.filter((w) => have.has(w)).length;
    let score = hit / want.length;
    if (year && have.has(year)) score += 0.2;
    if (!best || score > best.score) best = { url: a.url, score };
  }
  return best && best.score >= 0.6 ? best.url : null;
}

async function searchSite(meta) {
  const q = encodeURIComponent(buildQuery(meta));
  const searchUrl = SITE.searchUrl.replace('{query}', q);
  const html = await fetchText(searchUrl);
  return pickBest(parseAnchors(html, searchUrl), meta);
}

// ---------- 3) estrazione del link al flusso ----------
const LINK_RE = /https?:\/\/[^\s"'<>\\]+?\.(?:m3u8|mpd|mp4|webm)(?:\?[^\s"'<>\\]*)?/gi;
const RANK = { m3u8: 0, mpd: 1, mp4: 2, webm: 3 };

function findLinks(text) {
  const normalized = text
    .replace(/\\\//g, '/')
    .replace(/\\u0026/g, '&')
    .replace(/&amp;/g, '&');
  return [...new Set(normalized.match(LINK_RE) || [])];
}

function findIframes(html, base) {
  const out = [];
  for (const m of html.matchAll(/<iframe[^>]+src=["']([^"']+)["']/gi)) {
    try {
      out.push(new URL(m[1].replace(/&amp;/g, '&'), base).href);
    } catch {
      /* ignora */
    }
  }
  return out;
}

const rank = (url) => RANK[(url.split('?')[0].split('.').pop() || '').toLowerCase()] ?? 9;

async function extractStreams(pageUrl) {
  const html = await fetchText(pageUrl);
  const found = findLinks(html).map((url) => ({ url, referer: pageUrl }));
  if (!found.length) {
    for (const frame of findIframes(html, pageUrl).slice(0, 3)) {
      try {
        const inner = await fetchText(frame, pageUrl);
        found.push(...findLinks(inner).map((url) => ({ url, referer: frame })));
      } catch {
        /* iframe non raggiungibile */
      }
    }
  }
  return found.sort((a, b) => rank(a.url) - rank(b.url));
}

// ---------- 4) tutto insieme + cache ----------
const cache = new Map();

async function resolveStreams(type, stremioId) {
  const hit = cache.get(stremioId);
  if (hit && hit.exp > Date.now()) return hit.streams;

  const meta = await getMeta(type, stremioId);
  const pageUrl = await searchSite(meta);
  if (!pageUrl) return [];

  const found = await extractStreams(pageUrl);
  const streams = found.slice(0, 3).map((f) => ({
    name: 'Estratto',
    title: `${meta.name}${meta.year ? ` (${meta.year})` : ''}`,
    url: f.url,
    behaviorHints: {
      notWebReady: true,
      proxyHeaders: { request: { Referer: f.referer, 'User-Agent': UA } },
    },
  }));

  cache.set(stremioId, { streams, exp: Date.now() + CACHE_MINUTES * 60 * 1000 });
  return streams;
}

// ---------- server Stremio ----------
function start() {
  const { addonBuilder, serveHTTP } = require('stremio-addon-sdk');

  const builder = new addonBuilder({
    id: 'community.estrattore.flussi',
    version: '1.0.0',
    name: 'Estrattore flussi',
    description: 'Cerca il titolo sul sito configurato ed estrae il link al flusso.',
    resources: ['stream'],
    types: ['movie', 'series'],
    idPrefixes: ['tt'],
    catalogs: [],
  });

  builder.defineStreamHandler(async ({ type, id }) => {
    try {
      return { streams: await resolveStreams(type, id) };
    } catch (err) {
      console.error('Errore:', err.message);
      return { streams: [] };
    }
  });

  serveHTTP(builder.getInterface(), { port: Number(process.env.PORT) || 7000 });
}

if (require.main === module) start();

module.exports = { parseAnchors, pickBest, findLinks, extractStreams, searchSite, getMeta };
