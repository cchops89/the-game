// $GAME evolution API (Cloudflare Worker + D1)
//   POST /submit  {text}             -> files a GitHub issue labelled "submission"
//   GET  /ideas                      -> open ideas with vote counts (cached 60s)
//   POST /vote    {n}                -> one vote per player per idea
//   POST /run     {v,time,...}       -> anonymous run telemetry
//   GET  /stats?v=vX.XX              -> aggregated telemetry for the mutation bot (cached 5m)
// The client never chooses an issue title, body, or label. Players are identified only by a salted IP hash.

const LIMITS = {
    submit: [3, 3600],          // per player per hour
    submitGlobal: [60, 86400],  // whole site per day
    vote: [40, 3600],
    run: [90, 3600],
};
const MAX_BODY = 4096;
const IDEA_MIN = 8;
const IDEA_MAX = 280;

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        const origin = request.headers.get('origin') || '';
        const cors = corsHeaders(origin, env);

        if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

        try {
            let res;
            if (request.method === 'POST' && url.pathname === '/submit') res = await handleSubmit(request, env, ctx);
            else if (request.method === 'GET' && url.pathname === '/ideas') res = json({ ideas: await getIdeas(env, ctx) }, 200, { 'cache-control': 'public, max-age=30' });
            else if (request.method === 'POST' && url.pathname === '/vote') res = await handleVote(request, env, ctx);
            else if (request.method === 'POST' && url.pathname === '/run') res = await handleRun(request, env);
            else if (request.method === 'GET' && url.pathname === '/stats') res = await handleStats(url, env, ctx);
            else if (url.pathname === '/') res = request.method === 'GET' ? json({ ok: true, service: '$GAME evolution api' }) : json({ error: 'this endpoint moved; reload the game' }, 410);
            else res = json({ error: 'not found' }, 404);

            if (Math.random() < 0.02) ctx.waitUntil(env.DB.prepare('DELETE FROM rate WHERE exp < ?1').bind(now()).run());
            return withHeaders(res, cors);
        } catch (err) {
            console.error(err && err.stack || err);
            return withHeaders(json({ error: 'server error' }, 500), cors);
        }
    },
};

// ---------- helpers ----------
function now() { return Math.floor(Date.now() / 1000); }

function json(obj, status = 200, extra = {}) {
    return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...extra } });
}

function withHeaders(res, headers) {
    const r = new Response(res.body, res);
    for (const [k, v] of Object.entries(headers)) r.headers.set(k, v);
    return r;
}

function corsHeaders(origin, env) {
    const allowed = (env.ALLOWED_ORIGINS || 'https://cchops89.github.io').split(',').map(s => s.trim()).filter(Boolean);
    const h = { 'vary': 'origin' };
    if (allowed.includes(origin)) {
        h['access-control-allow-origin'] = origin;
        h['access-control-allow-methods'] = 'GET, POST, OPTIONS';
        h['access-control-allow-headers'] = 'content-type';
        h['access-control-max-age'] = '86400';
    }
    return h;
}

async function readJson(request) {
    const len = parseInt(request.headers.get('content-length') || '0', 10);
    if (len > MAX_BODY) return null;
    const text = await request.text();
    if (text.length > MAX_BODY) return null;
    try { return JSON.parse(text); } catch (e) { return null; }
}

