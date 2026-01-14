const axios = require('axios');
const cheerio = require('cheerio');

const TG_BASE_URL = "https://torrentgalaxy.one";

const HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Referer': 'https://torrentgalaxy.one/',
    'Connection': 'keep-alive',
    'Upgrade-Insecure-Requests': '1'
};

// Parole da escludere per evitare falsi positivi nel titolo
const BAD_LINKS = ["magnet:", "dnld", "nfo", "comment", "file", "user", "team", "login", "register"];

async function searchMagnet(query) {
    // URL Standard (torrents.php è più stabile per il parsing rispetto a get-posts)
    const searchUrl = `${TG_BASE_URL}/torrents.php?search=${encodeURIComponent(query)}&lang=0&nox=1`;

    try {
        const { data } = await axios.get(searchUrl, { headers: HEADERS, timeout: 6000 });
        const $ = cheerio.load(data);
        
        const results = [];
        const seenMagnets = new Set();
        
        // 1. Identificazione Righe: Cerca i div tablerow (Desktop) o fallback su div generici (Mobile)
        let rows = $('div.tgxtablerow');
        if (rows.length === 0) {
            // Fallback mobile: cerca contenitori vicini ai magneti
            rows = $('a[href^="magnet:"]').closest('div[style*="border"], div.card, div.row');
        }

        if (rows.length > 0) {
            rows.each((i, rowElem) => {
                const row = $(rowElem);
                
                // 2. Ancora (Anchor): Il magnete è l'elemento fondamentale
                const magnetLink = row.find('a[href^="magnet:"]').first();
                const magnetHref = magnetLink.attr('href');

                if (!magnetHref || seenMagnets.has(magnetHref)) return;

                // 3. Titolo: Il primo link valido nella stessa riga che NON è il magnete
                const allLinks = row.find('a');
                let titleLink = null;

                allLinks.each((j, linkElem) => {
                    const link = $(linkElem);
                    const href = link.attr('href') || "";
                    const text = link.text().trim();

                    // Filtri rapidi
                    if (href.length < 2 || text.length < 2) return;
                    if (BAD_LINKS.some(bad => href.toLowerCase().includes(bad))) return;

                    // Trovato!
                    titleLink = link;
                    return false; // Break
                });

                if (titleLink) {
                    const title = titleLink.text().trim();
                    let link = titleLink.attr('href');
                    if (link && !link.startsWith('http')) {
                        link = TG_BASE_URL + (link.startsWith('/') ? link : '/' + link);
                    }

                    // 4. Metadati (Size & Seeders)
                    const rowText = row.text();
                    const sizeMatch = rowText.match(/(\d+(\.\d+)?\s?(GB|MB|KB))/i);
                    
                    let seeders = 0;
                    // Cerca prima nei tag colorati (tipici di TGx)
                    const greenText = row.find('font[color="green"], span[style*="green"]').text();
                    if (greenText) {
                        seeders = parseInt(greenText.replace(/\D/g, '')) || 0;
                    } else {
                        // Fallback regex nel testo
                        const seedMatch = rowText.match(/S\/L\s*:?\s*(\d+)/i);
                        if (seedMatch) seeders = parseInt(seedMatch[1]);
                    }

                    seenMagnets.add(magnetHref);
                    results.push({
                        title: title,
                        link: link,
                        magnet: magnetHref,
                        size: sizeMatch ? sizeMatch[0] : "Unknown",
                        seeders: seeders,
                        source: "TorrentGalaxy"
                    });
                }
            });
        }

        // 5. Fallback Disperato (Solo se la logica righe fallisce totalmente ma ci sono magneti)
        if (results.length === 0 && $('a[href^="magnet:"]').length > 0) {
            $('a[href^="magnet:"]').each((i, elem) => {
                const mag = $(elem).attr('href');
                if (seenMagnets.has(mag)) return;
                
                // Prende il testo grezzo del genitore come titolo
                let rawTitle = $(elem).parent().text().trim().split('\n')[0];
                if (rawTitle.length > 5) {
                    seenMagnets.add(mag);
                    results.push({
                        title: rawTitle.substring(0, 60),
                        link: searchUrl,
                        magnet: mag,
                        size: "Unknown",
                        seeders: 0,
                        source: "TorrentGalaxy"
                    });
                }
            });
        }
        
        return results;

    } catch (error) {
        console.error(`❌ [TGx] Error: ${error.message}`);
        return [];
    }
}

module.exports = { searchMagnet };
