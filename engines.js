const axios = require("axios");
const cheerio = require("cheerio");
const https = require("https");
const cloudscraper = require("cloudscraper");
const pLimit = require("p-limit");

// --- NUOVO SMART PARSER ---
const { smartMatch } = require('./smart_parser.js');

let searchRARBG;
try {
    const rarbgModule = require('./rarbg.cjs');
    searchRARBG = rarbgModule.searchRARBG;
} catch (e) {
    console.warn("⚠️ File rarbg.cjs non trovato. Il modulo RARBG sarà disabilitato.");
    searchRARBG = async () => [];
}

let searchZilean;
try {
    const zileanModule = require('./zilean.js');
    searchZilean = zileanModule.searchZilean;
} catch (e) {
    console.warn("⚠️ File zilean.js non trovato. Il modulo Zilean sarà disabilitato.");
    searchZilean = async () => [];
}

// --- CONFIGURAZIONE BROWSER ---
const BROWSER_PROFILES = [
    {
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        headers: { 'sec-ch-ua-platform': '"Windows"', 'upgrade-insecure-requests': '1' }
    },
    {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        headers: { 'sec-ch-ua-platform': '"macOS"' }
    }
];

const CONFIG = {
    TIMEOUT: 15000,
    HTTPS_AGENT_OPTIONS: { rejectUnauthorized: false, keepAlive: true },
    TRACKERS: [
        "udp://tracker.opentrackr.org:1337/announce",
        "udp://open.demonii.com:1337/announce",
        "udp://tracker.torrent.eu.org:451/announce",
        "udp://tracker.coppersurfer.tk:6969/announce"
    ]
};

const httpsAgent = new https.Agent(CONFIG.HTTPS_AGENT_OPTIONS);

// --- UTILITIES ---

const withTimeout = (promise, ms) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout")), ms))
]);

