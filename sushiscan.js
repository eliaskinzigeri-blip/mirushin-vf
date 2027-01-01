// ==========================================
// MODULE MIRUSHIN — SushiScan (lecture)
// Recherche, chapitres et liste des pages s'exécutent dans l'application.
// Seules les images passent par le Worker mirushin-connector (route /img) : SushiScan
// les refuse (403) sans son Referer, qu'un module ne peut pas définir.
// ==========================================

const BASE = "https://sushiscan.net";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const IMAGE_PROXY = "https://mirushin-connector.naelkinziger.workers.dev/img";
const MAX_PAGES = 500; // Limite de MiruShin par chapitre.

async function getHtml(url) {
    const response = await fetchv2(url, { "User-Agent": UA, "Referer": BASE + "/" });
    if (response.status && response.status !== 200) throw new Error("SushiScan a répondu " + response.status);
    return await response.text();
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

function proxied(image, referer) {
    return image ? `${IMAGE_PROXY}?url=${encodeURIComponent(image)}&ref=${encodeURIComponent(referer)}` : "";
}

// Ramène un lien à une adresse HTTPS de SushiScan, sinon renvoie "".
function siteUrl(raw) {
    const url = cleanText(raw).replace(/^http:/i, "https:");
    if (url.startsWith("/") && !url.startsWith("//")) return BASE + url;
    return url.startsWith(BASE + "/") ? url : "";
}

// ---------------------------------------------------------------- Recherche

// MiruShin coupe les réponses de recherche à 96 Ko et la page « ?s= » en fait 800 :
// on passe par la recherche instantanée du site, qui répond en quelques Ko de JSON.
async function searchResults(keyword) {
    const query = String(keyword || "").trim();
    if (!query) return [];
    const response = await fetchv2(BASE + "/wp-admin/admin-ajax.php", {
        "User-Agent": UA,
        "Referer": BASE + "/",
        "X-Requested-With": "XMLHttpRequest",
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"
    }, "POST", "action=ts_ac_do_search&ts_ac_query=" + encodeURIComponent(query));
    if (response.status && response.status !== 200) throw new Error("SushiScan a répondu " + response.status);
    const data = JSON.parse(await response.text());
    const results = [];
    const seen = new Set();
    for (const item of (data.series || []).flatMap(group => group.all || [])) {
        const href = siteUrl(item.post_link);
        const title = cleanText(item.post_title).slice(0, 300);
        if (!href || !title || seen.has(href)) continue;
        seen.add(href);
        results.push({
            title,
            image: proxied(cleanText(item.post_image), BASE + "/"),
            href,
            // Seuls les mangas et artbooks japonais se lisent de droite à gauche.
            readingDirection: /manhwa|manhua|comic|bande/i.test(item.post_type || "") ? "ltr" : "rtl"
        });
    }
    // Le site renvoie souvent le titre exact en dernier : on le remonte.
    const fold = t => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const wanted = fold(query);
    const rank = r => fold(r.title) === wanted ? 0 : fold(r.title).startsWith(wanted) ? 1 : 2;
    return results.sort((a, b) => rank(a) - rank(b));
}

// ---------------------------------------------------------------- Fiche

async function extractDetails(href) {
    const html = await getHtml(href);
    const block = html.match(/itemprop="description"[^>]*>([\s\S]*?)<\/div>/i)?.[1];
    const meta = html.match(/<meta property="og:description" content="([^"]*)"/i)?.[1];
    return [{ description: cleanText(block || meta), aliases: "", airdate: "" }];
}

// ---------------------------------------------------------------- Chapitres

async function extractChapters(href) {
    const html = await getHtml(href);
    const start = html.indexOf('id="chapterlist"');
    if (start < 0) return [];
    const chapters = [];
    const seen = new Set();
    for (const item of html.slice(start).split(/<li\b/i).slice(1)) {
        const name = item.match(/class="chapternum"[^>]*>([\s\S]*?)<\/span>/i)?.[1];
        const url = siteUrl(item.match(/<a\b[^>]*\bhref="([^"]+)"/i)?.[1]);
        const title = cleanText(name).slice(0, 300);
        if (!title || !url || seen.has(url)) continue;
        seen.add(url);
        const chapter = { title, href: url, language: "fr" };
        // Un numéro de tome n'est pas un numéro de chapitre : le déclarer comme tel
        // fausserait la progression envoyée à AniList.
        const volume = title.match(/(?:volume|tome|vol\.?)\s*(\d+(?:[.,]\d+)?)/i)?.[1];
        const number = title.match(/(?:chapitre|chapter|chap\.?|ch\.)\s*(\d+(?:[.,]\d+)?)/i)?.[1];
        if (volume) chapter.volume = volume.replace(",", ".");
        if (number) chapter.number = number.replace(",", ".");
        chapters.push(chapter);
    }
    return chapters.reverse(); // Le site liste du plus récent au plus ancien.
}

// ---------------------------------------------------------------- Pages

async function extractPages(href) {
    const html = await getHtml(href);
    const sources = html.match(/ts_reader\.run\(\{[\s\S]*?"sources":(\[[\s\S]*?\]\s*\}\s*\])/)?.[1];
    if (!sources) throw new Error("Liste d'images introuvable sur SushiScan");
    const source = JSON.parse(sources).find(s => s.images && s.images.length);
    if (!source) throw new Error("Ce chapitre ne contient aucune image");
    const pages = [...new Set(source.images.map(u => String(u).trim().replace(/^http:/i, "https:")))];
    if (pages.length > MAX_PAGES) console.log(`Chapitre de ${pages.length} pages : seules les ${MAX_PAGES} premières sont affichables`);
    return { pages: pages.slice(0, MAX_PAGES).map(url => proxied(url, href)) };
}
