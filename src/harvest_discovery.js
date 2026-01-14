const axios = require('axios');
require('dotenv').config();
const { saveTorrentsBatch } = require('./database');

// ==========================================
// ⚙️ CONFIGURAZIONE
// ==========================================
const TMDB_KEY = process.env.TMDB_KEY;
const RD_KEY = process.env.RD_KEY || '';
const PAGES_TO_SCAN = 15; 
const DELAY_MS = 4500;    

const TORRENTIO_BASE = `https://torrentio.strem.fun/providers=eztv,rarbg,1337x,thepiratebay,kickasstorrents,torrentgalaxy,nyaasi,ilcorsaronero%7Clanguage=italian%7Climit=10%7Cdebridoptions=nodownloadlinks%7Crealdebrid=${RD_KEY}`;

// --- UTILS ---
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

// Verifica se la data è nel futuro
function isFutureDate(dateStr) {
    if (!dateStr) return false;
    return new Date(dateStr) > new Date();
}

// 🔥 REGEX ITA DEFINITIVA
function isItalianStrict(title) {
    if (!title) return false;
    return /(?:^|[^a-z])(ita|italian|sub[.\s-_]?ita)(?:$|[^a-z])/i.test(title);
}

function extractOriginalProvider(text) {
    if (!text) return 'Torrentio';
    const knownProviders = ["ilCorSaRoNeRo", "Corsaro", "1337x", "TorrentGalaxy", "TGX", "RARBG", "EZTV", "Nyaa", "TPB", "KickAss", "YTS"];
    for (const provider of knownProviders) {
        if (text.toLowerCase().includes(provider.toLowerCase())) return provider;
    }
    return 'Generic';
}

function parseTorrentioStream(stream) {
    if (!stream || !stream.infoHash) return null;
    
    const fullText = `${stream.title || ''} ${stream.name || ''} ${stream.behaviorHints?.filename || ''}`;
    const isIta = isItalianStrict(fullText);

    let seeders = 0;
    const seedMatch = fullText.match(/👤\s*(\d+)|\[⚙ (\d+)\]/);
    if (seedMatch) seeders = parseInt(seedMatch[1] || seedMatch[2]);
    
    let sizeBytes = 0;
    const sizeMatch = fullText.match(/(\d+(\.\d+)?\s?(GB|MB|KB))/i);
    if (sizeMatch) {
        let val = parseFloat(sizeMatch[1]);
        if (sizeMatch[0].toUpperCase().includes('GB')) val *= 1024 ** 3;
        else if (sizeMatch[0].toUpperCase().includes('MB')) val *= 1024 ** 2;
        sizeBytes = Math.round(val);
    }
    
    return {
        rejected: !isIta, 
        originalText: fullText, 
        title: stream.title || stream.name, 
        magnet: `magnet:?xt=urn:btih:${stream.infoHash}`,
        sizeBytes: sizeBytes,
        seeders: seeders,
        source: extractOriginalProvider(fullText),
        infoHash: stream.infoHash.toLowerCase()
    };
}

async function searchTorrentio(tmdbId, imdbId, type, title) {
    try {
        const path = `${type === 'movie' ? 'movie' : 'series'}/${imdbId}`;
        const url = `${TORRENTIO_BASE}/stream/${path}.json`;
        
        const { data } = await axios.get(url, { timeout: 15000 });
        const rawStreams = data.streams || [];
        
        const processedStreams = rawStreams.map(parseTorrentioStream).filter(Boolean);
        
        const goodStreams = processedStreams.filter(s => !s.rejected);
        
        if (goodStreams.length > 0) {
            const toSave = goodStreams.map(({ rejected, originalText, ...keep }) => keep);
            await saveTorrentsBatch(toSave, { tmdb_id: tmdbId, imdb_id: imdbId, type: type });
            
            const uniqueProviders = [...new Set(toSave.map(s => s.source))];
            console.log(`✅ [${type === 'movie' ? 'FILM' : 'TV'}] ${title.substring(0, 20)}..: +${toSave.length} ITA | Fonti: ${uniqueProviders.join(', ')}`);
            return true;
        } else {
            // Non logghiamo nulla se è vuoto per pulire la console
            // console.log(`💨 [SKIP] ${title.substring(0, 20)}..: Nessun risultato ITA.`);
            return false;
        }
    } catch (e) { 
        // Mostriamo il vero errore (es. 404 o timeout)
        const errMsg = e.response ? `HTTP ${e.response.status}` : e.message;
        console.log(`❌ [ERR] ${title.substring(0, 20)}..: ${errMsg}`);
        return false; 
    }
}

async function getImdbId(tmdbId, type) {
    try {
        const url = `https://api.themoviedb.org/3/${type}/${tmdbId}/external_ids?api_key=${TMDB_KEY}`;
        const { data } = await axios.get(url);
        return data.imdb_id;
    } catch (e) { return null; }
}

async function startDiscovery() {
    console.log("🌍 AVVIO DISCOVERY INTELLIGENTE (Skip Futuri)...");

    const endpoints = [
        { url: 'movie/popular', type: 'movie', label: '🔥 Film Popolari' },
        { url: 'movie/now_playing', type: 'movie', label: '🍿 Film al Cinema' },
        { url: 'tv/popular', type: 'tv', label: '🔥 Serie Popolari' },
        { url: 'tv/top_rated', type: 'tv', label: '⭐ Serie Top Rated' }
    ];

    for (const cat of endpoints) {
        console.log(`\n📂 CATEGORIA: ${cat.label}`);
        
        for (let page = 1; page <= PAGES_TO_SCAN; page++) {
            console.log(`   📄 Pagina ${page}/${PAGES_TO_SCAN}...`);
            try {
                const url = `https://api.themoviedb.org/3/${cat.url}?api_key=${TMDB_KEY}&language=it-IT&page=${page}`;
                const { data } = await axios.get(url);
                
                for (const item of data.results || []) {
                    const title = item.title || item.name || "Sconosciuto";
                    
                    // 1. CHECK DATA FUTURA (Salta Avatar 3, Zootropolis 2, ecc.)
                    const releaseDate = item.release_date || item.first_air_date;
                    if (isFutureDate(releaseDate)) {
                        console.log(`🔮 [FUTURO] ${title.substring(0, 25)}..: Non ancora uscito. Skip.`);
                        continue;
                    }

                    const imdbId = await getImdbId(item.id, cat.type);
                    if (!imdbId) continue;
                    
                    await searchTorrentio(item.id, imdbId, cat.type, title);
                    await sleep(DELAY_MS);
                }
            } catch (e) { console.error(`❌ Errore API TMDB Pagina ${page}: ${e.message}`); }
        }
    }
    console.log("🏁 DISCOVERY COMPLETATA.");
}

startDiscovery();
