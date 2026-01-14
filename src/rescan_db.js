// rescan_db.js
require('dotenv').config(); // 🚨 FONDAMENTALE: Carica le variabili d'ambiente prima di tutto

const { query, saveTorrentsBatch, initDB } = require('./database');
const { getDetails } = require('./tmdb');
const { searchMagnet } = require('./engines');
const { extractInfoHash } = require('./utils');

// Configurazione
const DELAY_MS = 2500; // Aumentato leggermente per evitare blocchi IP

async function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function startRescan() {
    console.log("🔄 Avvio RESCAN TOTALE del Database...");
    
    // Inizializza connessione DB
    await initDB();

    try {
        // Query per prendere i titoli unici, dal più recente (upload)
        const sql = `
            SELECT tmdb_id, type 
            FROM torrents 
            GROUP BY tmdb_id, type 
            ORDER BY MAX(upload_date) DESC
        `;
        
        const res = await query(sql);
        const items = res.rows;
        const total = items.length;
        
        if (total === 0) {
            console.log("⚠️ Il database è vuoto. Nulla da scansionare.");
            process.exit(0);
        }

        console.log(`📦 Trovati ${total} elementi unici da aggiornare.`);

        for (let i = 0; i < total; i++) {
            const item = items[i];
            const progress = `[${i + 1}/${total}]`;

            try {
                // 1. Recupera metadati freschi da TMDB
                const meta = await getDetails(item.tmdb_id, item.type);
                
                if (!meta || !meta.imdb_id) {
                    console.log(`${progress} ⏩ Skip ${item.tmdb_id}: Metadata o IMDB ID mancante.`);
                    continue;
                }

                console.log(`${progress} 🔍 Refreshing: ${meta.title} (${meta.year})...`);

                // 2. Esegui la ricerca (ITA + ENG)
                let allTorrents = [];
                
                try {
                    const tIta = await searchMagnet(meta.title, meta.year, meta.type, meta.imdb_id, { allowEng: false });
                    if (Array.isArray(tIta)) allTorrents.push(...tIta);
                    
                    // Breve pausa tra le chiamate ai motori
                    await sleep(500);

                    const tEng = await searchMagnet(meta.title, meta.year, meta.type, meta.imdb_id, { allowEng: true });
                    if (Array.isArray(tEng)) allTorrents.push(...tEng);

                } catch (searchErr) {
                    console.error(`${progress} ⚠️ Errore durante la ricerca magnet: ${searchErr.message}`);
                }

                // 3. Deduplica e Pulizia
                const seen = new Set();
                const uniqueTorrents = allTorrents.filter(t => {
                    const hash = extractInfoHash(t.infoHash || t.magnet);
                    if (!hash || seen.has(hash)) return false;
                    seen.add(hash);
                    t.infoHash = hash; 
                    return true;
                });

                // 4. Salvataggio nel DB Potenziato
                if (uniqueTorrents.length > 0) {
                    const stats = await saveTorrentsBatch(uniqueTorrents, meta);
                    
                    // Conta le fonti per il log
                    const providers = uniqueTorrents.map(t => t.source || 'Unknown').reduce((acc, curr) => {
                        acc[curr] = (acc[curr] || 0) + 1;
                        return acc;
                    }, {});
                    
                    // Converti oggetto providers in stringa leggibile
                    const provStr = Object.entries(providers).map(([k, v]) => `${k}:${v}`).join(', ');

                    console.log(`${progress} ✅ Salvati: ${uniqueTorrents.length} (Nuovi: ${stats.new || 0}, Upd: ${stats.updated || 0}) | Fonti: ${provStr}`);
                } else {
                    console.log(`${progress} 💨 Nessun torrent trovato.`);
                }

            } catch (err) {
                console.error(`${progress} ❌ Errore Critico su ${item.tmdb_id}:`, err.message);
            }

            // Pausa di sicurezza per non far esplodere il rate limit
            await sleep(DELAY_MS);
        }

        console.log("🎉 RESCAN COMPLETATO!");
        process.exit(0);

    } catch (e) {
        console.error("❌ Errore Critico Script (Main):", e);
        process.exit(1);
    }
}

// Avvia
startRescan();
