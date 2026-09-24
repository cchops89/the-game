// Full check pipeline for game.html: static gate -> headless smoke test -> autopilot playtest.
// Used by the mutation bot (as a tool and as the final gate) and runnable by hand:
//   node test/check.js [path/to/game.html] [--quick]
const fs = require('fs');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright-core');
const { runGate } = require('./gate');

const ROOT = path.join(__dirname, '..');
const CHROME_PATHS = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
].filter(Boolean);

const AUTOPILOT_RUNS = 6;
const RUN_CAP = 480;       // sim seconds per autopilot run
const IDLE_CAP = 300;      // an idle player must die before this
const MIN_MEDIAN = 20;     // autopilot median survival below this = unplayable
const SHOT_TIMES = [35, 165];

function medianOf(a) {
    if (!a.length) return null;
    const s = [...a].sort((x, y) => x - y);
    return Math.round(s[Math.floor(s.length / 2)]);
}

function findChrome() {
    for (const p of CHROME_PATHS) if (fs.existsSync(p)) return p;
    throw new Error('Chrome not found; set CHROME_PATH');
}

function serve(file) {
    const server = http.createServer((req, res) => {
        const url = decodeURIComponent(req.url.split('?')[0]);
        const target = url === '/game.html' ? file : path.join(ROOT, url);
        if (!target.startsWith(ROOT) && target !== file) { res.writeHead(403); return res.end(); }
        fs.readFile(target, (err, buf) => {
            if (err) { res.writeHead(404); return res.end(); }
            const type = target.endsWith('.html') ? 'text/html' : target.endsWith('.json') ? 'application/json' : 'application/octet-stream';
            res.writeHead(200, { 'content-type': type });
            res.end(buf);
        });
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// Runs inside the page. Steers away from threats, toward gems, away from walls.
function autopilotChunk(opts) {
    const api = window.GAME_API;
    const dt = 1 / 30;
    const steps = Math.round(opts.secs / dt);
    let t0 = performance.now();
    for (let i = 0; i < steps; i++) {
        const s = api.state();
        if (s.mode === 'choice') {
            let pick = Math.floor(Math.random() * s.choices.length);
            if (opts.greedy) {
                const rank = c => ({ evo: 0, weapon: 1, passive: 2 })[c && c.kind] ?? 3;
                pick = s.choices.map((c, i) => [rank(c), Math.random(), i]).sort((a, b) => a[0] - b[0] || a[1] - b[1])[0][2];
            }
            api.choose(pick);
            continue;
        }
        if (s.mode !== 'playing') break;
        if (s.time >= opts.until) break;

        if (opts.idle) {
            api.input(0, 0);
        } else {
            const p = s.player, A = s.arena;
            let fx = 0, fy = 0, threat = 0;
            for (const e of s.enemies) {
                const dx = p.x - e.x, dy = p.y - e.y;
                const dist = Math.hypot(dx, dy) || 1;
                const gap = Math.max(8, dist - e.r - p.r);
                if (gap < 190) {
                    const w = (e.type === 'boss' ? 4 : 1) * 1800 / (gap * gap);
                    fx += dx / dist * w; fy += dy / dist * w; threat += w;
                }
            }
            for (const h of s.hazards) {
                const dx = p.x - h.x, dy = p.y - h.y;
                const dist = Math.hypot(dx, dy) || 1;
                if (dist < 110) { const w = 3000 / (dist * dist); fx += dx / dist * w; fy += dy / dist * w; threat += w; }
            }
            const m = 90;
            if (p.x - A.x < m) fx += (m - (p.x - A.x)) / m * 2;
            if (A.x + A.w - p.x < m) fx -= (m - (A.x + A.w - p.x)) / m * 2;
            if (p.y - A.y < m) fy += (m - (p.y - A.y)) / m * 2;
            if (A.y + A.h - p.y < m) fy -= (m - (A.y + A.h - p.y)) / m * 2;
            if (threat < 0.6 && s.pickups.length) {
                let best = null, bd = 260;
                for (const g of s.pickups) { const d = Math.hypot(g.x - p.x, g.y - p.y); if (d < bd) { bd = d; best = g; } }
                if (best) { fx += (best.x - p.x) / bd * 0.7; fy += (best.y - p.y) / bd * 0.7; }
            }
            fx += (A.x + A.w / 2 - p.x) / A.w * 0.4;
            fy += (A.y + A.h / 2 - p.y) / A.h * 0.4;
            const mag = Math.hypot(fx, fy);
            if (mag > 0.05) api.input(fx / mag, fy / mag); else api.input(0, 0);
        }
        api.tick(dt);
    }
    const s = api.state();
    return { mode: s.mode, time: s.time, level: s.level, kills: s.kills, score: s.score, hp: s.hp, cause: s.cause, build: s.build, enemies: s.enemies.length, wall: performance.now() - t0 };
}

async function playRun(page, { idle, greedy, cap, pending }) {
    await page.evaluate(() => { window.GAME_API.input(null); window.GAME_API.start(); });
    let last = null, wall = 0;
    const images = [];
    while (true) {
        while (pending.length && last && last.time > pending[0]) pending.shift();
        const until = pending.length ? Math.min(pending[0], cap) : cap;
        last = await page.evaluate(autopilotChunk, { secs: 15, until, idle, greedy });
        wall += last.wall;
        if (pending.length && last.mode === 'playing' && last.time >= pending[0]) {
            pending.shift();
            await page.waitForTimeout(120); // let rAF draw the current state
            const buf = await page.locator('#gameContainer').screenshot({ type: 'png' });
            images.push({ at: Math.round(last.time), png: buf.toString('base64') });
        }
        if (last.mode === 'over' || last.time >= cap) break;
        if (last.mode !== 'playing' && last.mode !== 'choice') break;
    }
    return { ...last, capped: last.mode !== 'over', wallMs: Math.round(wall), images };
}

async function runChecks(opts = {}) {
    const file = path.resolve(opts.file || path.join(ROOT, 'game.html'));
    const quick = !!opts.quick;
    const failures = [];
    const warnings = [];
    const metrics = {};
    let screenshots = [];

    const html = fs.readFileSync(file, 'utf8');
    const gate = runGate(html);
    if (!gate.ok) {
        return { ok: false, stage: 'gate', failures: gate.failures, warnings, metrics, screenshots };
    }

    const server = await serve(file);
    const port = server.address().port;
    const browser = await chromium.launch({
        executablePath: findChrome(),
        headless: true,
        args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
    });

    try {
        const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
        const errors = [];
        page.on('pageerror', e => errors.push('pageerror: ' + e.message));
        page.on('console', m => {
            if (m.type() === 'error') errors.push('console.error: ' + m.text());
        });
        page.on('request', r => {
            const u = r.url();
            if (!u.startsWith(`http://127.0.0.1:${port}/`) && !u.startsWith('data:')) errors.push('network request attempted: ' + u);
        });

        // ---- Smoke ----
        await page.goto(`http://127.0.0.1:${port}/game.html`);
        const hasApi = await page.waitForFunction(() => window.GAME_API && typeof window.GAME_API.state === 'function', null, { timeout: 5000 }).then(() => true, () => false);
        if (!hasApi) {
            failures.push('window.GAME_API missing after load');
            throw new Error('abort');
        }

        const contract = await page.evaluate(() => {
            const api = window.GAME_API;
            const missing = ['start', 'manual', 'tick', 'input', 'choose', 'state'].filter(k => typeof api[k] !== 'function');
            const s = api.state();
            const fields = ['mode', 'time', 'hp', 'maxHp', 'level', 'score', 'kills', 'player', 'arena', 'enemies', 'hazards', 'pickups', 'choices'];
            const missingFields = fields.filter(f => !(f in s));
            if (Array.isArray(s.choices) && s.choices.some(c => !c || typeof c.name !== 'string' || typeof c.kind !== 'string')) missingFields.push('choices[] items need {name, kind}');
            return { missing, missingFields, mode: s.mode, version: api.version };
        });
        if (contract.missing.length) failures.push('GAME_API missing functions: ' + contract.missing.join(', '));
        if (contract.missingFields.length) failures.push('GAME_API.state() missing fields: ' + contract.missingFields.join(', '));
        if (contract.mode !== 'menu') failures.push(`game should load into mode "menu", got "${contract.mode}"`);
        metrics.version = contract.version;

        // Real UI path: click START, let the real loop run
        const startBtn = page.locator('#startBtn');
        if (await startBtn.count()) await startBtn.click();
        else await page.keyboard.press('Enter');
        await page.waitForTimeout(500);
        let s = await page.evaluate(() => window.GAME_API.state());
        if (s.mode !== 'playing' && s.mode !== 'choice') failures.push(`clicking START did not start the game (mode "${s.mode}")`);
        // Headless software rendering starts slow, so measure the loop over a second after warm-up
        const tA = s.time;
        await page.waitForTimeout(1000);
        s = await page.evaluate(() => window.GAME_API.state());
        if (s.mode === 'playing' && !(s.time - tA > 0.3)) failures.push(`game loop not advancing in real time (+${(s.time - tA).toFixed(2)}s sim over 1s)`);

        // Keyboard moves the player
        if (s.mode === 'playing') {
            const x0 = s.player.x, t0 = s.time;
            await page.keyboard.down('KeyD');
            await page.waitForTimeout(600);
            await page.keyboard.up('KeyD');
            s = await page.evaluate(() => window.GAME_API.state());
            // Frame rate is low and uneven headless, so judge distance against sim time that actually passed
            const need = Math.max(3, (s.time - t0) * 60);
            if (s.mode === 'playing' && !(s.player.x - x0 > need)) failures.push(`holding D did not move the player right (moved ${(s.player.x - x0).toFixed(1)}px in ${(s.time - t0).toFixed(2)}s of sim)`);
        }

        // Canvas actually draws (not a blank frame)
        const painted = await page.evaluate(() => {
            const c = document.querySelector('canvas');
            if (!c) return 0;
            const g = c.getContext('2d');
            const d = g.getImageData(0, 0, c.width, c.height).data;
            let lit = 0;
            for (let i = 0; i < d.length; i += 16) if (Math.max(d[i], d[i + 1], d[i + 2]) > 35) lit++;
            return lit;
        });
        if (painted < 100) failures.push('canvas looks blank during play');

        if (failures.length) throw new Error('abort');

        // ---- Playtest (fast-forward) ----
        await page.evaluate(() => window.GAME_API.manual(true));
        const runs = [];
        const pendingShots = [...SHOT_TIMES];
        const nRuns = quick ? 2 : AUTOPILOT_RUNS;
        for (let i = 0; i < nRuns; i++) {
            const r = await playRun(page, { idle: false, greedy: i % 2 === 0, cap: quick ? 200 : RUN_CAP, pending: pendingShots });
            r.policy = i % 2 === 0 ? 'greedy' : 'random';
            screenshots.push(...r.images);
            delete r.images;
            runs.push(r);
        }
        const idle = await playRun(page, { idle: true, cap: IDLE_CAP, pending: [] });
        delete idle.images;

        const times = runs.map(r => r.time).sort((a, b) => a - b);
        const median = times[Math.floor(times.length / 2)];
        const simPerWall = runs.reduce((a, r) => a + r.time, 0) / Math.max(1, runs.reduce((a, r) => a + r.wallMs, 0) / 1000);
        metrics.playtest = {
            runs: runs.map(r => ({ policy: r.policy, time: Math.round(r.time), level: r.level, kills: r.kills, score: r.score, cause: r.cause, capped: r.capped, build: r.build })),
            medianSurvival: Math.round(median),
            minSurvival: Math.round(times[0]),
            maxSurvival: Math.round(times[times.length - 1]),
            idleSurvival: Math.round(idle.time),
            greedyMedian: medianOf(runs.filter(r => r.policy === 'greedy').map(r => r.time)),
            randomMedian: medianOf(runs.filter(r => r.policy === 'random').map(r => r.time)),
            simSpeed: Math.round(simPerWall * 10) / 10,
        };

        if (errors.length) failures.push(...[...new Set(errors)].slice(0, 8));
        if (median < MIN_MEDIAN) failures.push(`autopilot median survival ${Math.round(median)}s < ${MIN_MEDIAN}s: the game is unplayably hard or broken`);
        if (!quick && runs.every(r => r.capped)) failures.push(`every autopilot run survived the ${RUN_CAP}s cap: the game has no end state / no challenge`);
        if (idle.capped) failures.push(`a player who never moves survived ${IDLE_CAP}s: there is no threat`);
        if (simPerWall < 2) failures.push(`simulation too slow (${simPerWall.toFixed(1)}x realtime headless): entity or per-frame cost exploded`);
        else if (simPerWall < 6) warnings.push(`simulation is getting slow (${simPerWall.toFixed(1)}x realtime headless)`);
        if (median > 400) warnings.push(`autopilot median survival ${Math.round(median)}s is very high: late game may be too easy`);
        if (idle.time > 150) warnings.push(`idle player survived ${Math.round(idle.time)}s: early threat may be too low`);
    } catch (e) {
        if (e.message !== 'abort') failures.push('check harness error: ' + e.message);
    } finally {
        await browser.close();
        server.close();
    }

    return { ok: failures.length === 0, stage: failures.length ? 'runtime' : 'passed', failures, warnings, metrics, screenshots };
}

module.exports = { runChecks, autopilotChunk, findChrome };

if (require.main === module) {
    const args = process.argv.slice(2);
    const file = args.find(a => !a.startsWith('--'));
    runChecks({ file, quick: args.includes('--quick') }).then(res => {
        const outDir = path.join(ROOT, 'test', 'out');
        fs.mkdirSync(outDir, { recursive: true });
        for (const s of res.screenshots) fs.writeFileSync(path.join(outDir, `shot-${s.at}s.png`), Buffer.from(s.png, 'base64'));
        console.log(JSON.stringify({ ok: res.ok, stage: res.stage, failures: res.failures, warnings: res.warnings, metrics: res.metrics }, null, 2));
        if (res.screenshots.length) console.log('screenshots: test/out/');
        process.exit(res.ok ? 0 : 1);
    });
}
