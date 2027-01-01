// ==========================================
// MODULE MIRUSHIN — Scans-AllInOne (multistream scans VF)
// Interroge plusieurs sources en parallèle et fusionne leurs chapitres.
//
// Ajouter une source :
//   1. écrire un objet { id, name, search, getChapters, getPages } (voir ci-dessous) ;
//   2. l'ajouter au tableau PROVIDERS, par ordre de priorité ;
//   3. pour ses images : soit l'accès direct marche, et on ajoute leur hôte à « pageHosts »
//      dans scans-allinone.json ; soit elles exigent un Referer, et on utilise proxied()
//      en ajoutant leur domaine à IMG_HOSTS dans mirushin-connector/worker.js.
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
const CACHE_TIME = 10 * 60 * 1000;
const MAX_PAGES = 500;        // Limites de MiruShin.
const MAX_CHAPTERS = 5000;

// ---------------------------------------------------------------- Outils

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

// Réponse obligatoirement réussie. MiruShin signale une panne réseau par le statut 0, sans erreur.
async function getText(url, headers, method = "GET", body = null) {
    const response = await fetchv2(url, headers, method, body);
    if (response.status !== undefined && response.status !== 200) throw new Error("HTTP " + response.status);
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
    return String(text || "").replace(/×/g, "x").replace(/œ/gi, "oe").replace(/æ/gi, "ae").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

// ---------------------------------------------------------------- Provider 1 : SushiScan

const SushiScan = {
    id: "sushiscan",
    name: "SushiScan",
    base: "https://sushiscan.net",

    html(url) {
        return cached(url, () => getText(url, { "User-Agent": BROWSER_UA, "Referer": this.base + "/" }));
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

// ---------------------------------------------------------------- Provider 2 : Anime-Sama
// Ses images acceptent l'accès direct de MiruShin : pas de proxy, l'hôte est dans pageHosts.

const AnimeSama = {
    id: "animesama",
    name: "Anime-Sama",
    base: "https://anime-sama.tv",

    get(path) {
        return cached(this.base + path, () => getText(this.base + path, { "User-Agent": BROWSER_UA, "Referer": this.base + "/" }));
    },

    // Sections de scans VF d'une œuvre : [{ name, path, main }]. « main » = l'œuvre
    // elle-même (Scans, couleur, noir et blanc) ; le reste est un spin-off à part.
    panels(html) {
        const code = html.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
        return [...code.matchAll(/panneauScan\(\s*"([^"]*)"\s*,\s*"([^"]*\/vf)\/?"\s*\)/gi)]
            .map(([, name, path]) => ({ name: cleanText(name), path, main: /^scans?\b/i.test(name.trim()) }));
    },

    async search(query) {
        const html = await getText(this.base + "/template-php/defaut/fetch.php", {
            "User-Agent": BROWSER_UA,
            "Referer": this.base + "/",
            "X-Requested-With": "XMLHttpRequest",
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"
        }, "POST", "query=" + encodeURIComponent(query));
        const works = html.split(/<a\b/i).slice(1).map(card => ({
            ref: card.match(/href="[^"]*\/catalogue\/([^"\/?]+)\/?"/i)?.[1],
            title: cleanText(card.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i)?.[1].replace(/<\/?mark>/gi, "")),
            altTitles: cleanText(card.match(/class="asn-search-result-subtitle">([\s\S]*?)<\/p>/i)?.[1]).split(/,\s*/),
            image: cleanText(card.match(/<img\b[^>]*\bsrc="([^"]+)"/i)?.[1]),
            scans: /class="asn-search-meta">[^<]*\bScans\b/i.test(card)
        })).filter(work => work.ref && work.title && work.scans);

        // Les spin-offs et le format (manhwa…) ne sont que sur la fiche : on ouvre celles des
        // trois premiers résultats.
        const spinoffs = await Promise.all(works.slice(0, 3).map(async work => {
            try {
                const sheet = await this.get(`/catalogue/${work.ref}/`);
                if (/<dt>Format<\/dt>\s*<dd>\s*(?:manhwa|manhua|webtoon|comic)/i.test(sheet)) work.readingDirection = "ltr";
                return this.panels(sheet).filter(p => !p.main).map(p => ({
                    ref: `${work.ref}/${p.path}`,
                    title: fold(p.name).startsWith(fold(work.title)) ? p.name : `${work.title} ${p.name}`,
                    image: work.image,
                    readingDirection: work.readingDirection
                }));
            } catch (e) {
                return [];
            }
        }));
        return [...works, ...spinoffs.flat()];
    },

    async getDetails(ref) {
        const html = await this.get(`/catalogue/${ref.split("/")[0]}/`);
        return cleanText(html.match(/<meta name="description" content="([^"]*)"/i)?.[1]);
    },

    counts(work) {
        return this.get("/s2/scans/get_nb_chap_et_img.php?oeuvre=" + encodeURIComponent(work)).then(JSON.parse);
    },

    // Le site nomme ses chapitres par position. Chaque page peut décaler la numérotation
    // (« creerListe(1, 1045);newSP("One Shot");finirListe(1046); ») : on rejoue ces appels.
    labels(html, total) {
        const list = [];
        let extras = 0, custom = false;
        for (const script of html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || []) {
            const code = script.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
            for (const [, name, raw] of code.matchAll(/\b(resetListe|creerListe|newSPF?|finirListe)\(([^)]*)\)/g)) {
                const args = raw.split(",").map(x => x.trim().replace(/^["']|["']$/g, ""));
                custom = true;
                if (name === "resetListe") list.length = 0;
                else if (name === "newSP") { list.push("Chapitre " + args[0]); extras++; }
                else if (name === "newSPF") { list.push(raw.trim().replace(/^["']|["']$/g, "")); extras++; }
                else {
                    const last = name === "finirListe" ? total - extras : Math.min(Number(args[1]), total);
                    for (let n = Number(args[0]); n <= last; n++) list.push("Chapitre " + n);
                }
            }
        }
        if (!custom) for (let n = 1; n <= total; n++) list.push("Chapitre " + n);
        return list;
    },

    async panelChapters(path) {
        const html = await this.get(`/catalogue/${path}/`);
        const raw = html.match(/id="titreOeuvre"[^>]*>([^<]*)</i)?.[1];
        if (!raw) return [];
        // Les espaces en trop font partie du nom de dossier : on ne décode que les entités.
        const work = raw.replace(/&[#\w]+;/g, cleanText);
        const counts = await this.counts(work);
        const total = Object.keys(counts).reduce((max, n) => Math.max(max, parseInt(n, 10) || 0), 0);
        return this.labels(html, total).slice(0, total).flatMap((label, i) => {
            if (!counts[i + 1]) return []; // Dossier absent : pas encore en ligne.
            const number = label.match(/^Chapitre\s+(\d+(?:[.,]\d+)?)$/i)?.[1];
            return [{ ref: `${work}/${i + 1}`, title: number ? label : label.replace(/^Chapitre\s+/i, ""), number }];
        });
    },

    async getChapters(ref) {
        const [slug, ...panel] = ref.split("/");
        if (panel.length) return this.panelChapters(ref);
        const main = this.panels(await this.get(`/catalogue/${slug}/`)).filter(p => p.main);
        // La version couleur ne sert qu'à compléter la version noir et blanc, plus à jour.
        main.sort((a, b) => /couleur/i.test(a.name) - /couleur/i.test(b.name));
        const lists = await Promise.all(main.map(p => this.panelChapters(`${slug}/${p.path}`)));
        return lists.flat();
    },

    async getPages(ref) {
        const at = ref.lastIndexOf("/");
        const work = ref.slice(0, at), folder = ref.slice(at + 1);
        const total = (await this.counts(work))[folder] || 0;
        return Array.from({ length: total }, (_, i) => `${this.base}/s2/scans/${encodeURIComponent(work)}/${folder}/${i + 1}.jpg`);
    }
};

// ---------------------------------------------------------------- Liste des sources
// À numéro de chapitre égal, la première source de la liste l'emporte.

const PROVIDERS = [SushiScan, AnimeSama];

// ---------------------------------------------------------------- Cœur (indépendant des sources)

// href d'un titre : « source~ref|source~ref|title~Titre ». href d'un chapitre : « source~ref ».
const encodeHref = parts => parts.map(([key, value]) => `${key}~${encodeURIComponent(value)}`).join("|");

function decodeHref(href) {
    return Object.fromEntries(String(href).split("|").map(part => {
        const at = part.indexOf("~");
        return [part.slice(0, at), decodeURIComponent(part.slice(at + 1))];
    }));
}

// Lance toutes les sources en même temps. Une source en panne est ignorée, sauf si toutes le sont.
async function askAll(providers, action) {
    const errors = [];
    const answers = await Promise.all(providers.map(async provider => {
        const items = await withTimeout(() => action(provider), SOURCE_TIMEOUT, [],
            error => errors.push(`${provider.name} : ${error.message || error}`));
        return { provider, items };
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

// Recherche dans une source ; sans résultat, retente sans accents ni ponctuation, puis sans sous-titre.
async function searchIn(provider, query) {
    const main = fold(query.split(/:\s+|\s+[-–—~]/)[0]);
    let items = await provider.search(query);
    for (const retry of new Set([fold(query), main])) {
        if (!items.length && retry.length > 2 && retry !== query.toLowerCase()) {
            // Une recherche élargie ramène du bruit : tous les mots doivent figurer dans un des noms.
            const words = retry.split(" ");
            items = (await provider.search(retry)).filter(item =>
                allNames(item).some(name => words.every(word => name.split(" ").includes(word))));
        }
    }
    return items;
}

async function searchResults(keyword) {
    const query = String(keyword || "").trim();
    if (!query) return [];
    const groups = [];
    for (const { provider, items } of await askAll(PROVIDERS, p => searchIn(p, query))) {
        const left = items.filter(item => item.ref && cleanText(item.title));
        for (const group of groups) {
            const same = findSame(left, group.names);
            if (!same) continue;
            left.splice(left.indexOf(same), 1);
            group.refs.push([provider.id, same.ref]);
            allNames(same).forEach(n => group.names.add(n));
            if (!group.aliases.length) group.aliases = (same.altTitles || []).filter(t => /[a-z]{3}/i.test(t)).slice(0, 3);
            group.image = group.image || same.image;
        }
        for (const item of left) {
            groups.push({
                title: item.title.slice(0, 300),
                image: item.image || "",
                readingDirection: item.readingDirection || "rtl",
                names: new Set(allNames(item)),
                aliases: (item.altTitles || []).filter(t => /[a-z]{3}/i.test(t)).slice(0, 3),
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
            href: encodeHref([...g.refs, ["title", g.title], ...(g.aliases.length ? [["aliases", g.aliases.join("\n")]] : [])]),
            readingDirection: g.readingDirection,
            // Aide MiruShin à reconnaître l'œuvre. Un nom porté par un autre résultat serait ambigu.
            aliases: g.aliases.filter(name => !groups.some(other => other !== g && fold(other.title) === fold(name)))
        }));
}

async function extractDetails(href) {
    const refs = decodeHref(href);
    const providers = PROVIDERS.filter(p => refs[p.id] && p.getDetails);
    const answers = await askAll(providers, async p => [await p.getDetails(refs[p.id])]);
    return [{ title: refs.title || "", description: answers.map(a => a.items[0]).find(Boolean) || "", aliases: "", airdate: "" }];
}

async function extractChapters(href) {
    const refs = decodeHref(href);
    const answers = await askAll(PROVIDERS, async p => {
        // Source absente de la recherche (en panne, ou autre titre) : on retente avec tous les noms connus.
        let ref = refs[p.id];
        if (!ref) {
            const names = [refs.title, ...(refs.aliases || "").split("\n")].filter(Boolean);
            const found = await Promise.all(names.map(name => p.search(name).catch(() => [])));
            const wanted = new Set(names.map(fold).filter(Boolean));
            ref = found.flat().find(item => wanted.has(mainName(item)))?.ref;
        }
        return ref ? await p.getChapters(ref) : [];
    });
    const merged = new Map();
    for (const { provider, items } of answers) {
        for (const item of items) {
            if (!item.ref || !item.title) continue;
            const number = parseFloat(String(item.number ?? "").replace(",", "."));
            // Une source peut ne donner « Volume 3 » que dans le titre.
            const named = (item.title.match(/^\s*(?:volume|tome|vol\.?)\s*(\d+(?:[.,]\d+)?)\s*$/i) || [])[1];
            const volume = parseFloat(String(item.volume ?? named ?? "").replace(",", "."));
            // Un tome complet n'est pas un chapitre : les deux sont numérotés à part.
            const isChapter = !isNaN(number), isVolume = !isChapter && !isNaN(volume);
            const key = isChapter ? "c" + number : isVolume ? "v" + volume : `${provider.id}~${item.ref}`;
            if (merged.has(key)) continue;
            const chapter = {
                title: item.title.slice(0, 300),
                href: encodeHref([[provider.id, item.ref]]),
                language: "fr"
                // Pas de nom de source : MiruShin y verrait deux traductions à choisir, alors
                // qu'elles forment une seule liste.
            };
            if (isChapter) chapter.number = String(number);
            if (isVolume) chapter.volume = String(volume);
            merged.set(key, { chapter, group: isVolume ? 0 : isChapter ? 1 : 2, order: isVolume ? volume : isChapter ? number : 0 });
        }
    }
    // Les sources se complètent : un tome ne sert que s'il manque des chapitres, sinon il répète
    // la même histoire. Vérifié sur 16 mangas : 15 ont tous leurs chapitres, un n'a que des tomes.
    const numbers = [...merged.values()].filter(e => e.group === 1).map(e => e.order).sort((a, b) => a - b);
    const complete = numbers.length > 0 && numbers[0] <= 1 && numbers.every((n, i) => !i || n - numbers[i - 1] <= 1);

    // Ordre de lecture : tomes, chapitres, puis hors-série.
    return [...merged.values()]
        .filter(entry => entry.group !== 0 || !complete)
        .sort((a, b) => a.group - b.group || a.order - b.order)
        .map(entry => entry.chapter)
        .slice(-MAX_CHAPTERS);
}

async function extractPages(href) {
    const refs = decodeHref(href);
    const provider = PROVIDERS.find(p => refs[p.id]);
    if (!provider) throw new Error("Source inconnue pour ce chapitre");
    let failure = null;
    const pages = [...new Set(await withTimeout(() => provider.getPages(refs[provider.id]), PAGES_TIMEOUT, [], e => { failure = e; }))];
    if (failure) throw new Error(`${provider.name} : ${failure.message}`);
    if (!pages.length) throw new Error(`${provider.name} : aucune image pour ce chapitre`);
    if (pages.length > MAX_PAGES) console.log(`${pages.length} pages : seules les ${MAX_PAGES} premières sont affichables`);
    return { pages: pages.slice(0, MAX_PAGES) };
}
