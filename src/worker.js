const { spawn } = require('child_process');
const path = require('path');
const axios = require('axios');
require('dotenv').config(); 
const { saveTorrentsBatch, query } = require('./database');
const { getDetails } = require('./tmdb');

// STATO GLOBALE
const state = {
    isRunning: false,
    currentStatus: "IDLE",
    logs: []
};

let activeChild = null;

// ==========================================
// ⚙️ CONFIGURAZIONE TORRENTIO + DEBRID
// ==========================================
const RD_KEY = process.env.RD_KEY || ''; 
const TORRENTIO_BASE = `https://torrentio.strem.fun/providers=eztv,rarbg,1337x,thepiratebay,kickasstorrents,torrentgalaxy,nyaasi,ilcorsaronero%7Clanguage=italian%7Climit=10%7Cdebridoptions=nodownloadlinks%7Crealdebrid=${RD_KEY}`;

const EXTERNAL_ADDONS = {
    torrentio: {
        baseUrl: TORRENTIO_BASE, 
        timeout: 15000 // 15s timeout
    }
};

// --- LOGGING SYSTEM ---
function addLog(message) {
    const timestamp = new Date().toLocaleTimeString('it-IT');
    state.logs.unshift(`[${timestamp}] ${message}`);
    if (state.logs.length > 100) state.logs.pop();
    console.log(`[WORKER] ${message}`);
}

// --- UTILS (Logica STRICT ITA + Fonti) ---
function isItalianStrict(title) {
    if (!title) return false;
    // Regex rigorosa: deve contenere ITA, Italian o Sub ITA
    return /\b(ita|italian|sub[.\s]?ita)\b/i.test(title);
}

function extractOriginalProvider(text) {
    if (!text) return 'Torrentio';
    const knownProviders = ["ilCorSaRoNeRo", "Corsaro", "1337x", "TorrentGalaxy", "TGX", "RARBG", "EZTV", "Nyaa", "TPB", "KickAss", "YTS", "HorribleSubs"];
    for (const provider of knownProviders) {
        if (text.toLowerCase().includes(provider.toLowerCase())) return provider;
    }
    return 'Generic';
}

function parseTorrentioStream(stream) {
    if (!stream || !stream.infoHash) return null;
    const fullText = `${stream.title || ''} ${stream.name || ''} ${stream.behaviorHints?.filename || ''}`;
    
    // ⛔ BLOCCO DOGANALE: Se non c'è ITA, via.
    if (!isItalianStrict(fullText)) return null;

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
        title: stream.title || stream.name, 
        magnet: `magnet:?xt=urn:btih:${stream.infoHash}`,
        sizeBytes: sizeBytes,
        seeders: seeders,
        source: extractOriginalProvider(fullText), // Salviamo la fonte
        infoHash: stream.infoHash.toLowerCase()
    };
}

async function fetchFromTorrentio(item, season = null, episode = null) {
    const label = item.type === 'movie' ? `Film` : `S${season}`;
    try {
        let path = `${item.type === 'movie' ? 'movie' : 'series'}/${item.imdb_id}`;
        if (season) path += `:${season}${episode ? `:${episode}` : ''}`;

        const url = `${EXTERNAL_ADDONS.torrentio.baseUrl}/stream/${path}.json`;
        const { data } = await axios.get(url, { timeout: EXTERNAL_ADDONS.torrentio.timeout });
        
        const streams = (data.streams || []).map(parseTorrentioStream).filter(Boolean);
        
        if (streams.length > 0) {
            await saveTorrentsBatch(streams, { 
                tmdb_id: item.tmdb_id, 
                imdb_id: item.imdb_id, 
                type: item.type 
            });
            
            // Log Dettagliato con le fonti
            const uniqueProviders = [...new Set(streams.map(s => s.source))];
            addLog(`✅ [${label}] +${streams.length} ITA | Fonti: ${uniqueProviders.join(', ')}`);
            return streams.length;
        }
    } catch (e) { 
        return 0; 
    }
    return 0;
}

