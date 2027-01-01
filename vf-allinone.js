// ==========================================
// MODULE SORA / MIRUSHIN — VF-AllInOne v6
// Sources : Anime-Sama (principale) + Vostfree (renfort), interrogées en parallèle.
// ==========================================

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const SOURCE_TIMEOUT = 3500;  // Maximum par source, toutes requêtes comprises.
const PLAYER_TIMEOUT = 3500;  // Maximum par lecteur vidéo.
const ENOUGH_TIMEOUT = 4000;  // Après ce délai, on n'attend plus les retardataires si des flux sont prêts.
const CHECK_TIMEOUT = 2000;   // Vérification d'un flux : au-delà, on le garde sans conclure.

let asBase = "https://anime-sama.tv";          // Mis à jour si le site change d'adresse.
let voeHost = "brittanytotalunder.com";        // Serveur VOE final, mis à jour à chaque redirection.

// Rend la valeur de repli en cas d'erreur ou de délai dépassé : ne lève jamais d'erreur.
function withTimeout(task, ms, fallback) {
    let timer;
    return Promise.race([
        Promise.resolve().then(task).catch(() => fallback),
        new Promise(resolve => { timer = setTimeout(() => resolve(fallback), ms); })
    ]).then(value => {
        if (typeof clearTimeout === "function") clearTimeout(timer);
        return value;
    });
}

// Premier résultat non vide parmi plusieurs tâches, sinon null.
function firstValid(tasks) {
    return new Promise(resolve => {
        let left = tasks.length;
        const done = value => {
            if (value) resolve(value);
            else if (--left === 0) resolve(null);
        };
        tasks.forEach(task => Promise.resolve().then(task).then(done, () => done(null)));
    });
}

function fetchTimeout(url, headers = { "User-Agent": UA }, method = "GET", body = null, ms = 3500, followRedirects = true, encoding = null) {
    let timer;
    return Promise.race([
        encoding
            ? fetchv2(url, headers, method, body, followRedirects, encoding)
            : fetchv2(url, headers, method, body),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); })
    ]).finally(() => { if (typeof clearTimeout === "function") clearTimeout(timer); });
}

// Texte d'une page, ou "" si elle répond en erreur (404, 403...).
async function getPage(url, referer) {
    const res = await fetchTimeout(url, { "User-Agent": UA, "Referer": referer || url }, "GET", null, SOURCE_TIMEOUT);
    return res.status && res.status !== 200 ? "" : await res.text();
}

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

// « Jujutsu Kaisen 2nd Season » -> { title: "jujutsu kaisen", season: 2 }
function splitSeason(text) {
    let season = 0;
    const title = normalizeStr(text)
        .replace(/\b(?:season|saison)\s*(\d+)\b|\b(\d+)(?:st|nd|rd|th)\s+season\b/g, (_, a, b) => { season = season || parseInt(a || b, 10); return " "; })
        .replace(/\s+/g, " ")
        .trim();
    return { title, season };
}

function normalizeStr(s) {
    return String(s || "")
        .toLowerCase()
        .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
}

function parseQueryParam(url, key) {
    const m = url.match(new RegExp(`[?&]${key}=([^&#]+)`));
    return m ? decodeURIComponent(m[1]) : "";
}

// ==========================================
// 1. SOURCE 1 : ANIME-SAMA (AVEC EPISODES.JS)
// ==========================================

// Les liens enregistrés avec une ancienne adresse du site restent utilisables.
function currentUrl(url) {
    return String(url).replace(/^https?:\/\/(?:www\.)?anime-sama\.\w+/i, asBase);
}

async function searchAS(base, keyword) {
    const res = await fetchTimeout(`${base}/template-php/defaut/fetch.php`, {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "X-Requested-With": "XMLHttpRequest",
        "Referer": `${base}/`,
        "User-Agent": UA
    }, "POST", `query=${encodeURIComponent(keyword)}`, SOURCE_TIMEOUT);
    if (res.status && res.status !== 200) throw new Error("HTTP " + res.status);
    const html = await res.text();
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
            names: [title, ...aliases.split(/,\s*/)].map(normalizeStr).filter(Boolean)
        });
    }
    return results;
}

