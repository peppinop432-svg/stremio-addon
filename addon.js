// Addon Stremio HTTP solo-stream, zero dipendenze, Node.js >= 16
// Legge i link da links.json (ID IMDb -> lista di link).
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 7000;

const manifest = {
  id: 'org.esempio.stream-addon',
  version: '1.0.0',
  name: 'Il mio addon stream',
  description: 'Addon Stremio che fornisce solo stream da una mia lista di link',
  resources: ['stream'],
  types: ['movie', 'series'],
  idPrefixes: ['tt'],
  catalogs: [],
};

function loadLinks() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'links.json'), 'utf8'));
  } catch (e) {
    console.error('Errore lettura links.json:', e.message);
    return {};
  }
}

const VIDEO = /\.(mp4|mkv|m3u8|webm|mov|avi)(\?.*)?$/i;

// id film:  "tt1254207"   id serie: "tt0944947:1:2"
async function getStreams(type, id) {
  const links = loadLinks();
  const [imdb, season, episode] = id.split(':');
  const fill = (s) =>
    s
      .replace(/\{id\}/g, imdb)
      .replace(/\{season\}/g, season || '')
      .replace(/\{episode\}/g, episode || '');
  // "*" vale per tutti i titoli; {id}, {season}, {episode} vengono sostituiti
  const generic = (links['*'] || []).map((e) => ({ ...e, url: fill(e.url) }));
  const entries = [...(links[id] || []), ...generic];
  return entries.map((e) =>
    VIDEO.test(e.url)
      ? { name: e.name || 'Link', title: e.title || e.url, url: e.url }
      : { name: e.name || 'Sito', title: e.title || e.url, externalUrl: e.url }
  );
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Content-Type': 'application/json; charset=utf-8',
};

function send(res, code, body) {
  res.writeHead(code, CORS);
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204, {});
  const p = decodeURIComponent(req.url.split('?')[0]);

  if (p === '/' || p === '/manifest.json') return send(res, 200, manifest);

  const m = p.match(/^\/stream\/([^/]+)\/(.+)\.json$/);
  if (m) {
    try {
      return send(res, 200, { streams: await getStreams(m[1], m[2]) });
    } catch (e) {
      console.error(e);
      return send(res, 200, { streams: [] });
    }
  }
  send(res, 404, { error: 'Not found' });
});

server.listen(PORT, () => console.log(`Addon attivo sulla porta ${PORT}`));
