const axios = require('axios');
// Rimuoviamo spazi vuoti dalla chiave per sicurezza
const API_KEY = (process.env.TMDB_KEY || "").trim();

// Configurazione base
const BASE_URL = 'https://api.themoviedb.org/3';
const OPTS = { api_key: API_KEY, language: 'it-IT', include_adult: false };

// --- 1. RICERCA MANUALE ---
async function searchMulti(query) {
    try {
        if (!API_KEY) throw new Error("TMDB_KEY mancante");
        const { data } = await axios.get(`${BASE_URL}/search/multi`, { params: { ...OPTS, query } });
        
        return data.results
            .filter(r => r.media_type === 'movie' || r.media_type === 'tv')
            .map(item => {
                // FIX COMPATIBILITA' NODE VECCHIO
                const dateStr = item.media_type === 'movie' ? item.release_date : item.first_air_date;
                return {
                    id: item.id,
                    title: item.media_type === 'movie' ? item.title : item.name,
                    original_title: item.media_type === 'movie' ? item.original_title : item.original_name,
                    year: (dateStr || '').split('-')[0],
                    type: item.media_type === 'movie' ? 'movie' : 'series',
                    overview: item.overview,
                    poster_path: item.poster_path
                };
            });
    } catch (e) { 
        console.error("[TMDB] Errore Search:", e.message);
        return []; 
    }
}

// --- 2. DETTAGLI COMPLETI ---
async function getDetails(id, type) {
    try {
        if (!id) throw new Error("ID mancante");

        const endpointType = (type === 'series' || type === 'tv') ? 'tv' : 'movie';
        
        // console.log(`🔍 [TMDB] Richiedo dettagli per: ${endpointType}/${id}`);

        const { data } = await axios.get(`${BASE_URL}/${endpointType}/${id}`, { 
            params: { ...OPTS, append_to_response: 'external_ids' } 
        });

        // FIX COMPATIBILITA' NODE VECCHIO
        const dateStr = endpointType === 'movie' ? data.release_date : data.first_air_date;
        const imdbId = data.external_ids ? data.external_ids.imdb_id : null;

        return {
            tmdb_id: id.toString(),
            imdb_id: imdbId,
            title: endpointType === 'movie' ? data.title : data.name,
            original_title: endpointType === 'movie' ? data.original_title : data.original_name,
            year: (dateStr || '').split('-')[0],
            type: endpointType === 'movie' ? 'movie' : 'series'
        };
    } catch (e) { 
        // console.error(`❌ [TMDB] Errore Metadata (ID: ${id}):`, e.message);
        return null; 
    }
}

// --- 3. DISCOVERY (Automazione) ---
async function getDiscovery(type, page = 1) {
    try {
        const endpointType = (type === 'series' || type === 'tv') ? 'tv' : 'movie';
        const endpoint = endpointType === 'movie' ? 'movie/popular' : 'tv/popular';
        
        const { data } = await axios.get(`${BASE_URL}/${endpoint}`, { 
            params: { ...OPTS, page: page } 
        });

        return data.results.map(item => {
            // FIX COMPATIBILITA' NODE VECCHIO
            const dateStr = endpointType === 'movie' ? item.release_date : item.first_air_date;
            return {
                id: item.id,
                title: endpointType === 'movie' ? item.title : item.name,
                original_title: endpointType === 'movie' ? item.original_title : item.original_name,
                year: (dateStr || '').split('-')[0],
                type: endpointType === 'movie' ? 'movie' : 'series'
            };
        });
    } catch (e) { 
        console.error("[TMDB] Errore Discovery:", e.message);
        return []; 
    }
}

module.exports = { searchMulti, getDetails, getDiscovery };
