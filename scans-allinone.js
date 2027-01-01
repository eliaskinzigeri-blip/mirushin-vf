// ==========================================
// MODULE MIRUSHIN — Scans-AllInOne (multistream scans VF)
// Interroge plusieurs sources en parallèle et fusionne leurs chapitres.
//
// Ajouter une source :
//   1. écrire un objet { id, name, search, getChapters, getPages } (voir ci-dessous) ;
//   2. l'ajouter au tableau PROVIDERS, par ordre de priorité ;
//   3. ajouter le domaine de ses images à IMG_HOSTS dans mirushin-connector/worker.js
//      (ou à la variable IMG_ALLOWED_HOSTS du Worker).
//
// Interface d'un provider (ref = identifiant libre, propre à la source) :
//   search(query)      -> [{ ref, title, altTitles?, image?, readingDirection? }]
//   getChapters(ref)   -> [{ ref, title, number?, volume? }]   (nombres sous forme de texte)
//   getPages(ref)      -> [url d'image]
//   getDetails(ref)    -> texte du résumé (facultatif)
// ==========================================

const IMAGE_PROXY = "https://mirushin-connector.naelkinziger.workers.dev/img";
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const SOURCE_TIMEOUT = 3500;  // Recherche et chapitres : maximum par source.
const PAGES_TIMEOUT = 12000;  // Lecture : une seule source possible, on lui laisse le temps.
const MAX_PAGES = 500;        // Limites de MiruShin.
const MAX_CHAPTERS = 5000;

// ---------------------------------------------------------------- Outils

async function getText(url, headers, method = "GET", body = null) {
    const response = await fetchv2(url, headers, method, body);
    if (response.status && response.status !== 200) throw new Error("HTTP " + response.status);
    return await response.text();
}

// MiruShin n'accepte que des hôtes d'images fixes et envoie son propre Referer :
// le Worker relaie l'image avec le Referer voulu, ou sans Referer si ref est vide.
function proxied(image, ref = "") {
    if (!image) return "";
    return `${IMAGE_PROXY}?url=${encodeURIComponent(image)}` + (ref ? `&ref=${encodeURIComponent(ref)}` : "");
}

function cleanText(raw) {
    const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘", hellip: "…", ndash: "–", mdash: "—", laquo: "«", raquo: "»" };
    return String(raw || "")
        .replace(/<[^>]*>/g, " ")
        .replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (whole, hex, dec, name) => {
            if (name) return named[name.toLowerCase()] || whole;
            const code = hex ? parseInt(hex, 16) : Number(dec);
            return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
        })
        .replace(/\s+/g, " ")
        .trim();
}

