const axios = require("axios");
const cheerio = require("cheerio");
const https = require("https");
const cloudscraper = require("cloudscraper");
const pLimit = require("p-limit");
const he = require("he"); 

// --- VARIABILI GLOBALI CIRCUIT BREAKER (UINDEX & KNABEN) ---
let uindexCircuitBreakerUntil = 0;
let uindexTimeoutCount = 0;
const UINDEX_TIMEOUT_FIRST = 8000;
const UINDEX_TIMEOUT_RETRY = 8000;

let knabenCircuitBreakerUntil = 0; // Placeholder se volessi estenderlo a Knaben
let knabenTimeoutCount = 0;

// --- CONFIGURAZIONE AVANZATA BROWSER ---
const BROWSER_PROFILES = [
    {
        name: "Chrome Win",
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        headers: {
            'sec-ch-ua': '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
            'sec-ch-ua-mobile': '?0',
            'sec-ch-ua-platform': '"Windows"',
            'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
            'accept-language': 'it-IT,it;q=0.9,en-US;q=0.8,en;q=0.7',
            'upgrade-insecure-requests': '1'
        }
    },
    {
        name: "Firefox Win",
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:125.0) Gecko/20100101 Firefox/125.0',
        headers: {
            'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
            'accept-language': 'it-IT,it;q=0.8,en-US;q=0.5,en;q=0.3',
            'upgrade-insecure-requests': '1',
            'sec-fetch-dest': 'document',
            'sec-fetch-mode': 'navigate',
            'sec-fetch-site': 'same-origin'
        }
    }
];

// --- CONFIGURAZIONE CENTRALE ---
const CONFIG = {
    TIMEOUT: 7000,      // Timeout standard per scraping HTML
    TIMEOUT_API: 3500,  // Timeout veloce per API JSON
    KNABEN_API: "https://api.knaben.org/v1",
    TRACKERS: [
        "udp://tracker.opentrackr.org:1337/announce",
        "udp://open.demonoid.ch:6969/announce",
        "udp://open.demonii.com:1337/announce",
        "udp://open.stealth.si:80/announce",
        "udp://tracker.torrent.eu.org:451/announce",
        "udp://tracker.therarbg.to:6969/announce",
        "udp://tracker.doko.moe:6969/announce",
        "udp://opentracker.i2p.rocks:6969/announce",
        "udp://exodus.desync.com:6969/announce", 
        "udp://tracker.moeking.me:6969/announce"
    ],
    HTTPS_AGENT_OPTIONS: { rejectUnauthorized: false, keepAlive: true } 
};

// --- CONFIGURAZIONE KNABEN ---
const KNABEN_CATS = {
    Movies: 3000000,
    TV: 2000000,
    Anime: 6000000
};
// Blacklist categorie (Anime Music Video, Literature, Raw, etc.)
const KNABEN_BLACKLIST = [6006000, 6005000, 6004000]; 


// --- UTILS & HELPERS ---

const httpsAgent = new https.Agent(CONFIG.HTTPS_AGENT_OPTIONS);

const withTimeout = (promise, ms) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout")), ms))
]);

