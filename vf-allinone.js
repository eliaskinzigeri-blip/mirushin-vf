// ==========================================
// MODULE SORA / MIRUSHIN — VF-AllInOne v7
// Sources : Anime-Sama (principale) + Vostfree (renfort), interrogées en parallèle.
// ==========================================

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const SOURCE_TIMEOUT = 3500;  // Maximum par source, toutes requêtes comprises.
const PLAYER_TIMEOUT = 3000;  // Maximum par lecteur vidéo.
const CHECK_TIMEOUT = 1500;   // Vérification d'un flux : au-delà, on le garde sans conclure.
const ENOUGH = 3;             // Avec autant de flux, inutile de solliciter les secours.
const HEDGE = 1500;           // Anime-Sama plus lent que ça : Vostfree démarre sans l'attendre.
const PAUSE = 10 * 60 * 1000; // Un secours en panne est laissé de côté pendant 10 minutes.
const CACHE_TIME = 10 * 60 * 1000;

let asBase = "https://anime-sama.tv";          // Mis à jour si le site change d'adresse.
let voeHost = "brittanytotalunder.com";        // Serveur VOE final, mis à jour à chaque redirection.

// ---- Délais. MiruShin attend la fin des minuteries et requêtes laissées en route avant de
// rendre la main : une seule minuterie courte sert donc à tous les délais.
const deadlines = new Set();
let lastTick = 0;

function tick() {
    lastTick = Date.now();
    for (const d of [...deadlines]) if (lastTick >= d.at) { deadlines.delete(d); d.expire(); }
    if (deadlines.size) setTimeout(tick, 150);
}

// Résultat de la tâche, ou valeur de repli en cas d'erreur ou de délai dépassé. Ne lève jamais d'erreur.
function withTimeout(task, ms, fallback, onError) {
    return new Promise(resolve => {
        let done = false;
        const finish = (value, error) => {
            if (done) return;
            done = true;
            deadlines.delete(d);
            if (error && onError) onError(error);
            resolve(value);
        };
        const d = { at: Date.now() + ms, expire: () => finish(fallback, new Error("délai dépassé")) };
        // Une minuterie interrompue par MiruShin entre deux appels est relancée ici.
        const idle = !deadlines.size || Date.now() - lastTick > 1000;
        deadlines.add(d);
        if (idle) { lastTick = Date.now(); setTimeout(tick, 150); }
        Promise.resolve().then(task).then(value => finish(value), error => finish(fallback, error));
    });
}

// ---- Mémoire courte : évite de recharger la même page entre la recherche, la liste et la lecture.
const cache = new Map();

async function cached(key, load) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_TIME) return hit.value;
    const value = await load();
    if (cache.size >= 40) cache.delete(cache.keys().next().value);
    cache.set(key, { value, at: Date.now() });
    return value;
}

const sleep = ms => withTimeout(() => new Promise(() => {}), ms, null);

// Réponse obligatoirement réussie. MiruShin signale une panne réseau par le statut 0, sans erreur.
async function request(url, headers, method = "GET", body = null) {
    const res = await fetchv2(url, headers, method, body);
    if (res.status !== undefined && res.status !== 200) throw new Error("HTTP " + res.status);
    return await res.text();
}

const getPage = (url, referer) => request(url, { "User-Agent": UA, "Referer": referer || url });

function cleanText(raw) {
    const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", hellip: "…", ndash: "–", mdash: "—" };
    return String(raw || "")
        .replace(/<[^>]*>/g, "")
        .replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (whole, hex, dec, name) => {
            if (name) return named[name.toLowerCase()] || whole;
            return String.fromCodePoint(hex ? parseInt(hex, 16) : Number(dec));
        })
        .replace(/\s+/g, " ")
        .trim();
}

