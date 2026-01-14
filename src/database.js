const { Pool } = require('pg');
const { extractInfoHash } = require('./utils'); 

// ==========================================
// 🔌 CONFIGURAZIONE POOL (Resiliente)
// ==========================================
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 40, // Aumentato per gestire meglio il traffico parallelo
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
    // ssl: { rejectUnauthorized: false } // Togli il commento SOLO se sei su Cloud (Heroku, Neon, ecc.)
});

// Tracker Fallback per rivitalizzare magnet morti
const BASE_TRACKERS = [
    "udp://tracker.opentrackr.org:1337/announce",
    "udp://open.demonii.com:1337/announce",
    "udp://tracker.torrent.eu.org:451/announce",
    "udp://tracker.coppersurfer.tk:6969/announce",
    "udp://tracker.leechers-paradise.org:6969/announce"
];

// ==========================================
// 🧠 HELPER: METADATA PARSER (Il Cervello)
// ==========================================
// Estrae info extra dal titolo per filtri potenti
function parseMetadataFromTitle(title) {
    if (!title) return { quality: 'Unknown', codec: 'Unknown', audio: 'Unknown' };
    const t = title.toLowerCase();
    
    // 1. Qualità
    let quality = 'Unknown';
    if (/\b(2160p|4k|uhd)\b/.test(t)) quality = '4k';
    else if (/\b(1080p|fhd)\b/.test(t)) quality = '1080p';
    else if (/\b(720p|hd)\b/.test(t)) quality = '720p';
    else if (/\b(480p|sd)\b/.test(t)) quality = '480p';

    // 2. Codec (x265 è meglio per lo streaming)
    let codec = 'Unknown';
    if (/\b(x265|hevc|h265)\b/.test(t)) codec = 'x265';
    else if (/\b(x264|h264|avc)\b/.test(t)) codec = 'x264';
    else if (/\b(xvid|divx)\b/.test(t)) codec = 'xvid';

    // 3. Audio
    let audio = 'Unknown';
    if (/\b(ita|italian)\b/.test(t)) audio = 'ITA';
    if (/\b(multi)\b/.test(t)) audio = 'MULTI';

    return { quality, codec, audio };
}

function injectTrackers(magnet) {
    if (!magnet) return magnet;
    let finalMagnet = magnet;
    BASE_TRACKERS.forEach(tr => {
        if (!finalMagnet.includes(encodeURIComponent(tr))) {
            finalMagnet += `&tr=${encodeURIComponent(tr)}`;
        }
    });
    return finalMagnet;
}

