const express = require('express');
const path = require('path');
// Importiamo tutte le funzioni dal nuovo DB
const { initDB, getTorrents, getRecent, saveTorrentsBatch, getStats } = require('./database');
const { searchMulti, getDetails } = require('./tmdb');
const { searchMagnet } = require('./engines'); 
const worker = require('./worker');

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Inizializza il DB all'avvio del server
initDB();

// --- CONTROLLO WORKER (AUTO-INDEXER) ---
app.post('/worker/start', (req, res) => {
    worker.startScrapingLoop();
    res.redirect('/');
});

app.post('/worker/stop', (req, res) => {
    worker.stopScraping();
    res.redirect('/');
});

// --- GUI HOME PAGE ---
app.get('/', async (req, res) => {
    try {
        // Carica dati recenti e stato worker
        const recent = await getRecent();
        const workerState = worker.getStatus();
        
        // Carica le statistiche (Totale, Film, Serie)
        const stats = await getStats(); 

        res.render('index', { 
            results: [], 
            message: null, 
            recent, 
            search: '', 
            worker: workerState,
            stats: stats 
        });
    } catch (e) {
        console.error("Errore Home:", e);
        res.render('index', { 
            results: [], 
            message: "Errore DB: " + e.message, 
            recent: [], 
            search: '', 
            worker: worker.getStatus(), 
            stats: { total:0, movies:0, series:0 } 
        });
    }
});

// --- RICERCA MANUALE TMDB ---
app.post('/search-tmdb', async (req, res) => {
    const { query } = req.body;
    const results = await searchMulti(query);
    const workerState = worker.getStatus();
    // Passiamo stats vuote o ricalcolate per mantenere il layout coerente
    const stats = await getStats(); 
    res.render('index', { results, message: null, search: query, recent: [], worker: workerState, stats });
});

// --- PROCESSO DI SCRAPING MANUALE ---
app.get('/process/:type/:id', async (req, res) => {
    const { type, id } = req.params;
    const tmdbType = type === 'tv' ? 'series' : 'movie';
    try {
        const meta = await getDetails(id, type);
        if (!meta) return res.send("Errore Metadata TMDB");
        
        console.log(`🔍 Manual Scraping: ${meta.title}`);

        // Scraping (cerca ITA, ma puoi abilitare Eng nelle opzioni se vuoi)
        const torrents = await searchMagnet(meta.title, meta.year, tmdbType, meta.imdb_id, { allowEng: false });
        
        // Salvataggio nel DB (Batch)
        await saveTorrentsBatch(torrents, { ...meta, tmdb_id: meta.tmdb_id });

        // Ricarica per mostrare i risultati
        const savedTorrents = await getTorrents(meta.tmdb_id);
        
        res.render('details', { meta, torrents: savedTorrents, message: `✅ Salvati ${torrents.length} torrent!` });
    } catch (e) { 
        res.send("Errore Server: " + e.message); 
    }
});

// --- API PER L'ADDON (LETTURA DATI) ---
app.get('/api/get/:tmdb_id', async (req, res) => {
    const { season, episode } = req.query;
    const torrents = await getTorrents(req.params.tmdb_id, season, episode);
    
    if(torrents.length > 0) {
        res.json({ tmdb_id: req.params.tmdb_id, count: torrents.length, torrents });
    } else {
        res.status(404).json({ error: "Nessun torrent trovato nel DB per questo ID" });
    }
});

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => console.log(`🚀 Leviathan GUI attiva su http://localhost:${PORT}`));
