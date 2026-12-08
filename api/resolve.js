// Vercel serverless function: GET /api/resolve?url=<facebook link>
// Same job as server.ps1: open the link, follow redirects (Facebook hosts only),
// return the IDs found in the final address and in the page source.
// If the ACCESS_KEY environment variable is set, callers must send it in the x-idfb-key header.

const HOST = /(^|\.)(facebook\.com|fb\.com|fb\.watch|fb\.me)$/i;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const MAX_REDIRECTS = 8;
const TIMEOUT_MS = 20000;

// First pattern that matches wins. Keep in sync with server.ps1.
const POST_PATTERNS = [
    /"post_id":"([1-9]\d{4,})"/,
    /"top_level_post_id":"([1-9]\d{4,})"/,
    /"share_fbid":"([1-9]\d{4,})"/,
    /story_fbid=([1-9]\d{4,})/,
    /"story_fbid":\[?"([1-9]\d{4,})"/,
    /"video_id":"([1-9]\d{4,})"/,
    /"videoId":"([1-9]\d{4,})"/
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

async function resolveLink(link) {
    let url;
    try { url = new URL(link); } catch (e) { return { ok: false, error: 'bad_url' }; }
    if (!isAllowed(url)) return { ok: false, error: 'bad_host' };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    const jar = new Map();
    try {
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
            if (!isAllowed(url)) return { ok: false, error: 'left_facebook', finalUrl: url.href };

            const headers = {
                'User-Agent': USER_AGENT,
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8'
            };
            if (jar.size) headers.Cookie = [...jar].map(([k, v]) => k + '=' + v).join('; ');

            const resp = await fetch(url, { headers, redirect: 'manual', signal: controller.signal });

            const cookies = typeof resp.headers.getSetCookie === 'function' ? resp.headers.getSetCookie() : [];
            for (const c of cookies) {
                const pair = c.split(';')[0];
                const eq = pair.indexOf('=');
                if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
            }

            const location = resp.headers.get('location');
            if (resp.status >= 300 && resp.status < 400 && location) {
                url = new URL(location, url);
                continue;
            }

            const html = await resp.text();
            return {
                ok: true,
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
    } finally {
        clearTimeout(timer);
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
