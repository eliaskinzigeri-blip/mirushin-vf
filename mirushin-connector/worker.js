/**
 * Connecteur générique MiruShin Extended (protocole v1) pour Cloudflare Workers.
 * Toute la configuration vient des variables d'environnement.
 *
 * Obligatoires
 *   BASE_URL       URL racine du site, ex. https://comics.example.com
 *   SEARCH_PATH    ex. /search?q={query} ou /series?page={page}
 *                  Sans {query}, la liste est chargée puis filtrée par titre.
 *   SERIES_REGEX   groupes : title, url, cover
 *   CHAPTER_REGEX  groupes : number, title, url
 *   IMAGE_REGEX    groupe  : url
 *   CLASSIFICATION general | teen | mature | explicit. Sans valeur, MiruShin masque les titres.
 *
 * Facultatives
 *   ADDON_NAME, LIST_PATH (page affichée sans recherche), IMAGE_HOSTS (hôtes d'images
 *   supplémentaires, séparés par des virgules, ou *), MEDIA_TYPE (manga | manhwa | manhua),
 *   READING_DIRECTION (ltr | rtl), IMG_ALLOWED_HOSTS (domaines ajoutés à IMG_HOSTS)
 *
 * Deux syntaxes pour les variables *_REGEX
 *   Regex : <a href="(?<url>[^"]+)" title="(?<title>[^"]+)">
 *           Sans groupes nommés, l'ordre est celui indiqué ci-dessus.
 *   CSS   : css: div.item => title=h3@text; url=a@href; cover=img@data-src|src
 *           « . » désigne l'élément lui-même : css: .reader img => url=.@data-src|src
 */

const DEFAULTS = {
  ADDON_NAME: 'Connecteur générique',
  BASE_URL: 'https://lelscans.net',
  SEARCH_PATH: '',
  LIST_PATH: '',
  SERIES_REGEX: '',
  CHAPTER_REGEX: '',
  IMAGE_REGEX: '',
  IMAGE_HOSTS: '',
  IMG_ALLOWED_HOSTS: '',
  CLASSIFICATION: 'unknown',
  MEDIA_TYPE: 'manga',
  READING_DIRECTION: 'ltr',
};
const REQUIRED = ['BASE_URL', 'SEARCH_PATH', 'SERIES_REGEX', 'CHAPTER_REGEX', 'IMAGE_REGEX'];
const FIELDS = {
  SERIES_REGEX: ['title', 'url', 'cover'],
  CHAPTER_REGEX: ['number', 'title', 'url'],
  IMAGE_REGEX: ['url'],
};
const RATINGS = ['general', 'teen', 'mature', 'explicit', 'unknown', 'prohibited'];
const TYPES = ['manga', 'manhwa', 'manhua'];
const CATALOG_ID = 'library';
/**
 * Domaines (et sous-domaines) que la route /img peut relayer. Pour ajouter une source :
 * une ligne ici, ou la variable IMG_ALLOWED_HOSTS (séparés par des virgules).
 */
const IMG_HOSTS = [
  'sushiscan.net',
  'mangadex.org',
  'mangadex.network',
];
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
/** Sans Referer, on s'identifie honnêtement : MangaDex bloque les faux navigateurs. */
const CONNECTOR_AGENT = 'mirushin-connector/1.0';
const IMAGE_MIMES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
  webp: 'image/webp', gif: 'image/gif', avif: 'image/avif',
};
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Max-Age': '86400',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return json({ error: 'Méthode non autorisée' }, 405);
    }
    try {
      return await route(new URL(request.url), readConfig(env));
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      console.error(error);
      return json({ error: 'Erreur interne du connecteur' }, 500);
    }
  },
};

// ---------------------------------------------------------------- Routes

async function route(url, cfg) {
  if (url.pathname === '/') return json(status(url, cfg));
  if (url.pathname === '/manifest.json') return json(manifest(cfg), 200, 60);
  if (url.pathname === '/mirushin/v1/capabilities.json') return json(capabilities(cfg), 200, 60);
  if (url.pathname === '/proxy') return proxyImage(url.searchParams.get('url'), cfg);
  if (url.pathname === '/img') return moduleImage(url.searchParams, cfg);

  // Les ressources sont aussi servies à la racine, format Stremio de base.
  const match = url.pathname.match(
    /^(?:\/mirushin\/v1)?\/(catalog|meta|chapters|pages)\/([^/]+)\/([^/]+?)(?:\/([^/]+))?\.json$/,
  );
  if (!match) throw new HttpError(404, 'Route inconnue');
  const [, resource, type, id, extra] = match;
  if (decode(type) !== cfg.MEDIA_TYPE) throw new HttpError(404, 'Type inconnu');
  requireConfig(cfg);

  const handler = { catalog, meta, chapters, pages }[resource];
  return json(await handler(cfg, decode(id), parseExtra(extra), url.origin), 200, 300);
}

