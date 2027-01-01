// ==========================================
// MODULE SORA / MIRUSHIN — VF-AllInOne v5
// Multistream Rapide : Anime-Sama (episodes.js) + Vostfree + VoirAnime (.to)
// Fix VOE auto-détecté (tous miroirs) + Fix Uqload + Fix Sendvid + Priorité VF / MP4
// ==========================================

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

function fetchTimeout(url, headers = { "User-Agent": UA }, method = "GET", body = null, ms = 3500, followRedirects = true, encoding = null) {
    return Promise.race([
        encoding
            ? fetchv2(url, headers, method, body, followRedirects, encoding)
            : fetchv2(url, headers, method, body),
        new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms))
    ]);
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

function extractEmbedUrlsFromHtml(html) {
    const urls = [];
    const iframeRegex = /<iframe[^>]+src=["'](https?:\/\/[^"']+)["']/gi;
    let m;
    while ((m = iframeRegex.exec(html)) !== null) {
        const u = m[1].trim();
        if (!/google|facebook|twitter|disqus|chat|ads/i.test(u)) urls.push(u);
    }
    const directRegex = /["'](https?:\/\/(?:video\.sibnet\.ru|sendvid\.com|voe\.sx|uqload\.\w+|vidmoly\.\w+|streamtape\.com|smoothpre\.com|[^"']*vidhide[^"']*|[^"']*lplayer[^"']*)[^"']+)["']/gi;
    while ((m = directRegex.exec(html)) !== null) {
        urls.push(m[1].replace(/\\\//g, '/').trim());
    }
    return urls;
}

// ==========================================
// 1. SOURCE 1 : ANIME-SAMA (AVEC EPISODES.JS)
// ==========================================

async function getDomainsList() {
    try {
        const response = await fetchTimeout("https://anime-sama.pw/", { "User-Agent": UA }, "GET", null, 2500);
        const html = await response.text();
        const domainRegex = /{ name: '([^']+)' }/g;
        const domains = [];
        let match;
        while ((match = domainRegex.exec(html)) !== null) domains.push(match[1]);
        return domains.length > 0 ? domains : ["anime-sama.tv"];
    } catch (err) {
        return ["anime-sama.tv"];
    }
}

async function trySearchAS(domain, keyword) {
    try {
        const headers = {
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            "X-Requested-With": "XMLHttpRequest",
            "Referer": `https://${domain}/`,
            "User-Agent": UA
        };
        const response = await fetchTimeout(`https://${domain}/template-php/defaut/fetch.php`, headers, "POST", `query=${encodeURIComponent(keyword)}`, 3500);
        const html = await response.text();
        const results = [];
        const regex = /<a[^>]+href=["']([^"']+)["'][\s\S]*?<img[^>]+src=["']([^"']+)["'][\s\S]*?<h3[^>]*>(.*?)<\/h3>/gi;
        let match;

        while ((match = regex.exec(html)) !== null) {
            let href = match[1].trim();
            let image = match[2].trim();
            let title = match[3].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#039;/g, "'").replace(/&#8211;/g, "-").trim();
            if (href.startsWith('/')) href = `https://${domain}${href}`;
            if (image.startsWith('/')) image = `https://${domain}${image}`;
            if (!results.find(r => r.href === href)) results.push({ title, image, href });
        }
        return results;
    } catch (e) {
        return [];
    }
}

function parseAsArrays(text) {
    let epCount = 0;
    const arrays = [];
    const arrayRegex = /var\s+eps[0-9]+\s*=\s*\[([^\]]*)\]/g;
    let m;
    while ((m = arrayRegex.exec(text)) !== null) {
        const entries = (m[1].match(/['"]([^'"]+)['"]/g) || []).map(s => s.replace(/['"]/g, '').trim());
        if (entries.length > 0) {
            arrays.push(entries);
            if (entries.length > epCount) epCount = entries.length;
        }
    }
    const jetonMatch = text.match(/var\s+epsJeton\s*=\s*["']([^"']+)["']/);
    return { epCount, arrays, jeton: jetonMatch ? jetonMatch[1] : "" };
}

async function fetchAsSeasonData(seasonUrl) {
    const clean = seasonUrl.replace(/\/?$/, '/');
    const [jsText, htmlText] = await Promise.all([
        fetchTimeout(`${clean}episodes.js`, { "User-Agent": UA, "Referer": clean }, "GET", null, 3000)
            .then(r => r.text()).catch(() => ""),
        fetchTimeout(clean, { "User-Agent": UA, "Referer": clean }, "GET", null, 3000)
            .then(r => r.text()).catch(() => "")
    ]);
    return parseAsArrays((jsText || "") + "\n" + (htmlText || ""));
}

// ==========================================
// 2. SOURCE 2 : VOSTFREE (VF + VOSTFR)
// ==========================================

const VOSTFREE_HOSTS = ["https://vostfree.ws", "https://ipv4.vostfree.ws"];

async function fetchVostfreeEmbeds(title, seasonNum, epNumber) {
    const found = [];
    try {
        const query = seasonNum > 1 ? `${title} ${seasonNum}` : title;
        let searchHtml = "";
        let activeHost = VOSTFREE_HOSTS[0];

        for (let host of VOSTFREE_HOSTS) {
            try {
                const res = await fetchTimeout(
                    `${host}/index.php?do=search`,
                    { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": UA, "Referer": `${host}/` },
                    "POST",
                    `do=search&subaction=search&story=${encodeURIComponent(query)}`,
                    3000
                );
                const txt = await res.text();
                if (txt && txt.length > 500 && !txt.includes("Just a moment")) {
                    searchHtml = txt;
                    activeHost = host;
                    break;
                }
            } catch (e) {}
        }
        if (!searchHtml) return found;

        const normTitle = normalizeStr(title);
        const words = normTitle.split(" ").filter(w => w.length > 2);
        const linkRegex = /<a[^>]+href=["'](https?:\/\/[^"']*vostfree\.ws\/\d+-[^"']+\.html)["'][^>]*>([\s\S]*?)<\/a>/gi;
        let m;
        const candidatePages = [];
        const seen = new Set();

        while ((m = linkRegex.exec(searchHtml)) !== null) {
            const href = m[1].trim();
            if (seen.has(href)) continue;
            const label = m[2].replace(/<[^>]+>/g, ' ');
            const normHref = normalizeStr(href + " " + label);
            const hits = words.filter(w => normHref.includes(w)).length;
            if (words.length > 0 && hits < Math.ceil(words.length * 0.6)) continue;

            seen.add(href);
            const isVf = /\b(vf|french)\b/i.test(normHref);
            candidatePages.push({ href, lang: isVf ? "VF" : "VOSTFR" });
            if (candidatePages.length >= 2) break;
        }

        await Promise.all(candidatePages.map(async (page) => {
            try {
                const pRes = await fetchTimeout(page.href, { "User-Agent": UA, "Referer": `${activeHost}/` }, "GET", null, 3000);
                const pHtml = await pRes.text();

                const epBlockRegex = new RegExp(`id=["']player_${epNumber}["'][\\s\\S]{0,1500}`, "i");
                const blockMatch = pHtml.match(epBlockRegex);
                const scope = blockMatch ? blockMatch[0] : pHtml;

                const sibRegex = /sibnet[^>]*>(\d+)</gi;
                let sm;
                while ((sm = sibRegex.exec(scope)) !== null) {
                    found.push({ url: `https://video.sibnet.ru/shell.php?videoid=${sm[1]}`, lang: page.lang, src: "VF-WS" });
                }
                const uqRegex = /uqload[^>]*>([a-zA-Z0-9]+)</gi;
                let um;
                while ((um = uqRegex.exec(scope)) !== null) {
                    found.push({ url: `https://uqload.cx/embed-${um[1]}.html`, lang: page.lang, src: "VF-WS" });
                }
                const directUrls = extractEmbedUrlsFromHtml(scope);
                for (let u of directUrls) found.push({ url: u, lang: page.lang, src: "VF-WS" });
            } catch (e) {}
        }));
    } catch (e) {}
    return found;
}

// ==========================================
// 3. SOURCE 3 : VOIRANIME (.TO)
// ==========================================

async function fetchVoirAnimeEmbeds(title, seasonNum, epNumber) {
    const found = [];
    try {
        const host = "https://voir-anime.to";
        const query = seasonNum > 1 ? `${title} ${seasonNum}` : title;
        const res = await fetchTimeout(`${host}/?s=${encodeURIComponent(query)}&post_type=wp-manga`, { "User-Agent": UA }, "GET", null, 3000);
        const searchHtml = await res.text();
        if (!searchHtml || searchHtml.length < 500 || searchHtml.includes("Just a moment")) return found;

        const normTitle = normalizeStr(title);
        const words = normTitle.split(" ").filter(w => w.length > 2);
        const cardRegex = /<a[^>]+href=["'](https?:\/\/voir-anime\.to\/anime\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
        let m;
        const candidatePages = [];
        const seenPages = new Set();

        while ((m = cardRegex.exec(searchHtml)) !== null) {
            const href = m[1].trim();
            if (seenPages.has(href)) continue;
            const normHref = normalizeStr(href + " " + m[2].replace(/<[^>]+>/g, ''));
            const hits = words.filter(w => normHref.includes(w)).length;
            if (words.length > 0 && hits < Math.ceil(words.length * 0.6)) continue;

            seenPages.add(href);
            const isVf = /\bvf\b/i.test(normHref);
            candidatePages.push({ href, lang: isVf ? "VF" : "VOSTFR" });
            if (candidatePages.length >= 2) break;
        }

        await Promise.all(candidatePages.map(async (page) => {
            try {
                const pRes = await fetchTimeout(page.href, { "User-Agent": UA, "Referer": `${host}/` }, "GET", null, 3000);
                const pHtml = await pRes.text();
                const epRegex = new RegExp(`href=["'](https?:\\/\\/voir-anime\\.to\\/anime\\/[^"']*-(?:0*${epNumber})(?:-(?:vostfr|vf))?\\/?)["']`, "i");
                const epMatch = pHtml.match(epRegex);
                if (!epMatch) return;

                const epRes = await fetchTimeout(epMatch[1], { "User-Agent": UA, "Referer": page.href }, "GET", null, 3000);
                const epHtml = await epRes.text();
                const urls = extractEmbedUrlsFromHtml(epHtml);
                for (let u of urls) found.push({ url: u, lang: page.lang, src: "VA" });
            } catch (e) {}
        }));
    } catch (e) {}
    return found;
}

// ==========================================
// 4. RECHERCHE RAPIDE (SAISONS SÉPARÉES)
// ==========================================

async function searchResults(keyword) {
    try {
        let asRawResults = await trySearchAS("anime-sama.tv", keyword);
        if (asRawResults.length === 0) {
            const domains = await getDomainsList();
            for (let d of domains.slice(0, 3)) {
                if (d === "anime-sama.tv") continue;
                asRawResults = await trySearchAS(d, keyword);
                if (asRawResults.length > 0) break;
            }
        }
        if (asRawResults.length === 0) return JSON.stringify([]);

        const topAS = asRawResults.slice(0, 3);
        const expandedAS = (await Promise.all(topAS.map(async (anime) => {
            try {
                let baseUrl = anime.href.endsWith('/') ? anime.href : anime.href + '/';
                const res = await fetchTimeout(baseUrl, { "User-Agent": UA, "Referer": baseUrl }, "GET", null, 3500);
                const html = await res.text();

                const seasonRegex = /panneauAnime\s*\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]\s*\)/gi;
                let match, seasons = [], seenUrls = new Set();

                while ((match = seasonRegex.exec(html)) !== null) {
                    let tabName = match[1].trim(), tabPath = match[2].trim();
                    if (tabName.toLowerCase() === 'nom' || tabPath.toLowerCase() === 'url' || tabPath.toLowerCase().includes('scan')) continue;

                    let fullUrl = tabPath.startsWith('http') ? tabPath : baseUrl + tabPath;
                    if (!fullUrl.endsWith('/')) fullUrl += '/';
                    if (seenUrls.has(fullUrl)) continue;
                    seenUrls.add(fullUrl);

                    let cleanLabel = tabName.replace(/\(?(VOSTFR|VF)\)?/i, '').trim();
                    let sMatch = fullUrl.match(/\/saison(\d+)/i) || cleanLabel.match(/saison\s*(\d+)/i);
                    let seasonNum = sMatch ? parseInt(sMatch[1], 10) : 1;

                    seasons.push({
                        title: `${anime.title} — ${cleanLabel}`,
                        image: anime.image,
                        href: `${fullUrl}?title=${encodeURIComponent(anime.title)}&season=${seasonNum}`
                    });
                }
                return seasons.length > 0 ? seasons : [{
                    title: anime.title,
                    image: anime.image,
                    href: `${baseUrl}saison1/vostfr/?title=${encodeURIComponent(anime.title)}&season=1`
                }];
            } catch (e) {
                return [anime];
            }
        }))).flat();

        return JSON.stringify(expandedAS);
    } catch (e) {
        return JSON.stringify([]);
    }
}

// ==========================================
// 5. DÉTAILS
// ==========================================

async function extractDetails(url) {
    try {
        const cleanUrl = url.split('?')[0];
        const parentMatch = cleanUrl.match(/^(https?:\/\/[^\/]+\/catalogue\/[^\/]+\/)/i);
        const detailsUrl = parentMatch ? parentMatch[1] : cleanUrl;

        const response = await fetchTimeout(detailsUrl, { "User-Agent": UA }, "GET", null, 3000);
        const html = await response.text();
        let description = "Pas de description disponible.";
        let descMatch = html.match(/<meta[^>]+name=["']description["'][^>]+content=["'](.+?)["']\s*\/?>/i) ||
                        html.match(/<meta[^>]+content=["'](.+?)["'][^>]+name=["']description["']/i) ||
                        html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["'](.+?)["']\s*\/?>/i);

        if (descMatch && descMatch[1]) {
            description = descMatch[1].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#039;/g, "'").trim();
        }
        return JSON.stringify([{ description, aliases: "VF-AllInOne v5" }]);
    } catch (e) {
        return JSON.stringify([{ description: "Erreur de chargement", aliases: "VF-AllInOne v5" }]);
    }
}

// ==========================================
// 6. ÉPISODES (VÉRIFIE VOSTFR + VF EN PARALLÈLE)
// ==========================================

async function extractEpisodes(url) {
    try {
        const baseSeasonUrl = url.split('?')[0].replace(/\/?$/, '/');
        const titleParam = parseQueryParam(url, "title");
        const seasonParam = parseInt(parseQueryParam(url, "season") || "1", 10);
        const slugMatch = baseSeasonUrl.match(/\/catalogue\/([^\/]+)/i);
        const searchTitle = titleParam || (slugMatch ? slugMatch[1].replace(/-/g, ' ') : "");

        const urlsToCheck = new Set([baseSeasonUrl]);
        const langMatch = baseSeasonUrl.match(/\/(vostfr|vf2|vf|va|vostfr2)\//i);
        if (langMatch) {
            const cur = langMatch[1].toLowerCase();
            urlsToCheck.add(baseSeasonUrl.replace(`/${cur}/`, '/vostfr/'));
            urlsToCheck.add(baseSeasonUrl.replace(`/${cur}/`, '/vf/'));
        }

        const counts = await Promise.all(Array.from(urlsToCheck).map(async (u) => {
            try {
                const info = await fetchAsSeasonData(u);
                return info ? info.epCount : 0;
            } catch (e) { return 0; }
        }));

        const totalEpisodes = Math.max(0, ...counts);
        const results = [];
        for (let i = 0; i < totalEpisodes; i++) {
            results.push({
                title: `Épisode ${i + 1}`,
                name: `Épisode ${i + 1}`,
                href: `${baseSeasonUrl}?episode_index=${i}&title=${encodeURIComponent(searchTitle)}&season=${seasonParam}`,
                number: i + 1
            });
        }
        return JSON.stringify(results);
    } catch (e) {
        return JSON.stringify([]);
    }
}

// ==========================================
// 7. EXTRACTEURS DE LECTEURS (VOE AUTO + UQLOAD + SENDVID FIXÉS)
// ==========================================

async function extractSingleEmbed(embed, origin) {
    let embedUrl = embed.url;
    let urlLower = embedUrl.toLowerCase();
    let prefix = `[${embed.lang} • ${embed.src}]`;
    let embedOriginMatch = embedUrl.match(/^(https?:\/\/[^\/]+)/i);
    let embedOrigin = embedOriginMatch ? embedOriginMatch[1] + "/" : origin + "/";

    try {
        if (urlLower.includes("sibnet.ru")) {
            const req = await fetchTimeout(embedUrl, { "Referer": origin + "/", "User-Agent": UA }, "GET", null, 3500, true, "windows-1251");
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
            const req = await fetchTimeout(embedUrl, { "Referer": embedOrigin, "User-Agent": UA }, "GET", null, 3500);
            const html = await req.text();
            const mp4Match = html.match(/sources\s*:\s*\[\s*["'](https?:\/\/[^"']+)["']/i) ||
                             html.match(/file\s*:\s*["'](https?:\/\/[^"']+\.mp4[^"']*)["']/i) ||
                             html.match(/<source[^>]+src=["'](https?:\/\/[^"']+\.mp4[^"']*)["']/i);
            if (mp4Match) {
                return { title: `${prefix} Uqload`, streamUrl: mp4Match[1], headers: { "Referer": embedOrigin, "User-Agent": UA }, isMp4: true };
            }
        } else if (urlLower.includes("sendvid")) {
            const req = await fetchTimeout(embedUrl, { "Referer": origin + "/", "User-Agent": UA }, "GET", null, 3500);
            const sendHtml = await req.text();
            const mp4Match = sendHtml.match(/video_source\s*=\s*["'](https?:\/\/[^"']+)["']/i) ||
                             sendHtml.match(/<meta[^>]+property=["']og:video["'][^>]+content=["'](https?:\/\/[^"']+)["']/i) ||
                             sendHtml.match(/<source[^>]+src=["'](https?:\/\/[^"']+)["']/i);
            if (mp4Match) {
                return { title: `${prefix} Sendvid`, streamUrl: mp4Match[1], headers: { "Referer": embedUrl, "User-Agent": UA }, isMp4: !mp4Match[1].includes(".m3u8") };
            }
        } else if (urlLower.includes("streamtape")) {
            const stRes = await fetchTimeout(embedUrl, { "Referer": origin + "/", "User-Agent": UA }, "GET", null, 3500);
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
            // Détection générique : gère TOUS les miroirs VOE (ex: caseyseemavoid.com), Ansembed, Vidhide, SmoothPre
            let req = await fetchTimeout(embedUrl, { "Referer": origin + "/", "User-Agent": UA }, "GET", null, 3500);
            let html = await req.text();

            // Suit une éventuelle redirection JS (typique des miroirs VOE)
            const redirectMatch = html.match(/window\.location\.href\s*=\s*["'](https?:\/\/[^"']+)["']/i);
            if (redirectMatch && redirectMatch[1]) {
                embedUrl = redirectMatch[1];
                req = await fetchTimeout(embedUrl, { "Referer": origin + "/", "User-Agent": UA }, "GET", null, 3500);
                html = await req.text();
            }

            // 1) Tente VOE en premier (donne souvent du MP4 ou HLS très stable)
            const voeStream = voeExtractor(html);
            if (voeStream) {
                const isMp4 = !voeStream.includes(".m3u8");
                return { title: `${prefix} VOE (${isMp4 ? "MP4" : "HLS"})`, streamUrl: voeStream, headers: { "Referer": embedUrl, "User-Agent": UA }, isMp4 };
            }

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
// 8. LECTEUR MULTISTREAM PARALLÈLE
// ==========================================

async function extractStreamUrl(url) {
    try {
        const epIndex = parseInt(parseQueryParam(url, "episode_index") || "0", 10);
        const titleParam = parseQueryParam(url, "title");
        const seasonParam = parseInt(parseQueryParam(url, "season") || "1", 10);
        const cleanUrl = url.split('?')[0];
        const originMatch = cleanUrl.match(/^(https?:\/\/[^\/]+)/i);
        const origin = originMatch ? originMatch[1] : "https://anime-sama.tv";

        let langsToFetch = [];
        let langMatch = cleanUrl.match(/\/(vostfr|vf2|vf|va|vostfr2)\//i);
        if (langMatch) {
            let currentLang = langMatch[1].toLowerCase();
            langsToFetch = [
                { lang: "VF", url: cleanUrl.replace(`/${currentLang}/`, '/vf/') },
                { lang: "VF2", url: cleanUrl.replace(`/${currentLang}/`, '/vf2/') },
                { lang: "VOSTFR", url: cleanUrl.replace(`/${currentLang}/`, '/vostfr/') }
            ];
            let seen = {};
            langsToFetch = langsToFetch.filter(l => { if (seen[l.url]) return false; seen[l.url] = 1; return true; });
        } else {
            langsToFetch = [{ lang: "VOSTFR", url: cleanUrl }];
        }

        const slugMatch = cleanUrl.match(/\/catalogue\/([^\/]+)/i);
        const searchTitle = titleParam || (slugMatch ? slugMatch[1].replace(/-/g, ' ') : "");

        const [asEmbeds, vfWsEmbeds, vaEmbeds] = await Promise.all([
            (async () => {
                const found = [];
                await Promise.all(langsToFetch.map(async (l) => {
                    try {
                        const data = await fetchAsSeasonData(l.url);
                        const resolveTasks = [];
                        for (let entries of data.arrays) {
                            if (epIndex >= entries.length) continue;
                            let rawEntry = entries[epIndex];
                            if (rawEntry.startsWith('http')) {
                                found.push({ url: rawEntry, lang: l.lang, src: "AS" });
                            } else if (rawEntry.indexOf('lien:') === 0 && data.jeton) {
                                let lienId = rawEntry.slice(5);
                                let apiUrl = `${origin}/api/lien.php?j=${encodeURIComponent(data.jeton)}&l=${encodeURIComponent(lienId)}`;
                                resolveTasks.push((async () => {
                                    try {
                                        const apiRes = await fetchTimeout(apiUrl, { "User-Agent": UA, "Referer": l.url }, "GET", null, 2500);
                                        const json = JSON.parse(await apiRes.text());
                                        if (json && json.u && String(json.u).startsWith('http')) {
                                            found.push({ url: json.u, lang: l.lang, src: "AS" });
                                        }
                                    } catch (e) {}
                                })());
                            }
                        }
                        await Promise.all(resolveTasks);
                    } catch (e) {}
                }));
                return found;
            })(),
            searchTitle ? fetchVostfreeEmbeds(searchTitle, seasonParam, epIndex + 1) : Promise.resolve([]),
            searchTitle ? fetchVoirAnimeEmbeds(searchTitle, seasonParam, epIndex + 1) : Promise.resolve([])
        ]);

        const allEmbeds = asEmbeds.concat(vfWsEmbeds, vaEmbeds);
        const uniqueEmbeds = [];
        const seenEmbedUrls = new Set();
        for (let e of allEmbeds) {
            if (!seenEmbedUrls.has(e.url)) {
                seenEmbedUrls.add(e.url);
                uniqueEmbeds.push(e);
            }
        }

        const extracted = await Promise.all(uniqueEmbeds.map(e => extractSingleEmbed(e, origin)));
        const validStreams = extracted.filter(s =>
            s && s.streamUrl && (
                s.streamUrl.includes('.mp4') ||
                s.streamUrl.includes('.m3u8') ||
                s.title.includes('Sibnet') ||
                s.title.includes('Streamtape') ||
                s.title.includes('Uqload') ||
                s.title.includes('Sendvid')
            )
        );

        const uniqueStreams = [];
        const seenStreamUrls = new Set();
        for (let s of validStreams) {
            if (!seenStreamUrls.has(s.streamUrl)) {
                seenStreamUrls.add(s.streamUrl);
                uniqueStreams.push({ title: s.title, streamUrl: s.streamUrl, headers: s.headers, _isMp4: s.isMp4 });
            }
        }

        // Tri : VF d'abord, puis MP4 (Sibnet/Uqload/Sendvid/VOE) avant HLS (Ansembed/Vidhide)
        uniqueStreams.sort((a, b) => {
            const aVf = a.title.includes("[VF") ? 0 : 1;
            const bVf = b.title.includes("[VF") ? 0 : 1;
            if (aVf !== bVf) return aVf - bVf;
            return (a._isMp4 ? 0 : 1) - (b._isMp4 ? 0 : 1);
        });

        const finalStreams = uniqueStreams.map(({ title, streamUrl, headers }) => ({ title, streamUrl, headers }));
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
