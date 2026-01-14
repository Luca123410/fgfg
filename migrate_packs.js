require('dotenv').config();
const { Pool } = require('pg');

// ==========================================
// 🔌 CONFIGURAZIONE
// ==========================================

const sourcePool = new Pool({
    host: process.env.DB_HOST || '89.168.25.177',
    port: process.env.DB_PORT || 5432,
    database: process.env.DB_NAME || 'stremizio',
    user: process.env.DB_USER || 'stremizio_user',
    password: process.env.DB_PASSWORD || 'stremizio',
    connectionTimeoutMillis: 20000,
    ssl: false 
});

const targetPool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 10
});

async function migrateFilesSmart() {
    console.log("🚀 AVVIO MIGRAZIONE FILES (INTELLIGENTE)...");
    let sourceClient, targetClient;

    try {
        sourceClient = await sourcePool.connect();
        targetClient = await targetPool.connect();

        // 1. CARICAMENTO CACHE HASH LOCALI (Per evitare errori FK e andare veloci)
        console.log("📥 Caricamento lista Torrent locali in memoria...");
        const hashRes = await targetClient.query("SELECT info_hash FROM torrents");
        // Creiamo un Set per ricerche istantanee
        const localHashes = new Set(hashRes.rows.map(r => r.info_hash));
        console.log(`✅ Trovati ${localHashes.size.toLocaleString()} torrent nel tuo DB locale.`);

        // 2. CONTEGGIO REMOTO
        const countRes = await sourceClient.query("SELECT COUNT(*) FROM files");
        const totalRows = parseInt(countRes.rows[0].count);
        console.log(`📦 Totale file nel DB Remoto da analizzare: ${totalRows.toLocaleString()}`);

        // 3. LOOP DI MIGRAZIONE
        const BATCH_SIZE = 5000;
        let processed = 0;
        let imported = 0;   // Veramente nuovi copiati
        let duplicates = 0; // Già presenti (saltati)
        let orphans = 0;    // Torrent padre non esiste da te (saltati)

        while (processed < totalRows) {
            const res = await sourceClient.query("SELECT * FROM files LIMIT $1 OFFSET $2", [BATCH_SIZE, processed]);
            
            if (res.rows.length === 0) break;

            const validBatch = [];

            // A. FILTRO IN MEMORIA (Velocissimo)
            for (const row of res.rows) {
                if (!row.info_hash) continue;
                const hash = row.info_hash.toLowerCase();

                if (localHashes.has(hash)) {
                    // Abbiamo il torrent padre, prepariamo per inserimento
                    validBatch.push([
                        hash,                                       // $1
                        parseInt(row.file_index || row.index || 0), // $2
                        row.title || 'Unknown',                     // $3
                        parseInt(row.size || 0),                    // $4
                        row.imdb_id || null,                        // $5
                        parseInt(row.imdb_season || 0),             // $6
                        parseInt(row.imdb_episode || 0)             // $7
                    ]);
                } else {
                    // Non abbiamo il torrent padre
                    orphans++;
                }
            }

            // B. INSERIMENTO BATCH (Solo quelli validi)
            if (validBatch.length > 0) {
                const queryText = `
                    INSERT INTO files (
                        info_hash, file_index, title, size, imdb_id, imdb_season, imdb_episode
                    )
                    SELECT * FROM UNNEST (
                        $1::text[], $2::integer[], $3::text[], $4::bigint[], 
                        $5::text[], $6::integer[], $7::integer[]
                    )
                    ON CONFLICT (info_hash, file_index) DO NOTHING
                `;

                const p1 = validBatch.map(r => r[0]);
                const p2 = validBatch.map(r => r[1]);
                const p3 = validBatch.map(r => r[2]);
                const p4 = validBatch.map(r => r[3]);
                const p5 = validBatch.map(r => r[4]);
                const p6 = validBatch.map(r => r[5]);
                const p7 = validBatch.map(r => r[6]);

                const insertRes = await targetClient.query(queryText, [p1, p2, p3, p4, p5, p6, p7]);
                
                const batchInserted = insertRes.rowCount;
                const batchDuplicates = validBatch.length - batchInserted;

                imported += batchInserted;
                duplicates += batchDuplicates;
            }

            processed += res.rows.length;
            
            // Log stato
            process.stdout.write(`\r🔄 Progresso: ${Math.round((processed/totalRows)*100)}% | ✨ Nuovi: ${imported} | 👯 Doppioni: ${duplicates} | 🗑️ Orfani: ${orphans}`);
        }

        console.log("\n\n📊 RAPPORTO FINALE:");
        console.log(`-----------------------------`);
        console.log(`✅ File Nuovi Importati:  ${imported.toLocaleString()}`);
        console.log(`👯 File Già Presenti:     ${duplicates.toLocaleString()} (Saltati)`);
        console.log(`🗑️ File Orfani:           ${orphans.toLocaleString()} (Ignorati perché manca il torrent)`);
        console.log(`-----------------------------`);
        console.log(`📦 Totale Analizzati:     ${processed.toLocaleString()}`);

    } catch (e) {
        console.error("\n❌ ERRORE:", e.message);
    } finally {
        if (sourceClient) sourceClient.release();
        if (targetClient) targetClient.release();
        await sourcePool.end();
        await targetPool.end();
    }
}

migrateFilesSmart();