// Si l'adresse connue ne répond plus, lit la liste officielle et essaie toutes les autres à la fois.
async function searchAnyDomain(keyword) {
    try {
        return await searchAS(asBase, keyword);
    } catch (e) {
        const html = await withTimeout(() => getPage("https://anime-sama.pw/"), 2500, "");
        const bases = [...html.matchAll(/name:\s*'(anime-sama\.\w+)'/g)].map(m => `https://${m[1]}`).filter(b => b !== asBase);
        const found = bases.length ? await withTimeout(() => firstValid(bases.map(base => async () => {
            const results = await searchAS(base, keyword);
            return results.length ? { base, results } : null;
        })), SOURCE_TIMEOUT, null) : null;
        if (!found) return [];
        asBase = found.base;
        return found.results;
    }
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

async function fetchAsSeasonData(seasonUrl) {
    const clean = seasonUrl.replace(/\/?$/, '/');
    let html = await getPage(clean);
    let data = parseAsArrays(html);
    // Ancien emplacement des liens, gardé au cas où le site y reviendrait.
    if (html && !data.arrays.length) data = parseAsArrays(await getPage(`${clean}episodes.js`, clean));
    data.labels = parseAsLabels(html, data.epCount);
    return data;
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
    const res = await fetchTimeout(`${VOSTFREE}/index.php?do=search`, {
        "Content-Type": "application/x-www-form-urlencoded", "User-Agent": UA, "Referer": `${VOSTFREE}/`
    }, "POST", `do=search&subaction=search&story=${encodeURIComponent(title)}`, SOURCE_TIMEOUT);
    const html = await res.text();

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
                if (/^https?:\/\//i.test(value)) url = value;
                else if (type === "sibnet" && /^\d+$/.test(value)) url = `https://video.sibnet.ru/shell.php?videoid=${value}`;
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

async function searchResults(keyword) {
    try {
        const { title: wanted, season } = splitSeason(keyword);
        if (!wanted) return JSON.stringify([]);
        let works = await searchAnyDomain(keyword);
        if (!works.length && season) works = await searchAnyDomain(wanted);

        // L'œuvre demandée d'abord : titre exact, puis autre nom exact, puis début de titre.
        const rank = w => w.names[0] === wanted ? 0 : w.names.includes(wanted) ? 1 : w.names.some(n => n.startsWith(wanted)) ? 2 : 3;
        works.sort((a, b) => rank(a) - rank(b));

        const expanded = (await Promise.all(works.slice(0, 3).map(async (anime) => {
            const query = (num) => `?title=${encodeURIComponent(anime.title)}&season=${num}`;
            const fallback = [{ title: anime.title, image: anime.image, href: `${anime.href}saison1/vostfr/${query(1)}` }];
            const html = await withTimeout(() => getPage(anime.href), SOURCE_TIMEOUT, "");
            if (!html) return fallback;

            const seasons = [], seenUrls = new Set();
            for (const [, rawName, path] of stripComments(html).matchAll(/panneauAnime\s*\(\s*["']([^"]*?)["']\s*,\s*["']([^"']+)["']\s*\)/gi)) {
                const name = cleanText(rawName);
                if (name.toLowerCase() === 'nom' || path.toLowerCase() === 'url' || /scan/i.test(path)) continue;
                const fullUrl = (path.startsWith('http') ? path : anime.href + path).replace(/\/?$/, '/');
                if (seenUrls.has(fullUrl)) continue;
                seenUrls.add(fullUrl);
                // 0 = film, OAV, hors-série ou version remontée : pas une vraie saison.
                const num = parseInt((fullUrl.match(/\/saison(\d+)(?:-\d+)?\//i) || [])[1] || "0", 10);
                seasons.push({
                    title: `${anime.title} — ${name.replace(/\(?\b(VOSTFR|VF)\b\)?/i, '').trim()}`,
                    image: anime.image,
                    href: fullUrl + query(num),
                    asked: season > 0 && num === season && rank(anime) < 3
                });
            }
            return seasons.length ? seasons : fallback;
        }))).flat();

        // « Saison 2 » demandée : elle passe en tête.
        if (season) expanded.sort((a, b) => !!b.asked - !!a.asked);
        return JSON.stringify(expanded.map(({ title, image, href }) => ({ title, image, href })));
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

        const response = await fetchTimeout(detailsUrl, { "User-Agent": UA }, "GET", null, 3000);
        const html = await response.text();
        let description = "Pas de description disponible.";
        let descMatch = html.match(/<meta[^>]+name=["']description["'][^>]+content=["'](.+?)["']\s*\/?>/i) ||
                        html.match(/<meta[^>]+content=["'](.+?)["'][^>]+name=["']description["']/i) ||
                        html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["'](.+?)["']\s*\/?>/i);

        if (descMatch && descMatch[1]) {
            description = cleanText(descMatch[1]);
        }
        return JSON.stringify([{ description, aliases: "VF-AllInOne v6" }]);
    } catch (e) {
        return JSON.stringify([{ description: "Erreur de chargement", aliases: "VF-AllInOne v6" }]);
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

async function extractEpisodes(url) {
    try {
        const baseSeasonUrl = currentUrl(url).split('?')[0].replace(/\/?$/, '/');
        const seasonParam = parseInt(parseQueryParam(url, "season") || "0", 10);
        const slugMatch = baseSeasonUrl.match(/\/catalogue\/([^\/]+)/i);
        const searchTitle = parseQueryParam(url, "title") || (slugMatch ? slugMatch[1].replace(/-/g, ' ') : "");

        const pages = await Promise.all(languageUrls(baseSeasonUrl).slice(0, 2).map(l =>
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
        return JSON.stringify(results.sort((a, b) => a.number - b.number));
    } catch (e) {
        return JSON.stringify([]);
    }
}

// ==========================================
// 6. EXTRACTEURS DE LECTEURS (VOE AUTO + UQLOAD + SENDVID FIXÉS)
// ==========================================

async function extractSingleEmbed(embed, origin) {
    let embedUrl = embed.url;
    let urlLower = embedUrl.toLowerCase();
    let prefix = `[${embed.lang} • ${embed.src}]`;
    let embedOriginMatch = embedUrl.match(/^(https?:\/\/[^\/]+)/i);
    let embedOrigin = embedOriginMatch ? embedOriginMatch[1] + "/" : origin + "/";
    const pageReferer = embed.referer || origin + "/"; // Page qui intègre le lecteur.

    try {
        if (urlLower.includes("sibnet.ru")) {
            const req = await fetchTimeout(embedUrl, { "Referer": pageReferer, "User-Agent": UA }, "GET", null, 3500, true, "windows-1251");
            const html = req ? await req.text() : "";
            const srcMatch = html.match(/player\.src\s*\(\s*\[\s*\{\s*src\s*:\s*["']([^"']+)["']/i) ||
                             html.match(/src:\s*["']((?:https?:\/\/video\.sibnet\.ru)?\/v\/[^"']+\.(?:mp4|m3u8)[^"']*)["']/i) ||
                             html.match(/["']((?:https?:\/\/video\.sibnet\.ru)?\/v\/[^"']+\.(?:mp4|m3u8)[^"']*)["']/i);
            if (srcMatch) {
                let streamUrl = srcMatch[1].startsWith("http") ? srcMatch[1] : "https://video.sibnet.ru" + srcMatch[1];
                try {
                    const redirectReq = await fetchTimeout(streamUrl, {
                        "Referer": embedUrl,
                        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1"
                    }, "HEAD", null, 2500);
                    if (redirectReq && redirectReq.url && redirectReq.url.startsWith("http")) {
                        streamUrl = redirectReq.url;
                    }
                } catch (redErr) {}
                return { title: `${prefix} Sibnet`, streamUrl, headers: { "Referer": embedUrl, "User-Agent": "Mozilla/5.0" }, isMp4: true };
            }
        } else if (urlLower.includes("uqload")) {
            // Uqload n'accepte que les sites autorisés : il faut le Referer de la page d'origine.
            embedUrl = embedUrl.replace(/\/\/(?:www\.)?uqload\.\w+/i, "//uqload.vc");
            const req = await fetchTimeout(embedUrl, { "Referer": pageReferer, "User-Agent": UA }, "GET", null, 3500);
            const html = await req.text();
            const mp4Match = html.match(/sources\s*:\s*\[\s*["'](https?:\/\/[^"']+)["']/i);
            const streamUrl = mp4Match ? mp4Match[1] : vidhideExtractor(html);
            if (streamUrl) {
                return { title: `${prefix} Uqload`, streamUrl, headers: { "Referer": "https://uqload.vc/", "User-Agent": UA }, isMp4: !streamUrl.includes(".m3u8") };
            }
        } else if (urlLower.includes("sendvid")) {
            const req = await fetchTimeout(embedUrl, { "Referer": pageReferer, "User-Agent": UA }, "GET", null, 3500);
            const sendHtml = await req.text();
            const mp4Match = sendHtml.match(/video_source\s*=\s*["'](https?:\/\/[^"']+)["']/i) ||
                             sendHtml.match(/<meta[^>]+property=["']og:video["'][^>]+content=["'](https?:\/\/[^"']+)["']/i) ||
                             sendHtml.match(/<source[^>]+src=["'](https?:\/\/[^"']+)["']/i);
            if (mp4Match) {
                return { title: `${prefix} Sendvid`, streamUrl: mp4Match[1], headers: { "Referer": embedUrl, "User-Agent": UA }, isMp4: !mp4Match[1].includes(".m3u8") };
            }
        } else if (urlLower.includes("streamtape")) {
            const stRes = await fetchTimeout(embedUrl, { "Referer": pageReferer, "User-Agent": UA }, "GET", null, 3500);
            const stHtml = await stRes.text();
            const robotMatch = stHtml.match(/document\.getElementById\(['"]robotlink['"]\)\.innerHTML\s*=\s*[^;]+\(['"]([^'"]+)['"]\)/i);
            if (robotMatch) {
                let tokenStr = robotMatch[1];
                let directUrl = "https://streamtape.com" + tokenStr.substring(tokenStr.indexOf('/get_video')) + "&dl=1";
                return { title: `${prefix} Streamtape`, streamUrl: directUrl, headers: { "Referer": "https://streamtape.com/" }, isMp4: true };
            }
        } else if (urlLower.includes("vidmoly")) {
            let fixedVidUrl = embedUrl.replace(/vidmoly\.(to|me|net|ru|is)/i, "vidmoly.biz");
            const vidRes = await fetchTimeout(fixedVidUrl, { "Referer": "https://vidmoly.biz/", "User-Agent": UA }, "GET", null, 3500);
            const vidHtml = await vidRes.text();
            const fileMatch = vidHtml.match(/file\s*:\s*["']([^"']+\.(?:m3u8|mp4)[^"']*)["']/i) || vidHtml.match(/["'](https?:\/\/[^"']+\.(?:m3u8|mp4)[^"']*)["']/i);
            if (fileMatch) {
                return { title: `${prefix} Vidmoly`, streamUrl: fileMatch[1], headers: { "Referer": "https://vidmoly.biz/" }, isMp4: fileMatch[1].includes(".mp4") };
            }
        } else if (urlLower.includes("lplayer") || urlLower.includes("embed4me") || urlLower.includes("embedseek") || urlLower.includes("neocine") || urlLower.includes("seekplayer") || urlLower.includes("flemmix") || urlLower.includes("p2pstream")) {
            const r = await embed4meExtractor(embedUrl);
            if (r && r.streamUrl) {
                return { title: `${prefix} Lplayer (HLS)`, streamUrl: r.streamUrl, headers: r.headers, isMp4: false };
            }
        } else {
            // VOE change sans cesse de nom (caseyseemavoid.com...) et ce premier saut prend 3 à 4 s.
            // Tous mènent au même serveur : on l'interroge directement, en parallèle.
            const voeId = (embedUrl.match(/^https?:\/\/[^\/]+\/e\/(\w+)\/?$/i) || [])[1];
            const asVoe = (pageHtml, pageUrl) => {
                const streamUrl = voeExtractor(pageHtml);
                if (!streamUrl) return null;
                const isMp4 = !streamUrl.includes(".m3u8");
                return { title: `${prefix} VOE (${isMp4 ? "MP4" : "HLS"})`, streamUrl, headers: { "Referer": pageUrl, "User-Agent": UA }, isMp4 };
            };
            let html = "";
            const direct = async () => {
                if (!voeId) return null;
                const pageUrl = `https://${voeHost}/e/${voeId}`;
                return asVoe(await getPage(pageUrl, pageReferer), pageUrl);
            };
            const viaMirror = async () => {
                html = await getPage(embedUrl, pageReferer);
                const target = (html.match(/window\.location\.href\s*=\s*["'](https?:\/\/[^"']+)["']/i) || [])[1];
                if (target) {
                    if (voeId) voeHost = target.split("/")[2];
                    embedUrl = target;
                    html = await getPage(target, pageReferer);
                }
                return asVoe(html, embedUrl);
            };
            const voe = await firstValid([direct, viaMirror]);
            if (voe) return voe;

            // 2) Sinon tente Vidhide / Ansembed / SmoothPre
            if (html.includes('/vidhide/') || html.includes('smoothpre') || html.includes('eval(function(p,a,c,k,e,d)') || html.includes('.m3u8')) {
                let streamUrl = vidhideExtractor(html);
                if (streamUrl) {
                    let label = urlLower.includes("ansembed") ? "Ansembed" : (urlLower.includes("smoothpre") ? "SmoothPre" : "Vidhide");
                    return { title: `${prefix} ${label}`, streamUrl, headers: { "Referer": embedOrigin, "User-Agent": UA }, isMp4: streamUrl.includes(".mp4") };
                }
            }
        }
    } catch (e) {}
    return null;
}

// ==========================================
// 7. LECTEUR MULTISTREAM PARALLÈLE
// ==========================================

// Écarte un flux seulement s'il est mort de façon certaine (404, 403, 410).
async function isAlive(stream) {
    const dead = res => [403, 404, 410].includes(res.status);
    const get = (url, method) => fetchTimeout(url, stream.headers || {}, method, null, CHECK_TIMEOUT);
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
            return (await Promise.all(entries.map(async entry => {
                try {
                    if (!entry.startsWith("lien:")) return entry;
                    const api = `${asBase}/api/lien.php?j=${encodeURIComponent(data.jeton)}&l=${encodeURIComponent(entry.slice(5))}`;
                    return JSON.parse(await getPage(api, url)).u;
                } catch (e) { return ""; }
            }))).filter(u => /^https?:/i.test(u)).map(u => ({ url: u, lang, src: "AS" }));
        };
        // Un film ou un hors-série n'a pas d'équivalent sûr sur Vostfree : on ne devine pas.
        const fromVostfree = () => title && season > 0 && isNumber(label) ? fetchVostfreeEmbeds(title, season, Number(label)) : [];

        // Chaque source avance seule, jusqu'aux flux : une source lente ne retient pas les autres.
        const seenEmbeds = new Set();
        const sources = [...languageUrls(pageUrl).map(l => () => fromAnimeSama(l)), fromVostfree];
        const streams = [];
        const all = Promise.all(sources.map(async source => {
            const embeds = (await withTimeout(source, SOURCE_TIMEOUT, [])).filter(e => !seenEmbeds.has(e.url) && seenEmbeds.add(e.url));
            await Promise.all(embeds.map(async embed => {
                const stream = await withTimeout(() => extractSingleEmbed(embed, asBase), PLAYER_TIMEOUT, null);
                if (!stream || !/^https?:/i.test(stream.streamUrl || "")) return;
                if (await withTimeout(() => isAlive(stream), CHECK_TIMEOUT, true)) streams.push(stream);
            }));
        }));
        await withTimeout(() => all, ENOUGH_TIMEOUT, null);
        if (!streams.length) await all; // Rien encore : on laisse à chaque source tout son temps.

        const seenStreams = new Set();
        const unique = [...streams].filter(s => !seenStreams.has(s.streamUrl) && seenStreams.add(s.streamUrl));
        // VF d'abord, puis MP4 avant HLS.
        const order = s => (s.title.includes("[VF") ? 0 : 2) + (s.isMp4 ? 0 : 1);
        unique.sort((a, b) => order(a) - order(b));
        // Deux serveurs de même nom seraient regroupés par MiruShin : on les numérote.
        const names = {};
        const finalStreams = unique.map(({ title, streamUrl, headers }) => {
            names[title] = (names[title] || 0) + 1;
            return { title: names[title] > 1 ? `${title} #${names[title]}` : title, streamUrl, headers };
        });
        return JSON.stringify(finalStreams.length > 0 ? { type: "servers", streams: finalStreams } : { type: "none" });
    } catch (e) {
        return JSON.stringify({ type: "none" });
    }
}

// ==========================================
// DÉCRYPTEURS (EMBED4ME, VOE, VIDHIDE)
// ==========================================
const _EMBED4ME_KEY = "kiemtienmua911ca";
const _EMBED4ME_IV  = "1234567890oiuytr";

const _AES = (function () {
    const sbox = [], invSbox = [], rcon = [0x01];
    (function init() {
        const log = new Uint8Array(256), alog = new Uint8Array(256);
        let a = 1;
        for (let i = 0; i < 255; i++) {
            alog[i] = a; log[a] = i;
            a ^= (a << 1) ^ ((a & 0x80) ? 0x11b : 0); a &= 0xff;
        }
        const inv = (g) => g === 0 ? 0 : alog[(255 - log[g]) % 255];
        for (let i = 0; i < 256; i++) {
            let s = inv(i), xf = s;
            for (let k = 0; k < 4; k++) { xf = ((xf << 1) | (xf >> 7)) & 0xff; s ^= xf; }
            s ^= 0x63;
            sbox[i] = s; invSbox[s] = i;
        }
        for (let i = 1; i < 10; i++) {
            rcon[i] = (rcon[i - 1] << 1) ^ ((rcon[i - 1] & 0x80) ? 0x11b : 0);
            rcon[i] &= 0xff;
        }
    })();

    function expandKey(key) {
        const w = new Array(44);
        for (let i = 0; i < 4; i++) w[i] = [key[4*i], key[4*i+1], key[4*i+2], key[4*i+3]];
        for (let i = 4; i < 44; i++) {
            let t = w[i - 1].slice();
            if (i % 4 === 0) {
                t = [t[1], t[2], t[3], t[0]].map(b => sbox[b]);
                t[0] ^= rcon[i / 4 - 1];
            }
            w[i] = w[i - 4].map((b, j) => b ^ t[j]);
        }
        return w;
    }

    function mul(a, b) {
        let r = 0;
        for (let i = 0; i < 8; i++) {
            if (b & 1) r ^= a;
            const hi = a & 0x80; a = (a << 1) & 0xff; if (hi) a ^= 0x1b;
            b >>= 1;
        }
        return r & 0xff;
    }

    function decryptBlock(inp, w) {
        let s = [[], [], [], []];
        for (let i = 0; i < 16; i++) s[i % 4][(i / 4) | 0] = inp[i];
        const addRound = (rnd) => {
            for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) s[r][c] ^= w[rnd * 4 + c][r];
        };
        const invSub = () => {
            for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) s[r][c] = invSbox[s[r][c]];
        };
        const invShift = () => {
            for (let r = 1; r < 4; r++) {
                const row = s[r].slice();
                for (let c = 0; c < 4; c++) s[r][c] = row[(c - r + 4) % 4];
            }
        };
        const invMix = () => {
            for (let c = 0; c < 4; c++) {
                const a0 = s[0][c], a1 = s[1][c], a2 = s[2][c], a3 = s[3][c];
                s[0][c] = mul(a0,14)^mul(a1,11)^mul(a2,13)^mul(a3,9);
                s[1][c] = mul(a0,9)^mul(a1,14)^mul(a2,11)^mul(a3,13);
                s[2][c] = mul(a0,13)^mul(a1,9)^mul(a2,14)^mul(a3,11);
                s[3][c] = mul(a0,11)^mul(a1,13)^mul(a2,9)^mul(a3,14);
            }
        };
        addRound(10);
        for (let rnd = 9; rnd >= 1; rnd--) { invShift(); invSub(); addRound(rnd); invMix(); }
        invShift(); invSub(); addRound(0);
        const out = new Uint8Array(16);
        for (let i = 0; i < 16; i++) out[i] = s[i % 4][(i / 4) | 0];
        return out;
    }

    function cbcDecrypt(cipher, key, iv) {
        const w = expandKey(key);
        const out = new Uint8Array(cipher.length);
        let prev = iv;
        for (let off = 0; off < cipher.length; off += 16) {
            const block = cipher.subarray(off, off + 16);
            const dec = decryptBlock(block, w);
            for (let i = 0; i < 16; i++) out[off + i] = dec[i] ^ prev[i];
            prev = block;
        }
        const pad = out[out.length - 1];
        return (pad > 0 && pad <= 16) ? out.subarray(0, out.length - pad) : out;
    }

    return { cbcDecrypt };
})();

function _hexToBytes(hex) {
    hex = hex.trim();
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
    return out;
}
function _strToBytes(s) {
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
    return out;
}

async function embed4meExtractor(embedUrl) {
    try {
        const host = (embedUrl.match(/https?:\/\/([^/]+)/i) || [])[1];
        const id = (embedUrl.match(/#([a-zA-Z0-9]+)/) || [])[1] || (embedUrl.match(/[?&]id=([a-zA-Z0-9]+)/) || [])[1];
        if (!host || !id) return null;
        const apiUrl = `https://${host}/api/v1/video?id=${id}&w=1680&h=1050&r=`;
        const res = await fetchTimeout(apiUrl, { "User-Agent": UA, "Accept": "*/*" }, "GET", null, 3000);
        if (!res || typeof res.text !== "function") return null;
        const hex = (await res.text()).trim();
        if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
        const plain = _AES.cbcDecrypt(_hexToBytes(hex), _strToBytes(_EMBED4ME_KEY), _strToBytes(_EMBED4ME_IV));
        let txt = ""; for (let i = 0; i < plain.length; i++) txt += String.fromCharCode(plain[i]);
        try { txt = decodeURIComponent(escape(txt)); } catch (e) {}
        const data = JSON.parse(txt);
        let streamUrl = data.source || (data.hlsVideoTiktok ? `https://${host}${data.hlsVideoTiktok}` : null);
        if (!streamUrl) return null;
        return { streamUrl, headers: { "Referer": `https://${host}/`, "Origin": `https://${host}` } };
    } catch (e) { return null; }
}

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