// ==========================================
// 📦 INIZIALIZZAZIONE (SAFE & SMART)
// ==========================================
async function initDB() {
    let client;
    try {
        client = await pool.connect();
        console.log("📦 [DB] Controllo Struttura...");

        // 1. Abilitiamo estensioni per ricerca avanzata (Fuzzy Search)
        await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm;');
        await client.query('CREATE EXTENSION IF NOT EXISTS unaccent;');

        // 2. Tabella TORRENTS (Main) - La crea solo se non esiste
        await client.query(`
            CREATE TABLE IF NOT EXISTS torrents (
                info_hash TEXT PRIMARY KEY,
                provider TEXT,
                title TEXT NOT NULL,
                size BIGINT,
                type TEXT,
                upload_date TIMESTAMP DEFAULT NOW(),
                seeders INTEGER DEFAULT 0,
                imdb_id TEXT,
                tmdb_id TEXT,
                -- Colonne Avanzate (potrebbero mancare in vecchi DB)
                quality TEXT DEFAULT 'Unknown',
                codec TEXT DEFAULT 'Unknown',
                audio TEXT DEFAULT 'Unknown',
                cached_rd BOOLEAN DEFAULT FALSE,
                title_vector TSVECTOR
            );
        `);

        // 3. Tabella FILES (Pack Resolver)
        await client.query(`
            CREATE TABLE IF NOT EXISTS files (
                id SERIAL PRIMARY KEY,
                info_hash TEXT REFERENCES torrents(info_hash) ON DELETE CASCADE,
                file_index INTEGER,
                title TEXT,
                size BIGINT,
                imdb_id TEXT,
                imdb_season INTEGER,
                imdb_episode INTEGER,
                UNIQUE(info_hash, file_index)
            );
        `);

        // 4. AUTO-MIGRATION (La Magia "Senza Danni")
        // Controlla se mancano le colonne nuove e le aggiunge al volo
        const checkCols = await client.query("SELECT column_name FROM information_schema.columns WHERE table_name='torrents'");
        const cols = checkCols.rows.map(r => r.column_name);
        const newCols = ['quality', 'codec', 'audio', 'cached_rd'];
        
        for (const col of newCols) {
            if (!cols.includes(col)) {
                console.log(`🔧 [DB] Aggiornamento Schema: Aggiungo colonna mancante '${col}'...`);
                await client.query(`ALTER TABLE torrents ADD COLUMN ${col} TEXT DEFAULT 'Unknown'`);
                
                // Fix specifico per booleani
                if(col === 'cached_rd') {
                    await client.query(`ALTER TABLE torrents ALTER COLUMN cached_rd TYPE BOOLEAN USING cached_rd::boolean`);
                    await client.query(`ALTER TABLE torrents ALTER COLUMN cached_rd SET DEFAULT FALSE`);
                }
            }
        }

        // 5. INDICI POTENZIATI
        // Indici standard
        await client.query(`CREATE INDEX IF NOT EXISTS idx_torrents_ids ON torrents(tmdb_id, imdb_id);`);
        // Indice GIN Trigram (Permette di trovare "Avengrs" -> "Avengers")
        await client.query(`CREATE INDEX IF NOT EXISTS idx_torrents_title_trgm ON torrents USING GIN(title gin_trgm_ops);`);
        // Indice per ordinamento veloce
        await client.query(`CREATE INDEX IF NOT EXISTS idx_torrents_ranking ON torrents(cached_rd DESC, seeders DESC);`);

        console.log("✅ [DB] Database Pronto e Ottimizzato.");
    } catch (e) {
        console.error("❌ ERRORE INIT DB:", e.message);
    } finally {
        if (client) client.release();
    }
}

// ==========================================
// 💾 SAVE BATCH (CON AUTO-TAGGING)
// ==========================================
async function saveTorrentsBatch(torrentsList, meta) {
    if (!torrentsList || torrentsList.length === 0) return { new: 0, updated: 0 };
    const client = await pool.connect();
    let newCount = 0, updatedCount = 0;

    try {
        await client.query('BEGIN');
        
        // Filtra hash validi
        const validTorrents = torrentsList.filter(t => extractInfoHash(t.infoHash || t.magnet));
        
        if (validTorrents.length > 0) {
            // Check esistenza in blocco
            const hashes = validTorrents.map(t => extractInfoHash(t.infoHash || t.magnet));
            const checkRes = await client.query(`SELECT info_hash FROM torrents WHERE info_hash = ANY($1::text[])`, [hashes]);
            const existingSet = new Set(checkRes.rows.map(r => r.info_hash));

            for (const t of validTorrents) {
                const infoHash = extractInfoHash(t.infoHash || t.magnet);
                
                if (existingSet.has(infoHash)) updatedCount++; else newCount++;

                // 🔥 AUTO-TAGGING: Calcola metadata dal titolo
                const tags = parseMetadataFromTitle(t.title);
                const finalQuality = (t.quality && t.quality !== 'unknown') ? t.quality : tags.quality;

                await client.query(`
                    INSERT INTO torrents (info_hash, provider, title, size, type, seeders, imdb_id, tmdb_id, quality, codec, audio)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
                    ON CONFLICT (info_hash) DO UPDATE SET
                        seeders = GREATEST(EXCLUDED.seeders, torrents.seeders),
                        tmdb_id = COALESCE(torrents.tmdb_id, EXCLUDED.tmdb_id),
                        provider = CASE WHEN torrents.provider = 'Unknown' THEN EXCLUDED.provider ELSE torrents.provider END,
                        quality = EXCLUDED.quality,
                        codec = EXCLUDED.codec,
                        audio = EXCLUDED.audio,
                        upload_date = NOW()
                `, [
                    infoHash,
                    t.source || 'Unknown',
                    t.title,
                    t.sizeBytes || 0,
                    meta.type,
                    t.seeders || 0,
                    meta.imdb_id,
                    meta.tmdb_id,
                    finalQuality,
                    tags.codec,
                    tags.audio
                ]);
            }
        }
        await client.query('COMMIT');
        return { new: newCount, updated: updatedCount };
    } catch (e) {
        await client.query('ROLLBACK');
        console.error("Errore Batch Save:", e.message);
        return { new: 0, updated: 0 };
    } finally { client.release(); }
}

