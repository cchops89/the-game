// Scripted stand-in for the Messages API (SSE streaming), to test mutate.js plumbing without spending tokens.
//   SCENARIO=good|bad node test/fake-claude.js <port>
const http = require('http');
const scenario = process.env.SCENARIO || 'good';
const port = +process.argv[2] || 8788;

const good = [
    [['search', { pattern: 'SOMETHING BIG' }], ['view_file', { start_line: 1, end_line: 5 }]],
    [['edit_file', { old_text: "showBanner('SOMETHING BIG IS COMING', '#ffd166');", new_text: "showBanner('SOMETHING BIG IS COMING!', '#ffd166');" }]],
    [['run_checks', {}]],
    [['write_state_doc', { content: '# GAME-STATE (fake test)\n' }]],
    [['finish', { type: 'MINOR', title: 'Louder Boss Warning', summary: 'the boss warning now shouts.', credits: [-1, 5], notes_for_next_time: 'fake run' }]],
];
const bad = [
    [['edit_file', { old_text: '    function fmtTime(t) {', new_text: "    function fmtTime(t) { fetch('/x');" }]],
    [['finish', { type: 'MINOR', title: 'broken', summary: 'x', credits: [], notes_for_next_time: '' }]],
    [['finish', { type: 'MINOR', title: 'broken', summary: 'x', credits: [], notes_for_next_time: '' }]],
    [['finish', { type: 'MINOR', title: 'broken', summary: 'x', credits: [], notes_for_next_time: '' }]],
];
const script = scenario === 'bad' ? bad : good;
let turn = 0;
const seen = [];

http.createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
        if (req.url === '/__seen') { res.end(JSON.stringify(seen)); return; }
        const b = JSON.parse(body);
        seen.push({ model: b.model, tools: b.tools.map(t => t.name), fallbacks: b.fallbacks, beta: req.headers['anthropic-beta'], thinking: b.thinking, effort: b.output_config && b.output_config.effort, msgs: b.messages.length, lastUser: JSON.stringify(b.messages[b.messages.length - 1]).slice(0, 300) });
        const calls = script[turn++] || [];
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        ev('message_start', { message: { id: 'msg_' + turn, type: 'message', role: 'assistant', model: b.model, content: [], stop_reason: null, usage: { input_tokens: 1000, output_tokens: 0, cache_read_input_tokens: 500, cache_creation_input_tokens: 100 } } });
        let i = 0;
        ev('content_block_start', { index: i, content_block: { type: 'text', text: '' } });
        ev('content_block_delta', { index: i, delta: { type: 'text_delta', text: calls.length ? `fake turn ${turn}` : 'done' } });
        ev('content_block_stop', { index: i++ });
        for (const [name, input] of calls) {
            ev('content_block_start', { index: i, content_block: { type: 'tool_use', id: `tu_${turn}_${i}`, name, input: {} } });
            ev('content_block_delta', { index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } });
            ev('content_block_stop', { index: i++ });
        }
        ev('message_delta', { delta: { stop_reason: calls.length ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 200 } });
        ev('message_stop', {});
        res.end();
    });
}).listen(port, '127.0.0.1', () => console.log('fake claude on ' + port));