// Retire les commentaires JS : le site y laisse d'anciennes saisons et d'anciennes listes.
function stripComments(code) {
    return code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

function normalizeStr(s) {
    return String(s || "")
        .toLowerCase()
        .replace(/×/g, "x").replace(/œ/g, "oe").replace(/æ/g, "ae")
        .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
}

// « Jujutsu Kaisen 2nd Season », « ... Saison 2 », « Mob Psycho 100 II » -> titre + numéro de saison.
const ORDINALS = { second: 2, third: 3, fourth: 4, ii: 2, iii: 3, iv: 4 };

function splitSeason(text) {
    let season = 0;
    const keep = n => { season = season || n; return " "; };
    const title = normalizeStr(text)
        .replace(/\b(?:season|saison)\s*(\d+)\b|\b(\d+)(?:st|nd|rd|th)\s+season\b/g, (_, a, b) => keep(parseInt(a || b, 10)))
        .replace(/\b(second|third|fourth)\s+season\b|\s(ii|iii|iv)$/g, (_, a, b) => keep(ORDINALS[a || b]))
        .replace(/\s+/g, " ")
        .trim();
    return { title, season };
}

function parseQueryParam(url, key) {
    const m = url.match(new RegExp(`[?&]${key}=([^&#]+)`));
    return m ? decodeURIComponent(m[1]) : "";
}

// ==========================================
// 1. SOURCE 1 : ANIME-SAMA
// ==========================================

// Les liens enregistrés avec une ancienne adresse du site restent utilisables.
function currentUrl(url) {
    return String(url).replace(/^https?:\/\/(?:www\.)?anime-sama\.\w+/i, asBase);
}

async function searchAS(base, keyword) {
    const html = await request(`${base}/template-php/defaut/fetch.php`, {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "X-Requested-With": "XMLHttpRequest",
        "Referer": `${base}/`,
        "User-Agent": UA
    }, "POST", `query=${encodeURIComponent(keyword)}`);
    const results = [];
    for (const card of html.split(/<a\b/i).slice(1)) {
        const href = card.match(/href=["']([^"']*\/catalogue\/[^"'\/?]+)\/?["']/i);
        const title = cleanText((card.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i) || [])[1]);
        if (!href || !title) continue;
        const meta = (card.match(/asn-search-meta">([^<]*)/i) || [])[1];
        if (meta && !/anime|film/i.test(meta)) continue; // Œuvre en scans uniquement.
        const image = cleanText((card.match(/<img\b[^>]*\bsrc=["']([^"']+)["']/i) || [])[1]);
        const aliases = cleanText((card.match(/asn-search-result-subtitle">([\s\S]*?)<\/p>/i) || [])[1]);
        const url = (href[1].startsWith("/") ? base + href[1] : href[1]) + "/";
        if (results.some(x => x.href === url)) continue;
        results.push({
            title,
            image: image.startsWith("/") ? base + image : image,
            href: url,
            names: [title, ...aliases.split(/,\s*/)].map(normalizeStr).filter(Boolean),
            aliases: aliases.split(/,\s*/).filter(Boolean)
        });
    }
    return results;
}

// Si l'adresse connue ne répond plus, lit la liste officielle et essaie toutes les autres à la fois.
async function searchAnyDomain(keyword) {
    const results = await withTimeout(() => searchAS(asBase, keyword), SOURCE_TIMEOUT, null);
    if (results) return results;
    const html = await withTimeout(() => getPage("https://anime-sama.pw/"), 2000, "");
    const bases = [...html.matchAll(/name:\s*'(anime-sama\.\w+)'/g)].map(m => `https://${m[1]}`).filter(b => b !== asBase);
    const found = (await Promise.all(bases.map(base => withTimeout(async () =>
        ({ base, results: await searchAS(base, keyword) }), SOURCE_TIMEOUT, null)))).find(x => x && x.results.length);
    if (!found) return [];
    asBase = found.base;
    return found.results;
}

// Listes de liens par lecteur. Une entrée vide signifie « pas d'épisode sur ce lecteur » :
// il faut la garder, sinon tous les épisodes suivants se décalent.
function parseAsArrays(text) {
    const arrays = [];
    const arrayRegex = /var\s+eps[0-9]+\s*=\s*\[([^\]]*)\]/g;
    let m;
    while ((m = arrayRegex.exec(text)) !== null) {
        const entries = (m[1].match(/"[^"]*"|'[^']*'/g) || []).map(x => x.slice(1, -1).trim());
        if (entries.some(Boolean)) arrays.push(entries);
    }
    const jetonMatch = text.match(/var\s+epsJeton\s*=\s*["']([^"']+)["']/);
    return { epCount: Math.max(0, ...arrays.map(a => a.length)), arrays, jeton: jetonMatch ? jetonMatch[1] : "" };
}

// Noms des épisodes, dans l'ordre des liens. Chaque page peut changer la numérotation
// (« creerListe(1089, 1092);newSPF("EggHead SP 1"); ») : on rejoue ces appels.
function parseAsLabels(html, total) {
    const list = [];
    let extras = 0, custom = false;
    for (const script of html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || []) {
        const code = stripComments(script).replace(/function\s+\w+\([^)]*\)/g, "");
        for (const [, name, raw] of code.matchAll(/\b(resetListe|creerListe|newSPF?|finirListe(?:OP)?)\(("[^"]*"|'[^']*'|[^)]*)\)/g)) {
            const arg = raw.trim().replace(/^["']|["']$/g, "");
            custom = true;
            if (name === "resetListe") { list.length = 0; extras = 0; }
            else if (name.startsWith("newSP")) { list.push(arg); extras++; }
            else {
                const [from, to] = raw.split(",").map(Number);
                // finirListeOP complète jusqu'au dernier lien, quel que soit le numéro de départ.
                const last = name === "creerListe" ? to : name === "finirListe" ? total - extras : from + total - list.length - 1;
                for (let n = from; n <= last && list.length < 5000; n++) list.push(String(n));
            }
        }
    }
    if (!custom || !list.length) return Array.from({ length: total }, (_, i) => String(i + 1));
    return list.slice(0, total);
}

function fetchAsSeasonData(seasonUrl) {
    const clean = seasonUrl.replace(/\/?$/, '/');
    return cached(clean, async () => {
        const html = await getPage(clean);
        const data = parseAsArrays(html);
        data.labels = parseAsLabels(html, data.epCount);
        return data;
    });
}

const isNumber = label => /^\d+(?:\.\d+)?$/.test(label);

// ==========================================
// 2. SOURCE 2 : VOSTFREE (VF + VOSTFR)
// ==========================================

const VOSTFREE = "https://ipv4.vostfree.ws"; // vostfree.ws redirige ici, mais perd la recherche (POST) en route.

// Titre et saison exacts exigés : « Naruto » ne doit pas donner « Naruto Shippuden » ou un film.
async function fetchVostfreeEmbeds(title, season, epNumber) {
    const found = [];
    const wanted = normalizeStr(title);
    const html = await request(`${VOSTFREE}/index.php?do=search`, {
        "Content-Type": "application/x-www-form-urlencoded", "User-Agent": UA, "Referer": `${VOSTFREE}/`
    }, "POST", `do=search&subaction=search&story=${encodeURIComponent(title)}`);

    const pages = new Map();
    for (const [, href, label] of html.matchAll(/<div class="title"><a href="(https?:\/\/[^"]*vostfree\.ws\/\d+-[^"]+\.html)"[^>]*>([^<]*)</gi)) {
        const name = normalizeStr(cleanText(label));
        const lang = /\b(vf|french)$/.test(name) ? "VF" : "VOSTFR";
        const base = splitSeason(name.replace(/\b(vf|french|vostfr)$/, "").trim());
        const number = base.season ? null : base.title.match(/^(.*\D)\s(\d)$/); // « Shingeki no Kyojin 3 »
        const pageTitle = number && base.title !== wanted ? number[1].trim() : base.title;
        const pageSeason = base.season || (number && base.title !== wanted ? Number(number[2]) : 1);
        // Une demi-saison (« part 2 ») recommence sa numérotation : trop risqué.
        if (pageTitle !== wanted || pageSeason !== season || /-part-\d/i.test(href)) continue;
        if (!pages.has(lang)) pages.set(lang, href);
    }

    await Promise.all([...pages].map(async ([lang, href]) => {
        try {
            const page = await getPage(href, `${VOSTFREE}/`);
            // Épisode -> bloc de boutons -> lecteurs -> identifiants des vidéos.
            const option = [...page.matchAll(/<option value="(buttons_\d+)"[^>]*>\s*(?:episode|épisode)?\s*0*(\d+(?:\.\d+)?)\s*</gi)]
                .find(([, , n]) => Number(n) === epNumber);
            if (!option) return;
            const block = page.match(new RegExp(`id="${option[1]}"[^>]*>([\\s\\S]*?</div>)\\s*</div>`, "i"));
            for (const [, id, type] of (block ? block[1] : "").matchAll(/id="player_(\d+)" class="new_player_(\w+)"/gi)) {
                const value = cleanText((page.match(new RegExp(`id="content_player_${id}"[^>]*>([^<]*)<`, "i")) || [])[1]);
                let url = "";
                if (type === "sibnet" && /^\d+$/.test(value)) url = `https://video.sibnet.ru/shell.php?videoid=${value}`;
                else if (type === "uqload" && /^\w+$/.test(value)) url = `https://uqload.vc/embed-${value}.html`;
                if (url) found.push({ url, lang, src: "VFREE", referer: `${VOSTFREE}/` });
            }
        } catch (e) {}
    }));
    return found;
}

// ==========================================
// 3. RECHERCHE RAPIDE (SAISONS SÉPARÉES)
// ==========================================

// Autres noms d'une saison, pour que MiruShin l'associe à la bonne fiche : AniList a une
// fiche par saison (« Jujutsu Kaisen 2nd Season »), le site une fiche pour toutes.
function seasonAliases(anime, works, num) {
    const others = new Set(works.filter(w => w !== anime).map(w => w.names[0]));
    const bases = [anime.title, ...anime.aliases].filter(name => {
        const key = normalizeStr(name);
        return key && !others.has(key) && !splitSeason(name).season && !/\b(?:films?|movies?|oav|ova|specials?)\b/.test(key);
    });
    if (num === 1) return bases.slice(0, 5);
    const ordinal = num + (num === 2 ? "nd" : num === 3 ? "rd" : "th");
    return bases.slice(0, 2).flatMap(name => [`${name} Season ${num}`, `${name} ${ordinal} Season`]);
}

// Sections vidéo d'une fiche : [{ name, url, num }]. num = 0 pour un film, un OAV, un hors-série
// ou une version remontée, qui ne sont pas de vraies saisons.
function seasonPanels(html, base) {
    const panels = [], seenUrls = new Set();
    for (const [, rawName, path] of stripComments(html).matchAll(/panneauAnime\s*\(\s*["']([^"]*?)["']\s*,\s*["']([^"']+)["']\s*\)/gi)) {
        const name = cleanText(rawName);
        if (name.toLowerCase() === 'nom' || path.toLowerCase() === 'url' || /scan/i.test(path)) continue;
        const url = (path.startsWith('http') ? path : base + path).replace(/\/?$/, '/');
        if (seenUrls.has(url)) continue;
        seenUrls.add(url);
        const num = parseInt((url.match(/\/saison(\d+)(?:-\d+)?\//i) || [])[1] || "0", 10);
        panels.push({ name: name.replace(/\(?\b(VOSTFR|VF)\b\)?/i, '').trim(), url, num });
    }
    return panels;
}

// Range les sections d'une fiche en œuvres : les vraies saisons ensemble, les Kai ensemble,
// et une œuvre par film, OAV ou version à part. [{ part, kind, name, panels }]
function worksOf(html, base) {
    const panels = seasonPanels(html, base), works = [];
    // « Saison 4 Partie 2 » (saison4-2) suit la saison 4 ; les autres doublons sont des versions à part.
    const used = new Set(), main = [], rest = [];
    for (const panel of panels) {
        const isPart = panel.num > 0 && used.has(panel.num) && /\b(?:partie|part|cour)\b/i.test(panel.name);
        if (panel.num > 0 && !/\bkai\b/i.test(panel.name) && (!used.has(panel.num) || isPart)) {
            used.add(panel.num);
            main.push(panel);
        } else rest.push(panel);
    }
    const number = list => {
        const own = new Set(list.map(p => p.num)).size === list.length && list.every(p => p.num > 0);
        return list.map((p, i) => ({ ...p, season: own ? p.num : i + 1 }));
    };
    if (main.length) works.push({ part: "main", kind: "main", name: "", panels: number(main) });
    const kai = rest.filter(p => /\bkai\b.*\b(?:saga|saison|arc)\b/i.test(p.name));
    if (kai.length) works.push({ part: "kai", kind: "extra", name: "Kai", panels: kai.map((p, i) => ({ ...p, season: i + 1, name: p.name.replace(/^kai\s*[-–—:]*\s*/i, "") })) });
    for (const panel of rest.filter(p => !kai.includes(p))) {
        works.push({ part: panel.url.replace(/^.*?\/catalogue\/[^\/]+\//i, ""), kind: /\bfilms?\b/i.test(panel.name) && !/\bkai\b/i.test(panel.name) ? "film" : "extra", name: panel.name, panels: [{ ...panel, season: 1 }] });
    }
    return works;
}

// Une entrée par film : une section « Films » en contient souvent plusieurs, chacun avec son nom.
async function splitFilms(works) {
    return (await Promise.all(works.map(async (work) => {
        if (work.kind !== "film") return [work];
        const pages = await Promise.all(languageUrls(work.panels[0].url).slice(0, 2).map(l => withTimeout(() => fetchAsSeasonData(l.url), SOURCE_TIMEOUT, null)));
        const labels = [...new Set(pages.filter(Boolean).flatMap(p => p.labels.filter((_, i) => p.arrays.some(a => a[i]))))];
        const generic = work.name.replace(/^films?\s*[-–—:]*\s*/i, "");
        return labels.length ? labels.map(label => ({ ...work, film: label, name: isNumber(label) ? (labels.length > 1 || !generic ? `Film ${label}` : generic) : label.replace(/\s*\((?:après|apres|avant)[^)]*\)\s*$/i, "") })) : [work];
    }))).flat();
}

// Ressemblance entre deux titres normalisés, de 0 à 1 (mots en commun ou fautes de frappe).
function similarity(a, b) {
    const wordsA = new Set(a.split(" ")), wordsB = new Set(b.split(" "));
    const common = [...wordsA].filter(w => wordsB.has(w)).length;
    let row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const next = [i];
        for (let j = 1; j <= b.length; j++) {
            next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        }
        row = next;
    }
    return Math.max(common / new Set([...wordsA, ...wordsB]).size, 1 - row[b.length] / Math.max(a.length, b.length, 1));
}

const seriesHref = (anime, work) => `${anime.href}?series=1&title=${encodeURIComponent(anime.title)}` +
    (work ? `&part=${encodeURIComponent(work.part)}` : "") + (work && work.film ? `&film=${encodeURIComponent(work.film)}` : "");

async function searchResults(keyword) {
    try {
        const { title: wanted, season } = splitSeason(keyword);
        if (!wanted) return JSON.stringify([]);
        // « One Piece — RED » : titre donné par ce module à un film ou à un Kai. On cherche l'œuvre.
        const parent = String(keyword).split(" — ");
        let works = await searchAnyDomain(parent[0]);
        // Rien : on retente sans la saison ni la ponctuation, puis sans le sous-titre.
        const main = normalizeStr(String(keyword).split(/:\s+|\s+[-–—~]/)[0]);
        for (const retry of new Set([wanted, main])) {
            if (!works.length && retry.length > 2 && retry !== keyword) works = await searchAnyDomain(retry);
        }

        // L'œuvre demandée d'abord : titre exact, puis autre nom exact, puis début de titre.
        const rank = w => w.names[0] === wanted ? 0 : w.names.includes(wanted) ? 1 : w.names.some(n => (wanted.length > 3 && n.startsWith(wanted)) || (n.length > 3 && wanted.startsWith(n + " "))) ? 2 : 3;
        // Le site renvoie toujours quelque chose : « All'arrembaggio! » (One Piece en italien) donne
        // « All Out ». Mieux vaut ne rien renvoyer : MiruShin essaie alors un autre titre.
        works = works.filter(w => rank(w) < 3 || w.names.some(n => similarity(n, wanted) >= 0.55));
        works.sort((a, b) => rank(a) - rank(b));

        const expanded = (await Promise.all(works.slice(0, 3).map(async (anime) => {
            const query = (num) => `?title=${encodeURIComponent(anime.title)}&season=${num}`;
            const html = await withTimeout(() => cached(anime.href, () => getPage(anime.href)), SOURCE_TIMEOUT, "");
            if (!html) {
                const series = { title: anime.title, href: seriesHref(anime), image: anime.image, aliases: anime.aliases.slice(0, 5) };
                return [{ series, title: anime.title, image: anime.image, href: `${anime.href}saison1/vostfr/${query(1)}` }];
            }
            const parts = worksOf(html, anime.href);
            // Les noms des films demandent une page de plus : seulement pour l'œuvre demandée.
            const all = rank(anime) < 3 || works.length === 1 ? await splitFilms(parts) : parts;
            return all.flatMap(work => {
                const alone = all.length === 1;
                const workTitle = work.kind === "main" || alone ? anime.title
                    : normalizeStr(work.name).startsWith(normalizeStr(anime.title)) ? work.name : `${anime.title} — ${work.name}`;
                // L'œuvre, pour les lecteurs qui savent regrouper les saisons. Ignoré par les autres.
                const series = {
                    title: workTitle, kind: work.kind, name: work.name, parent: anime.title, href: seriesHref(anime, work), image: anime.image,
                    aliases: work.kind === "main" || alone ? anime.aliases.slice(0, 5) : []
                };
                return work.panels.map(({ name, url, num, season: position }) => ({
                    title: work.kind === "main" ? `${anime.title} — ${name}` : work.panels.length > 1 ? `${workTitle} — ${name}` : workTitle,
                    image: anime.image,
                    href: url + query(num) + (work.film ? `&film=${encodeURIComponent(work.film)}` : ""),
                    aliases: work.kind === "main" && /^saison\s*\d+$/i.test(name.replace(/\s*\(.*$/, "").trim()) ? seasonAliases(anime, works, num) : [],
                    series,
                    season: position,
                    seasonName: work.film ? work.name : name,
                    asked: season > 0 && work.kind === "main" && num === season && rank(anime) < 3
                }));
            });
        }))).flat();

        // « Saison 2 » demandée : elle passe en tête.
        if (season) expanded.sort((a, b) => !!b.asked - !!a.asked);
        return JSON.stringify(expanded.map(({ title, image, href, aliases = [], series, season: position, seasonName }) => ({ title, image, href, aliases, series, season: position, seasonName })));
    } catch (e) {
        return JSON.stringify([]);
    }
}

// ==========================================
// 4. DÉTAILS
// ==========================================

async function extractDetails(url) {
    try {
        const cleanUrl = currentUrl(url).split('?')[0];
        const parentMatch = cleanUrl.match(/^(https?:\/\/[^\/]+\/catalogue\/[^\/]+\/)/i);
        const detailsUrl = parentMatch ? parentMatch[1] : cleanUrl;

        const html = await withTimeout(() => cached(detailsUrl, () => getPage(detailsUrl)), SOURCE_TIMEOUT, "");
        let description = "Pas de description disponible.";
        const descMatch = html.match(/<meta[^>]+name="description"[^>]+content="([^"]*)"/i) ||
                          html.match(/<meta[^>]+property="og:description"[^>]+content="([^"]*)"/i);

        if (descMatch && descMatch[1]) {
            description = cleanText(descMatch[1]);
        }
        const title = cleanText((html.match(/<h[1-4][^>]*id=["']titreOeuvre["'][^>]*>([\s\S]*?)<\/h[1-4]>/i) || [])[1]) || parseQueryParam(url, "title");
        const image = cleanText((html.match(/id=["']coverOeuvre["'][^>]*\bsrc=["']([^"']+)["']/i) ||
                                 html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) || [])[1]);
        const seasons = seriesPanels(url, html, detailsUrl).map(({ season, name }) => ({ number: season, name }));
        return JSON.stringify([{ title, image, description, aliases: "VF-AllInOne v7", seasons }]);
    } catch (e) {
        return JSON.stringify([{ description: "Erreur de chargement", aliases: "VF-AllInOne v7" }]);
    }
}

// ==========================================
// 5. ÉPISODES (VOSTFR + VF EN PARALLÈLE)
// ==========================================

// Adresses VOSTFR / VF / VF2 d'une même saison.
function languageUrls(seasonUrl) {
    const current = seasonUrl.match(/\/(vostfr2?|vf\d?|va)\//i);
    if (!current) return [{ lang: "VOSTFR", url: seasonUrl }];
    return ["vostfr", "vf", "vf2"].map(l => ({ lang: l.toUpperCase(), url: seasonUrl.replace(current[0], `/${l}/`) }));
}

// Sections de l'œuvre désignée par une adresse « ?series=1&part=... ». Sans part : l'œuvre principale.
function seriesPanels(url, html, base) {
    const works = worksOf(html, base), part = parseQueryParam(url, "part");
    const work = part ? works.find(w => w.part === part) : works[0];
    return work ? work.panels : [];
}

// Tous les épisodes de toutes les saisons, chacun avec sa saison.
async function extractSeriesEpisodes(url) {
    const base = currentUrl(url).split('?')[0].replace(/\/?$/, '/');
    const title = encodeURIComponent(parseQueryParam(url, "title"));
    const html = await withTimeout(() => cached(base, () => getPage(base)), SOURCE_TIMEOUT, "");
    const film = parseQueryParam(url, "film");
    const panels = seriesPanels(url, html, base);
    const lists = await Promise.all(panels.map(async ({ url, name, num, season }) =>
        JSON.parse(await seasonEpisodes(`${url}?title=${title}&season=${num}${film ? `&film=${encodeURIComponent(film)}` : ""}`, panels.length > 2 ? 1 : 2))
            .map(episode => ({ ...episode, season, seasonName: name }))));
    return JSON.stringify(lists.flat());
}

async function extractEpisodes(url) {
    try {
        return /[?&]series=1\b/.test(url) ? await extractSeriesEpisodes(url) : await seasonEpisodes(url, 2);
    } catch (e) {
        return JSON.stringify([]);
    }
}

// languages : 2 compare VOSTFR et VF, 1 lit seulement la langue de l'adresse (œuvre entière).
async function seasonEpisodes(url, languages) {
    try {
        const baseSeasonUrl = currentUrl(url).split('?')[0].replace(/\/?$/, '/');
        const seasonParam = parseInt(parseQueryParam(url, "season") || "0", 10);
        const slugMatch = baseSeasonUrl.match(/\/catalogue\/([^\/]+)/i);
        const searchTitle = parseQueryParam(url, "title") || (slugMatch ? slugMatch[1].replace(/-/g, ' ') : "");

        const pages = await Promise.all((languages === 1 ? [{ url: baseSeasonUrl }] : languageUrls(baseSeasonUrl).slice(0, 2)).map(l =>
            withTimeout(() => fetchAsSeasonData(l.url), SOURCE_TIMEOUT, null)));

        // Réunit les épisodes des deux langues par nom : l'une peut être en avance sur l'autre.
        const numbers = new Set(), specials = [];
        const ordered = pages.filter(Boolean).sort((a, b) => b.labels.length - a.labels.length);
        ordered.forEach((page, p) => page.labels.forEach((label, i) => {
            if (!page.arrays.some(a => a[i])) return; // Annoncé, mais aucun lien.
            if (isNumber(label)) numbers.add(Number(label));
            else if (!specials.some(s => s.label === label)) {
                const before = page.labels.slice(0, i).filter(isNumber).map(Number).pop() || 0;
                specials.push({ label, before, index: i });
            }
        }));
        const sorted = [...numbers].sort((a, b) => a - b);
        // Sagas numérotées dans la suite de la série (One Piece) : numéro absolu, sans saison.
        const season = sorted.length && sorted[0] > 1 && seasonParam > 1 ? 1 : seasonParam;
        const link = (label) => `${baseSeasonUrl}?ep=${encodeURIComponent(label)}&title=${encodeURIComponent(searchTitle)}&season=${season}`;

        const results = sorted.map(n => ({ title: `Épisode ${n}`, name: `Épisode ${n}`, href: link(String(n)), number: n }));
        // Un hors-série se place juste après l'épisode qui le précède (1092.01, 1092.02...).
        const onlySpecials = !sorted.length;
        specials.forEach((s, k) => results.push({
            title: s.label, name: s.label, href: link(s.label),
            number: onlySpecials ? k + 1 : Math.round((s.before + 0.01 * (1 + specials.slice(0, k).filter(x => x.before === s.before).length)) * 100) / 100
        }));
        const film = parseQueryParam(url, "film");
        if (film) return JSON.stringify(results.filter(e => e.title === film || e.title === `Épisode ${film}`).slice(0, 1).map(e => ({ ...e, number: 1 })));
        return JSON.stringify(results.sort((a, b) => a.number - b.number));
    } catch (e) {
        return JSON.stringify([]);
    }
}

// ==========================================
// 6. LECTEURS VIDÉO
// Pour en ajouter un : son nom, comment le reconnaître, et comment obtenir son flux.
// L'ordre de la liste est l'ordre d'affichage : la meilleure image d'abord. Mesures de janvier 2027 :
// Ansembed 1080p (4 à 5 Mb/s), Uqload 1080p (3 à 4 Mb/s), VOE 720p (1 Mb/s, débit bridé).
// ==========================================

const PLAYERS = [
    {
        name: "Ansembed",
        test: url => /\/\/(?:www\.)?ansembed\./i.test(url),
        stream: async (url, referer) => ({ streamUrl: vidhideExtractor(await getPage(url, referer)), referer: url.split("/").slice(0, 3).join("/") + "/" })
    },
    {
        name: "Uqload",
        test: url => /\/\/(?:www\.)?uqload\./i.test(url),
        // N'accepte que les sites autorisés : il faut le Referer de la page d'origine.
        stream: async (url, referer) => ({
            streamUrl: vidhideExtractor(await getPage(url.replace(/uqload\.\w+/i, "uqload.vc"), referer)),
            referer: "https://uqload.vc/"
        })
    },
    {
        name: "VOE",
        test: url => /^https?:\/\/[^\/]+\/e\/\w+\/?$/i.test(url),
        // VOE change sans cesse de nom (caseyseemavoid.com...) et cette porte d'entrée prend 3 à 4 s.
        // Toutes mènent au même serveur : on l'interroge directement, et on le suit s'il déménage.
        async stream(url, referer) {
            let page = url.replace(/^https?:\/\/[^\/]+/i, `https://${voeHost}`);
            for (let hop = 0; hop < 3; hop++) {
                const html = await getPage(page, referer);
                const target = (html.match(/window\.location\.href\s*=\s*["'](https?:\/\/[^"']+)["']/i) || [])[1];
                if (!target || target === page) return { streamUrl: voeExtractor(html), referer: page };
                voeHost = target.split("/")[2];
                page = target;
            }
        }
    },
    {
        name: "Sendvid",
        test: url => /\/\/(?:www\.)?sendvid\./i.test(url),
        async stream(url, referer) {
            const html = await getPage(url, referer);
            const match = html.match(/video_source\s*=\s*["'](https?:\/\/[^"']+)["']/i) ||
                          html.match(/<source[^>]+src=["'](https?:\/\/[^"']+)["']/i);
            return { streamUrl: match && match[1], referer: url };
        }
    },
    {
        name: "Sibnet",
        backup: true, // Souvent lent ou injoignable : seulement si aucun autre lecteur ne répond.
        test: url => /sibnet\.ru/i.test(url),
        async stream(url, referer) {
            const match = (await getPage(url, referer)).match(/["']((?:https?:\/\/video\.sibnet\.ru)?\/v\/[^"']+\.(?:mp4|m3u8)[^"']*)["']/i);
            return { streamUrl: match && (match[1].startsWith("/") ? "https://video.sibnet.ru" + match[1] : match[1]), referer: url };
        }
    }
];

const playerOf = url => PLAYERS.findIndex(p => p.test(url));

// Flux prêt à lire, ou null si le lecteur est en panne, trop lent ou mort.
async function openEmbed(embed) {
    const rank = playerOf(embed.url);
    const player = PLAYERS[rank];
    // Deux délais dépassés de suite : le lecteur est mis en pause, pour ne pas ralentir chaque épisode.
    if (Date.now() < (player.retryAt || 0)) return null;
    let late = false;
    const found = await withTimeout(() => player.stream(embed.url, embed.referer || asBase + "/"), PLAYER_TIMEOUT, null,
        error => { late = !/^HTTP [^0]/.test(error.message); });
    player.fails = late ? (player.fails || 0) + 1 : 0;
    if (player.fails >= 2) { player.retryAt = Date.now() + PAUSE; player.fails = 0; }
    if (!found || !/^https?:/i.test(found.streamUrl || "")) return null;
    const stream = {
        title: `[${embed.lang} • ${embed.src}] ${player.name}`,
        streamUrl: found.streamUrl,
        headers: { "Referer": found.referer, "User-Agent": UA },
        order: (embed.lang.startsWith("VF") ? 0 : 100) + rank
    };
    return await withTimeout(() => isAlive(stream), CHECK_TIMEOUT, true) ? stream : null;
}

// ==========================================
// 7. LECTURE MULTISTREAM
// ==========================================

// Écarte un flux seulement s'il est mort de façon certaine (404, 403, 410).
async function isAlive(stream) {
    const dead = res => [403, 404, 410].includes(res.status);
    const get = (url, method) => fetchv2(url, stream.headers, method, null);
    const resolve = (path, base) => /^https?:/i.test(path) ? path
        : path.startsWith("//") ? "https:" + path
        : path.startsWith("/") ? base.match(/^https?:\/\/[^\/]+/i)[0] + path
        : base.split("?")[0].replace(/[^\/]*$/, "") + path;
    if (!stream.streamUrl.includes(".m3u8")) return true; // MP4 : pas de test sans risque de tout télécharger.
    let url = stream.streamUrl;
    for (let depth = 0; depth < 2; depth++) {
        const res = await get(url, "GET");
        if (dead(res)) return false;
        const next = (await res.text()).split("\n").map(x => x.trim()).find(x => x && !x.startsWith("#"));
        if (!next) return true;
        url = resolve(next, url);
        if (!/\.m3u8/i.test(url)) break;
    }
    const segment = await get(url, "HEAD");
    return ![404, 410].includes(segment.status); // Certains serveurs refusent HEAD (403, 405) sans être morts.
}

let vostfreeRetryAt = 0;

async function extractStreamUrl(url) {
    try {
        const pageUrl = currentUrl(url).split('?')[0];
        const label = parseQueryParam(url, "ep");
        const oldIndex = parseQueryParam(url, "episode_index"); // Liens enregistrés avant la v6.
        const season = parseInt(parseQueryParam(url, "season") || "0", 10);
        const title = parseQueryParam(url, "title");

        const fromAnimeSama = async ({ lang, url }) => {
            const data = await fetchAsSeasonData(url);
            // Les langues n'ont pas toujours la même liste : on cherche l'épisode par son nom.
            const index = label ? data.labels.indexOf(label) : parseInt(oldIndex || "0", 10);
            if (index < 0) return [];
            const entries = [...new Set(data.arrays.map(a => a[index]).filter(Boolean))];
            const links = await Promise.all(entries.map(async entry => {
                try {
                    if (!entry.startsWith("lien:")) return entry;
                    const api = `${asBase}/api/lien.php?j=${encodeURIComponent(data.jeton)}&l=${encodeURIComponent(entry.slice(5))}`;
                    return JSON.parse(await getPage(api, url)).u;
                } catch (e) { return ""; }
            }));
            if (entries.length && !links.some(Boolean)) cache.delete(url.replace(/\/?$/, '/')); // Jeton périmé.
            return links.filter(u => /^https?:/i.test(u)).map(u => ({ url: u, lang, src: "AS" }));
        };

        // Un film ou un hors-série n'a pas d'équivalent sûr sur Vostfree : on ne devine pas.
        const canUseVostfree = title && season > 0 && isNumber(label);
        const fromVostfree = () => {
            if (!canUseVostfree || Date.now() < vostfreeRetryAt) return [];
            return withTimeout(() => fetchVostfreeEmbeds(title, season, Number(label)), SOURCE_TIMEOUT, [],
                () => { vostfreeRetryAt = Date.now() + PAUSE; });
        };

        const streams = [], backups = [], seen = new Set();
        const openAll = embeds => Promise.all(embeds.map(async embed => {
            const rank = playerOf(embed.url);
            if (rank < 0 || seen.has(embed.url)) return;
            seen.add(embed.url);
            if (PLAYERS[rank].backup) { backups.push(embed); return; }
            const stream = await openEmbed(embed);
            if (stream) streams.push(stream);
        }));

        // Source principale : chaque langue avance seule, de la page jusqu'aux flux.
        let known = 0;
        const lists = languageUrls(pageUrl).map(l => withTimeout(() => fromAnimeSama(l), SOURCE_TIMEOUT, [])
            .then(embeds => { known += embeds.filter(e => playerOf(e.url) >= 0).length; return embeds; }));
        const main = Promise.all(lists.map(list => list.then(openAll)));

        // Vostfree part dès qu'on sait qu'Anime-Sama est lent ou pauvre, sinon il n'est pas sollicité.
        const listed = Promise.all(lists);
        const early = Promise.race([listed, sleep(HEDGE)]).then(async () => {
            if (known < ENOUGH) { await openAll(await fromVostfree()); return true; }
            return false;
        });
        await main;
        const asked = await early;

        // Trop peu de flux : Vostfree. Aucun flux : les lecteurs de secours (Sibnet).
        if (streams.length < ENOUGH && !asked) await openAll(await fromVostfree());
        if (!streams.length) {
            streams.push(...(await Promise.all(backups.map(openEmbed))).filter(Boolean));
        }

        const seenStreams = new Set(), names = {};
        const finalStreams = streams
            .filter(s => !seenStreams.has(s.streamUrl) && seenStreams.add(s.streamUrl))
            .sort((a, b) => a.order - b.order)
            .map(({ title, streamUrl, headers }) => {
                // Deux serveurs de même nom seraient regroupés par MiruShin : on les numérote.
                names[title] = (names[title] || 0) + 1;
                return { title: names[title] > 1 ? `${title} #${names[title]}` : title, streamUrl, headers };
            });
        return JSON.stringify(finalStreams.length ? { type: "servers", streams: finalStreams } : { type: "none" });
    } catch (e) {
        return JSON.stringify({ type: "none" });
    } finally {
        deadlines.clear(); // Ne laisse aucune minuterie derrière soi.
    }
}

// ==========================================
// DÉCODEURS (VOE ; VIDHIDE : ANSEMBED ET UQLOAD)
// ==========================================
function voeExtractor(html) {
    try {
        const jsonScriptMatch = html.match(/<script[^>]+type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/i);
        if (!jsonScriptMatch) return null;
        let data = JSON.parse(jsonScriptMatch[1].trim());
        let step1 = data[0].replace(/[a-zA-Z]/g, c => String.fromCharCode((c <= "Z" ? 90 : 122) >= (c = c.charCodeAt(0) + 13) ? c : c - 26));
        let step2 = step1;
        ["@$", "^^", "~@", "%?", "*~", "!!", "#&"].forEach(pat => step2 = step2.split(pat).join(""));
        const safeAtob = (b64) => {
            const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';
            let str = String(b64).replace(/=+$/, '');
            let output = '';
            for (let bc = 0, bs, buffer, idx = 0; buffer = str.charAt(idx++); ~buffer && (bs = bc % 4 ? bs * 64 + buffer : buffer, bc++ % 4) ? output += String.fromCharCode(255 & bs >> (-2 * bc & 6)) : 0) {
                buffer = chars.indexOf(buffer);
            }
            return output;
        };
        let step3 = safeAtob(step2);
        let step4 = step3.split("").map((c) => String.fromCharCode(c.charCodeAt(0) - 3)).join("");
        let step5 = step4.split("").reverse().join("");
        let result = JSON.parse(safeAtob(step5));
        return result.direct_access_url || (result.source && result.source.find(s => s.direct_access_url)?.direct_access_url) || null;
    } catch (e) { return null; }
}

function vidhideExtractor(html) {
    try {
        let videoUrl = null;
        let directMatch = html.match(/(https?:\/\/[^"'\s]+\.(?:m3u8|mp4)[^"'\s]*)/i);
        if (directMatch) {
            videoUrl = directMatch[1];
        } else if (html.includes('eval(function(p,a,c,k,e,d)')) {
            let packMatches = html.match(/eval\(function\(p,a,c,k,e,d\).*?\.split\('\|'\)\)\)/g);
            if (packMatches) {
                for (let packed of packMatches) {
                    let argsMatch = packed.match(/}\s*\(\s*(['"])(.*?)\1\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(['"])(.*?)\5\.split\('\|'\)/);
                    if (argsMatch) {
                        let p = argsMatch[2].replace(/\\'/g, "'").replace(/\\"/g, '"');
                        let a = parseInt(argsMatch[3], 10);
                        let c = parseInt(argsMatch[4], 10);
                        let k = argsMatch[6].split('|');
                        let e = function(c) {
                            return (c < a ? '' : e(parseInt(c / a))) + ((c = c % a) > 35 ? String.fromCharCode(c + 29) : c.toString(36));
                        };
                        while (c--) { if (k[c]) p = p.replace(new RegExp('\\b' + e(c) + '\\b', 'g'), k[c]); }
                        let unpackedMatch = p.match(/(https?:\/\/[^"'\s]+\.(?:m3u8|mp4)[^"'\s]*)/i);
                        if (unpackedMatch) { videoUrl = unpackedMatch[1]; break; }
                    }
                }
            }
        }
        return videoUrl ? videoUrl.replace(/\\\//g, "/").trim() : null;
    } catch (e) { return null; }
}