// ==========================================
// 🔍 RICERCA "GOD TIER" (Strict ID + Fuzzy Sort)
// ==========================================
async function getTorrents(tmdb_id, season = null, episode = null) {
    const client = await pool.connect();
    try {
        if (!tmdb_id) return [];

        // 1. Imposta tolleranza fuzzy per ordinamento interno
        await client.query("SELECT set_limit(0.15);");

        // 2. Recupera titolo reference per ordinamento similarità
        const metaQuery = await client.query('SELECT title FROM torrents WHERE tmdb_id = $1 LIMIT 1', [tmdb_id.toString()]);
        const originalTitle = metaQuery.rows[0]?.title || "";

        // 3. QUERY STRICT: Cerca SOLO dentro quell'ID TMDB
        let queryText = `
            SELECT *, similarity(title, $2) as sim_score 
            FROM torrents 
            WHERE tmdb_id = $1 
        `;
        
        const params = [tmdb_id.toString(), originalTitle];

        if (season) {
            const s = season.toString();
            const e = episode ? episode.toString() : '';
            const sPad = s.padStart(2, '0');
            const ePad = e.padStart(2, '0');

            // Filtri Regex intelligenti
            queryText += ` AND (
                title ~* $3 OR  -- Match Esatto S01E01
                title ~* $4 OR  -- Match Stagione intera
                title_vector @@ to_tsquery('italian', 'complet | pack | anthology | collection | tuttonelmondo')
            )`;
            params.push(`S${sPad}E${ePad}|S${s}E${e}|${s}x${e}|${s}x${ePad}`);
            params.push(`Stagione\\s?${s}|Season\\s?${s}|S${sPad}(?!E)`);
        }

        // 4. ORDINAMENTO DEFINITIVO
        queryText += ` 
            ORDER BY 
                (title ~* 'Complete|Pack|Trilogy|Collection') DESC, -- Pack prima
                cached_rd DESC,                                     -- Cache Real-Debrid
                CASE 
                    WHEN quality = '4k' THEN 4 
                    WHEN quality = '1080p' THEN 3 
                    WHEN quality = '720p' THEN 2 
                    ELSE 1 
                END DESC,                                           -- Risoluzione
                (codec = 'x265') DESC,                              -- Codec migliore
                seeders DESC 
            LIMIT 100
        `;

        const res = await client.query(queryText, params);
        
        return res.rows.map(row => ({
            ...row,
            magnet: injectTrackers(`magnet:?xt=urn:btih:${row.info_hash}&dn=${encodeURIComponent(row.title)}`)
        }));

    } catch (e) {
        console.error("Errore getTorrents:", e);
        return [];
    } finally { client.release(); }
}

