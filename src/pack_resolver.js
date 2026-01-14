/**
 * 🦑 LEVIATHAN PACK RESOLVER (ANTI-BAN EDITION V2)
 * ------------------------------------------------
 * Integra la logica robusta per evitare blocchi API.
 * Scansiona, mappa e pulisce.
 */

const axios = require('axios');

// Estensioni video supportate
const VIDEO_EXTENSIONS = /\.(mkv|mp4|avi|mov|wmv|flv|webm|m4v|ts|m2ts|mpg|mpeg)$/i;

// ==========================================
// 🛠️ UTILITIES & RETRY LOGIC
// ==========================================

function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

/**
 * Wrapper per richieste HTTP con Retry automatico e gestione Rate Limit (429)
 */
async function apiRequest(method, url, headers, data = null, timeout = 30000) {
    let attempt = 0;
    const maxAttempts = 5; // Aumentati i tentativi

    while (attempt < maxAttempts) {
        try {
            const config = {
                method,
                url,
                headers,
                timeout,
                data
            };
            const response = await axios(config);
            return response.data;
        } catch (error) {
            const status = error.response?.status;
            const errMsg = error.message;

            // Se errore fatale (auth), esci
            if (status === 401 || status === 403) {
                console.error(`❌ [API] Auth Error (${status}): Check .env key`);
                return null;
            }

            // Se Rate Limit (429) o Errore Server (5xx), aspetta e riprova
            if (status === 429 || status >= 500 || error.code === 'ECONNRESET') {
                // Calcolo attesa esponenziale: 5s, 10s, 15s, 20s...
                const waitTime = (attempt + 1) * 5000; 
                
                // Usiamo console.log invece di warn per evitare che il worker lo segni come ERRORE rosso
                console.log(`⏳ [API] Limit (${status}). Pausa tattica ${waitTime/1000}s (Tentativo ${attempt + 1}/${maxAttempts})...`);
                
                await sleep(waitTime);
                attempt++;
                continue;
            }

            // Altri errori
            console.error(`❌ [API] Request Failed: ${errMsg}`);
            return null;
        }
    }
    console.error(`❌ [API] Falliti tutti i ${maxAttempts} tentativi.`);
    return null;
}

// ==========================================
// 🧠 PARSING INTELLIGENTE
// ==========================================

const SMART_EPISODE_PATTERNS = [
    { pattern: /[sS](\d{1,2})[eE](\d{1,3})/, extract: (m) => ({ season: parseInt(m[1]), episode: parseInt(m[2]) }) },
    { pattern: /(?<!\w)(\d{1,2})[xX](\d{1,3})(?!\w)/, extract: (m) => ({ season: parseInt(m[1]), episode: parseInt(m[2]) }) },
    { pattern: /[sS]eason\s*(\d{1,2}).*?[eE]pisode\s*(\d{1,3})/i, extract: (m) => ({ season: parseInt(m[1]), episode: parseInt(m[2]) }) },
    { pattern: /[sS]tagione\s*(\d{1,2}).*?[eE]pisodio\s*(\d{1,3})/i, extract: (m) => ({ season: parseInt(m[1]), episode: parseInt(m[2]) }) },
    { pattern: /[^a-z]E(\d{1,3})[^0-9]/i, extract: (m, defaultSeason) => ({ season: defaultSeason, episode: parseInt(m[1]) }) },
];

function parseSeasonEpisode(filename, defaultSeason = 1) {
    for (const { pattern, extract } of SMART_EPISODE_PATTERNS) {
        const match = filename.match(pattern);
        if (match) {
            return extract(match, defaultSeason);
        }
    }
    return null;
}

function extractSeasonFromPackTitle(torrentTitle) {
    const patterns = [
        /[sS](\d{1,2})(?![eExX\d])/,
        /[sS]eason\s*(\d{1,2})/i,
        /[sS]tagione\s*(\d{1,2})/i,
    ];
    for (const pattern of patterns) {
        const match = torrentTitle.match(pattern);
        if (match) return parseInt(match[1]);
    }
    return null;
}

function isSeasonPack(torrentTitle) {
    const singleEpisodePattern = /[sS]\d{1,2}[eExX]\d{1,3}(?!\s*[-–—]\s*[eExX]?\d)/;
    if (singleEpisodePattern.test(torrentTitle)) return false;

    const packPatterns = [
        /[sS]\d{1,2}(?![eExX])/,
        /[sS]eason\s*\d+(?!\s*[eE]pisode)/i,
        /[sS]tagione\s*\d+(?!\s*[eE]pisodio)/i,
        /\b(?:complete|completa|full)\b/i,
        /\[?(?:S\d+)?\s*(?:E\d+-E?\d+|\d+-\d+)\\]?/,
    ];
    return packPatterns.some(pattern => pattern.test(torrentTitle));
}

// ==========================================
// ☁️ CLOUD INTERFACE (Real-Debrid / Torbox)
// ==========================================