function clean(title) {
    if (!title) return "";
    return title.toLowerCase()
        .replace(/['":]/g, "")
        .replace(/[^\p{L}\p{N}\s.-]/gu, " ") 
        .replace(/\s+/g, " ").trim();
}

function extractInfoHash(magnet) {
    const match = magnet?.match(/btih:([a-zA-Z0-9]{40})/i);
    return match ? match[1].toLowerCase() : null;
}

function parseSize(sizeStr) {
    if (!sizeStr) return 0;
    const match = sizeStr.toString().match(/([\d.,]+)\s*(TB|GB|MB|KB|B)/i);
    if (!match) return 0;
    let val = parseFloat(match[1].replace(',', '.'));
    const unit = match[2].toUpperCase();
    if (unit.includes('T')) val *= 1024 ** 4;
    else if (unit.includes('G')) val *= 1024 ** 3;
    else if (unit.includes('M')) val *= 1024 ** 2;
    else if (unit.includes('K')) val *= 1024;
    return Math.round(val);
}

function extractQuality(title) {
    if (/\b(2160p|4k|uhd)\b/i.test(title)) return '4k';
    if (/\b(1080p|fhd)\b/i.test(title)) return '1080p';
    if (/\b(720p|hd)\b/i.test(title)) return '720p';
    if (/\b(480p|sd)\b/i.test(title)) return '480p';
    if (/\b(cam|ts|tc|scr)\b/i.test(title)) return 'cam';
    return 'unknown';
}

function isItalian(title) {
    return /\b(ita|italian|sub[.\s]?ita|dual|multi)\b/i.test(title);
}

function decodeHtmlEntities(text) {
    if (!text) return "";
    const entities = {
        '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'",
        '&nbsp;': ' ', '&#8217;': "'", '&#8220;': '"', '&#8221;': '"',
        '&#8211;': '–', '&#8212;': '—'
    };
    return text.replace(/&[#\w]+;/g, match => entities[match] || match);
}

// --- REQUEST ENGINE ---
async function requestHtml(url, config = {}) {
    const profile = BROWSER_PROFILES[Math.floor(Math.random() * BROWSER_PROFILES.length)];
    const headers = {
        'User-Agent': profile.userAgent,
        'Referer': new URL(url).origin,
        ...config.headers
    };

    try {
        const response = await axios({
            url,
            method: config.method || 'GET',
            headers,
            data: config.data,
            httpsAgent,
            timeout: config.timeout || CONFIG.TIMEOUT,
            validateStatus: s => s < 500
        });
        
        if (typeof response.data === 'string' && (response.data.includes("Cloudflare") || response.data.includes("Verify you are human"))) {
            throw new Error("Cloudflare detected");
        }
        return response;
    } catch (err) {
        if (config.method !== 'POST' && err.message.includes("Cloudflare")) {
            try {
                const html = await cloudscraper.get(url, { headers });
                return { data: html };
            } catch (e) { return { data: "" }; }
        }
        return { data: "" };
    }
}

// ----------------------------------------------------------------------
// MOTORI DI RICERCA
// ----------------------------------------------------------------------

// 1. IL CORSARO NERO
async function searchCorsaro(query) {
    try {
        const url = `https://ilcorsaronero.link/search?q=${encodeURIComponent(query)}`;
        const { data } = await requestHtml(url);
        const $ = cheerio.load(data || "");
        const items = [];

        $('table tr').each((i, row) => {
            const link = $(row).find('a[href*="/torrent/"]').first();
            if (!link.length) return;
            
            const cat = $(row).find('td').first().text().trim().toLowerCase();
            if (!cat.includes('film') && !cat.includes('serie')) return;

            items.push({
                title: link.text().trim(),
                url: link.attr('href'),
                size: $(row).find('td').eq(4).text().trim(),
                seeders: parseInt($(row).find('.green').text()) || 0
            });
        });

        const limit = pLimit(5);
        return (await Promise.all(items.slice(0, 15).map(item => limit(async () => {
            try {
                const pageUrl = item.url.startsWith('http') ? item.url : `https://ilcorsaronero.link${item.url}`;
                const { data: detailHtml } = await requestHtml(pageUrl, { timeout: 5000 });
                const $$ = cheerio.load(detailHtml);
                
                let magnet = $$('a[href^="magnet:?"]').attr('href');
                if (!magnet) magnet = $$('a:has(i.fa-magnet)').attr('href');
                if (!magnet) {
                    const magnetMatch = detailHtml.match(/["'>\s](magnet:\?xt=urn:btih:[^"'\s<>]+)/i);
                    if (magnetMatch && magnetMatch[1]) {
                        magnet = decodeHtmlEntities(magnetMatch[1]);
                    }
                }

                if (magnet) {
                    if (!magnet.includes("&tr=")) {
                        CONFIG.TRACKERS.forEach(tr => magnet += `&tr=${encodeURIComponent(tr)}`);
                    }
                    return {
                        title: item.title,
                        magnet,
                        size: item.size,
                        sizeBytes: parseSize(item.size),
                        seeders: item.seeders,
                        source: "CorsaroNero"
                    };
                }
            } catch {}
        })))).filter(Boolean);
    } catch { return []; }
}

// 2. KNABEN
async function searchKnaben(query) {
    try {
        const { data } = await requestHtml("https://api.knaben.org/v1", {
            method: 'POST',
            data: { "search_field": "title", "query": query, "limit": 50, "hide_xxx": true },
            headers: { 'Content-Type': 'application/json' }
        });
        if (!data?.hits) return [];
        return data.hits.map(h => ({
            title: h.title,
            magnet: h.magnetUrl || `magnet:?xt=urn:btih:${h.hash}&dn=${encodeURIComponent(h.title)}`,
            size: (parseInt(h.bytes) / 1073741824).toFixed(2) + " GB",
            sizeBytes: parseInt(h.bytes),
            seeders: parseInt(h.seeders),
            source: "Knaben"
        }));
    } catch { return []; }
}

// 3. TORRENT GALAXY
async function searchTorrentGalaxy(query) {
    try {
        const url = `https://torrentgalaxy.to/torrents.php?search=${encodeURIComponent(query)}&sort=seeders&order=desc`;
        const { data } = await requestHtml(url);
        const $ = cheerio.load(data || "");
        const results = [];
        $('div.tgxtablerow').each((i, row) => {
            const title = $(row).find('div a b').text().trim();
            const magnet = $(row).find('a[href^="magnet:"]').attr('href');
            const size = $(row).find('span.badge').first().text().trim();
            const seeders = parseInt($(row).find('font[color="green"]').first().text()) || 0;
            if (title && magnet) {
                results.push({ title, magnet, size, sizeBytes: parseSize(size), seeders, source: "TorrentGalaxy" });
            }
        });
        return results;
    } catch { return []; }
}

// 4. LIME TORRENTS (limetorrents.asia)
async function searchLime(query) {
    try {
        const baseUrl = "https://limetorrents.asia";
        const url = `${baseUrl}/search?q=${encodeURIComponent(query)}`;
        
        const { data } = await requestHtml(url);
        if (!data) return [];
        
        const $ = cheerio.load(data);
        const items = [];

        $('.table2 tr').each((i, row) => {
            if ($(row).find('th').length > 0) return;

            const titleElement = $(row).find('.tt-name a').last();
            const title = titleElement.text().trim();
            const relUrl = titleElement.attr('href');
            const size = $(row).find('td').eq(2).text().trim();
            const seeders = parseInt($(row).find('td').eq(3).text().trim()) || 0;

            if (title && relUrl) {
                items.push({ 
                    title, 
                    url: `${baseUrl}${relUrl}`, 
                    size, 
                    seeders 
                });
            }
        });
        
        const limit = pLimit(5);
        return (await Promise.all(items.slice(0, 10).map(item => limit(async () => {
            try {
                const { data: detailData } = await requestHtml(item.url);
                const $$ = cheerio.load(detailData);
                const magnet = $$('a[href^="magnet:"]').first().attr('href');
                
                if (magnet) {
                    return { 
                        title: item.title, 
                        magnet, 
                        size: item.size, 
                        sizeBytes: parseSize(item.size), 
                        seeders: item.seeders, 
                        source: "LimeTorrents" 
                    };
                }
            } catch {}
        })))).filter(Boolean);
    } catch (e) { 
        console.error("Errore LimeTorrents:", e.message);
        return []; 
    }
}

// 5. BITSEARCH
async function searchBitSearch(query) {
    try {
        const url = `https://bitsearch.to/search?q=${encodeURIComponent(query)}`;
        const { data } = await requestHtml(url);
        const $ = cheerio.load(data || "");
        const results = [];
        $('li.search-result').each((i, el) => {
            const title = $(el).find('h5 a').text().trim();
            const magnet = $(el).find('a[href^="magnet:"]').attr('href');
            const stats = $(el).find('.stats div');
            const seeders = parseInt(stats.first().text()) || 0;
            const size = stats.eq(1).text().trim();
            if (title && magnet) {
                results.push({ title, magnet, size, sizeBytes: parseSize(size), seeders, source: "BitSearch" });
            }
        });
        return results;
    } catch { return []; }
}

// 6. UINDEX
async function searchUindex(query) {
    try {
        const url = `https://uindex.org/search.php?search=${encodeURIComponent(query)}&c=0`;
        const { data } = await requestHtml(url);
        if (!data) return [];
        
        const rows = data.split(/<tr[^>]*>/gi).filter(r => r.includes('magnet:?'));
        const results = [];
        for (const row of rows) {
            const magnetMatch = row.match(/href=["'](magnet:\?xt=urn:btih:[^"']+)["']/i);
            const nameMatch = row.match(/>([^<]+)<\/a>/);
            const sizeMatch = row.match(/(\d+(\.\d+)?\s*(GB|MB|KB))/i);
            const cellMatches = row.match(/<td[^>]*>(\d+)<\/td>/g);
            let seeders = 0;
            if (cellMatches && cellMatches.length >= 2) {
                seeders = parseInt(cellMatches[cellMatches.length-2].replace(/<[^>]+>/g, '')) || 0;
            }

            if (magnetMatch && nameMatch) {
                const magnet = decodeHtmlEntities(magnetMatch[1]);
                const title = decodeHtmlEntities(nameMatch[1].trim());
                results.push({
                    title: title,
                    magnet,
                    size: sizeMatch ? sizeMatch[0] : "??",
                    sizeBytes: parseSize(sizeMatch ? sizeMatch[0] : "0"),
                    seeders,
                    source: "UIndex"
                });
            }
        }
        return results;
    } catch { return []; }
}

// --- CONFIGURAZIONE MOTORI ATTIVI ---
const ACTIVE_ENGINES = [
    searchCorsaro,
    searchKnaben,
    searchUindex,
    searchTorrentGalaxy,
    searchBitSearch,
    searchLime 
];

// --- MAIN AGGREGATOR ---
async function searchMagnet(title, year, type, imdbId, options = {}) {
    console.log(`🔍 [Engines] Ricerca Monster: ${title} (${year})`);
    
    const parseImdbId = (id) => {
         if (!id) return { season: null, episode: null };
         const parts = id.split(':');
         return { 
            season: parseInt(parts[parts.length-2]) || null, 
            episode: parseInt(parts[parts.length-1]) || null 
         };
    };
    const { season, episode } = parseImdbId(imdbId);
    
    let queries = [];
    const cleanT = clean(title);
    
    // A. Query Base (ITA)
    if (!options.allowEng) {
        queries.push(`${cleanT} ita`);
        if (type === 'movie') queries.push(`${cleanT} ${year} ita`);
    } else {
        queries.push(cleanT);
        if (type === 'movie') queries.push(`${cleanT} ${year}`);
    }

    // B. Query Serie TV
    if (type === 'series' || type === 'tv') {
        if (season) {
            const s = season.toString().padStart(2, '0');
            const e = episode ? episode.toString().padStart(2, '0') : '';
            if (!options.allowEng) {
                queries.push(`${cleanT} stagione ${season} ita`);
                queries.push(`${cleanT} s${s} ita`);
            } else {
                queries.push(`${cleanT} s${s}`);
                queries.push(`${cleanT} season ${season}`);
                if (episode) queries.push(`${cleanT} s${s}e${e}`);
            }
        }
    }

    queries = [...new Set(queries)];
    console.log(`📋 Queries:`, queries);

    // --- ESECUZIONE PARALLELA ---
    const promises = [];

    // 1. Motori Standard (Loop su query)
    for (const q of queries) {
        const isItaQuery = q.includes("ita");
        
        for (const engine of ACTIVE_ENGINES) {
            // Ottimizzazione: Corsaro cerca solo se la query è ITA
            if (engine.name === 'searchCorsaro' && !isItaQuery && options.allowEng) continue;
            
            promises.push(
                withTimeout(engine(q), CONFIG.TIMEOUT).catch(e => [])
            );
        }
    }

    // 2. Motori Smart (RARBG & ZILEAN)
    promises.push(
        searchRARBG(title, year, type, imdbId, options)
            .then(res => {
                console.log(`[Engines] RARBG returned ${res.length} items`);
                return res;
            })
            .catch(e => [])
    );

    promises.push(
        searchZilean(title, year, type, season, episode)
            .then(res => {
                console.log(`[Engines] Zilean returned ${res.length} items`);
                return res;
            })
            .catch(e => [])
    );

    // Attesa Risultati
    const resultsArrays = await Promise.allSettled(promises);
    const allResults = resultsArrays
        .filter(r => r.status === 'fulfilled')
        .map(r => r.value)
        .flat();

    // 4. Deduplica e Validazione con SMART MATCH
    const seenHashes = new Set();
    const uniqueResults = [];

    for (const res of allResults) {
        if (!res.magnet) continue;
        const hash = res.infoHash || extractInfoHash(res.magnet);
        
        if (hash && seenHashes.has(hash)) continue;
        if (hash) seenHashes.add(hash);

        // --- APPLICAZIONE SMART MATCH ---
        // Verifichiamo Lingua, Anno e Stagione/Episodio in modo rigoroso
        const isSeries = type === 'series' || type === 'tv';
        const isMatch = smartMatch(title, res.title, isSeries, season, episode, year);
        
        if (!isMatch) continue; // Scarta se smartMatch fallisce

        // Controllo Lingua aggiuntivo se richiesto
        if (!options.allowEng && !isItalian(res.title) && res.source !== "Zilean") {
             continue;
        }

        res.is_ita = isItalian(res.title);
        res.quality = extractQuality(res.title);
        uniqueResults.push(res);
    }

    // 5. Ordinamento: ITA > Qualità > Seeders
    return uniqueResults.sort((a, b) => {
        if (a.is_ita && !b.is_ita) return -1;
        if (!a.is_ita && b.is_ita) return 1;
        
        const qScore = (q) => q === '4k' ? 3 : (q === '1080p' ? 2 : 1);
        const qualDiff = qScore(b.quality) - qScore(a.quality);
        if (qualDiff !== 0) return qualDiff;

        return b.seeders - a.seeders;
    });
}

module.exports = { searchMagnet, CONFIG, requestHtml };