function status(url, cfg) {
  const missing = REQUIRED.filter((key) => !cfg[key]);
  return {
    name: cfg.ADDON_NAME,
    install: `${url.origin}/manifest.json`,
    ready: missing.length === 0 && cfg.CLASSIFICATION !== 'unknown',
    missing,
    ...(cfg.CLASSIFICATION === 'unknown' && {
      warning: 'CLASSIFICATION est absente ou invalide : MiruShin masquera les titres.',
    }),
  };
}

function manifest(cfg) {
  return {
    id: 'org.mirushin.generic-connector',
    version: '1.0.0',
    name: cfg.ADDON_NAME,
    description: 'Connecteur générique pour catalogues de bandes dessinées et webcomics.',
    types: [cfg.MEDIA_TYPE],
    resources: ['catalog', 'meta'],
    catalogs: [], // Le catalogue est déclaré dans capabilities.json.
  };
}

function capabilities(cfg) {
  const extra = [{ name: 'search' }];
  if ((cfg.LIST_PATH + cfg.SEARCH_PATH).includes('{page}')) extra.push({ name: 'skip' });
  return {
    namespace: 'org.mirushin.addon',
    version: 1,
    capabilities: { reader: 1 },
    classification: cfg.CLASSIFICATION,
    catalogs: [{ type: cfg.MEDIA_TYPE, id: CATALOG_ID, name: cfg.ADDON_NAME, extra }],
  };
}

async function catalog(cfg, id, extra, origin) {
  if (id !== CATALOG_ID) throw new HttpError(404, 'Catalogue inconnu');
  const query = (extra.search || '').trim();
  const skip = Math.max(0, parseInt(extra.skip, 10) || 0);
  const template = !query && cfg.LIST_PATH ? cfg.LIST_PATH : cfg.SEARCH_PATH;

  const load = async (page) => {
    const path = template
      .replaceAll('{query}', () => encodeURIComponent(query))
      .replaceAll('{page}', String(page));
    const doc = await fetchHtml(joinBase(cfg, path), cfg);
    return seriesFrom(await extract(doc.html, cfg, 'SERIES_REGEX'), doc.url, cfg, origin);
  };

  let metas = await load(1);
  if (skip > 0) {
    if (!template.includes('{page}') || !metas.length) return { metas: [] };
    // MiruShin envoie un décalage : la taille de la page 1 donne le numéro de page.
    const page = Math.floor(skip / metas.length) + 1;
    if (page > 1) metas = await load(page);
  }
  if (query && !template.includes('{query}')) {
    const wanted = fold(query);
    metas = metas.filter((item) => fold(item.name).includes(wanted));
  }
  return { metas };
}

function seriesFrom(rows, pageUrl, cfg, origin) {
  const metas = new Map();
  for (const row of rows) {
    const id = toId(row.url, pageUrl, cfg);
    const name = cleanText(row.title).slice(0, 512);
    if (!id || !name || metas.has(id)) continue;
    const poster = proxied(row.cover, pageUrl, origin);
    metas.set(id, {
      id, type: cfg.MEDIA_TYPE, name,
      ...(poster && { poster }),
      readingDirection: cfg.READING_DIRECTION,
      classification: cfg.CLASSIFICATION,
    });
  }
  return [...metas.values()].slice(0, 2000);
}

async function meta(cfg, id, _extra, origin) {
  const { html, url } = await fetchHtml(fromId(id, cfg), cfg);
  const heading = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1];
  const title = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  const name = cleanText(metaTag(html, 'og:title')) || cleanText(heading) || cleanText(title) || id;
  const description = cleanText(metaTag(html, 'og:description') || metaTag(html, 'description'));
  const poster = proxied(metaTag(html, 'og:image'), url, origin);
  return {
    meta: {
      id, type: cfg.MEDIA_TYPE, name: name.slice(0, 512),
      ...(description && { description: description.slice(0, 8000) }),
      ...(poster && { poster }),
      readingDirection: cfg.READING_DIRECTION,
      classification: cfg.CLASSIFICATION,
    },
  };
}

