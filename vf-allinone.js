// ==========================================
// MODULE SORA / MIRUSHIN — VF-AllInOne v2 (Vrai Multistream AS + FA)
// Saisons séparées + complétion saisons/épisodes/VF en parallèle
// ==========================================

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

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
// 1. HELPERS ANIME-SAMA
// ==========================================

async function getDomainsList() {
    try {
        const response = await fetchv2("https://anime-sama.pw/");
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
        const response = await fetchv2(`https://${domain}/template-php/defaut/fetch.php`, headers, "POST", `query=${encodeURIComponent(keyword)}`);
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

async function _asParseSeasonPage(html) {
    let epCount = 0;
    const arrayRegex = /var\s+eps[0-9]+\s*=\s*\[([^\]]*)\]/g;
    let m;
    while ((m = arrayRegex.exec(html)) !== null) {
        const entries = m[1].match(/['"][^'"]+['"]/g) || [];
        if (entries.length > epCount) epCount = entries.length;
    }
    const jetonMatch = html.match(/var\s+epsJeton\s*=\s*["']([^"']+)["']/);
    return { epCount, jeton: jetonMatch ? jetonMatch[1] : "" };
}

// ==========================================
// 2. HELPERS FRENCH-ANIME
// ==========================================

async function searchFrenchAnime(keyword) {
    try {
        const res = await fetchv2(
            "https://french-anime.com/index.php?do=search",
            { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": UA },
            "POST",
            `do=search&subaction=search&story=${encodeURIComponent(keyword)}`
        );
        const html = await res.text();
        const items = [];
        const seen = new Set();

        const linkRegex = /<a[^>]+href=["'](https?:\/\/french-anime\.com\/animes-(vostfr|vf)\/[^"']+\.html)["'][^>]*>([\s\S]*?)<\/a>/gi;
        let m;
        while ((m = linkRegex.exec(html)) !== null) {
            const href = m[1].trim();
            if (seen.has(href)) continue;
            const lang = m[2].toUpperCase();
            const inner = m[3];
            const imgMatch = inner.match(/<img[^>]+src=["']([^"']+)["']/i);
            const titleText = inner.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
            if (!titleText && !imgMatch) continue;

            seen.add(href);
            let title = titleText;
            if (!title) {
                title = href.split('/').pop().replace(/\.html$/i, '').replace(/^\d+-/, '').replace(/-/g, ' ');
            }
            let image = imgMatch ? imgMatch[1] : "";
            if (image && image.startsWith('/')) image = `https://french-anime.com${image}`;

            items.push({ title, image, href, lang });
        }
        return items;
    } catch (e) {
        return [];
    }
}

function matchFrenchAnimeSeason(faItems, baseTitle, seasonNum) {
    const normBase = normalizeStr(baseTitle);
    const words = normBase.split(" ").filter(w => w.length > 2);
    const matches = [];

    for (let item of faItems) {
        const normItem = normalizeStr(item.title + " " + item.href);
        const wordHits = words.filter(w => normItem.includes(w)).length;
        if (words.length > 0 && wordHits < Math.ceil(words.length * 0.6)) continue;

        const sMatch = normItem.match(/saison\s*(\d+)/);
        const itemSeason = sMatch ? parseInt(sMatch[1], 10) : 1;
        if (itemSeason === seasonNum) {
            matches.push(item);
        }
    }
    return matches;
}

function parseFrenchAnimeEpisodesCount(html) {
    const regex = /(?:^|[\r\n>])(\d+)!https?:\/\//gi;
    let m;
    let maxEp = 0;
    while ((m = regex.exec(html)) !== null) {
        const n = parseInt(m[1], 10);
        if (n > maxEp && n < 2000) maxEp = n;
    }
    return maxEp;
}

function parseFrenchAnimeEpisodeUrls(html, epNumber) {
    const epRegex = new RegExp(`(?:^|[\\r\\n>])${epNumber}!([^<\\r\\n]+)`, "i");
    const epMatch = html.match(epRegex);
    if (!epMatch || !epMatch[1]) return [];
    return epMatch[1].split(',').map(u => u.trim()).filter(u => u.startsWith('http'));
}

// ==========================================
// 3. RECHERCHE MULTISOURCE (SAISONS SÉPARÉES + COMPLÉTION)
// ==========================================

async function searchResults(keyword) {
    try {
        const [asRawResults, faResults] = await Promise.all([
            (async () => {
                const domainsRaw = await getDomainsList();
                const domains = domainsRaw.indexOf('anime-sama.tv') !== -1
                    ? ['anime-sama.tv'].concat(domainsRaw.filter(d => d !== 'anime-sama.tv'))
                    : domainsRaw;

                for (let currentDomain of domains) {
                    try {
                        const checkRes = await fetchv2(`https://anime-sama.pw/?check=${currentDomain}`, { "User-Agent": UA }, "GET");
                        const checkData = JSON.parse(await checkRes.text());
                        if (checkData.code !== 200) continue;
                    } catch (e) {}

                    const attempt = await trySearchAS(currentDomain, keyword);
                    if (attempt.length > 0) return attempt;
                }
                return [];
            })(),
            searchFrenchAnime(keyword)
        ]);

        const topAS = asRawResults.slice(0, 6);
        const expandedAS = (await Promise.all(topAS.map(async (anime) => {
            try {
                let baseUrl = anime.href.endsWith('/') ? anime.href : anime.href + '/';
                const res = await fetchv2(baseUrl, { "User-Agent": UA, "Referer": baseUrl }, "GET");
                const html = await res.text();

                const seasonRegex = /panneauAnime\s*\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]\s*\)/gi;
                let match;
                let seasons = [];
                let seenUrls = new Set();

                while ((match = seasonRegex.exec(html)) !== null) {
                    let tabName = match[1].trim();
                    let tabPath = match[2].trim();
                    if (tabName.toLowerCase() === 'nom' || tabPath.toLowerCase() === 'url') continue;
                    if (tabPath.toLowerCase().includes('scan')) continue;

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

        const existingKeys = new Set(expandedAS.map(r => normalizeStr(r.title)));
        const extraFA = [];
        const seenFA = new Set();

        for (let fa of faResults) {
            const cleanTitle = fa.title.replace(/\b(vostfr|vf)\b/gi, '').replace(/\s+/g, ' ').trim();
            const key = normalizeStr(cleanTitle);
            if (!key || seenFA.has(key)) continue;

            let alreadyCovered = false;
            for (let ex of existingKeys) {
                if (ex.includes(key) || key.includes(ex)) {
                    alreadyCovered = true;
                    break;
                }
            }
            if (!alreadyCovered) {
                seenFA.add(key);
                extraFA.push({
                    title: `${cleanTitle} (French-Anime)`,
                    image: fa.image || "https://raw.githubusercontent.com/xdfkenny/xdfkenny-Modules/main/anime-sama/icon.png",
                    href: fa.href
                });
            }
        }

        return JSON.stringify(expandedAS.concat(extraFA.slice(0, 6)));
    } catch (e) {
        return JSON.stringify([]);
    }
}

// ==========================================
// 4. DÉTAILS
// ==========================================

async function extractDetails(url) {
    try {
        if (url.includes("french-anime.com")) {
            const res = await fetchv2(url, { "User-Agent": UA }, "GET");
            const html = await res.text();
            const m = html.match(/<meta[^>]+name=["']description["'][^>]+content=["'](.+?)["']/i);
            const desc = m ? m[1].replace(/<[^>]+>/g, '').trim() : "Disponible via French-Anime.";
            return JSON.stringify([{ description: desc, aliases: "VF-AllInOne" }]);
        }

        const cleanUrl = url.split('?')[0];
        const parentMatch = cleanUrl.match(/^(https?:\/\/[^\/]+\/catalogue\/[^\/]+\/)/i);
        const detailsUrl = parentMatch ? parentMatch[1] : cleanUrl;

        const response = await fetchv2(detailsUrl, { "User-Agent": UA }, "GET");
        const html = await response.text();
        let description = "Pas de description disponible.";
        let descMatch = html.match(/<meta[^>]+name=["']description["'][^>]+content=["'](.+?)["']\s*\/?>/i) ||
                        html.match(/<meta[^>]+content=["'](.+?)["'][^>]+name=["']description["']/i) ||
                        html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["'](.+?)["']\s*\/?>/i) ||
                        html.match(/id=["']synopsis(?:Text)?["'][^>]*>([\s\S]*?)<\/(?:p|div|span)/i);

        if (descMatch && descMatch[1]) {
            description = descMatch[1].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#039;/g, "'").trim();
        }
        return JSON.stringify([{ description, aliases: "VF-AllInOne" }]);
    } catch (e) {
        return JSON.stringify([{ description: "Erreur de chargement", aliases: "VF-AllInOne" }]);
    }
}

// ==========================================
// 5. ÉPISODES (COMPLÉTION AUTO SI ÉPISODES MANQUANTS)
// ==========================================

async function extractEpisodes(url) {
    try {
        if (url.includes("french-anime.com")) {
            const res = await fetchv2(url, { "User-Agent": UA }, "GET");
            const html = await res.text();
            const count = parseFrenchAnimeEpisodesCount(html);
            const results = [];
            for (let i = 0; i < count; i++) {
                results.push({
                    title: `Épisode ${i + 1}`,
                    name: `Épisode ${i + 1}`,
                    href: `${url}?episode_index=${i}`,
                    number: i + 1
                });
            }
            return JSON.stringify(results);
        }

        const baseSeasonUrl = url.split('?')[0].replace(/\/?$/, '/');
        const titleParam = parseQueryParam(url, "title");
        const seasonParam = parseInt(parseQueryParam(url, "season") || "1", 10);
        const slugMatch = baseSeasonUrl.match(/\/catalogue\/([^\/]+)/i);
        const searchTitle = titleParam || (slugMatch ? slugMatch[1].replace(/-/g, ' ') : "");

        const [asCount, faCount] = await Promise.all([
            (async () => {
                try {
                    const res = await fetchv2(baseSeasonUrl, { "User-Agent": UA, "Referer": baseSeasonUrl }, "GET");
                    const html = await res.text();
                    const info = await _asParseSeasonPage(html);
                    return info ? info.epCount : 0;
                } catch (e) { return 0; }
            })(),
            (async () => {
                if (!searchTitle) return 0;
                try {
                    const faItems = await searchFrenchAnime(searchTitle);
                    const matched = matchFrenchAnimeSeason(faItems, searchTitle, seasonParam);
                    if (matched.length === 0) return 0;
                    const res = await fetchv2(matched[0].href, { "User-Agent": UA }, "GET");
                    return parseFrenchAnimeEpisodesCount(await res.text());
                } catch (e) { return 0; }
            })()
        ]);

        const totalEpisodes = Math.max(asCount, faCount);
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
// 6. LECTEUR MULTISTREAM (AS TOUS LECTEURS + FA VF/VOSTFR EN PARALLÈLE)
// ==========================================

async function extractSingleEmbed(embed, origin) {
    let embedUrl = embed.url;
    let urlLower = embedUrl.toLowerCase();
    let prefix = `[${embed.lang} • ${embed.src}]`;

    try {
        if (urlLower.includes("voe.sx") || urlLower.includes("voe.network") || urlLower.includes("voe") || urlLower.includes("lancewhosedifficult")) {
            let voeRes = await fetchv2(embedUrl, { "Referer": origin + "/" }, "GET");
            if (!voeRes) return null;
            let voeHtml = await voeRes.text();
            const redirectMatch = voeHtml.match(/window\.location\.href\s*=\s*["']([^"']+)["']/i);
            if (redirectMatch && redirectMatch[1]) {
                voeRes = await fetchv2(redirectMatch[1], { "Referer": origin + "/" }, "GET");
                voeHtml = await voeRes.text();
            }
            const streamUrl = voeExtractor(voeHtml);
            if (streamUrl) {
                const typeStr = streamUrl.includes(".m3u8") ? "HLS" : "MP4";
                return { title: `${prefix} VOE (${typeStr})`, streamUrl, headers: { "Referer": embedUrl } };
            }
        } else if (urlLower.includes("streamtape")) {
            const stRes = await fetchv2(embedUrl, { "Referer": origin + "/" }, "GET");
            const stHtml = await stRes.text();
            const robotMatch = stHtml.match(/document\.getElementById\(['"]robotlink['"]\)\.innerHTML\s*=\s*[^;]+\(['"]([^'"]+)['"]\)/i);
            if (robotMatch) {
                let tokenStr = robotMatch[1];
                let directUrl = "https://streamtape.com" + tokenStr.substring(tokenStr.indexOf('/get_video')) + "&dl=1";
                return { title: `${prefix} Streamtape`, streamUrl: directUrl, headers: { "Referer": "https://streamtape.com/" } };
            }
        } else if (urlLower.includes("vidmoly")) {
            let fixedVidUrl = embedUrl.replace(/vidmoly\.(to|me|net|ru|is)/i, "vidmoly.biz");
            const vidRes = await fetchv2(fixedVidUrl, { "Referer": "https://vidmoly.biz/" }, "GET");
            const vidHtml = await vidRes.text();
            const fileMatch = vidHtml.match(/file\s*:\s*["']([^"']+\.(?:m3u8|mp4)[^"']*)["']/i) || vidHtml.match(/["'](https?:\/\/[^"']+\.(?:m3u8|mp4)[^"']*)["']/i);
            if (fileMatch) {
                return { title: `${prefix} Vidmoly`, streamUrl: fileMatch[1], headers: { "Referer": "https://vidmoly.biz/" } };
            }
        } else if (urlLower.includes("sendvid")) {
            const req = await fetchv2(embedUrl, { "Referer": origin + "/" }, "GET");
            const sendHtml = await req.text();
            const mp4Match = sendHtml.match(/<source[^>]+src=["']([^"']+\.mp4)["']/i) || sendHtml.match(/video_source\s*=\s*["']([^"']+)["']/i);
            if (mp4Match) {
                return { title: `${prefix} Sendvid`, streamUrl: mp4Match[1], headers: { "Referer": embedUrl } };
            }
        } else if (urlLower.includes("sibnet.ru")) {
            const req = await fetchv2(embedUrl, { "Referer": origin + "/", "User-Agent": UA }, "GET", null, true, "windows-1251");
            const html = req ? await req.text() : "";
            const srcMatch = html.match(/player\.src\s*\(\s*\[\s*\{\s*src\s*:\s*["']([^"']+)["']/i) ||
                             html.match(/src:\s*["']((?:https?:\/\/video\.sibnet\.ru)?\/v\/[^"']+\.(?:mp4|m3u8)[^"']*)["']/i) ||
                             html.match(/["']((?:https?:\/\/video\.sibnet\.ru)?\/v\/[^"']+\.(?:mp4|m3u8)[^"']*)["']/i);
            if (srcMatch) {
                let streamUrl = srcMatch[1].startsWith("http") ? srcMatch[1] : "https://video.sibnet.ru" + srcMatch[1];
                try {
                    const redirectReq = await fetchv2(streamUrl, {
                        "Referer": embedUrl,
                        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1"
                    }, "HEAD");
                    if (redirectReq && redirectReq.url && redirectReq.url !== streamUrl) streamUrl = redirectReq.url;
                } catch (redErr) {}
                return { title: `${prefix} Sibnet`, streamUrl, headers: { "Referer": embedUrl, "User-Agent": "Mozilla/5.0" } };
            }
        } else if (urlLower.includes("lplayer") || urlLower.includes("embed4me") || urlLower.includes("embedseek") || urlLower.includes("neocine") || urlLower.includes("seekplayer") || urlLower.includes("flemmix") || urlLower.includes("p2pstream")) {
            const r = await embed4meExtractor(embedUrl);
            if (r && r.streamUrl) {
                return { title: `${prefix} Lplayer (HLS)`, streamUrl: r.streamUrl, headers: r.headers };
            }
        } else {
            const req = await fetchv2(embedUrl, { "Referer": origin + "/" }, "GET");
            const html = await req.text();
            if (html.includes('/vidhide/') || html.includes('eval(function(p,a,c,k,e,d)')) {
                let streamUrl = vidhideExtractor(html);
                if (streamUrl) {
                    let originMatch2 = embedUrl.match(/^(https?:\/\/[^\/]+)/i);
                    let originUrl = originMatch2 ? originMatch2[1] + "/" : "https://vidhide.com/";
                    return { title: `${prefix} Vidhide`, streamUrl, headers: { "Referer": originUrl, "User-Agent": "Mozilla/5.0" } };
                }
            }
        }
    } catch (e) {}
    return null;
}

async function extractStreamUrl(url) {
    try {
        const epIndex = parseInt(parseQueryParam(url, "episode_index") || "0", 10);
        const titleParam = parseQueryParam(url, "title");
        const seasonParam = parseInt(parseQueryParam(url, "season") || "1", 10);
        const cleanUrl = url.split('?')[0];
        const originMatch = cleanUrl.match(/^(https?:\/\/[^\/]+)/i);
        const origin = originMatch ? originMatch[1] : "https://anime-sama.tv";

        let allEmbeds = [];

        if (cleanUrl.includes("french-anime.com")) {
            const res = await fetchv2(cleanUrl, { "User-Agent": UA }, "GET");
            const html = await res.text();
            const lang = cleanUrl.includes("animes-vf") ? "VF" : "VOSTFR";
            const urls = parseFrenchAnimeEpisodeUrls(html, epIndex + 1);
            for (let u of urls) allEmbeds.push({ url: u, lang, src: "FA" });
        } else {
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

            const [asEmbeds, faEmbeds] = await Promise.all([
                (async () => {
                    const found = [];
                    await Promise.all(langsToFetch.map(async (l) => {
                        try {
                            const res = await fetchv2(l.url, { "User-Agent": UA, "Referer": l.url }, "GET");
                            const html = await res.text();
                            if (!html || html.length < 200 || html.includes("Just a moment")) return;

                            const arrayRegex = /var\s+eps[0-9]+\s*=\s*\[([^\]]*)\]/g;
                            let arrMatch;
                            const jetonMatch = html.match(/var\s+epsJeton\s*=\s*["']([^"']+)["']/);
                            const jeton = jetonMatch ? jetonMatch[1] : "";

                            const resolveTasks = [];
                            while ((arrMatch = arrayRegex.exec(html)) !== null) {
                                let entries = arrMatch[1].match(/['"]([^'"]+)['"]/g) || [];
                                if (epIndex >= entries.length) continue;
                                let rawEntry = entries[epIndex].replace(/['"]/g, '').trim();

                                if (rawEntry.startsWith('http')) {
                                    found.push({ url: rawEntry, lang: l.lang, src: "AS" });
                                } else if (rawEntry.indexOf('lien:') === 0 && jeton) {
                                    let lienId = rawEntry.slice(5);
                                    let apiUrl = `${origin}/api/lien.php?j=${encodeURIComponent(jeton)}&l=${encodeURIComponent(lienId)}`;
                                    resolveTasks.push((async () => {
                                        try {
                                            const apiRes = await fetchv2(apiUrl, { "User-Agent": UA, "Referer": l.url }, "GET");
                                            const data = JSON.parse(await apiRes.text());
                                            if (data && data.u && String(data.u).startsWith('http')) {
                                                found.push({ url: data.u, lang: l.lang, src: "AS" });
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
                (async () => {
                    const found = [];
                    if (!searchTitle) return found;
                    try {
                        const faItems = await searchFrenchAnime(searchTitle);
                        const matched = matchFrenchAnimeSeason(faItems, searchTitle, seasonParam).slice(0, 2);
                        await Promise.all(matched.map(async (item) => {
                            try {
                                const res = await fetchv2(item.href, { "User-Agent": UA }, "GET");
                                const html = await res.text();
                                const urls = parseFrenchAnimeEpisodeUrls(html, epIndex + 1);
                                for (let u of urls) found.push({ url: u, lang: item.lang, src: "FA" });
                            } catch (e) {}
                        }));
                    } catch (e) {}
                    return found;
                })()
            ]);

            allEmbeds = asEmbeds.concat(faEmbeds);
        }

        const uniqueEmbeds = [];
        const seenEmbedUrls = new Set();
        for (let e of allEmbeds) {
            if (!seenEmbedUrls.has(e.url)) {
                seenEmbedUrls.add(e.url);
                uniqueEmbeds.push(e);
            }
        }

        const extracted = await Promise.all(uniqueEmbeds.map(e => extractSingleEmbed(e, origin)));
        const validStreams = extracted.filter(s => s && s.streamUrl && (s.streamUrl.includes('.mp4') || s.streamUrl.includes('.m3u8')));

        const uniqueStreams = [];
        const seenStreamUrls = new Set();
        for (let s of validStreams) {
            if (!seenStreamUrls.has(s.streamUrl)) {
                seenStreamUrls.add(s.streamUrl);
                uniqueStreams.push(s);
            }
        }
        uniqueStreams.sort((a, b) => {
            const aVf = a.title.includes("[VF") ? 0 : 1;
            const bVf = b.title.includes("[VF") ? 0 : 1;
            return aVf - bVf;
        });

        return JSON.stringify(uniqueStreams.length > 0 ? { type: "servers", streams: uniqueStreams } : { type: "none" });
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
        const res = await fetchv2(apiUrl, { "User-Agent": UA, "Accept": "*/*" }, "GET");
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
