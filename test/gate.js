// Static security + structure gate for game.html.
// This file is never editable by the mutation bot. It is plain code on purpose: no model judgement.
const fs = require('fs');
const path = require('path');

const CSP_LINE = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; connect-src 'none'; base-uri 'none'; form-action 'none'">`;
const BRIDGE_BANNER = '// ==================== PLATFORM BRIDGE (PROTECTED) ====================';
const BANNER_RE = /^\s*\/\/ =+ (.+?) =+\s*$/;
const REQUIRED_SECTIONS = ['CONFIG', 'PLATFORM BRIDGE (PROTECTED)', 'GAME API', 'INIT'];
const MAX_LINES = 6000;
const MAX_BYTES = 450 * 1024;

// Anything that could reach the network, navigate, read storage, or smuggle code in.
const FORBIDDEN = [
    [/<script[^>]*\bsrc\s*=/i, 'external script tag'],
    [/<(iframe|object|embed|link|base|form|a|img|audio|video|source|frame|portal)\b/i, 'forbidden HTML element'],
    [/\b(fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|RTCPeerConnection|importScripts|SharedWorker|serviceWorker|WebTransport)\b/, 'network API'],
    [/\bWorker\s*\(/, 'web worker'],
    [/\beval\s*\(/, 'eval'],
    [/\bFunction\s*\(/, 'Function constructor'],
    [/\bimport\s*\(/, 'dynamic import'],
    [/\b(setTimeout|setInterval)\s*\(\s*['"`]/, 'string timer (eval)'],
    [/\b(localStorage|sessionStorage|indexedDB|caches)\b/, 'storage API (use BRIDGE.get/set)'],
    [/\bcookie\b/i, 'cookies'],
    [/\bpostMessage\b/, 'postMessage (use BRIDGE)'],
    [/\b(window|self|globalThis|document)\s*\.\s*(top|parent|opener|location|frames|frameElement|domain|write|writeln)\b/, 'window navigation / escape'],
    [/\blocation\s*(\.|=|\[)/, 'location access'],
    [/\bhistory\s*\.\s*(pushState|replaceState|go|back)/, 'history manipulation'],
    [/\bopen\s*\(\s*['"`h]/, 'window.open'],
    [/\b(window|self|globalThis|document)\s*\[/, 'computed global property access'],
    [/\b(atob|btoa|unescape|escape)\s*\(|String\.fromCharCode|fromCodePoint/, 'string decoding (obfuscation)'],
    [/\bnavigator\s*\.\s*(?!vibrate\b|maxTouchPoints\b)/, 'navigator access'],
    [/\b(Reflect|Proxy)\b/, 'reflection'],
    [/\bconstructor\s*\.\s*constructor\b|\[\s*['"`]constructor['"`]\s*\]/, 'constructor escape'],
    [/https?:\/\/(?!www\.w3\.org\/)/i, 'URL literal'],
    [/\/\/\s*[a-z0-9-]+\.(com|net|org|io|xyz|app|dev|fun|gg|co|me|ru|cn|sh|link|site)\b/i, 'protocol-relative URL'],
    [/seed phrase|recovery phrase|private key|mnemonic|wallet|password|passphrase|connect your/i, 'phishing wording'],
];

function splitSections(html) {
    const lines = html.split('\n');
    const sections = [];
    let cur = null;
    for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(BANNER_RE);
        if (m) {
            if (cur) sections.push(cur);
            cur = { name: m[1], start: i, lines: [lines[i]] };
        } else if (cur) {
            if (/^\s*<\/script>/.test(lines[i])) { sections.push(cur); cur = null; continue; }
            cur.lines.push(lines[i]);
        }
    }
    if (cur) sections.push(cur);
    return sections;
}

function bridgeSection(html) {
    const s = splitSections(html).find(x => x.name === 'PLATFORM BRIDGE (PROTECTED)');
    return s ? s.lines.join('\n').replace(/\s+$/, '') : null;
}

function runGate(html, opts = {}) {
    const failures = [];
    const root = opts.root || path.join(__dirname, '..');
    const canonicalBridge = fs.readFileSync(path.join(__dirname, 'protected-bridge.txt'), 'utf8').replace(/\s+$/, '');

    const lines = html.split('\n');
    if (lines.length > MAX_LINES) failures.push(`file too long: ${lines.length} lines (max ${MAX_LINES}) - do a garden pass`);
    if (Buffer.byteLength(html) > MAX_BYTES) failures.push(`file too large: ${Buffer.byteLength(html)} bytes`);

    // CSP must be present, exact, and the very first thing in <head>
    const headOpen = html.indexOf('<head>');
    const cspAt = html.indexOf(CSP_LINE);
    if (cspAt < 0) failures.push('Content-Security-Policy meta tag missing or modified');
    else {
        const between = html.slice(headOpen + 6, cspAt);
        if (headOpen < 0 || between.trim() !== '') failures.push('CSP meta must be the first element inside <head>');
        if (html.indexOf(CSP_LINE, cspAt + 1) >= 0) failures.push('CSP meta duplicated');
    }
    const metas = html.match(/<meta\b[^>]*>/gi) || [];
    for (const m of metas) {
        if (m === CSP_LINE) continue;
        if (/http-equiv/i.test(m)) failures.push('extra http-equiv meta tag');
        else if (!/^<meta (charset="UTF-8"|name="viewport")/i.test(m)) failures.push('unexpected meta tag: ' + m.slice(0, 60));
    }

    const scripts = html.match(/<script\b/gi) || [];
    if (scripts.length !== 1) failures.push(`expected exactly one <script> block, found ${scripts.length}`);

    // Protected bridge must be byte-identical
    const bridge = bridgeSection(html);
    if (!bridge) failures.push('PLATFORM BRIDGE (PROTECTED) section missing');
    else if (bridge !== canonicalBridge) failures.push('PLATFORM BRIDGE (PROTECTED) section was modified');

    const names = splitSections(html).map(s => s.name);
    for (const req of REQUIRED_SECTIONS) {
        if (!names.includes(req)) failures.push(`required section missing: ${req}`);
    }
    const dupes = names.filter((n, i) => names.indexOf(n) !== i);
    if (dupes.length) failures.push('duplicate section banners: ' + [...new Set(dupes)].join(', '));

    if (!/const GAME_VERSION = 'v\d+\.\d{2}';/.test(html)) failures.push("GAME_VERSION constant missing (const GAME_VERSION = 'vX.XX';)");

    // Scan everything except the protected bridge and the CSP line itself
    let scan = html.replace(CSP_LINE, '');
    if (bridge) scan = scan.replace(bridge, '');
    for (const [re, label] of FORBIDDEN) {
        const m = scan.match(re);
        if (m) {
            const lineNo = scan.slice(0, m.index).split('\n').length;
            failures.push(`forbidden: ${label} ("${m[0].slice(0, 40)}" near line ${lineNo})`);
        }
    }

    // Brace sanity on the script body
    const sm = html.match(/<script>([\s\S]*?)<\/script>/);
    if (sm) {
        try { new Function(sm[1]); } catch (e) { failures.push('JavaScript syntax error: ' + e.message); }
    }

    return { ok: failures.length === 0, failures };
}

module.exports = { runGate, CSP_LINE, bridgeSection, splitSections };

if (require.main === module) {
    const file = process.argv[2] || path.join(__dirname, '..', 'game.html');
    const res = runGate(fs.readFileSync(file, 'utf8'));
    if (res.ok) console.log('gate: ok');
    else { console.log('gate: FAIL'); res.failures.forEach(f => console.log('  - ' + f)); process.exit(1); }
}
