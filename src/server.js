const express = require('express');
const path = require('path');
const cookieParser = require('cookie-parser');
const { initDB, getTorrents, getRecent, saveTorrentsBatch, getStats, deleteTorrent } = require('./database');
const dbHelper = require('./database'); 
const { searchMulti, getDetails } = require('./tmdb');
const { searchMagnet } = require('./engines'); 
const worker = require('./worker');
const packResolver = require('./pack_resolver');

const app = express();

// ==========================================
// 🔐 CREDENZIALI AMMINISTRATORE
// ==========================================
const ADMIN_USER = "admin"; 
const ADMIN_PASS = "1996";
const COOKIE_SECRET = "leviathan_god_tier_secret_key_2024";

// ==========================================
// ⚙️ CONFIGURAZIONE EXPRESS
// ==========================================
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser(COOKIE_SECRET));

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Inizializza il DB all'avvio
initDB();

// ==========================================
// 🛡️ MIDDLEWARE DI PROTEZIONE
// ==========================================
function protect(req, res, next) {
    if (req.path.startsWith('/api/') || req.path.startsWith('/stream/')) return next();
    if (req.path === '/login') return next();
    if (req.signedCookies.auth === ADMIN_USER) return next();
    res.redirect('/login');
}

app.use(protect);

// ==========================================
// 🔑 GESTIONE LOGIN
// ==========================================
app.get('/login', (req, res) => {
    if (req.signedCookies.auth === ADMIN_USER) return res.redirect('/');
    res.render('login', { error: null });
});

app.post('/login', (req, res) => {
    const { username, password } = req.body;
    if (username === ADMIN_USER && password === ADMIN_PASS) {
        res.cookie('auth', username, { signed: true, httpOnly: true, maxAge: 24 * 60 * 60 * 1000 });
        return res.redirect('/');
    } else {
        return res.render('login', { error: "Credenziali non valide." });
    }
});

app.get('/logout', (req, res) => {
    res.clearCookie('auth');
    res.redirect('/login');
});

// ==========================================
// 🏠 DASHBOARD E RICERCA
// ==========================================
app.get('/', async (req, res) => {
    try {
        const recent = await getRecent();
        const workerState = worker.getStatus();
        const stats = await getStats(); 
        res.render('index', { results: [], message: null, recent, search: '', worker: workerState, stats });
    } catch (e) { res.status(500).send("Errore Dashboard: " + e.message); }
});

app.get('/search-tmdb', (req, res) => {
    // Fix per redirect errati: se si arriva qui via GET, torna alla home
    res.redirect('/');
});

app.post('/search-tmdb', async (req, res) => {
    const { query } = req.body;
    try {
        const results = await searchMulti(query);
        const workerState = worker.getStatus();
        const stats = await getStats(); 
        res.render('index', { results, message: null, search: query, recent: [], worker: workerState, stats });
    } catch (e) { res.redirect('/'); }
});

app.post('/delete/:hash', async (req, res) => {
    try {
        await deleteTorrent(req.params.hash);
        res.redirect(req.get('Referer') || '/');
    } catch (e) { res.status(500).send("Errore eliminazione: " + e.message); }
});

// ==========================================
// 🕵️ SCRAPING MANUALE (Pulsante SCRAPE)
// ==========================================
app.get('/process/:type/:id', async (req, res) => {
    const { type, id } = req.params;

    try {
        console.log(`🚀 [MANUAL SCRAPE] Avvio ricerca per: ${type} ID ${id}`);

        // 1. Recupera i dettagli del film/serie da TMDB
        const meta = await getDetails(id, type);

        if (!meta || !meta.imdb_id) {
            console.error("❌ [MANUAL SCRAPE] Meta o IMDB ID mancante.");
            return res.status(404).send("Impossibile trovare dettagli o IMDB ID per questo titolo.");
        }

        console.log(`🎬 [MANUAL SCRAPE] Titolo: ${meta.title} (${meta.year}) | IMDB: ${meta.imdb_id}`);

        // 2. Esegui la ricerca con engines.js
        // Impostiamo allowEng: false per mantenere la logica "Solo ITA"
        const torrents = await searchMagnet(
            meta.title, 
            meta.year, 
            type, 
            meta.imdb_id, 
            { allowEng: false } 
        );

        console.log(`🔍 [MANUAL SCRAPE] Motori di ricerca hanno trovato: ${torrents.length} risultati.`);

        // 3. Salva i risultati nel database
        if (torrents.length > 0) {
            const saveMeta = { ...meta, tmdb_id: id.toString() };
            const stats = await saveTorrentsBatch(torrents, saveMeta);
            console.log(`💾 [DB] Nuovi: ${stats.new} | Aggiornati: ${stats.updated}`);
        }

        // 4. Torna alla Home
        res.redirect('/');

    } catch (e) {
        console.error("❌ ERRORE SCRAPE MANUALE:", e.message);
        res.status(500).send(`Errore durante lo scrape: ${e.message}`);
    }
});

// ==========================================
// 🤖 CONTROLLO WORKER (4 MOTORI)
// ==========================================

// 1. Avvia Scraper Locale (Harvester)
app.post('/worker/start', (req, res) => { 
    worker.startScrapingLoop(); 
    res.redirect('/'); 
});

// 2. Avvia Discovery TMDB (Il Nuovo Cacciatore)
app.post('/worker/discovery', (req, res) => {
    worker.startDiscoveryLoop();
    res.redirect('/');
});

// 3. Avvia Rescan DB (Lucidatura)
app.post('/worker/rescan', (req, res) => { 
    worker.startTorrentioRescanLoop(); 
    res.redirect('/'); 
});

// 4. Avvia Scompattamento (Analisi Pack)
app.post('/worker/analyze-all', (req, res) => {
    worker.startAnalyzePackLoop();
    res.redirect('/');
});

// STOP GENERALE
app.post('/worker/stop', (req, res) => { 
    worker.stopScraping(); 
    res.redirect('/'); 
});

// ==========================================
// 🌍 API PUBBLICHE (STREMIO)
// ==========================================
app.get('/api/get/:tmdb_id', async (req, res) => {
    const { season, episode } = req.query;
    try {
        const torrents = await getTorrents(req.params.tmdb_id, season, episode);
        res.json({ tmdb_id: req.params.tmdb_id, count: torrents.length, torrents });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/resolve-pack/:infoHash', async (req, res) => {
    const { infoHash } = req.params;
    const { season, imdb_id } = req.query;
    if (!season || !imdb_id) return res.status(400).json({ error: "Parametri mancanti" });

    const config = { rd_key: process.env.RD_KEY, torbox_key: process.env.TORBOX_KEY };
    try {
        const result = await packResolver.resolveSeriesPackFile(
            infoHash, config, imdb_id, parseInt(season), 1, dbHelper
        );
        res.json({ success: true, data: result });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==========================================
// 🚀 AVVIO
// ==========================================
const PORT = process.env.PORT || 8080;
app.listen(PORT, '0.0.0.0', () => {
    console.log(`
    ==================================================
    🔱 LEVIATHAN INDEXER - GOD TIER EDITION
    --------------------------------------------------
    🌐 Dashboard:   http://localhost:${PORT}
    📦 Discovery:   ATTIVO (Strict ITA)
    ==================================================
    `);
});