// Garde les lettres de tous les alphabets : sinon « NARUTO サスケ烈伝 » deviendrait « naruto ».
function fold(text) {
    return String(text || "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

// ---------------------------------------------------------------- Provider 1 : SushiScan

const SushiScan = {
    id: "sushiscan",
    name: "SushiScan",
    base: "https://sushiscan.net",

    html(url) {
        return getText(url, { "User-Agent": BROWSER_UA, "Referer": this.base + "/" });
    },

    // Ramène un lien à une adresse HTTPS du site, sinon renvoie "".
    siteUrl(raw) {
        const url = cleanText(raw).replace(/^http:/i, "https:");
        if (url.startsWith("/") && !url.startsWith("//")) return this.base + url;
        return url.startsWith(this.base + "/") ? url : "";
    },

    // La page « ?s= » dépasse la limite de 96 Ko des recherches : on utilise la recherche instantanée.
    async search(query) {
        const data = JSON.parse(await getText(this.base + "/wp-admin/admin-ajax.php", {
            "User-Agent": BROWSER_UA,
            "Referer": this.base + "/",
            "X-Requested-With": "XMLHttpRequest",
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"
        }, "POST", "action=ts_ac_do_search&ts_ac_query=" + encodeURIComponent(query)));
        return (data.series || []).flatMap(group => group.all || []).map(item => ({
            ref: this.siteUrl(item.post_link),
            title: cleanText(item.post_title),
            image: proxied(cleanText(item.post_image), this.base + "/"),
            readingDirection: /manhwa|manhua|comic|bande/i.test(item.post_type || "") ? "ltr" : "rtl"
        }));
    },

    async getDetails(ref) {
        const html = await this.html(ref);
        const block = html.match(/itemprop="description"[^>]*>([\s\S]*?)<\/div>/i)?.[1];
        return cleanText(block || html.match(/<meta property="og:description" content="([^"]*)"/i)?.[1]);
    },

    async getChapters(ref) {
        const html = await this.html(ref);
        const start = html.indexOf('id="chapterlist"');
        if (start < 0) return [];
        return html.slice(start).split(/<li\b/i).slice(1).map(item => {
            const title = cleanText(item.match(/class="chapternum"[^>]*>([\s\S]*?)<\/span>/i)?.[1]);
            return {
                ref: this.siteUrl(item.match(/<a\b[^>]*\bhref="([^"]+)"/i)?.[1]),
                title,
                volume: title.match(/(?:volume|tome|vol\.?)\s*(\d+(?:[.,]\d+)?)/i)?.[1],
                number: title.match(/(?:chapitre|chapter|chap\.?|ch\.)\s*(\d+(?:[.,]\d+)?)/i)?.[1]
            };
        }).reverse(); // Le site liste du plus récent au plus ancien.
    },

    async getPages(ref) {
        const html = await this.html(ref);
        const sources = html.match(/ts_reader\.run\(\{[\s\S]*?"sources":(\[[\s\S]*?\]\s*\}\s*\])/)?.[1];
        const source = sources && JSON.parse(sources).find(s => s.images && s.images.length);
        return source ? source.images.map(u => proxied(String(u).trim().replace(/^http:/i, "https:"), ref)) : [];
    }
};

// ---------------------------------------------------------------- Provider 2 : MangaDex

const MangaDex = {
    id: "mangadex",
    name: "MangaDex",
    api: "https://api.mangadex.org",

    text(path) {
        return getText(this.api + path, { "User-Agent": "MiruShin-ScansAllInOne/1.0" });
    },

    // MiruShin coupe les recherches à 96 Ko : on lit les fiches une à une pour garder les complètes.
    parseMangas(text) {
        try {
            return JSON.parse(text).data || [];
        } catch (e) {
            return text.split(/,?(?=\{"id":"[0-9a-f-]{36}","type":"manga","attributes")/).slice(1).flatMap(part => {
                try { return [JSON.parse(part)]; } catch (e) { return []; }
            });
        }
    },

    async search(query) {
        const mangas = this.parseMangas(await this.text(`/manga?title=${encodeURIComponent(query)}&limit=10`
            + "&availableTranslatedLanguage[]=fr&hasAvailableChapters=true&includes[]=cover_art"
            + "&contentRating[]=safe&contentRating[]=suggestive&order[relevance]=desc"));
        return mangas.map(manga => {
            const a = manga.attributes;
            const main = Object.values(a.title || {})[0] || "";
            const alts = (a.altTitles || []).flatMap(t => Object.entries(t));
            const french = alts.find(([lang]) => lang === "fr")?.[1];
            const english = alts.find(([lang]) => lang === "en")?.[1];
            const cover = (manga.relationships || []).find(r => r.type === "cover_art")?.attributes?.fileName;
            return {
                ref: manga.id,
                title: french || a.title?.en || english || main,
                // Une édition colorisée porte souvent le titre de l'œuvre d'origine : ne pas la confondre.
                altTitles: /colou?red/i.test(main) ? [] : [main, ...alts.map(([, t]) => t)],
                image: cover ? proxied(`https://uploads.mangadex.org/covers/${manga.id}/${cover}.512.jpg`) : "",
                readingDirection: a.originalLanguage === "ja" ? "rtl" : "ltr"
            };
        });
    },

    async getDetails(ref) {
        const d = JSON.parse(await this.text("/manga/" + ref)).data.attributes.description || {};
        return cleanText(d.fr || d.en);
    },

    async getChapters(ref) {
        const page = async offset => JSON.parse(await this.text(`/manga/${ref}/feed?limit=500&offset=${offset}`
            + "&translatedLanguage[]=fr&order[chapter]=asc&order[readableAt]=desc"
            + "&contentRating[]=safe&contentRating[]=suggestive"));
        const first = await page(0);
        const offsets = [];
        for (let o = 500; o < Math.min(first.total, MAX_CHAPTERS); o += 500) offsets.push(o);
        const rest = await Promise.all(offsets.map(page));
        return [first, ...rest].flatMap(p => p.data)
            // Les chapitres « externes » (MangaPlus…) n'ont aucune image à lire ici.
            .filter(c => !c.attributes.externalUrl && !c.attributes.isUnavailable && c.attributes.pages > 0)
            .map(c => {
                const { chapter, title } = c.attributes;
                const label = chapter ? "Chapitre " + chapter : "One-shot";
                return { ref: c.id, title: title ? `${label} — ${cleanText(title)}` : label, number: chapter };
            });
    },

    async getPages(ref) {
        const server = JSON.parse(await this.text(`/at-home/server/${ref}?forcePort443=true`));
        return server.chapter.data.map(file => proxied(`${server.baseUrl}/data/${server.chapter.hash}/${file}`));
    }
};

// ---------------------------------------------------------------- Liste des sources
// À numéro de chapitre égal, la première source de la liste l'emporte.

const PROVIDERS = [SushiScan, MangaDex];

// ---------------------------------------------------------------- Cœur (indépendant des sources)

// href d'un titre : « source~ref|source~ref|title~Titre ». href d'un chapitre : « source~ref ».
const encodeHref = parts => parts.map(([key, value]) => `${key}~${encodeURIComponent(value)}`).join("|");

function decodeHref(href) {
    return Object.fromEntries(String(href).split("|").map(part => {
        const at = part.indexOf("~");
        return [part.slice(0, at), decodeURIComponent(part.slice(at + 1))];
    }));
}

function withTimeout(task, ms) {
    let timer;
    return Promise.race([
        task(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("délai dépassé")), ms); })
    ]).finally(() => { if (typeof clearTimeout === "function") clearTimeout(timer); });
}

