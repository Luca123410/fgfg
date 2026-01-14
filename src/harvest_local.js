require('dotenv').config();
const { initDB, saveTorrentsBatch } = require('./database');
const { getDiscovery, getDetails } = require('./tmdb');
const { searchMagnet } = require('./engines'); 
const { extractInfoHash } = require('./utils');

// ==========================================
// ⚙️ CONFIGURAZIONE HARVESTER (SOLO ITA)
// ==========================================

const START_PAGE = 1;     
const MAX_PAGES = 500;    
const CURRENT_YEAR = new Date().getFullYear();

// ==========================================
// 🚀 LOGICA
// ==========================================

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function startHarvest() {
    console.log("=============================================");
    console.log("🇮🇹 HARVESTER - MODALITÀ STRICT ITA (NO ENG)");
    console.log("=============================================");
    console.log("🚫 Scarto tutto ciò che non ha 'ITA', 'IT' o 'MULTI'");
    
    await initDB(); 

    for (let page = START_PAGE; page <= MAX_PAGES; page++) {
        console.log(`\n📄 Elaborazione Pagina TMDB ${page}...`);

        try {
            const [movies, series] = await Promise.all([
                getDiscovery('movie', page),
                getDiscovery('series', page)
            ]);
            const allItems = [...(movies || []), ...(series || [])];

            for (const item of allItems) {
                const meta = await getDetails(item.id, item.type);
                if (!meta || !meta.imdb_id) { process.stdout.write("."); continue; }

                // SKIP FUTURI
                const metaYear = parseInt(meta.year);
                if (metaYear > CURRENT_YEAR) { continue; }

                const typeLabel = item.type === 'movie' ? '🎬' : '📺';
                console.log(`\n${typeLabel} Cerco: ${meta.title} (${meta.year})`);

                try {
                    // 🔥 MODALITÀ ITA PURA: allowEng: false
                    // engines.js scarterà automaticamente tutto ciò che non è "is_ita"
                    const torrents = await searchMagnet(
                        meta.title, 
                        meta.year, 
                        item.type, 
                        meta.imdb_id, 
                        { allowEng: false } // <--- QUI FORZIAMO SOLO ITA
                    );

                    if (torrents.length > 0) {
                        // Filtra e Salva
                        const uniqueTorrents = [];
                        const seenHashes = new Set();
                        for (const t of torrents) {
                            const hash = extractInfoHash(t.infoHash || t.magnet);
                            if (hash && !seenHashes.has(hash)) {
                                seenHashes.add(hash);
                                t.infoHash = hash;
                                uniqueTorrents.push(t);
                            }
                        }

                        if (uniqueTorrents.length > 0) {
                            await saveTorrentsBatch(uniqueTorrents, { ...meta, tmdb_id: item.id.toString() });
                            console.log(`   ✅ Salvati ${uniqueTorrents.length} risultati 🇮🇹 ITA.`);
                        } else {
                            console.log(`   ⚠️ Trovati ma scartati (hash non validi).`);
                        }
                    } else {
                        console.log(`   🔸 Nessun risultato ITA trovato.`);
                    }

                    await sleep(2000); 

                } catch (err) {
                    console.error(`   ❌ Errore: ${err.message}`);
                }
            }
        } catch (e) {
            console.error(`❌ Errore Pagina ${page}:`, e.message);
            await sleep(5000); 
        }
    }
}

startHarvest();