async function chapters(cfg, id) {
  const { html, url } = await fetchHtml(fromId(id, cfg), cfg);
  const found = new Map();
  for (const row of await extract(html, cfg, 'CHAPTER_REGEX')) {
    const chapterId = toId(row.url, url, cfg);
    if (!chapterId || found.has(chapterId)) continue;
    const title = cleanText(row.title);
    const number = parseNumber(cleanText(row.number)) ?? chapterNumber(title);
    found.set(chapterId, {
      id: chapterId,
      name: (title || (number === null ? chapterId : `Chapitre ${number}`)).slice(0, 512),
      ...(number !== null && { number }),
      classification: cfg.CLASSIFICATION,
    });
  }
  const list = [...found.values()];
  // Ordre de lecture croissant, si tous les chapitres sont numérotés.
  if (list.every((c) => c.number !== undefined)) list.sort((a, b) => a.number - b.number);
  return { chapters: list.slice(0, 2000) };
}

async function pages(cfg, id, _extra, origin) {
  const { html, url } = await fetchHtml(fromId(id, cfg), cfg);
  const urls = new Set();
  for (const row of await extract(html, cfg, 'IMAGE_REGEX')) {
    const page = proxied(row.url, url, origin);
    if (page) urls.add(page);
  }
  if (!urls.size) throw new HttpError(404, 'Aucune image trouvée : vérifiez IMAGE_REGEX');
  return {
    chapterId: id,
    classification: cfg.CLASSIFICATION,
    pages: [...urls].slice(0, 500).map((page) => ({ url: page })),
  };
}

/**
 * Route des modules JS : /img?url=<image>&ref=<page>. Limitée à IMG_HOSTS.
 * Sans ref : Referer de BASE_URL pour ce site, aucun Referer pour les autres
 * (MangaDex remplace l'image si le Referer est étranger).
 */
function moduleImage(params, cfg) {
  const own = { ...cfg, IMAGE_HOSTS: '' };
  const allowed = { ...cfg, IMAGE_HOSTS: [...IMG_HOSTS, cfg.IMG_ALLOWED_HOSTS].join(',') };
  const ref = httpUrl(params.get('ref'));
  const image = httpUrl(params.get('url'));
  let referer = '';
  if (ref && hostAllowed(ref, allowed, false)) referer = ref.href;
  else if (image && hostAllowed(image, own, false)) referer = cfg.BASE_URL;
  return proxyImage(params.get('url'), allowed, referer, false);
}