// Lance toutes les sources en même temps. Une source en panne est ignorée, sauf si toutes le sont.
async function askAll(providers, action) {
    const errors = [];
    const answers = await Promise.all(providers.map(async provider => {
        try {
            return { provider, items: await withTimeout(async () => action(provider), SOURCE_TIMEOUT) };
        } catch (error) {
            errors.push(`${provider.name} : ${error.message || error}`);
            return { provider, items: [] };
        }
    }));
    if (errors.length) console.log(errors.join(" ; "));
    if (providers.length && errors.length === providers.length) throw new Error(errors.join(" ; "));
    return answers;
}

const mainName = item => fold(item.title);
const allNames = item => [item.title, ...(item.altTitles || [])].map(fold).filter(Boolean);

// Retrouve une même œuvre : titre principal d'abord, titres alternatifs ensuite.
function findSame(items, wanted) {
    return items.find(item => wanted.has(mainName(item))) || items.find(item => allNames(item).some(n => wanted.has(n)));
}

async function searchResults(keyword) {
    const query = String(keyword || "").trim();
    if (!query) return [];
    const groups = [];
    for (const { provider, items } of await askAll(PROVIDERS, p => p.search(query))) {
        const left = items.filter(item => item.ref && cleanText(item.title));
        for (const group of groups) {
            const same = findSame(left, group.names);
            if (!same) continue;
            left.splice(left.indexOf(same), 1);
            group.refs.push([provider.id, same.ref]);
            allNames(same).forEach(n => group.names.add(n));
            group.image = group.image || same.image;
        }
        for (const item of left) {
            groups.push({
                title: item.title.slice(0, 300),
                image: item.image || "",
                readingDirection: item.readingDirection || "rtl",
                names: new Set(allNames(item)),
                refs: [[provider.id, item.ref]]
            });
        }
    }
    const wanted = fold(query);
    const rank = g => g.names.has(wanted) ? (fold(g.title) === wanted ? 0 : 1) : fold(g.title).startsWith(wanted) ? 2 : 3;
    return groups
        .sort((a, b) => rank(a) - rank(b))
        .map(g => ({
            title: g.title,
            image: g.image,
            href: encodeHref([...g.refs, ["title", g.title]]),
            readingDirection: g.readingDirection
        }));
}

async function extractDetails(href) {
    const refs = decodeHref(href);
    const providers = PROVIDERS.filter(p => refs[p.id] && p.getDetails);
    const answers = await askAll(providers, async p => [await p.getDetails(refs[p.id])]);
    return [{ description: answers.map(a => a.items[0]).find(Boolean) || "", aliases: "", airdate: "" }];
}

async function extractChapters(href) {
    const refs = decodeHref(href);
    const answers = await askAll(PROVIDERS, async p => {
        // Source absente de la recherche (en panne, ou autre titre) : on retente avec le titre affiché.
        const ref = refs[p.id] || findSame(await p.search(refs.title), new Set([fold(refs.title)]))?.ref;
        return ref ? await p.getChapters(ref) : [];
    });
    const merged = new Map();
    for (const { provider, items } of answers) {
        for (const item of items) {
            if (!item.ref || !item.title) continue;
            const number = parseFloat(String(item.number ?? "").replace(",", "."));
            const volume = parseFloat(String(item.volume ?? "").replace(",", "."));
            // Un tome complet n'est pas un chapitre : les deux sont numérotés à part.
            const isChapter = !isNaN(number), isVolume = !isChapter && !isNaN(volume);
            const key = isChapter ? "c" + number : isVolume ? "v" + volume : `${provider.id}~${item.ref}`;
            if (merged.has(key)) continue;
            const chapter = {
                title: item.title.slice(0, 300),
                href: encodeHref([[provider.id, item.ref]]),
                language: "fr",
                translation: provider.name
            };
            if (isChapter) chapter.number = String(number);
            if (isVolume) chapter.volume = String(volume);
            merged.set(key, { chapter, group: isVolume ? 0 : isChapter ? 1 : 2, order: isVolume ? volume : isChapter ? number : 0 });
        }
    }
    // Ordre de lecture : tomes, chapitres, puis hors-série.
    return [...merged.values()]
        .sort((a, b) => a.group - b.group || a.order - b.order)
        .map(entry => entry.chapter)
        .slice(-MAX_CHAPTERS);
}

async function extractPages(href) {
    const refs = decodeHref(href);
    const provider = PROVIDERS.find(p => refs[p.id]);
    if (!provider) throw new Error("Source inconnue pour ce chapitre");
    const pages = [...new Set(await withTimeout(() => provider.getPages(refs[provider.id]), PAGES_TIMEOUT))];
    if (!pages.length) throw new Error(`${provider.name} : aucune image pour ce chapitre`);
    if (pages.length > MAX_PAGES) console.log(`${pages.length} pages : seules les ${MAX_PAGES} premières sont affichables`);
    return { pages: pages.slice(0, MAX_PAGES) };
}
