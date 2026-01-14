const { Pool } = require('pg');

// --- CONFIGURAZIONE POOL ---
// Fix: Abbiamo disabilitato l'SSL forzato per farlo funzionare in locale.
// Se un giorno lo metti su Cloud (Heroku/Neon), scommenta la riga 'ssl'.
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 20, 
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
    // ssl: { rejectUnauthorized: false } // <--- COMMENTATA PERCHÉ SEI IN LOCALE
});

// Lista Tracker fallback (Vengono iniettati se mancano nel magnet)
const BASE_TRACKERS = [
    "udp://tracker.opentrackr.org:1337/announce",
    "udp://open.demonii.com:1337/announce",
    "udp://tracker.torrent.eu.org:451/announce",
    "udp://tracker.coppersurfer.tk:6969/announce",
    "udp://tracker.leechers-paradise.org:6969/announce"
];

// Wrapper per query pulite
async function query(text, params) {
    return pool.query(text, params);
}

// --- UTILITY: INIEZIONE TRACKER ---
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

// --- INIZIALIZZAZIONE ---
async function initDB() {
    // Gestione errore connessione iniziale
    let client;
    try {
        client = await pool.connect();
        console.log("📦 Connessione DB riuscita. Verifica Schema...");

        // 1. Tabella TORRENTS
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
                all_imdb_ids JSONB DEFAULT '[]',
                cached_rd BOOLEAN DEFAULT FALSE,
                title_vector TSVECTOR
            );
        `);

        // 2. Tabella FILES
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

        // 3. Indici
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_torrents_imdb_id ON torrents(imdb_id);
            CREATE INDEX IF NOT EXISTS idx_torrents_tmdb_id ON torrents(tmdb_id);
            CREATE INDEX IF NOT EXISTS idx_files_mapping ON files(imdb_id, imdb_season, imdb_episode);
            CREATE INDEX IF NOT EXISTS idx_torrents_cached_rd ON torrents(cached_rd);
            CREATE INDEX IF NOT EXISTS idx_torrents_title_vector ON torrents USING GIN(title_vector);
        `);

        // 4. Trigger Full-Text Search
        await client.query(`
            CREATE OR REPLACE FUNCTION update_title_vector() RETURNS TRIGGER AS $$
            BEGIN
                NEW.title_vector := to_tsvector('italian', COALESCE(NEW.title, ''));
                RETURN NEW;
            END;
            $$ LANGUAGE plpgsql;

            DROP TRIGGER IF EXISTS torrents_title_vector_update ON torrents;
            CREATE TRIGGER torrents_title_vector_update
                BEFORE INSERT OR UPDATE ON torrents
                FOR EACH ROW EXECUTE FUNCTION update_title_vector();
        `);

        console.log("✅ Database pronto: Schema Completo Attivo.");
    } catch (e) {
        console.error("❌ ERRORE CRITICO DB:", e.message);
        console.error("💡 SUGGERIMENTO: Controlla che il container Postgres sia avviato e che la stringa di connessione sia giusta.");
    } finally {
        if (client) client.release();
    }
}

// --- SALVATAGGIO BATCH ---
async function saveTorrentsBatch(torrentsList, meta) {
    if (!torrentsList || torrentsList.length === 0) return;

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        
        for (const t of torrentsList) {
            let infoHash = t.hash;
            if (!infoHash && t.magnet) {
                const match = t.magnet.match(/btih:([a-f0-9]{40})/i);
                infoHash = match ? match[1].toLowerCase() : null;
            }

            if (infoHash) {
                await client.query(`
                    INSERT INTO torrents (info_hash, provider, title, size, type, seeders, imdb_id, tmdb_id)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                    ON CONFLICT (info_hash) DO UPDATE SET
                        seeders = GREATEST(EXCLUDED.seeders, torrents.seeders),
                        imdb_id = COALESCE(torrents.imdb_id, EXCLUDED.imdb_id),
                        tmdb_id = COALESCE(torrents.tmdb_id, EXCLUDED.tmdb_id),
                        provider = CASE 
                            WHEN torrents.provider = 'Unknown' THEN EXCLUDED.provider 
                            ELSE torrents.provider 
                        END,
                        upload_date = NOW()
                `, [
                    infoHash,
                    t.source || 'Unknown',
                    t.title,
                    t.sizeBytes || 0,
                    meta.type,
                    t.seeders || 0,
                    meta.imdb_id,
                    meta.tmdb_id
                ]);
            }
        }
        await client.query('COMMIT');
    } catch (e) {
        await client.query('ROLLBACK');
        console.error("Errore Batch Save:", e.message);
    } finally {
        client.release();
    }
}

// --- RICERCA AVANZATA ---
async function getTorrents(tmdb_id, season = null, episode = null) {
    try {
        let queryText = `SELECT * FROM torrents WHERE tmdb_id = $1`;
        const params = [tmdb_id.toString()];

        if (season) {
            queryText += ` AND (
                title ILIKE $2 OR
                title ~* $3 OR
                title ~* 'Complete|Tutte|Pack|Trilogy|Collection'
            )`;
            
            const s = season.toString().padStart(2, '0');
            const e = episode ? episode.toString().padStart(2, '0') : '';
            
            params.push(`%S${s}E${e}%`); 
            params.push(`S${s}|Stagione\\s?${parseInt(season)}|${parseInt(season)}x`); 
        }

        queryText += ` ORDER BY 
            (title ~* 'Complete|Pack') DESC,
            cached_rd DESC,
            seeders DESC 
            LIMIT 100`;

        const res = await pool.query(queryText, params);
        
        return res.rows.map(row => {
            let magnet = `magnet:?xt=urn:btih:${row.info_hash}&dn=${encodeURIComponent(row.title)}`;
            return {
                ...row,
                magnet: injectTrackers(magnet)
            };
        });

    } catch (e) {
        console.error("Errore getTorrents:", e);
        return [];
    }
}

// --- HOME PAGE & STATS ---
async function getRecent() {
    try {
        const res = await pool.query(`
            SELECT DISTINCT ON (tmdb_id) title, tmdb_id, type, upload_date
            FROM torrents 
            ORDER BY tmdb_id, upload_date DESC 
            LIMIT 20
        `);
        
        const results = [];
        for (const row of res.rows) {
            const countRes = await pool.query('SELECT COUNT(*) FROM torrents WHERE tmdb_id = $1', [row.tmdb_id]);
            results.push({
                ...row,
                torrents: { length: parseInt(countRes.rows[0].count) }
            });
        }
        return results.sort((a, b) => b.upload_date - a.upload_date);
    } catch (e) {
        return [];
    }
}

async function getStats() {
    try {
        const totalRes = await pool.query('SELECT COUNT(*) FROM torrents');
        const typeRes = await pool.query(`SELECT type, COUNT(*) FROM torrents GROUP BY type`);
        let movies = 0;
        let series = 0;
        typeRes.rows.forEach(r => {
            if (r.type === 'movie') movies = parseInt(r.count);
            if (r.type === 'series') series = parseInt(r.count);
        });
        return { total: parseInt(totalRes.rows[0].count), movies, series };
    } catch (e) {
        return { total: 0, movies: 0, series: 0 };
    }
}

module.exports = { initDB, saveTorrentsBatch, getTorrents, getRecent, query, getStats };
