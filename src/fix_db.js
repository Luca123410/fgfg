// fix_db.js
require('dotenv').config();
const { query } = require('./database');

async function fixDatabase() {
    console.log("🚑 Inizio riparazione schema database...");
    
    try {
        // Aggiunge le colonne mancanti se non esistono
        await query(`ALTER TABLE torrents ADD COLUMN IF NOT EXISTS upload_date TIMESTAMP DEFAULT NOW();`);
        console.log("✅ Colonna 'upload_date' aggiunta.");
        
        await query(`ALTER TABLE torrents ADD COLUMN IF NOT EXISTS cached_rd BOOLEAN DEFAULT FALSE;`);
        console.log("✅ Colonna 'cached_rd' aggiunta.");
        
        await query(`ALTER TABLE torrents ADD COLUMN IF NOT EXISTS title_vector TSVECTOR;`);
        console.log("✅ Colonna 'title_vector' aggiunta.");

        console.log("🎉 Database riparato con successo!");
        process.exit(0);
    } catch (e) {
        console.error("❌ Errore fix:", e.message);
        process.exit(1);
    }
}

fixDatabase();