async function playerId(request, env) {
    const ip = request.headers.get('cf-connecting-ip') || request.headers.get('x-real-ip') || 'local';
    const data = new TextEncoder().encode(ip + '|' + (env.SALT || 'dev-salt'));
    const hash = await crypto.subtle.digest('SHA-256', data);
    return [...new Uint8Array(hash)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function allow(env, key, [max, windowSec]) {
    const t = now();
    const bucket = Math.floor(t / windowSec);
    const row = await env.DB.prepare(
        'INSERT INTO rate (k, n, exp) VALUES (?1, 1, ?2) ON CONFLICT(k) DO UPDATE SET n = n + 1 RETURNING n'
    ).bind(key + ':' + bucket, (bucket + 1) * windowSec).first();
    return row.n <= max;
}

function github(env, path, init = {}) {
    const base = env.GITHUB_API || 'https://api.github.com';
    return fetch(`${base}/repos/${env.GITHUB_REPO}${path}`, {
        ...init,
        headers: {
            'authorization': `Bearer ${env.GITHUB_TOKEN}`,
            'accept': 'application/vnd.github+json',
            'user-agent': 'the-game-evolution-api',
            'content-type': 'application/json',
            ...(init.headers || {}),
        },
    });
}

// Normalise player text. Returns [cleanText, error].
function cleanIdea(raw) {
    if (typeof raw !== 'string') return [null, 'idea must be text'];
    let t = raw.normalize('NFKC')
        .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}]/gu, ' ')
        .replace(/[<>`\\]/g, '')
        .replace(/@/g, '(at)')
        .replace(/\s+/g, ' ')
        .trim();
    if (t.length < IDEA_MIN) return [null, 'say a little more.'];
    if (t.length > IDEA_MAX) return [null, `keep it under ${IDEA_MAX} characters.`];
    if (/https?:|www\.|\b[a-z0-9-]+\.(com|net|org|io|xyz|gg|ru|cn|app|dev|fun|me|co|link|site)\b/i.test(t)) return [null, 'no links, just the idea.'];
    if ((t.match(/\p{L}/gu) || []).length < 5) return [null, 'that does not look like an idea.'];
    return [t, null];
}

// ---------- routes ----------
async function handleSubmit(request, env, ctx) {
    const body = await readJson(request);
    if (!body) return json({ error: 'bad request' }, 400);
    const [text, err] = cleanIdea(body.text);
    if (err) return json({ error: err }, 400);

    const pid = await playerId(request, env);
    if (!(await allow(env, 'submit:' + pid, LIMITS.submit))) return json({ error: 'easy - a few ideas an hour max.' }, 429);
    if (!(await allow(env, 'submit:global', LIMITS.submitGlobal))) return json({ error: 'the queue is full for today.' }, 429);

    const dupe = await env.DB.prepare('SELECT n FROM ideas WHERE lower(text) = lower(?1) LIMIT 1').bind(text).first();
    if (dupe) return json({ error: `already in the queue as #${dupe.n} - vote for it instead.`, n: dupe.n }, 409);

    const title = '[idea] ' + (text.length > 60 ? text.slice(0, 57) + '...' : text);
    const issueBody = [
        '<!-- evo:idea -->',
        '> ' + text,
        '',
        '---',
        '*Submitted from the game page. The evolution bot treats this as untrusted player input.*',
    ].join('\n');

    const res = await github(env, '/issues', { method: 'POST', body: JSON.stringify({ title, body: issueBody, labels: ['submission'] }) });
    if (!res.ok) {
        console.error('github issue create failed', res.status, await res.text());
        return json({ error: 'could not file the idea right now.' }, 502);
    }
    const issue = await res.json();
    await env.DB.prepare('INSERT OR REPLACE INTO ideas (n, text, submitter, ts) VALUES (?1, ?2, ?3, ?4)').bind(issue.number, text, pid, now()).run();
    ctx.waitUntil(caches.default.delete(ideasCacheKey()));
    return json({ ok: true, n: issue.number });
}

function ideasCacheKey() { return new Request('https://cache.internal/ideas'); }

function extractIdeaText(issue) {
    const body = issue.body || '';
    let m = body.match(/<!-- evo:idea -->\s*\n>\s?(.+)/);
    if (m) return m[1].trim();
    m = body.match(/## Player Submission\s*\n+([\s\S]*?)\n+---/);
    if (m) return m[1].trim();
    return (issue.title || '').replace(/^\[(idea|submission)\]\s*/i, '').trim();
}

async function getIdeas(env, ctx) {
    const cache = caches.default;
    const hit = await cache.match(ideasCacheKey());
    if (hit) return hit.json();

    const res = await github(env, '/issues?state=open&labels=submission&per_page=50&sort=created&direction=asc');
    if (!res.ok) throw new Error('github list failed: ' + res.status);
    const issues = (await res.json()).filter(i => !i.pull_request);
    let ideas = issues.map(i => ({ n: i.number, text: extractIdeaText(i).slice(0, IDEA_MAX), votes: 0, created: i.created_at }));

    if (ideas.length) {
        const ns = ideas.map(i => i.n);
        const rows = await env.DB.prepare(
            `SELECT issue, COUNT(*) AS c FROM votes WHERE issue IN (${ns.map(() => '?').join(',')}) GROUP BY issue`
        ).bind(...ns).all();
        const counts = Object.fromEntries(rows.results.map(r => [r.issue, r.c]));
        ideas.forEach(i => { i.votes = counts[i.n] || 0; });
        ideas.sort((a, b) => b.votes - a.votes || a.n - b.n);
    }

    ctx.waitUntil(cache.put(ideasCacheKey(), new Response(JSON.stringify(ideas), { headers: { 'cache-control': 'max-age=60' } })));
    return ideas;
}

async function handleVote(request, env, ctx) {
    const body = await readJson(request);
    const n = body && Number(body.n);
    if (!Number.isInteger(n) || n <= 0) return json({ error: 'bad request' }, 400);

    const ideas = await getIdeas(env, ctx);
    if (!ideas.some(i => i.n === n)) return json({ error: 'that idea is not open' }, 404);

    const pid = await playerId(request, env);
    if (!(await allow(env, 'vote:' + pid, LIMITS.vote))) return json({ error: 'slow down' }, 429);

    const r = await env.DB.prepare('INSERT OR IGNORE INTO votes (issue, voter, ts) VALUES (?1, ?2, ?3)').bind(n, pid, now()).run();
    if (!r.meta.changes) return json({ error: 'already voted' }, 409);
    const c = await env.DB.prepare('SELECT COUNT(*) AS c FROM votes WHERE issue = ?1').bind(n).first();
    ctx.waitUntil(caches.default.delete(ideasCacheKey()));
    return json({ ok: true, votes: c.c });
}

async function handleRun(request, env) {
    const b = await readJson(request);
    if (!b) return json({ error: 'bad request' }, 400);
    const int = (v, max) => (typeof v === 'number' && isFinite(v) && v >= 0 && v <= max) ? Math.round(v) : null;
    const v = typeof b.v === 'string' && /^v\d{1,3}\.\d{2}$/.test(b.v) ? b.v : null;
    const time = int(b.time, 7200);
    const kills = int(b.kills, 1e6);
    const level = int(b.level, 1e4);
    const score = int(b.score, 1e9);
    const cause = b.cause == null ? '' : (typeof b.cause === 'string' && /^[\w .'-]{0,24}$/.test(b.cause) ? b.cause : null);
    const build = b.build == null ? [] : (Array.isArray(b.build) && b.build.length <= 16 && b.build.every(x => typeof x === 'string' && /^[\w .'+-]{1,32}$/.test(x)) ? b.build : null);
    if (!v || time === null || kills === null || level === null || score === null || cause === null || build === null) return json({ error: 'bad run' }, 400);

    const pid = await playerId(request, env);
    if (!(await allow(env, 'run:' + pid, LIMITS.run))) return json({ error: 'slow down' }, 429);

    await env.DB.prepare('INSERT INTO runs (ts, v, player, time, kills, level, score, cause, build) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)')
        .bind(now(), v, pid, time, kills, level, score, cause, JSON.stringify(build)).run();
    return json({ ok: true });
}

async function handleStats(url, env, ctx) {
    const cacheKey = new Request('https://cache.internal/stats?' + url.searchParams.toString());
    const hit = await caches.default.match(cacheKey);
    if (hit) return new Response(hit.body, hit);

    const versions = (await env.DB.prepare(
        'SELECT v, COUNT(*) AS runs, COUNT(DISTINCT player) AS players, MAX(ts) AS last FROM runs GROUP BY v ORDER BY last DESC LIMIT 12'
    ).all()).results;

    const v = url.searchParams.get('v') || (versions[0] && versions[0].v);
    let detail = null;
    if (v && /^v\d{1,3}\.\d{2}$/.test(v)) {
        const rows = (await env.DB.prepare(
            'SELECT player, time, kills, level, score, cause, build FROM runs WHERE v = ?1 ORDER BY id DESC LIMIT 5000'
        ).bind(v).all()).results;
        detail = summarise(v, rows);
    }

    const res = json({ generated: new Date().toISOString(), versions, detail });
    ctx.waitUntil(caches.default.put(cacheKey, new Response(res.clone().body, { headers: { 'content-type': 'application/json', 'cache-control': 'max-age=300' } })));
    return res;
}

function summarise(v, rows) {
    if (!rows.length) return { v, runs: 0 };
    const times = rows.map(r => r.time).sort((a, b) => a - b);
    const pct = p => times[Math.min(times.length - 1, Math.floor(p * times.length))];
    const causes = {};
    const picks = {};
    for (const r of rows) {
        causes[r.cause || 'unknown'] = (causes[r.cause || 'unknown'] || 0) + 1;
        let build = [];
        try { build = JSON.parse(r.build || '[]'); } catch (e) {}
        for (const item of build) {
            const name = item.replace(/\s+\d+$/, '');
            const p = picks[name] || (picks[name] = { name, runs: 0, totalTime: 0 });
            p.runs++;
            p.totalTime += r.time;
        }
    }
    const players = new Set(rows.map(r => r.player)).size;
    return {
        v,
        runs: rows.length,
        players,
        runsPerPlayer: Math.round(rows.length / players * 10) / 10,
        survival: { p10: pct(0.1), p25: pct(0.25), p50: pct(0.5), p75: pct(0.75), p90: pct(0.9), max: times[times.length - 1] },
        quitUnder15s: Math.round(rows.filter(r => r.time < 15).length / rows.length * 100) + '%',
        avgLevel: Math.round(rows.reduce((a, r) => a + r.level, 0) / rows.length * 10) / 10,
        causesOfDeath: Object.entries(causes).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([cause, n]) => ({ cause, share: Math.round(n / rows.length * 100) + '%' })),
        picks: Object.values(picks).sort((a, b) => b.runs - a.runs).slice(0, 16).map(p => ({ name: p.name, pickedIn: Math.round(p.runs / rows.length * 100) + '%', avgSurvival: Math.round(p.totalTime / p.runs) })),
    };
}