async function proxyImage(raw, cfg, referer = cfg.BASE_URL, anyHost = true) {
  if (!cfg.BASE_URL) throw new HttpError(503, 'BASE_URL doit être configurée');
  const target = httpUrl(raw);
  if (!target) throw new HttpError(400, 'Paramètre url invalide');
  const { response, url } = await fetchUpstream(
    target, cfg, 'image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5', 86400, anyHost, referer,
  );
  let mime = (response.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  if (mime === 'image/jpg') mime = 'image/jpeg';
  if (!mime || mime === 'application/octet-stream' || mime === 'binary/octet-stream') {
    mime = IMAGE_MIMES[url.pathname.split('.').pop().toLowerCase()] || '';
  }
  // Seuls formats acceptés par MiruShin ; évite aussi de relayer du HTML.
  if (!Object.values(IMAGE_MIMES).includes(mime)) {
    await response.body?.cancel();
    throw new HttpError(415, 'La réponse du site n’est pas une image prise en charge');
  }
  return new Response(response.body, {
    headers: {
      ...CORS,
      'Content-Type': mime,
      'Cache-Control': 'public, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

// ---------------------------------------------------------------- Réseau

async function fetchHtml(target, cfg) {
  const { response, url } = await fetchUpstream(target, cfg, 'text/html,application/xhtml+xml', 300, false);
  return { html: await response.text(), url };
}

/** Suit les redirections à la main pour vérifier l'hôte à chaque étape. */
async function fetchUpstream(target, cfg, accept, ttl, image, referer = cfg.BASE_URL) {
  let url = target;
  for (let hop = 0; hop < 5; hop++) {
    if (!hostAllowed(url, cfg, image)) {
      throw new HttpError(403, `Hôte non autorisé : ${url.hostname}. Ajoutez-le à IMAGE_HOSTS.`);
    }
    let response;
    try {
      response = await fetch(url, {
        redirect: 'manual',
        headers: {
          'User-Agent': referer ? USER_AGENT : CONNECTOR_AGENT,
          ...(referer && { Referer: referer }),
          Accept: accept,
        },
        signal: AbortSignal.timeout(20000),
        cf: { cacheTtlByStatus: { '200-299': ttl, '300-599': 0 } },
      });
    } catch {
      throw new HttpError(502, 'Le site cible est injoignable');
    }
    const location = response.headers.get('Location');
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel();
      url = httpUrl(location, url);
      if (!url) throw new HttpError(502, 'Redirection invalide du site cible');
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new HttpError(response.status === 404 ? 404 : 502, `Le site cible a répondu ${response.status}`);
    }
    return { response, url };
  }
  throw new HttpError(502, 'Trop de redirections');
}

/** BASE_URL, ses sous-domaines et IMAGE_HOSTS : le Worker n'est pas un proxy ouvert. */
function hostAllowed(url, cfg, image) {
  const hosts = cfg.IMAGE_HOSTS.toLowerCase().split(',').map((h) => h.trim()).filter(Boolean);
  if (image && hosts.includes('*')) return true;
  return [new URL(cfg.BASE_URL).hostname.replace(/^www\./, ''), ...hosts].some(
    (host) => url.hostname === host || url.hostname.endsWith(`.${host}`),
  );
}

// ---------------------------------------------------------------- Extraction

async function extract(html, cfg, key) {
  const rule = cfg[key];
  if (/^css:/i.test(rule)) return extractCss(html, rule.slice(4), key);

  const literal = rule.match(/^\/([\s\S]+)\/([a-z]*)$/);
  let regex;
  try {
    regex = literal
      ? new RegExp(literal[1], [...new Set(`${literal[2]}g`)].join('').replace('y', ''))
      : new RegExp(rule, 'gis');
  } catch (error) {
    throw new HttpError(500, `${key} invalide : ${error.message}`);
  }
  return Array.from(html.matchAll(regex), (match) => {
    if (match.groups) return { ...match.groups };
    if (match.length === 1) return { url: match[0] };
    return Object.fromEntries(FIELDS[key].map((name, i) => [name, match[i + 1]]));
  });
}

async function extractCss(html, rule, key) {
  const arrow = rule.indexOf('=>');
  const item = (arrow < 0 ? rule : rule.slice(0, arrow)).trim();
  const fields = (arrow < 0 ? '' : rule.slice(arrow + 2))
    .split(';').map((part) => part.trim()).filter(Boolean)
    .map((part) => {
      const match = part.match(/^(\w+)\s*=\s*(.+)@([\w|:-]+)$/);
      if (!match || !FIELDS[key].includes(match[1])) {
        throw new HttpError(500, `${key} : champ CSS invalide « ${part} »`);
      }
      return { name: match[1], selector: match[2].trim(), attrs: match[3].split('|') };
    });
  if (!item || !fields.length) {
    throw new HttpError(500, `${key} : format attendu « css: sélecteur => champ=sélecteur@attribut »`);
  }

  const rows = [];
  try {
    const rewriter = new HTMLRewriter().on(item, { element: () => void rows.push({}) });
    for (const { name, selector, attrs } of fields) {
      let reading = false;
      rewriter.on(selector === '.' ? item : `${item} ${selector}`, {
        element(element) {
          const row = rows.at(-1);
          reading = false;
          if (row[name] !== undefined) return; // Le premier élément trouvé l'emporte.
          for (const attr of attrs) {
            if (attr === 'text') {
              row[name] = '';
              reading = true;
              return;
            }
            const value = element.getAttribute(attr);
            if (value) {
              row[name] = value;
              return;
            }
          }
        },
        text(chunk) {
          if (reading) rows.at(-1)[name] += chunk.text;
        },
      });
    }
    await rewriter.transform(new Response(html)).text();
  } catch (error) {
    throw new HttpError(500, `${key} : sélecteur CSS invalide (${error.message})`);
  }
  return rows;
}

function metaTag(html, name) {
  for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
    if (tag.match(/\b(?:property|name)\s*=\s*["']([^"']+)["']/i)?.[1].toLowerCase() === name) {
      return tag.match(/\bcontent\s*=\s*(["'])([\s\S]*?)\1/i)?.[2] || '';
    }
  }
  return '';
}

// ---------------------------------------------------------------- Utilitaires

function readConfig(env) {
  const cfg = {};
  for (const [key, fallback] of Object.entries(DEFAULTS)) {
    cfg[key] = String(env[key] ?? '').trim() || fallback;
  }
  cfg.CLASSIFICATION = oneOf(cfg.CLASSIFICATION, RATINGS, 'unknown');
  cfg.MEDIA_TYPE = oneOf(cfg.MEDIA_TYPE, TYPES, 'manga');
  cfg.READING_DIRECTION = oneOf(cfg.READING_DIRECTION, ['ltr', 'rtl'], 'ltr');
  if (cfg.BASE_URL && !httpUrl(cfg.BASE_URL)) cfg.BASE_URL = '';
  return cfg;
}

function requireConfig(cfg) {
  const missing = REQUIRED.filter((key) => !cfg[key]);
  if (missing.length) throw new HttpError(503, `Variables à configurer : ${missing.join(', ')}`);
}

const oneOf = (value, allowed, fallback) =>
  allowed.includes(value.toLowerCase()) ? value.toLowerCase() : fallback;

function joinBase(cfg, path) {
  const url = httpUrl(path) || httpUrl(`${cfg.BASE_URL.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`);
  if (!url) throw new HttpError(500, 'SEARCH_PATH ou LIST_PATH invalide');
  return url;
}

function httpUrl(raw, base) {
  if (!raw) return null;
  try {
    const url = new URL(String(raw).trim(), base);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

/** Décode les entités HTML et les barres échappées des URL placées dans du JSON. */
const cleanUrl = (raw) => decodeEntities(String(raw || '')).replaceAll('\\/', '/').trim();

/** Identifiant stable : chemin seul sur l'hôte du site, URL complète sinon. */
function toId(raw, pageUrl, cfg) {
  const cleaned = cleanUrl(raw);
  const url = cleaned ? httpUrl(cleaned, pageUrl) : null;
  if (!url || !hostAllowed(url, cfg, false)) return null;
  url.hash = '';
  const id = url.origin === new URL(cfg.BASE_URL).origin ? url.pathname + url.search : url.href;
  return id.length <= 512 ? id : null;
}

function fromId(id, cfg) {
  const url = httpUrl(id, cfg.BASE_URL);
  if (!url || !hostAllowed(url, cfg, false)) throw new HttpError(404, 'Identifiant inconnu');
  return url;
}

function proxied(raw, pageUrl, origin) {
  const cleaned = cleanUrl(raw);
  const url = cleaned ? httpUrl(cleaned, pageUrl) : null;
  if (!url) return null;
  const result = `${origin}/proxy?url=${encodeURIComponent(url.href)}`;
  return result.length <= 8192 ? result : null;
}

function parseExtra(raw) {
  const extra = {};
  for (const pair of (raw || '').split('&')) {
    const at = pair.indexOf('=');
    if (at > 0) extra[decode(pair.slice(0, at))] = decode(pair.slice(at + 1));
  }
  return extra;
}

function decode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, 'Adresse mal encodée');
  }
}

function parseNumber(text) {
  const match = text.match(/\d+(?:[.,]\d+)?/);
  return match ? Number(match[0].replace(',', '.')) : null;
}

/** « Vol. 2 Chapitre 15 » donne 15 et non 2. */
function chapterNumber(title) {
  const match = title.match(/(?:chapitre|chapter|chap|ch|épisode|episode|ep|#)[\s.:#-]*(\d+(?:[.,]\d+)?)/i);
  return parseNumber(match ? match[1] : title);
}

const cleanText = (raw) =>
  decodeEntities(String(raw || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

const fold = (text) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

function decodeEntities(text) {
  const named = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    rsquo: '’', lsquo: '‘', hellip: '…', ndash: '–', mdash: '—', laquo: '«', raquo: '»',
  };
  const accents = { acute: '\u0301', grave: '\u0300', circ: '\u0302', uml: '\u0308', cedil: '\u0327', tilde: '\u0303' };
  return text.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (whole, hex, dec, name) => {
    if (name) {
      const accent = name.match(/^([a-z])(acute|grave|circ|uml|cedil|tilde)$/i);
      if (accent) return (accent[1] + accents[accent[2].toLowerCase()]).normalize('NFC');
      return named[name.toLowerCase()] ?? whole;
    }
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

function json(body, code = 200, maxAge = 0) {
  return new Response(JSON.stringify(body), {
    status: code,
    headers: {
      ...CORS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': maxAge ? `public, max-age=${maxAge}` : 'no-store',
    },
  });
}