async function fetchFilesFromRealDebrid(infoHash, rdKey) {
    const baseUrl = 'https://api.real-debrid.com/rest/1.0';
    const headers = { 'Authorization': `Bearer ${rdKey}` };

    // console.log(`🦑 [RD] Scan Hash: ${infoHash.substring(0, 8)}...`);

    // 1. Aggiungi Magnet
    const addData = new URLSearchParams();
    addData.append('magnet', `magnet:?xt=urn:btih:${infoHash}`);
    
    const addRes = await apiRequest('POST', `${baseUrl}/torrents/addMagnet`, headers, addData);
    
    if (!addRes || !addRes.id) return null; // Fallito silenziosamente (già loggato da apiRequest)

    const torrentId = addRes.id;

    // 2. Ottieni Info File
    const infoRes = await apiRequest('GET', `${baseUrl}/torrents/info/${torrentId}`, headers);

    if (!infoRes || !infoRes.files) {
        // Tentativo pulizia se info fallisce
        await apiRequest('DELETE', `${baseUrl}/torrents/delete/${torrentId}`, headers);
        return null;
    }

    // 3. Mappa i file
    const files = infoRes.files.map(f => ({
        id: f.id,
        path: f.path,
        bytes: f.bytes,
        selected: f.selected
    }));

    // 4. Pulizia Immediata
    // console.log(`🧹 [RD] Cleanup ID ${torrentId}...`);
    await apiRequest('DELETE', `${baseUrl}/torrents/delete/${torrentId}`, headers);

    return { torrentId, files };
}

async function fetchFilesFromTorbox(infoHash, torboxKey) {
    const baseUrl = 'https://api.torbox.app/v1/api';
    const headers = { 'Authorization': `Bearer ${torboxKey}` };

    // 1. Create
    const addRes = await apiRequest('POST', `${baseUrl}/torrents/createtorrent`, headers, { 
        magnet: `magnet:?xt=urn:btih:${infoHash}` 
    });

    if (!addRes?.data?.torrent_id) return null;
    const torrentId = addRes.data.torrent_id;

    await sleep(2000); 

    // 2. Info
    const listRes = await apiRequest('GET', `${baseUrl}/torrents/mylist?id=${torrentId}`, headers);
    const torrent = listRes?.data?.find(t => t.id === torrentId);
    
    // 3. Cleanup
    await apiRequest('GET', `${baseUrl}/torrents/controltorrent`, headers, null, 10000, {
        params: { torrent_id: torrentId, operation: 'delete' }
    });

    if (!torrent || !torrent.files) return null;

    const files = torrent.files.map((f, idx) => ({
        id: idx,
        path: f.name,
        bytes: f.size,
        selected: 1
    }));

    return { torrentId, files };
}

// ==========================================
// 📦 CORE RESOLVER
// ==========================================

async function resolveSeriesPackFile(infoHash, config, seriesImdbId, season, episode, dbHelper) {
    // 1. Controllo Cache Locale
    if (dbHelper?.searchEpisodeFiles) {
        try {
            const dbFiles = await dbHelper.searchEpisodeFiles(seriesImdbId, season, episode);
            const matchingFile = dbFiles.find(f => f.info_hash === infoHash);
            if (matchingFile) {
                return {
                    fileIndex: matchingFile.file_index,
                    fileName: matchingFile.file_title,
                    fileSize: matchingFile.file_size,
                    source: 'leviathan_cache'
                };
            }
        } catch (e) { /* ignore */ }
    }

    // 2. Scansione Cloud
    let scanResult = null;
    if (config.rd_key) scanResult = await fetchFilesFromRealDebrid(infoHash, config.rd_key);
    else if (config.torbox_key) scanResult = await fetchFilesFromTorbox(infoHash, config.torbox_key);

    if (!scanResult || !scanResult.files) return null;

    // 3. Analisi
    const videoFiles = scanResult.files.filter(f => VIDEO_EXTENSIONS.test(f.path));
    const toIndex = [];

    for (const file of videoFiles) {
        const filename = file.path.split('/').pop(); 
        const parsed = parseSeasonEpisode(filename, season);

        if (parsed && parsed.season === season) {
            toIndex.push({
                info_hash: infoHash,
                file_index: file.id,
                title: filename,
                size: file.bytes,
                imdb_id: seriesImdbId,
                imdb_season: parsed.season,
                imdb_episode: parsed.episode
            });
        }
    }

    // 4. Salvataggio DB
    if (toIndex.length > 0 && dbHelper?.insertEpisodeFiles) {
        await dbHelper.insertEpisodeFiles(toIndex);
        // Log ridotto per pulizia dashboard
        // console.log(`💾 [DB] Mappati ${toIndex.length} ep.`);
    }

    const target = toIndex.find(f => f.imdb_episode === episode);
    
    if (target) {
        return {
            fileIndex: target.file_index,
            fileName: target.title,
            fileSize: target.size,
            source: 'cloud_scan'
        };
    }

    return null;
}

module.exports = {
    resolveSeriesPackFile,
    isSeasonPack,
    extractSeasonFromPackTitle
};
