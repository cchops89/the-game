// Integration test for the shell page (index.html) around the sandboxed game frame.
// The Worker API is mocked; nothing leaves the machine.  node test/shell.js
const fs = require('fs');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright-core');
const { autopilotChunk, findChrome } = require('./check');

const ROOT = path.join(__dirname, '..');
const API = 'https://arena-submissions.cchops89.workers.dev';

function serve() {
    const server = http.createServer((req, res) => {
        const url = decodeURIComponent(req.url.split('?')[0]);
        const target = path.join(ROOT, url === '/' ? 'index.html' : url);
        if (!target.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
        fs.readFile(target, (err, buf) => {
            if (err) { res.writeHead(404); return res.end(); }
            res.writeHead(200, { 'content-type': target.endsWith('.html') ? 'text/html' : 'application/json' });
            res.end(buf);
        });
    });
    return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

(async () => {
    const failures = [];
    const fail = m => { failures.push(m); console.log('  FAIL ' + m); };
    const pass = m => console.log('  ok   ' + m);

    const server = await serve();
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await chromium.launch({ executablePath: findChrome(), args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--mute-audio'] });
    const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 } });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });

    const calls = { run: [], submit: [], vote: [] };
    let shippedCredit = null;
    await ctx.route(API + '/**', async route => {
        const u = new URL(route.request().url());
        const body = route.request().postData();
        const json = (o, status = 200) => route.fulfill({ status, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(o) });
        if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET,POST' } });
        if (u.pathname === '/ideas') return json({ ideas: [{ n: 7, text: 'add a dash ability', votes: 3 }, { n: 9, text: 'rainbow mode', votes: 1 }] });
        if (u.pathname === '/run') { calls.run.push(JSON.parse(body)); return json({ ok: true }); }
        if (u.pathname === '/submit') { calls.submit.push(JSON.parse(body)); return json({ ok: true, n: 42 }); }
        if (u.pathname === '/vote') { calls.vote.push(JSON.parse(body)); return json({ ok: true, votes: 4 }); }
        return json({ error: 'nope' }, 404);
    });
    await ctx.route(base + '/evolution.json*', async route => {
        const evo = JSON.parse(fs.readFileSync(path.join(ROOT, 'evolution.json'), 'utf8'));
        if (shippedCredit) evo.versions[evo.versions.length - 1].credits = [shippedCredit];
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(evo) });
    });

    // Legacy high score should carry into the sandboxed game via the bridge
    await page.addInitScript(() => { if (!localStorage.getItem('evo_store_v1')) localStorage.setItem('gameArenaHS', '1234'); });
    await page.goto(base + '/index.html');
    await page.waitForTimeout(1500);

    const frame = page.frames().find(f => f.url().includes('game.html'));
    if (!frame) { fail('game frame did not load'); }
    else {
        const best = await frame.evaluate(() => document.getElementById('bestScoreStart').textContent);
        best === '1234' ? pass('legacy high score reached the game through the bridge') : fail(`bridge init: bestScoreStart=${best}`);

        const sandboxed = await frame.evaluate(() => { try { return typeof window.parent.document === 'undefined' ? 'weird' : 'reachable'; } catch (e) { return 'blocked'; } });
        sandboxed === 'blocked' ? pass('game frame cannot touch the shell DOM') : fail('sandbox: game can reach parent DOM');

        const storage = await frame.evaluate(() => { try { localStorage.getItem('x'); return 'open'; } catch (e) { return 'blocked'; } });
        storage === 'blocked' ? pass('game frame has no storage access') : fail('sandbox: game can use localStorage');

        const netBlocked = await frame.evaluate(async () => { try { await fetch('https://example.com/sandbox-probe'); return 'open'; } catch (e) { return 'blocked'; } });
        netBlocked === 'blocked' ? pass('game frame network is blocked by CSP') : fail('game frame can fetch the internet');

        const tl = await page.locator('#timeline .tl-item').count();
        tl >= 3 ? pass(`timeline rendered ${tl} entries`) : fail(`timeline entries: ${tl}`);
        const ideaRows = await page.locator('#ideas .idea').count();
        ideaRows === 2 ? pass('ideas queue rendered') : fail(`idea rows: ${ideaRows}`);
        const locked = await page.locator('#submitBox.locked').count();
        locked === 1 ? pass('submit is locked before 60s') : fail('submit should start locked');

        // Survive past 60s (autopilot, fast-forward) -> gate unlocks, telemetry fires on death
        let reached = 0;
        for (let attempt = 0; attempt < 4 && reached < 61; attempt++) {
            await frame.evaluate(() => { window.GAME_API.manual(true); window.GAME_API.start(); });
            for (let i = 0; i < 12; i++) {
                const r = await frame.evaluate(autopilotChunk, { secs: 10, until: 62, idle: false, greedy: true });
                reached = Math.max(reached, r.time);
                if (r.mode !== 'playing' && r.mode !== 'choice') break;
                if (r.time >= 62) break;
            }
        }
        await page.waitForTimeout(300);
        const unlocked = await page.locator('#submitBox:not(.locked)').count();
        unlocked === 1 ? pass(`submit unlocked after a ${Math.floor(reached)}s run`) : fail(`submit still locked (best run ${Math.floor(reached)}s)`);

        // Die to end the run -> telemetry
        await frame.evaluate(async () => {
            const api = window.GAME_API;
            for (let i = 0; i < 20000 && api.state().mode !== 'over'; i++) {
                const s = api.state();
                if (s.mode === 'choice') { api.choose(0); continue; }
                api.input(0, 0); api.tick(1 / 30);
            }
        });
        await page.waitForTimeout(500);
        const run = calls.run[calls.run.length - 1];
        run && run.v === 'v0.01' && run.time > 0 && Array.isArray(run.build) ? pass(`telemetry posted (${run.time}s, cause ${run.cause})`) : fail('telemetry not posted: ' + JSON.stringify(calls.run));

        await page.fill('#ideaInput', 'enemies should drop tiny shields sometimes');
        await page.click('#submitBtn');
        await page.waitForTimeout(500);
        const fb = await page.textContent('#submitFeedback');
        calls.submit.length === 1 && /#42/.test(fb) ? pass('idea submitted -> #42') : fail(`submit: ${fb}`);

        await page.locator('#ideas .idea-vote').first().click();
        await page.waitForTimeout(300);
        calls.vote.length === 1 && calls.vote[0].n === 7 ? pass('vote sent for #7') : fail('vote: ' + JSON.stringify(calls.vote));

        // Archive playback
        await page.locator('.tl-play').last().click();
        await page.waitForTimeout(1200);
        const archive = page.frames().find(f => f.url().includes('versions/v0.00.html'));
        const banner = await page.isVisible('#archiveBanner');
        archive && banner ? pass('archived v0.00 loads in the frame') : fail('archive playback failed');
        if (archive) {
            await archive.click('#startBtn');
            await page.waitForTimeout(800);
            const ok = await archive.evaluate(() => typeof gameState !== 'undefined' && gameState === 'playing');
            ok ? pass('v0.00 is playable') : fail('v0.00 did not start');
        }

        // Shipped toast on next visit
        shippedCredit = 42;
        await page.reload();
        await page.waitForTimeout(1200);
        const toast = await page.textContent('#toast');
        /#42 shipped/.test(toast) ? pass('"your idea shipped" toast shows') : fail('toast: ' + toast);
    }

    // Mobile layout: no horizontal scroll
    const m = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await m.route(API + '/**', r => r.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: '{"ideas":[]}' }));
    await m.goto(base + '/index.html');
    await m.waitForTimeout(1000);
    const overflow = await m.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    overflow <= 0 ? pass('mobile: no horizontal scroll') : fail(`mobile overflow ${overflow}px`);
    fs.mkdirSync(path.join(ROOT, 'test', 'out'), { recursive: true });
    await m.screenshot({ path: path.join(ROOT, 'test', 'out', 'shell-mobile.png'), fullPage: true });
    await page.goto(base + '/index.html');
    await page.waitForTimeout(1200);
    await page.screenshot({ path: path.join(ROOT, 'test', 'out', 'shell-desktop.png') });

    const real = errors.filter(e => !/sandbox-probe|lacks the 'allow-same-origin'/.test(e));
    if (real.length) fail('page errors: ' + [...new Set(real)].join(' | '));
    await browser.close();
    server.close();
    console.log(failures.length ? `shell: ${failures.length} FAILED` : 'shell: ok');
    process.exit(failures.length ? 1 : 0);
})();