// 🔍 Funzione di pulizia ottimizzata con 'he'
function clean(title) {
    if (!title) return "";
    let decoded = he.decode(title); // Decodifica HTML corretta
    return decoded
        .replace(/[:"'’]/g, "")           // Via apostrofi e virgolette
        .replace(/[^a-zA-Z0-9\s\-.\[\]()]/g, " ") // Via caratteri strani
        .replace(/\s+/g, " ")             // Normalizza spazi
        .trim();
}

function parseSize(sizeStr) {
    if (!sizeStr) return 0;
    const match = sizeStr.toString().match(/([\d.,]+)\s*(TB|GB|MB|KB|GiB|MiB|KiB|B)/i);
    if (!match) return 0;
    let val = parseFloat(match[1].replace(',', '.'));
    const unit = match[2].toUpperCase();
    
    // Normalizzazione unità (gestisce anche GiB/MiB)
    const mult = { 
        TB: 1099511627776, TiB: 1099511627776,
        GB: 1073741824, GiB: 1073741824,
        MB: 1048576, MiB: 1048576,
        KB: 1024, KiB: 1024,
        B: 1 
    };
    
    return Math.round(val * (mult[unit] || 1));
}

function bytesToSize(bytes) {
    return (bytes / 1073741824).toFixed(2) + " GB";
}

// Helper per estrarre l'anno (Specifico per 1337x logic)
function extractYear(title) {
    const yearMatch = title.match(/\b(19|20)\d{2}\b/);
    return yearMatch ? parseInt(yearMatch[0]) : null;
}

// Helper per matching rigoroso (Specifico per 1337x logic)
function titleMatchesQuery(title, query) {
    const yearMatch = query.match(/\b(19|20)\d{2}\b/);
    const year = yearMatch ? parseInt(yearMatch[0]) : null;
    const namePart = year ? query.replace(/\b(19|20)\d{2}\b/, '').trim() : query.trim();
    const normalizedTitle = title.toLowerCase().replace(/[._\-:]/g, ' ').trim();

    if (year) {
        const titleYear = extractYear(title);
        const yearMatches = titleYear === year;
        if (namePart) {
            const escapedNamePart = namePart.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const exactNamePattern = new RegExp(`\\b${escapedNamePart}\\b`, 'i');
            const nameMatches = exactNamePattern.test(normalizedTitle);
            return nameMatches && yearMatches;
        } else {
            return yearMatches;
        }
    } else {
        const escapedQuery = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const exactQueryPattern = new RegExp(`\\b${escapedQuery}\\b`, 'i');
        return exactQueryPattern.test(normalizedTitle);
    }
}

// 🇮🇹 Validazione Risultati ITA
function isValidResult(name, allowEng = false) {
    if (!name) return false;
    const nameUpper = name.toUpperCase();
    
    // Regex rigorosa per contenuti ITA
    const ITA_REGEX = /\b(ITA(LIANO)?|MULTI|DUAL|MD|SUB\.?ITA|SUB-?ITA|ITALUB|AC3\.?ITA|DTS\.?ITA|AUDIO\.?ITA|ITA\.?AC3|ITA\.?HD|BDMUX|DVDRIP\.?ITA|STAGIONE|EPISODIO|SERIE|COMPLETA|CiNEFiLE|iDN_CreW|CORSARO|SPEEDVIDEO|WMS|TRIDIM|LUX|MUX)\b/i;
    
    if (ITA_REGEX.test(nameUpper)) return true;
    
    if (!allowEng) return false;
    
    // Esclusione lingue straniere indesiderate se allowEng è attivo
    const FOREIGN_REGEX = /\b(FRENCH|GERMAN|SPANISH|LATINO|RUSSIAN|HINDI|TAMIL|TELUGU|KOREAN)\b/i;
    if (FOREIGN_REGEX.test(nameUpper) && !/MULTI/i.test(nameUpper)) return false;
    
    return true; 
}

function checkYear(name, year, type) {
    if (!year || type === 'tv' || type === 'series') return true;
    // Tolleranza +/- 1 anno per i film
    const y = parseInt(year);
    return name.includes(String(y)) || name.includes(String(y - 1)) || name.includes(String(y + 1));
}

function isCorrectFormat(name, reqSeason, reqEpisode) {
    if (!reqSeason && !reqEpisode) return true;
    // Se cerchiamo un episodio specifico, scartiamo risultati che sono palesemente altri episodi
    // Ma accettiamo "Season Packs" (es. S01 Complete)
    const sMatch = name.match(/S(\d{1,2})/i);
    const eMatch = name.match(/E(\d{1,3})/i);
    
    if (reqSeason && sMatch) {
        if (parseInt(sMatch[1]) !== reqSeason) return false;
    }
    
    if (reqEpisode && eMatch) {
        // Se c'è scritto E05 e cerchiamo E05 -> OK
        // Se c'è scritto E09 e cerchiamo E05 -> NO
        // Se non c'è scritto Exx (è un pack) -> OK
        if (parseInt(eMatch[1]) !== reqEpisode) return false;
    }
    return true;
}

// --- STEALTH HTTP REQUEST ---

function getStealthHeaders(url) {
    const profile = BROWSER_PROFILES[Math.floor(Math.random() * BROWSER_PROFILES.length)];
    const urlObj = new URL(url);
    return {
        headers: {
            'User-Agent': profile.userAgent,
            'Referer': urlObj.origin + '/',
            'Origin': urlObj.origin,
            ...profile.headers 
        }
    };
}

async function requestHtml(url, config = {}) {
    const { headers: stealthHeaders } = getStealthHeaders(url);
    const finalHeaders = { ...stealthHeaders, ...config.headers };
    
    try {
        const response = await axios({
            url,
            method: config.method || 'GET',
            headers: finalHeaders,
            data: config.data,
            httpsAgent,
            timeout: config.timeout || CONFIG.TIMEOUT,
            validateStatus: s => s < 500
        });
        
        if (typeof response.data === 'string' && (response.data.includes("Cloudflare") || response.data.includes("Verify you are human"))) {
            throw new Error("CF");
        }
        return response;
    } catch (err) {
        // Fallback Cloudscraper per Cloudflare
        if (config.method !== 'POST') {
            try {
                const html = await cloudscraper.get(url, { headers: finalHeaders });
                return { data: html };
            } catch (e) { return { data: "" }; }
        }
        return { data: "" };
    }
}

// ==========================================
//  MOTORI DI RICERCA
// ==========================================

async function searchCorsaro(title, year, type, reqSeason, reqEpisode, options = {}) {
    try {
        const url = `https://ilcorsaronero.link/search?q=${encodeURIComponent(clean(title))}`;
        const { data } = await requestHtml(url);
        if (!data || data.includes("Cloudflare")) return [];
        
        const $ = cheerio.load(data);
        let candidates = [];

        $('table tr').each((i, row) => {
            const tds = $(row).find('td');
            if (tds.length < 5) return;
            
            const linkTag = $(row).find('a[href*="/torrent/"]');
            const name = linkTag.text().trim();
            const href = linkTag.attr('href');
            
            if (isValidResult(name, options.allowEng) && checkYear(name, year, type) && isCorrectFormat(name, reqSeason, reqEpisode)) {
                const sizeStr = tds.eq(4).text().trim();
                const seeders = parseInt($(row).find('.green, font[color="#008000"]').text()) || 0;
                
                candidates.push({
                    name, 
                    url: href.startsWith('http') ? href : `https://ilcorsaronero.link${href}`,
                    sizeStr,
                    seeders
                });
            }
        });

        const limit = pLimit(5);
        const results = await Promise.all(candidates.slice(0, 10).map(c => limit(async () => {
            try {
                const html = (await requestHtml(c.url, { timeout: 3500 })).data;
                const magnet = html.match(/magnet:\?xt=urn:btih:[a-zA-Z0-9]{40}/i)?.[0];
                if (magnet) return {
                    title: c.name, magnet, size: c.sizeStr, sizeBytes: parseSize(c.sizeStr), seeders: c.seeders, source: "Corsaro"
                };
            } catch {}
            return null;
        })));
        
        return results.filter(Boolean);
    } catch { return []; }
}

// --- KNABEN (VERSIONE AVANZATA AIOSTREAMS) ---
async function searchKnaben(title, year, type, reqSeason, reqEpisode, options = {}) {
    let queries = [];
    const cleanTitle = clean(title);

    if (type === 'series' || type === 'tv') {
        if (reqSeason && reqEpisode) {
            const s = reqSeason.toString().padStart(2, '0');
            const e = reqEpisode.toString().padStart(2, '0');
            queries.push(`${cleanTitle} S${s}E${e}`); 
        }
        if (reqSeason) {
            const s = reqSeason.toString().padStart(2, '0');
            queries.push(`${cleanTitle} S${s}`);      
        }
    } else if (type === 'movie' && year) {
        queries.push(`${cleanTitle} ${year}`);        
    }
    
    let baseQuery = cleanTitle;
    if (!options.allowEng && !baseQuery.toUpperCase().includes("ITA")) baseQuery += " ITA";
    queries.push(baseQuery);

    queries = [...new Set(queries)];

    let categories = [];
    if (type === 'movie') categories.push(KNABEN_CATS.Movies);
    else if (type === 'tv' || type === 'series') categories.push(KNABEN_CATS.TV);
    else if (type === 'anime') categories.push(KNABEN_CATS.Anime, KNABEN_CATS.TV);

    let allHits = [];
    const seenHashes = new Set();

    for (const q of queries) {
        try {
            const payload = {
                "search_field": "title",
                "query": q,
                "hide_xxx": true,
                "hide_unsafe": true,
                "categories": categories.length > 0 ? categories : undefined
            };

            const { data } = await requestHtml(CONFIG.KNABEN_API, { 
                method: 'POST', 
                data: payload, 
                timeout: CONFIG.TIMEOUT_API 
            });

            if (data?.hits && Array.isArray(data.hits)) {
                for (const h of data.hits) {
                    if (h.category && KNABEN_BLACKLIST.includes(parseInt(h.category))) continue;

                    let hash = h.hash;
                    if (!hash && h.magnetUrl) {
                        const match = h.magnetUrl.match(/urn:btih:([a-zA-Z0-9]+)/);
                        if (match) hash = match[1];
                    }
                    if (!hash) continue; 

                    hash = hash.toLowerCase();
                    if (seenHashes.has(hash)) continue; 
                    
                    if (isValidResult(h.title, options.allowEng) && 
                        checkYear(h.title, year, type) && 
                        isCorrectFormat(h.title, reqSeason, reqEpisode)) {

                        seenHashes.add(hash);
                        
                        allHits.push({
                            title: h.title,
                            magnet: h.magnetUrl || `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(h.title)}`,
                            size: bytesToSize(h.bytes),
                            sizeBytes: parseInt(h.bytes),
                            seeders: parseInt(h.seeders),
                            source: "Knaben"
                        });
                    }
                }
            }
            if (queries.length > 1) await new Promise(r => setTimeout(r, 100));

        } catch (e) {
            continue; 
        }
    }

    return allHits;
}

// --- UINDEX (VERSIONE AVANZATA CON CIRCUIT BREAKER) ---
async function searchUindex(title, year, type, reqSeason, reqEpisode, options = {}) {
    // 1. Global Circuit Breaker Check
    if (Date.now() < uindexCircuitBreakerUntil) {
        console.log(`⚠️ [UIndex] Circuit breaker active - skipping search.`);
        return [];
    }

    try {
        // 2. Mappatura Categorie UIndex
        let category = 0; // All
        if (type === 'movie') category = 1;
        else if (type === 'series' || type === 'tv') category = 2;
        else if (type === 'anime') category = 7;

        // 3. Preparazione Query
        let q = clean(title);
        // Per UIndex spesso conviene cercare generico e filtrare dopo per trovare le release ITA
        if (!options.allowEng && !q.toUpperCase().includes("ITA")) q += " ITA";

        const url = `https://uindex.org/search.php?search=${encodeURIComponent(q)}&c=${category}`;
        
        // 4. Request con gestione Timeout adattivo (simulazione logica user)
        const currentTimeout = uindexTimeoutCount === 0 ? UINDEX_TIMEOUT_FIRST : UINDEX_TIMEOUT_RETRY;
        
        const { data } = await requestHtml(url, { timeout: currentTimeout });
        
        // Reset timeout count on successful response logic
        if (data) uindexTimeoutCount = 0;
        else throw new Error("No Data");

        // 5. Parsing & Filtering
        const results = [];
        const rows = data.split(/<tr[^>]*>/gi).filter(row => row.includes('magnet:'));
        
        for (const row of rows) {
            const magnetMatch = row.match(/href=["'](magnet:[^"']+)["']/i);
            const magnet = magnetMatch ? magnetMatch[1].replace(/&amp;/g, '&') : null;
            
            // Estrazione nome approssimativa (UIndex non ha classi CSS pulite sempre)
            const nameMatch = row.match(/<td[^>]*><a[^>]*>([^<]+)/i);
            const name = nameMatch ? he.decode(nameMatch[1].trim()) : null;

            if (!magnet || !name) continue;

            // --- FILTRI AVANZATI (Strict ITA + Validazione) ---
            
            // a) Controllo Lingua (Strict)
            // Usa isValidResult che contiene già le regex ITA rigorose
            if (!isValidResult(name, options.allowEng)) {
                // Fallback check se isValidResult fallisce ma c'è "multi" o "ita" nascosto
                const strictIta = /\b(ita|italian|sub[.\s\-_]?ita|subita|ita[.\s\-_]?sub)\b/i.test(name);
                const strictMulti = /\b(multi|dual[.\s\-_]?audio)\b/i.test(name);
                if (!strictIta && !strictMulti) continue;
            }

            // b) Controllo Anno
            if (!checkYear(name, year, type)) continue;

            // c) Controllo Formato (SxxExx)
            if (!isCorrectFormat(name, reqSeason, reqEpisode)) continue;

            // d) Estrazione Size e Seeders (Best effort parsing HTML grezzo)
            let size = "??";
            let sizeBytes = 0;
            const sizeMatch = row.match(/<td[^>]*>([\d.,]+\s*[TGMK]B)<\/td>/i);
            if (sizeMatch) {
                size = sizeMatch[1];
                sizeBytes = parseSize(size);
            }

            let seeders = 0;
            // Cerca numeri in celle successive, spesso i seeders sono in verde o dopo la size
            const seedMatch = row.match(/<td[^>]*>.*?(\d+).*?<\/td>/g);
            if (seedMatch && seedMatch.length > 2) {
                // Solitamente è l'ultima o penultima colonna
                const seedText = seedMatch[seedMatch.length - 2] || "0"; 
                seeders = parseInt(seedText.replace(/[^0-9]/g, '')) || 0;
            }

            results.push({
                title: name,
                magnet,
                size,
                sizeBytes,
                seeders,
                source: "UIndex"
            });
        }

        return results;

    } catch (error) {
        // Circuit Breaker Logic
        uindexTimeoutCount++;
        if (uindexTimeoutCount >= 2) {
            uindexCircuitBreakerUntil = Date.now() + 30000; // 30 seconds break
        }
        return [];
    }
}

async function searchTPB(title, year, type, reqSeason, reqEpisode, options = {}) {
    try {
        let q = clean(title);
        if (!options.allowEng && !q.toUpperCase().includes("ITA")) q += " ITA";
        
        const { data } = await axios.get(`https://apibay.org/q.php?q=${encodeURIComponent(q)}&cat=${type==='tv'?0:200}`, { timeout: CONFIG.TIMEOUT_API });
        
        if (!Array.isArray(data) || data[0]?.id === '0') return [];

        return data.map(i => {
            if (isValidResult(i.name, options.allowEng) && checkYear(i.name, year, type) && isCorrectFormat(i.name, reqSeason, reqEpisode)) {
                return {
                    title: i.name,
                    magnet: `magnet:?xt=urn:btih:${i.info_hash}&dn=${encodeURIComponent(i.name)}`,
                    size: bytesToSize(i.size), sizeBytes: parseInt(i.size),
                    seeders: parseInt(i.seeders), source: "TPB"
                };
            }
            return null;
        }).filter(Boolean);
    } catch { return []; }
}

// --- LIME TORRENTS ---
async function searchLime(title, year, type, reqSeason, reqEpisode, options = {}) {
    try {
        let query = clean(title);
        if (!options.allowEng && !query.toUpperCase().includes("ITA")) query += " ITA";

        const baseUrl = "https://limetorrents.asia";
        const url = `${baseUrl}/search?q=${encodeURIComponent(query)}`;
        const { data } = await requestHtml(url);
        
        if (!data) return [];
        
        const $ = cheerio.load(data);
        const items = [];
        
        $('.table2 tr').each((i, row) => {
            if ($(row).find('th').length > 0) return;
            const titleEl = $(row).find('.tt-name a').last();
            const name = titleEl.text().trim();
            const relUrl = titleEl.attr('href');
            const size = $(row).find('td').eq(2).text().trim();
            const seeders = parseInt($(row).find('td').eq(3).text().trim()) || 0;
            
            if (name && relUrl && isValidResult(name, options.allowEng) && checkYear(name, year, type) && isCorrectFormat(name, reqSeason, reqEpisode)) {
                items.push({ title: name, url: `${baseUrl}${relUrl}`, size, seeders });
            }
        });

        const limit = pLimit(5);
        return (await Promise.all(items.slice(0, 10).map(item => limit(async () => {
            try {
                const { data: d } = await requestHtml(item.url);
                const $$ = cheerio.load(d);
                const magnet = $$('a[href^="magnet:"]').first().attr('href');
                if (magnet) return { 
                    title: item.title, 
                    magnet, 
                    size: item.size, 
                    sizeBytes: parseSize(item.size), 
                    seeders: item.seeders, 
                    source: "LimeTorrents" 
                };
            } catch {}
            return null;
        })))).filter(Boolean);
    } catch { return []; }
}

// --- TORRENTZ2 (VERSIONE DRAGNET V3) ---
async function searchTorrentz2(title, year, type, reqSeason, reqEpisode, options = {}) {
    try {
        let baseQuery = clean(title);
        if (!options.allowEng && !baseQuery.toUpperCase().includes("ITA")) baseQuery += " ITA";
        
        const cleanQuery = baseQuery.replace(/[^a-zA-Z0-9\s]/g, ' ').trim().replace(/\s+/g, '+');
        const url = `https://torrentz2.nz/search?q=${cleanQuery}`;

        const html = await cloudscraper.get(url);
        if (!html) return [];

        const $ = cheerio.load(html);
        const results = [];

        $('a[href^="magnet:"]').each((i, el) => {
            const magnet = $(el).attr('href');
            const container = $(el).closest('div.row, tr, div.card, div.border-bottom');

            let extractedTitle = "";
            if (container.length) {
                extractedTitle = container.find('h5, h6, .title, a[href*="/torrent/"]').first().text().trim();
                if (!extractedTitle) {
                    extractedTitle = container.find('a').not('[href^="magnet:"]').first().text().trim();
                }
            }
            if (!extractedTitle) {
                const prevLink = $(el).parent().find('a').not('[href^="magnet:"]').first().text().trim();
                if (prevLink) extractedTitle = prevLink;
            }

            if (!extractedTitle) return;
            extractedTitle = he.decode(extractedTitle);

            if (isValidResult(extractedTitle, options.allowEng) && 
                checkYear(extractedTitle, year, type) && 
                isCorrectFormat(extractedTitle, reqSeason, reqEpisode)) {

                const textData = container.text() || $(el).parent().text();
                const sizeMatch = textData.match(/(\d+[.,]\d+)\s*(TB|GB|MB|KB)/i);
                const size = sizeMatch ? sizeMatch[0] : "??";

                let seeders = 0;
                const seedMatch = textData.match(/(?:seeds:|S:|seminatrici)\s*(\d+)/i);
                if (seedMatch) {
                    seeders = parseInt(seedMatch[1]);
                } else {
                    const greenText = container.find('.text-success, .green, span[style*="green"]').text();
                    const greenNum = greenText.match(/(\d+)/);
                    if (greenNum) seeders = parseInt(greenNum[1]);
                }

                results.push({
                    title: extractedTitle,
                    magnet,
                    size,
                    sizeBytes: parseSize(size),
                    seeders,
                    source: "Torrentz2"
                });
            }
        });

        return results;
    } catch (e) {
        return [];
    }
}

// --- RARBG SCRAPER ---
async function searchRARBG(title, year, type, reqSeason, reqEpisode, options = {}) {
    const RARBG_MIRRORS = [
        "https://rargb.to",
        "https://www2.rarbggo.to",
        "https://www.rarbgproxy.to",
        "https://www.proxyrarbg.to"
    ];

    let query = clean(title);
    if (!options.allowEng && !query.toUpperCase().includes("ITA")) query += " ITA";

    // Prova i mirror sequenzialmente
    for (const mirror of RARBG_MIRRORS) {
        try {
            const searchUrl = `${mirror}/search/?search=${encodeURIComponent(query)}`;
            // Usiamo requestHtml per beneficiare di Cloudscraper se necessario
            const { data } = await requestHtml(searchUrl, { timeout: 8000 });
            
            if (!data) continue;

            const $ = cheerio.load(data);
            const candidates = [];

            $('table.lista2 tr').each((i, row) => {
                const tds = $(row).find('td');
                if (tds.length < 5) return;

                const linkTag = tds.eq(1).find('a').first();
                const name = linkTag.text().trim() || linkTag.attr('title');
                let detailHref = linkTag.attr('href');

                if (!name || !detailHref) return;

                if (!detailHref.startsWith('http')) {
                    detailHref = mirror + (detailHref.startsWith('/') ? '' : '/') + detailHref;
                }

                // Filtri
                if (isValidResult(name, options.allowEng) && 
                    checkYear(name, year, type) && 
                    isCorrectFormat(name, reqSeason, reqEpisode)) {
                    
                    const sizeStr = tds.eq(3).text().trim();
                    const seeders = parseInt(tds.eq(4).text().trim()) || 0;

                    candidates.push({
                        name,
                        detailUrl: detailHref,
                        size: sizeStr,
                        seeders
                    });
                }
            });

            if (candidates.length === 0) continue; // Prova prossimo mirror

            // Recupera magnet in parallelo (max 15 items per evitare ban)
            const limit = pLimit(5);
            const processList = candidates
                .sort((a, b) => b.seeders - a.seeders)
                .slice(0, 15);

            const results = await Promise.all(processList.map(c => limit(async () => {
                try {
                    const { data: detailHtml } = await requestHtml(c.detailUrl, { 
                        timeout: 5000,
                        headers: { 'Referer': mirror + '/' }
                    });
                    
                    if (!detailHtml) return null;
                    const $$ = cheerio.load(detailHtml);
                    
                    let magnet = $$('a[href^="magnet:"]').first().attr('href');
                    
                    // Fallback regex se il link non è diretto
                    if (!magnet) {
                         const match = detailHtml.match(/magnet:\?xt=urn:btih:[a-zA-Z0-9]+[^"'\s]*/);
                         if (match) magnet = match[0];
                    }

                    if (magnet) {
                        return {
                            title: c.name,
                            magnet,
                            size: c.size,
                            sizeBytes: parseSize(c.size),
                            seeders: c.seeders,
                            source: "RARBG"
                        };
                    }
                } catch {}
                return null;
            })));

            const finalResults = results.filter(Boolean);
            if (finalResults.length > 0) return finalResults; // Trovati risultati validi, esci
            
        } catch (e) {
            // Continua col prossimo mirror in caso di errore
            continue; 
        }
    }
    return [];
}

// --- IL CORSARO VIOLA (STREMIO ADDON) - VERSIONE BLINDATA NO-ICV ---
async function searchIlCorsaroViola(title, year, type, reqSeason, reqEpisode, options = {}) {
    // Richiede obbligatoriamente ID IMDB
    if (!options.imdbId) return [];

    const CONFIG_BASE = "eyJ0bWRiX2tleSI6IjU0NjJmNzg0NjlmM2Q4MGJmNTIwMTY0NTI5NGMxNmU0IiwidXNlX2NvcnNhcm9uZXJvIjp0cnVlLCJ1c2VfdWluZGV4Ijp0cnVlLCJ1c2Vfa25hYmVuIjp0cnVlLCJ1c2VfdG9ycmVudGdhbGF4eSI6ZmFsc2UsInVzZV90b3JyZW50aW8iOnRydWUsInVzZV9tZWRpYWZ1c2lvbiI6ZmFsc2UsInVzZV9jb21ldCI6ZmFsc2UsInVzZV9yYXJiZyI6ZmFsc2UsImZ1bGxfaXRhIjp0cnVlLCJkYl9vbmx5IjpmYWxzZX0=";
    const BASE_URL = `https://ilcorsaroviola-icv.hf.space/${CONFIG_BASE}`;

    let endpoint = "";
    if (type === 'movie') {
        endpoint = `stream/movie/${options.imdbId}.json`;
    } else if (type === 'series' || type === 'tv') {
        const s = reqSeason || 1;
        const e = reqEpisode || 1;
        const id = options.imdbId.includes(':') ? options.imdbId : `${options.imdbId}:${s}:${e}`;
        endpoint = `stream/series/${id}.json`;
    } else {
        return [];
    }

    try {
        const { data } = await axios.get(`${BASE_URL}/${endpoint}`, { timeout: 6000 });
        if (!data || !data.streams) return [];

        return data.streams.map(stream => {
            const metaText = stream.title || "";
            const lines = metaText.split('\n');
            const firstLine = lines[0].trim(); // Titolo pulito

            // 1. Estrazione Seeders
            const seedMatch = metaText.match(/(?:👤|S:|Seeders:)\s*(\d+)/i);
            const seeders = seedMatch ? parseInt(seedMatch[1]) : 0;

            // 2. Estrazione Size
            const sizeMatch = metaText.match(/💾\s*([\d.,]+)\s*(TB|GB|MB|KB)/i);
            const sizeStr = sizeMatch ? sizeMatch[0].replace('💾', '').trim() : "??";

            // 3. Estrazione "Surgical" della Fonte (Logica Anti-ICV)
            let realSource = "";

            // Tentativo A: Cerca provider esplicito (es. ⚙️ 1337x)
            const providerLine = lines.find(l => l.includes('⚙️') || l.match(/Source:/i));
            if (providerLine) {
                // Prende la parola dopo l'icona
                let raw = providerLine.replace(/⚙️|Source:/gi, '').trim().split(' ')[0];
                // Se la parola estratta NON è ICV, usala
                if (raw && !raw.toUpperCase().includes("ICV") && !raw.toUpperCase().includes("CORSAROVIOLA")) {
                    realSource = raw;
                }
            }

            // Tentativo B: Cerca tag [Provider] nel titolo
            if (!realSource) {
                const tagMatch = firstLine.match(/^\[(.*?)\]/);
                if (tagMatch) {
                    let tag = tagMatch[1];
                    if (!tag.toUpperCase().includes("ICV")) realSource = tag;
                }
            }

            // Tentativo C: Usa il nome dello stream, ma solo se sicuro
            if (!realSource && stream.name) {
                let sName = stream.name;
                if (!sName.toUpperCase().includes("ICV") && !sName.toUpperCase().includes("CORSARO VIOLA")) {
                    realSource = sName;
                }
            }

            // 4. FIREWALL FINALE (Sicurezza 100%)
            // Se ancora non abbiamo una fonte, o se per assurdo contiene ICV, forziamo "Torrent"
            if (!realSource || realSource.toUpperCase().includes("ICV")) {
                realSource = "Torrent"; 
            }

            // Pulizia finale caratteri speciali
            realSource = realSource.replace(/[^a-zA-Z0-9\-\.]/g, '');

            // 5. Estrazione Magnet
            let magnet = stream.url;
            if (!magnet && stream.infoHash) {
                magnet = `magnet:?xt=urn:btih:${stream.infoHash}&dn=${encodeURIComponent(firstLine)}`;
            }
            
            if (!magnet || !magnet.startsWith('magnet:')) return null;

            return {
                title: firstLine,
                magnet,
                size: sizeStr,
                sizeBytes: parseSize(sizeStr),
                seeders,
                source: realSource // Qui è IMPOSSIBILE che ci sia "ICV"
            };
        }).filter(Boolean);
    } catch (e) {
        return [];
    }
}

// --- MAGNETDL API ---
async function searchMagnetDL(title, year, type, reqSeason, reqEpisode, options = {}) {
    try {
        let query = clean(title);
        if (!options.allowEng && !query.toUpperCase().includes("ITA")) query += " ITA";

        // Mappatura categorie in base al codice sorgente MagnetDL (201=Movie, 205=TV)
        let cat = '';
        if (type === 'movie') cat = '201';
        else if (type === 'tv' || type === 'series') cat = '205';

        // URL proxy/API derivato dal codice sorgente
        const baseUrl = "https://magnetdl.homes";
        const apiUrl = `${baseUrl}/api.php?url=/q.php?q=${encodeURIComponent(query)}${cat ? '&cat=' + cat : ''}`;

        const { data } = await requestHtml(apiUrl, { 
            timeout: 6000,
            headers: {
                'Accept': 'application/json,text/plain,*/*'
            }
        });

        if (!data) return [];
        
        // Parsing manuale se arriva stringa JSON
        let items = data;
        if (typeof data === 'string') {
            try { items = JSON.parse(data); } catch { return []; }
        }

        if (!Array.isArray(items)) return [];

        return items.map(item => {
            if (!item.info_hash || !item.name) return null;

            // Filtri standard engines.js
            if (isValidResult(item.name, options.allowEng) && 
                checkYear(item.name, year, type) && 
                isCorrectFormat(item.name, reqSeason, reqEpisode)) {

                return {
                    title: item.name,
                    magnet: `magnet:?xt=urn:btih:${item.info_hash.toLowerCase()}&dn=${encodeURIComponent(item.name)}`,
                    size: bytesToSize(parseInt(item.size) || 0),
                    sizeBytes: parseInt(item.size) || 0,
                    seeders: parseInt(item.seeders) || 0,
                    source: "MagnetDL"
                };
            }
            return null;
        }).filter(Boolean);

    } catch (e) {
        return [];
    }
}

// --- 1337X JSON API ---
async function search1337x(title, year, type, reqSeason, reqEpisode, options = {}) {
    try {
        let query = clean(title);
        if (!options.allowEng && !query.toUpperCase().includes("ITA")) query += " ITA";

        const baseUrl = "https://1337x.bz";
        const limitPages = 2; // Scansiona prime 2 pagine max
        const requests = [];

        // Genera richieste per le pagine
        for (let page = 1; page <= limitPages; page++) {
            const url = page === 1
                ? `${baseUrl}/get-posts/keywords:${encodeURIComponent(query)}:format:json:ncategory:XXX/`
                : `${baseUrl}/get-posts/keywords:${encodeURIComponent(query)}:format:json:ncategory:XXX/?page=${page}`;
            
            requests.push(requestHtml(url, {
                timeout: 5000,
                headers: {
                    'Accept': 'application/json, text/plain, */*',
                    'Accept-Language': 'en-US,en;q=0.9',
                    'Referer': `${baseUrl}/home/`
                }
            }));
        }

        const responses = await Promise.allSettled(requests);
        let items = [];

        for (const res of responses) {
            if (res.status === 'fulfilled' && res.value.data && Array.isArray(res.value.data.results)) {
                items = items.concat(res.value.data.results);
            }
        }

        return items.map(item => {
            // Estrazione hash
            let infoHash = item.h; 
            if (!infoHash && item.pk) {
                infoHash = String(item.pk).replace(/[^A-Za-z0-9]/g, '').toLowerCase();
            }
            if (!infoHash || infoHash.length < 40) return null;

            const name = item.n || 'Unknown';
            const sizeBytes = parseInt(item.s) || 0;
            const seeders = parseInt(item.se) || 0;

            // Filtri specifici per 1337x + Filtri ITA
            // Usa titleMatchesQuery per maggiore precisione sull'anno se presente
            if (titleMatchesQuery(name, query) &&
                isValidResult(name, options.allowEng) && 
                checkYear(name, year, type) && 
                isCorrectFormat(name, reqSeason, reqEpisode)) {

                return {
                    title: name,
                    magnet: `magnet:?xt=urn:btih:${infoHash.toLowerCase()}&dn=${encodeURIComponent(name)}`,
                    size: bytesToSize(sizeBytes),
                    sizeBytes: sizeBytes,
                    seeders: seeders,
                    source: "1337x"
                };
            }
            return null;
        }).filter(Boolean);

    } catch (e) {
        return [];
    }
}

// ==========================================
//  MAIN AGGREGATOR
// ==========================================

const ACTIVE_ENGINES = [
    searchCorsaro,
    searchKnaben, // Versione Avanzata
    searchTPB,
    searchUindex, // Versione Avanzata con Circuit Breaker
    searchLime,       
    searchTorrentz2, // Versione Dragnet V3
    searchRARBG,
    searchIlCorsaroViola,
    searchMagnetDL,
    search1337x
];

async function searchMagnet(title, year, type, imdbId, options = {}) {
    const { season: reqSeason, episode: reqEpisode } = imdbId ? 
        (imdbId.split(':').length > 2 ? { season: parseInt(imdbId.split(':')[1]), episode: parseInt(imdbId.split(':')[2]) } : {}) 
        : {};

    const searchOpts = { allowEng: false, imdbId, ...options };
    
    // 1. Esecuzione Parallela Motori Standard
    const promises = ACTIVE_ENGINES.map(engine => 
        withTimeout(engine(title, year, type, reqSeason, reqEpisode, searchOpts), CONFIG.TIMEOUT).catch(() => [])
    );

    const resultsRaw = await Promise.allSettled(promises);
    let allResults = resultsRaw.map(r => r.status === 'fulfilled' ? r.value : []).flat();

    // 2. Deduplica per Hash
    const seenHashes = new Set();
    let uniqueResults = [];
    allResults.forEach(r => {
        const hashMatch = r.magnet.match(/btih:([a-f0-9]{40})/i);
        const hash = hashMatch ? hashMatch[1].toLowerCase() : null;
        if (hash && !seenHashes.has(hash)) {
            seenHashes.add(hash);
            uniqueResults.push(r);
        }
    });

    // 4. Ordinamento e Trackers
    return uniqueResults
        .sort((a, b) => b.seeders - a.seeders)
        .slice(0, 50)
        .map(r => {
            if (!r.magnet.includes("tr=")) {
                r.magnet += "&" + CONFIG.TRACKERS.map(t => `tr=${encodeURIComponent(t)}`).join('&');
            }
            return r;
        });
}

// Funzione Update Trackers (Silent)
async function updateTrackers() {
    try {
        const { data } = await axios.get("https://ngosang.github.io/trackerslist/trackers_best.txt", { timeout: 3000 });
        if(data) CONFIG.TRACKERS = data.split('\n').filter(l => l.trim());
    } catch {}
}

module.exports = { searchMagnet, updateTrackers, CONFIG, requestHtml };
