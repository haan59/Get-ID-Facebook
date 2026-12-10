// Vercel serverless function: GET /api/resolve?url=<facebook link>
// Same job as server.ps1: open the link, follow redirects (Facebook hosts only),
// return the IDs found in the final address and in the page source.
// If the ACCESS_KEY environment variable is set, callers must send it in the x-idfb-key header.

const https = require('https');
const zlib = require('zlib');

const HOST = /(^|\.)(facebook\.com|fb\.com|fb\.watch|fb\.me)$/i;
const MAX_REDIRECTS = 8;
const TIMEOUT_MS = 20000;
const MAX_BYTES = 8 * 1024 * 1024;

// The headers a browser sends when you type an address and press Enter.
// Facebook answers HTTP 400 "Error" when the Sec-Fetch-* ones are missing.
const BASE_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8',
    'Accept-Encoding': 'gzip, deflate, br',
    'Cache-Control': 'max-age=0',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1'
};

// First pattern that matches wins. Keep in sync with server.ps1.
const POST_PATTERNS = [
    /"post_id":"([1-9]\d{4,})"/,
    /"top_level_post_id":"([1-9]\d{4,})"/,
    /"share_fbid":"([1-9]\d{4,})"/,
    /story_fbid=([1-9]\d{4,})/,
    /"story_fbid":\[?"([1-9]\d{4,})"/
];
const OWNER_PATTERNS = [
    /"content_owner_id_new":"([1-9]\d{4,})"/,
    /"owning_profile_id":"([1-9]\d{4,})"/,
    /"page_id":"([1-9]\d{4,})"/,
    /"pageID":"([1-9]\d{4,})"/,
    /"userID":"([1-9]\d{4,})"/,
    /fb:\/\/profile\/([1-9]\d{4,})/,
    /fb:\/\/page\/\?id=([1-9]\d{4,})/,
    /"profile_owner":"([1-9]\d{4,})"/
];
const GROUP_PATTERNS = [
    /"groupID":"([1-9]\d{4,})"/,
    /fb:\/\/group\/\??(?:id=)?([1-9]\d{4,})/,
    /"group_id":"([1-9]\d{4,})"/
];

function findFirst(text, patterns) {
    for (const p of patterns) {
        const m = text.match(p);
        if (m) return m[1];
    }
    return '';
}

function findMeta(html, property) {
    const p = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = html.match(new RegExp('<meta[^>]+property="' + p + '"[^>]+content="([^"]+)"'))
        || html.match(new RegExp('<meta[^>]+content="([^"]+)"[^>]+property="' + p + '"'));
    if (!m) return '';
    return m[1]
        .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
        .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function isAllowed(url) {
    return (url.protocol === 'http:' || url.protocol === 'https:') && HOST.test(url.hostname);
}

// One GET without following redirects. Resolves { status, headers, body }.
function getOnce(url, headers) {
    return new Promise((resolve, reject) => {
        const req = https.request(url, { method: 'GET', headers, timeout: TIMEOUT_MS }, (res) => {
            const chunks = [];
            let size = 0;
            res.on('data', (c) => {
                size += c.length;
                if (size > MAX_BYTES) { req.destroy(new Error('response too large')); return; }
                chunks.push(c);
            });
            res.on('error', reject);
            res.on('end', () => {
                let buf = Buffer.concat(chunks);
                const enc = String(res.headers['content-encoding'] || '').toLowerCase();
                try {
                    if (enc === 'gzip') buf = zlib.gunzipSync(buf);
                    else if (enc === 'deflate') buf = zlib.inflateSync(buf);
                    else if (enc === 'br') buf = zlib.brotliDecompressSync(buf);
                } catch (e) { reject(e); return; }
                resolve({ status: res.statusCode, headers: res.headers, body: buf.toString('utf8') });
            });
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
        req.end();
    });
}

async function resolveLink(link) {
    let url;
    try { url = new URL(link); } catch (e) { return { ok: false, error: 'bad_url' }; }
    if (!isAllowed(url)) return { ok: false, error: 'bad_host' };

    const jar = new Map();
    // Optional: FB_COOKIE holds the cookie of a spare Facebook account ("c_user=...; xs=...").
    // With it the link is opened as that account instead of anonymously.
    const account = new Map();
    for (const pair of String(process.env.FB_COOKIE || '').split(';')) {
        const eq = pair.indexOf('=');
        if (eq > 0 && pair.slice(eq + 1).trim()) account.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    try {
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
            if (!isAllowed(url)) return { ok: false, error: 'left_facebook', finalUrl: url.href };
            url.protocol = 'https:';

            const headers = Object.assign({}, BASE_HEADERS);
            // The account cookie goes to facebook.com only, never to the other allowed hosts.
            const cookies = new Map(/(^|\.)facebook\.com$/i.test(url.hostname) ? account : []);
            for (const [k, v] of jar) cookies.set(k, v);
            if (cookies.size) headers.Cookie = [...cookies].map(([k, v]) => k + '=' + v).join('; ');

            const resp = await getOnce(url, headers);

            for (const c of resp.headers['set-cookie'] || []) {
                const pair = c.split(';')[0];
                const eq = pair.indexOf('=');
                if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
            }

            const location = resp.headers.location;
            if (resp.status >= 300 && resp.status < 400 && location) {
                url = new URL(location, url);
                continue;
            }

            const html = resp.body;
            return {
                ok: true,
                account: account.size > 0,
                status: resp.status,
                finalUrl: url.href,
                size: html.length,
                title: ((html.match(/<title[^>]*>([^<]*)/i) || [])[1] || '').trim().slice(0, 120),
                ogUrl: findMeta(html, 'og:url'),
                appUrl: findMeta(html, 'al:android:url'),
                html: {
                    postId: findFirst(html, POST_PATTERNS),
                    ownerId: findFirst(html, OWNER_PATTERNS),
                    groupId: findFirst(html, GROUP_PATTERNS)
                }
            };
        }
        return { ok: false, error: 'fetch_failed', detail: 'too many redirects' };
    } catch (e) {
        return { ok: false, error: 'fetch_failed', detail: String(e && e.message || e) };
    }
}

module.exports = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'method' });

    const key = process.env.ACCESS_KEY;
    if (key) {
        let sent = '';
        try { sent = decodeURIComponent(String(req.headers['x-idfb-key'] || '')); } catch (e) { }
        if (sent !== key) return res.status(401).json({ ok: false, error: 'locked' });
    }

    const result = await resolveLink(String(req.query.url || ''));
    return res.status(200).json(result);
};
