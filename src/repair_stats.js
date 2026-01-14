require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    // Ho rimosso la riga SSL che causava l'errore
});

async function repair() {
    const client = await pool.connect();
    try {
        console.log("🕵️  Analisi dei Tipi nel Database...");

        // 1. Vediamo come sono salvati attualmente
        const res = await client.query(`SELECT type, COUNT(*) FROM torrents GROUP BY type`);
        
        if (res.rows.length === 0) {
            console.log("⚠️ Il DB sembra vuoto o la colonna type è null ovunque.");
        } else {
            console.table(res.rows);
        }

        console.log("\n🛠️  Avvio Normalizzazione...");

        // 2. Normalizziamo SERIE TV
        // Converte 'tv', 'show', 'serie' -> 'series'
        const fixSeries = await client.query(`
            UPDATE torrents 
            SET type = 'series' 
            WHERE type IS NULL OR type IN ('tv', 'show', 'serie', 'unknown') OR type ILIKE '%tv%'
            AND title ILIKE '%S0%' 
        `);
        console.log(`✅ Convertiti ${fixSeries.rowCount} elementi in 'series'.`);

        // 3. Normalizziamo FILM
        // Tutto ciò che non è serie e non è 'movie', diventa 'movie'
        const fixMovies = await client.query(`
            UPDATE torrents 
            SET type = 'movie' 
            WHERE type NOT IN ('series', 'movie') 
            OR type IS NULL
        `);
        console.log(`✅ Convertiti ${fixMovies.rowCount} elementi in 'movie'.`);

        console.log("\n🎉 Riparazione Completata! Ricarica la Dashboard.");

    } catch (e) {
        console.error("❌ Errore:", e.message);
    } finally {
        client.release();
        // Chiude il pool per terminare lo script pulitamente
        await pool.end(); 
    }
}

repair();