// ==========================================
// 🌍 RICERCA GLOBALE IBRIDA (Per Dashboard)
// ==========================================
async function searchGlobal(queryInput) {
    const client = await pool.connect();
    try {
        const cleanQuery = queryInput.trim();
        // Se è un numero, cerca per ID. Se testo, cerca fuzzy.
        const isTmdbId = /^\d+$/.test(cleanQuery);

        if (isTmdbId) {
            return await getTorrents(cleanQuery);
        } else {
            await client.query("SELECT set_limit(0.1);");
            const sql = `
                SELECT *, similarity(title, $1) as score
                FROM torrents
                WHERE title % $1
                ORDER BY cached_rd DESC, score DESC, seeders DESC
                LIMIT 50
            `;
            const res = await client.query(sql, [cleanQuery]);
            return res.rows.map(row => ({
                ...row,
                magnet: injectTrackers(`magnet:?xt=urn:btih:${row.info_hash}&dn=${encodeURIComponent(row.title)}`)
            }));
        }
    } catch(e) { return []; } finally { client.release(); }
}

// ==========================================
// 📊 STATISTICHE BLINDATE (Fix per lo 0)
// ==========================================
async function getStats() {
    try {
        // Casting esplicito a intero per evitare errori di tipo
        const res = await pool.query(`
            SELECT 
                (SELECT COUNT(*) FROM torrents)::int as total,
                (SELECT COUNT(*) FROM torrents WHERE type='movie')::int as movies,
                (SELECT COUNT(*) FROM torrents WHERE type='series')::int as series,
                (SELECT COUNT(*) FROM torrents WHERE quality='4k')::int as uhd
        `);
        const s = res.rows[0];
        return { 
            total: parseInt(s.total) || 0, 
            movies: parseInt(s.movies) || 0, 
            series: parseInt(s.series) || 0,
            uhd: parseInt(s.uhd) || 0 
        };
    } catch (e) { 
        console.error("Stats Error:", e.message);
        return { total: 0, movies: 0, series: 0, uhd: 0 }; 
    }
}

// ==========================================
// 🛠️ UTILS STANDARD
// ==========================================
async function query(text, params) { return pool.query(text, params); }

async function getRecent() {
    try {
        const res = await pool.query(`
            SELECT DISTINCT ON (tmdb_id) title, tmdb_id, type, upload_date
            FROM torrents 
            ORDER BY tmdb_id, upload_date DESC 
            LIMIT 24
        `);
        return res.rows;
    } catch (e) { return []; }
}

async function deleteTorrent(hash) {
    try { await pool.query('DELETE FROM torrents WHERE info_hash = $1', [hash]); return true; } 
    catch (e) { return false; }
}

async function insertEpisodeFiles(filesList) {
    if (!filesList || filesList.length === 0) return 0;
    const client = await pool.connect();
    let count = 0;
    try {
        await client.query('BEGIN');
        for (const f of filesList) {
            await client.query(`
                INSERT INTO files (info_hash, file_index, title, size, imdb_id, imdb_season, imdb_episode)
                VALUES ($1, $2, $3, $4, $5, $6, $7)
                ON CONFLICT (info_hash, file_index) 
                DO UPDATE SET
                    title = EXCLUDED.title,
                    imdb_id = EXCLUDED.imdb_id,
                    imdb_season = EXCLUDED.imdb_season,
                    imdb_episode = EXCLUDED.imdb_episode
            `, [f.info_hash, f.file_index, f.title, f.size, f.imdb_id, f.imdb_season, f.imdb_episode]);
            count++;
        }
        await client.query('COMMIT');
        return count;
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}

async function searchEpisodeFiles(imdb_id, season, episode) {
    try {
        const res = await pool.query(`
            SELECT f.*, t.title as torrent_title, t.size as torrent_size, t.seeders 
            FROM files f
            JOIN torrents t ON f.info_hash = t.info_hash
            WHERE f.imdb_id = $1 
            AND f.imdb_season = $2 
            AND f.imdb_episode = $3
            ORDER BY t.seeders DESC
        `, [imdb_id, season, episode]);
        return res.rows;
    } catch (e) { return []; }
}

module.exports = { 
    initDB, 
    saveTorrentsBatch, 
    getTorrents, 
    searchGlobal, 
    getRecent, 
    query, 
    getStats, 
    deleteTorrent,
    insertEpisodeFiles,
    searchEpisodeFiles
};
