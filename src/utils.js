/**
 * Estrae un InfoHash pulito (40 caratteri hex, lowercase)
 */
function extractInfoHash(input) {
    if (!input || typeof input !== 'string') return null;
    const cleanInput = input.trim();
    if (/^[a-fA-F0-9]{40}$/.test(cleanInput)) return cleanInput.toLowerCase();
    const match = cleanInput.match(/btih:([a-fA-F0-9]{40})/i);
    return (match && match[1]) ? match[1].toLowerCase() : null;
}

/**
 * Converte stringhe come "1.5 GB", "500 MB" in byte interi
 */
function parseSize(sizeStr) {
    if (!sizeStr) return 0;
    const match = sizeStr.toString().match(/([\d.,]+)\s*(TB|GB|MB|KB|B)/i);
    if (!match) return 0;
    let val = parseFloat(match[1].replace(',', '.'));
    const unit = match[2].toUpperCase();
    if (unit.includes('T')) val *= 1024 ** 4;
    else if (unit.includes('G')) val *= 1024 ** 3;
    else if (unit.includes('M')) val *= 1024 ** 2;
    else if (unit.includes('K')) val *= 1024;
    return Math.round(val);
}

module.exports = { extractInfoHash, parseSize };
