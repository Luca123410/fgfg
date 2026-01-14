const axios = require('axios');
const API_KEY = process.env.TMDB_KEY;

// Configurazione base
const BASE_URL = 'https://api.themoviedb.org/3';
const OPTS = { api_key: API_KEY, language: 'it-IT', include_adult: false };

async function searchMulti(query) {
    try {
        const { data } = await axios.get(`${BASE_URL}/search/multi`, { params: { ...OPTS, query } });
        return data.results.filter(r => r.media_type === 'movie' || r.media_type === 'tv');
    } catch (e) { return []; }
}

async function getDetails(id, type) {
    try {
        const { data } = await axios.get(`${BASE_URL}/${type}/${id}`, { 
            params: { ...OPTS, append_to_response: 'external_ids' } 
        });
        return {
            tmdb_id: id.toString(),
            imdb_id: data.external_ids?.imdb_id,
            title: type === 'movie' ? data.title : data.name,
            year: (type === 'movie' ? data.release_date : data.first_air_date)?.split('-')[0],
            type: type === 'movie' ? 'movie' : 'series'
        };
    } catch (e) { return null; }
}

// --- NUOVA FUNZIONE PER L'AUTOMAZIONE ---
async function getDiscovery(type, page = 1) {
    try {
        // Scarica i più popolari ordinati per popolarità
        const endpoint = type === 'movie' ? 'movie/popular' : 'tv/popular';
        const { data } = await axios.get(`${BASE_URL}/${endpoint}`, { 
            params: { ...OPTS, page: page } 
        });
        return data.results.map(item => ({
            id: item.id,
            title: type === 'movie' ? item.title : item.name,
            year: (type === 'movie' ? item.release_date : item.first_air_date)?.split('-')[0],
            type: type === 'movie' ? 'movie' : 'series' // Normalizziamo per engines.js
        }));
    } catch (e) { 
        console.error("Errore TMDB Discovery:", e.message);
        return []; 
    }
}

module.exports = { searchMulti, getDetails, getDiscovery };
