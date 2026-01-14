require('dotenv').config();
const db = require('./database'); // Importa tutto il modulo DB
const packResolver = require('./pack_resolver');

// Configurazione
const DELAY_MS = 1500; // Pausa tra le richieste per non intasare l'API Debrid
const BATCH_SIZE = 10; // Quanti torrent caricare alla volta dal DB (per non saturare la RAM)

async function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function startMassAnalysis() {
    console.log("🛠️ AVVIO ANALISI MASSIVA PACK ESISTENTI...");

    // 1. Configurazione Chiavi
    const config = {
        rd_key: process.env.RD_KEY,
        torbox_key: process.env.TORBOX_KEY
    };

    if (!config.rd_key && !config.torbox_key) {
        console.error("❌ ERRORE: Nessuna API Key (RD_KEY o TORBOX_KEY) trovata nel .env");
        process.exit(1);
    }

    try {
        // 2. Recupera tutti i torrent di tipo 'series' che non sono ancora stati analizzati
        // (Nota: Se non hai una colonna 'files_indexed', li riprocessiamo o filtriamo quelli che non sono packs)
        const sql = "SELECT info_hash, title, imdb_id, provider FROM torrents WHERE type = 'series'";
        const res = await db.query(sql);
        
        const allTorrents = res.rows;
        console.log(`📦 Trovati ${allTorrents.length} torrent 'series' nel database.`);

        let processedCount = 0;
        let packCount = 0;

        for (const torrent of allTorrents) {
            // A. Verifichiamo se è un Season Pack
            if (!packResolver.isSeasonPack(torrent.title)) {
                // Se è un episodio singolo, saltiamo (o implementiamo logica diversa)
                // process.stdout.write(".");
                continue; 
            }

            packCount++;
            
            // B. Estraiamo la stagione dal titolo (es. "Gomorra S01" -> 1)
            const season = packResolver.extractSeasonFromPackTitle(torrent.title);
            if (!season) {
                console.log(`\n⚠️  Skip: ${torrent.title} (Impossibile determinare la stagione dal titolo)`);
                continue;
            }

            console.log(`\n🔎 Analisi Pack [${processedCount + 1}]: ${torrent.title}`);
            console.log(`   -> InfoHash: ${torrent.info_hash}`);
            console.log(`   -> Stagione Rilevata: ${season}`);

            // C. Controlliamo se abbiamo già i file nel DB per evitare lavoro inutile
            // (Controllo rapido: cerchiamo se esiste almeno 1 file per questo hash)
            const checkFiles = await db.query("SELECT 1 FROM files WHERE info_hash = $1 LIMIT 1", [torrent.info_hash]);
            if (checkFiles.rows.length > 0) {
                console.log("   ✅ Già indicizzato. Skip.");
                continue;
            }

            // D. Eseguiamo il Resolve
            // Passiamo '1' come episodio target fittizio, tanto lo script indicizza TUTTO il contenuto del pack
            await packResolver.resolveSeriesPackFile(
                torrent.info_hash,
                config,
                torrent.imdb_id,
                season,
                1, 
                db // Passiamo l'helper DB per il salvataggio
            );

            processedCount++;
            
            // Pausa anti-ban
            await sleep(DELAY_MS);
        }

        console.log("\n==================================================");
        console.log(`🎉 FINITO!`);
        console.log(`📊 Totale Serie: ${allTorrents.length}`);
        console.log(`📦 Pack Identificati: ${packCount}`);
        console.log(`💾 Nuovi Pack Indicizzati: ${processedCount}`);
        console.log("==================================================");

        process.exit(0);

    } catch (e) {
        console.error("❌ Errore Critico:", e);
        process.exit(1);
    }
}

// Avvia
startMassAnalysis();