// --- GESTIONE PROCESSI ESTERNI ---
function startProcess(scriptName, statusLabel, startLog) {
    if (state.isRunning) {
        addLog("⚠️ Un processo è già in esecuzione.");
        return;
    }
    state.isRunning = true;
    state.currentStatus = statusLabel;
    addLog(startLog);

    activeChild = spawn('node', [scriptName], { cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'] });

    activeChild.stdout.on('data', (data) => {
        data.toString().split('\n').forEach(line => { if(line.trim()) addLog(line.trim()); });
    });
    activeChild.stderr.on('data', (data) => addLog(`❌ ERROR: ${data.toString().trim()}`));
    activeChild.on('close', (code) => {
        state.isRunning = false;
        state.currentStatus = "IDLE";
        addLog(code === 0 ? `✅ Completato.` : `⚠️ Terminato (Codice: ${code})`);
    });
}

// --- RESCAN LOOP INTERNO (Database -> Torrentio) ---
async function internalRescanLoop() {
    state.isRunning = true;
    state.currentStatus = "RESCAN DB";
    addLog("🔄 AVVIO RESCAN DB (Cerco aggiornamenti ITA)...");

    try {
        const res = await query(`
            SELECT tmdb_id, type, imdb_id FROM torrents 
            GROUP BY tmdb_id, type, imdb_id 
            ORDER BY MAX(upload_date) DESC
        `);
        
        const items = res.rows;
        addLog(`📚 Analisi di ${items.length} titoli esistenti...`);

        for (let i = 0; i < items.length; i++) {
            if (!state.isRunning) break;
            const item = items[i];

            state.currentStatus = `[${i}/${items.length}] ${item.imdb_id}`;
            
            // Log Battito Cardiaco (opzionale, per vedere che scorre)
            if (i % 1 === 0) {
               // addLog(`🔎 [${i}/${items.length}] Check: ${item.imdb_id}...`);
            }

            // 1. Scan Main
            await fetchFromTorrentio(item);

            // 2. Scan Stagioni (se Serie)
            if (item.type === 'series' || item.type === 'tv') {
                try {
                    const meta = await getDetails(item.tmdb_id, 'tv');
                    if (meta && meta.seasons) {
                        for (const s of meta.seasons) {
                            if (!state.isRunning) break;
                            if (s.season_number === 0) continue; 
                            
                            await fetchFromTorrentio(item, s.season_number);
                            await new Promise(r => setTimeout(r, 1000)); 
                        }
                    }
                } catch (e) {}
            }
            
            // Pausa per non spaccare tutto
            await new Promise(r => setTimeout(r, 1500));
        }
    } catch (e) {
        addLog(`❌ Errore Rescan: ${e.message}`);
    }

    state.isRunning = false;
    state.currentStatus = "IDLE";
    addLog("🏁 Rescan Terminato.");
}

// --- EXPORTS ---

function startScrapingLoop() {
    startProcess('harvest_local.js', 'HARVESTER (Local)', '🚀 Avvio Scraper Locale...');
}

function startDiscoveryLoop() {
    startProcess('harvest_discovery.js', 'DISCOVERY (TMDB)', '🌍 Avvio Discovery TMDB...');
}

function startTorrentioRescanLoop() {
    if(!state.isRunning) internalRescanLoop();
}

function startAnalyzePackLoop() {
    startProcess('analyze_existing.js', 'PACK ANALYZER', '🗂️ Avvio Analisi Pack...');
}

function stopScraping() {
    if (activeChild) { activeChild.kill(); activeChild = null; }
    state.isRunning = false;
    state.currentStatus = "IDLE";
    addLog("🛑 STOP Eseguito.");
}

module.exports = {
    startScrapingLoop, 
    startDiscoveryLoop, 
    startTorrentioRescanLoop, 
    startAnalyzePackLoop, 
    stopScraping,
    getStatus: () => state, 
    addLog,
    get logs() { return state.logs; },
    get isRunning() { return state.isRunning; },
    get currentStatus() { return state.currentStatus; }
};
