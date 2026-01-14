const { HttpsProxyAgent } = require('https-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');

const normalizeServiceName = (serviceName = '') => serviceName.toLowerCase().replace(/[.-]/g, '');

class DebridProxyManager {
    constructor() {
        this.proxyUrl = process.env.DEBRID_HTTP_PROXY || null;
        this.perServiceProxies = this.parsePerServiceProxies(process.env.DEBRID_PER_SERVICE_PROXIES || '');
        this.proxyConfig = this.parseProxyConfig(process.env.DEBRID_PROXY_SERVICES || '*:false');
        
        this.agent = null;
        this.perServiceAgents = new Map();
        
        // Setup iniziale
        if (this.proxyUrl) {
            this.agent = this.createProxyAgent(this.proxyUrl);
            console.log(`[PROXY] Sistema avviato con proxy: ${this.proxyUrl.replace(/:[^:]*@/, ':***@')}`); // Maschera la password nei log
        }
    }

    // Parsing configurazioni
    parsePerServiceProxies(str) {
        const proxies = {};
        if (!str) return proxies;
        str.split(',').forEach(pair => {
            const [svc, url] = pair.split(/:(.+)/); // Split sicuro al primo ':'
            if (svc && url) proxies[normalizeServiceName(svc.trim())] = url.trim();
        });
        return proxies;
    }

    parseProxyConfig(str) {
        const config = { wildcard: false, services: {} };
        if (!str) return config;
        str.split(',').forEach(pair => {
            const [svc, val] = pair.split(':');
            if (svc.trim() === '*') config.wildcard = (val.trim() === 'true');
            else config.services[normalizeServiceName(svc.trim())] = (val.trim() === 'true');
        });
        return config;
    }

    // Creazione Agente (HTTP o SOCKS)
    createProxyAgent(proxyUrl) {
        try {
            const opts = { keepAlive: true, timeout: 10000 };
            if (proxyUrl.startsWith('socks')) return new SocksProxyAgent(proxyUrl, opts);
            return new HttpsProxyAgent(proxyUrl, opts);
        } catch (e) {
            console.error(`[PROXY] Errore creazione agente: ${e.message}`);
            return null;
        }
    }

    // Decide se usare il proxy per un dato servizio
    getAxiosConfig(serviceName, baseConfig = {}) {
        const normService = normalizeServiceName(serviceName);
        let useProxy = false;

        // 1. C'è un proxy specifico per questo servizio?
        if (this.perServiceProxies[normService]) {
            const specificAgent = this.createProxyAgent(this.perServiceProxies[normService]);
            return { ...baseConfig, httpAgent: specificAgent, httpsAgent: specificAgent, proxy: false };
        }

        // 2. È abilitato globalmente o specificamente?
        if (this.proxyConfig.services[normService] !== undefined) {
            useProxy = this.proxyConfig.services[normService];
        } else {
            useProxy = this.proxyConfig.wildcard;
        }

        if (useProxy && this.agent) {
            return { ...baseConfig, httpAgent: this.agent, httpsAgent: this.agent, proxy: false };
        }

        return baseConfig; // Nessun proxy
    }
}

module.exports = new DebridProxyManager();
