// Proves an MCP server ships a skill in the shape Claude Code reads (the MCP Skills extension,
// io.modelcontextprotocol/skills, on protocol revision 2026-07-28), and that older clients still get
// what they got before.
//
//   node skill-check.mjs stdio <SKILL.md> <command> [args...]
//       Starts the server twice, once per handshake, and checks the skill on both.
//   node skill-check.mjs http <SKILL.md> <path/to/dist/http.js> '<tool call as JSON: {"name":…,"arguments":…}>'
//       Imports the hosted handler (handleMcpRequest, describeRequest) and calls it the way the site's
//       route does: the body already read, and passed in as parsedBody.
//
// <SKILL.md> is the source file. What the server serves must be those bytes exactly.
// Exit 0: every check passed. Exit 1: each failed check is printed.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const [mode, skillFile, ...rest] = process.argv.slice(2);
if (!['stdio', 'http'].includes(mode) || !skillFile || !rest.length) {
  console.error('usage: node skill-check.mjs stdio <SKILL.md> <command> [args...]\n       node skill-check.mjs http <SKILL.md> <dist/http.js> \'<tool call JSON>\'');
  process.exit(2);
}

const EXT = 'io.modelcontextprotocol/skills';
const REVISION = '2026-07-28';
const bytes = readFileSync(skillFile);
const text = bytes.toString('utf8');
const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
const field = name => (new RegExp(`^${name}:[ \\t]*(.*)$`, 'm').exec(front)?.[1] ?? '').trim().replace(/^(["'])(.*)\1$/, '$2');
const want = {
  name: field('name'),
  description: field('description'),
  digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
  size: bytes.length,
};
want.uri = `skill://${want.name}/SKILL.md`;
if (!want.name || !want.description) { console.error(`${skillFile} has no name or description in its frontmatter`); process.exit(2); }

let passed = 0;
const failures = [];
function check(label, ok, detail) {
  if (ok) passed++;
  else failures.push(`${label}${detail === undefined ? '' : `\n     got: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`.slice(0, 700)}`);
}
const META = {
  'io.modelcontextprotocol/protocolVersion': REVISION,
  'io.modelcontextprotocol/clientInfo': { name: 'skill-check', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': { extensions: { [EXT]: {} } },
};

/** The same questions on either handshake: is the skill listed, fetched and read as the source file? */
async function checkSkill(era, rpc) {
  const list = await rpc('skills/list');
  const skillsListed = list.result?.skills;
  check(`${era}: skills/list answers with a list`, Array.isArray(skillsListed), list);
  const s = (skillsListed ?? []).find(x => x.uri === want.uri);
  check(`${era}: skills/list holds ${want.uri}`, Boolean(s), (skillsListed ?? []).map(x => x.uri));
  check(`${era}: it is the only skill`, (skillsListed ?? []).length === 1, (skillsListed ?? []).map(x => x.uri));
  check(`${era}: frontmatter.name is ${want.name}`, s?.frontmatter?.name === want.name, s?.frontmatter);
  check(`${era}: frontmatter.description is the file's`, s?.frontmatter?.description === want.description, s?.frontmatter?.description);
  const entry = Array.isArray(s?.resources) ? s.resources.find(r => r.uri === want.uri) : undefined;
  check(`${era}: the skill lists its SKILL.md as a file`, Boolean(entry), s?.resources);
  check(`${era}: the file's digest is the source file's (${want.digest.slice(0, 19)}…)`, entry?.digest === want.digest, entry?.digest);
  check(`${era}: the file's size is ${want.size}`, entry?.size === want.size, entry?.size);

  const got = await rpc('skills/get', { uri: want.uri });
  check(`${era}: skills/get returns the skill`, got.result?.skill?.uri === want.uri, got);
  const gotEntry = (got.result?.skill?.resources ?? []).find?.(r => r.uri === want.uri);
  check(`${era}: skills/get carries the same digest`, gotEntry?.digest === want.digest, gotEntry);

  const read = await rpc('resources/read', { uri: want.uri });
  const part = read.result?.contents?.[0];
  check(`${era}: resources/read returns the source file byte for byte`, part?.text === text, part?.text === undefined ? read : `${String(part.text).length} characters, expected ${text.length}`);
  check(`${era}: resources/read says text/markdown`, String(part?.mimeType).startsWith('text/markdown'), part?.mimeType);

  const listed = await rpc('resources/list');
  check(`${era}: resources/list holds the skill file`, (listed.result?.resources ?? []).some(r => r.uri === want.uri), (listed.result?.resources ?? []).map(r => r.uri));

  const unknownGet = await rpc('skills/get', { uri: 'skill://no-such-skill/SKILL.md' });
  check(`${era}: skills/get on an unknown skill is error -32602`, unknownGet.error?.code === -32602, unknownGet);
  const unknownRead = await rpc('resources/read', { uri: 'skill://no-such-skill/SKILL.md' });
  check(`${era}: resources/read on an unknown skill file is an error`, Boolean(unknownRead.error), unknownRead);
}

function checkCapabilities(era, capabilities) {
  check(`${era}: declares the skills extension`, Boolean(capabilities?.extensions && EXT in capabilities.extensions), capabilities);
  // A client on the newer revision opens a long-lived stream when a list is declared changeable.
  // A serverless host cuts that stream, so the lists are declared fixed.
  check(`${era}: tools.listChanged is false`, capabilities?.tools?.listChanged === false, capabilities?.tools);
  check(`${era}: resources.listChanged is false`, capabilities?.resources?.listChanged === false, capabilities?.resources);
  check(`${era}: prompts.listChanged is not true`, capabilities?.prompts?.listChanged !== true, capabilities?.prompts);
}

async function overStdio(cmd, args) {
  for (const era of ['newer revision', 'older handshake']) {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'inherit'] });
    const waiting = new Map();
    createInterface({ input: child.stdout }).on('line', line => {
      let m; try { m = JSON.parse(line); } catch { return; }
      if (m.id !== undefined && waiting.has(m.id)) waiting.get(m.id)(m);
    });
    let next = 1;
    const modern = era === 'newer revision';
    const rpc = (method, params = {}) => new Promise(done => {
      const id = next++;
      const timer = setTimeout(() => done({ error: { code: 'timeout', message: `no answer to ${method} in 10 s` } }), 10000);
      waiting.set(id, m => { clearTimeout(timer); done(m.error ? { error: m.error } : { result: m.result }); });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: modern ? { ...params, _meta: META } : params }) + '\n');
    });
    if (modern) {
      const d = await rpc('server/discover');
      check(`${era}: server/discover lists ${REVISION}`, (d.result?.supportedVersions ?? []).includes(REVISION), d);
      checkCapabilities(era, d.result?.capabilities);
    } else {
      const i = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'skill-check', version: '1' } });
      check(`${era}: initialize settles on 2025-06-18`, i.result?.protocolVersion === '2025-06-18', i);
      checkCapabilities(era, i.result?.capabilities);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    }
    await checkSkill(era, rpc);
    const tools = await rpc('tools/list');
    check(`${era}: tools/list still answers`, (tools.result?.tools ?? []).length > 0, tools);
    child.stdin.end();
    await new Promise(r => setTimeout(r, 200));
    child.kill();
  }
}

async function overHttp(distHttp, callJson) {
  const mod = await import(pathToFileURL(resolve(distHttp)).href);
  check('http: the module exports handleMcpRequest and describeRequest', typeof mod.handleMcpRequest === 'function' && typeof mod.describeRequest === 'function', Object.keys(mod));
  if (typeof mod.handleMcpRequest !== 'function') return;
  const toolCall = JSON.parse(callJson);

  /** One request, sent the way the site's route sends it: the body read first, then handed over parsed. */
  async function send(method, body, headers = {}) {
    const request = new Request('https://taxonomy.coppica.com/mcp', {
      method,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), accept: 'application/json, text/event-stream', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (body !== undefined) await request.text();
    const started = Date.now();
    const response = await Promise.race([
      mod.handleMcpRequest(request, body === undefined ? undefined : { parsedBody: body }),
      new Promise(r => setTimeout(() => r(null), 8000)),
    ]);
    if (!response) return { status: 0, type: '', raw: '', ended: false, ms: Date.now() - started, headers: new Headers() };
    let raw = ''; let ended = true;
    if (response.body) {
      const reader = response.body.getReader();
      const deadline = Date.now() + 4000;
      for (;;) {
        const left = deadline - Date.now();
        const step = left <= 0 ? 'timeout' : await Promise.race([reader.read(), new Promise(r => setTimeout(() => r('timeout'), left))]);
        if (step === 'timeout') { ended = false; reader.cancel().catch(() => {}); break; }
        if (step.done) break;
        raw += Buffer.from(step.value).toString('utf8');
      }
    }
    let json; try { json = JSON.parse(raw); } catch { /* not one JSON body */ }
    return { status: response.status, type: response.headers.get('content-type') ?? '', raw, json, ended, ms: Date.now() - started, headers: response.headers };
  }
  const isJson = r => r.type.startsWith('application/json') && r.json !== undefined;
  const show = r => `${r.status} ${r.type || 'no content-type'}${r.ended ? '' : ' STILL OPEN after 4 s'} ${r.raw.slice(0, 300)}`;
  const cors = r => r.headers.get('access-control-allow-origin') === '*';

  // Older handshake: plain JSON bodies, as the published version answers.
  const OLD = { 'mcp-protocol-version': '2025-06-18' };
  let id = 1;
  const oldRpc = async (method, params) => {
    const r = await send('POST', { jsonrpc: '2.0', id: id++, method, ...(params === undefined ? {} : { params }) }, method === 'initialize' ? {} : OLD);
    return { r, ...(r.json?.error ? { error: r.json.error } : { result: r.json?.result }) };
  };
  const init = await oldRpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'skill-check', version: '1' } });
  check('http, older handshake: initialize is 200 with one application/json body, not a stream', init.r.status === 200 && isJson(init.r), show(init.r));
  check('http, older handshake: initialize settles on 2025-06-18 and carries instructions', init.result?.protocolVersion === '2025-06-18' && typeof init.result?.instructions === 'string', init.result);
  check('http, older handshake: the answer allows any origin', cors(init.r), init.r.headers.get('access-control-allow-origin'));
  checkCapabilities('http, older handshake', init.result?.capabilities);
  const oldTools = await oldRpc('tools/list');
  check('http, older handshake: tools/list is one application/json body', oldTools.r.status === 200 && isJson(oldTools.r) && (oldTools.result?.tools ?? []).length > 0, show(oldTools.r));
  const oldCall = await oldRpc('tools/call', toolCall);
  check('http, older handshake: a tool call is one application/json body with content', oldCall.r.status === 200 && isJson(oldCall.r) && (oldCall.result?.content ?? []).length > 0 && oldCall.result?.isError !== true, show(oldCall.r));
  const note = await send('POST', { jsonrpc: '2.0', method: 'notifications/initialized' }, OLD);
  check('http, older handshake: a notification is accepted with 202', note.status === 202, show(note));
  await checkSkill('http, older handshake', async (m, p) => { const x = await oldRpc(m, p); return x.error ? { error: x.error } : { result: x.result }; });

  // Newer revision: every request stands alone and says so in its _meta and its headers.
  // Over HTTP the newer revision repeats the method in a header, and for three methods the thing asked
  // for as well (Mcp-Name), and refuses a request whose headers and body disagree.
  const newRpc = async (method, params = {}) => {
    const named = method === 'resources/read' ? params.uri : ['tools/call', 'prompts/get'].includes(method) ? params.name : undefined;
    const r = await send('POST', { jsonrpc: '2.0', id: id++, method, params: { ...params, _meta: META } }, { 'mcp-protocol-version': REVISION, 'mcp-method': method, ...(named === undefined ? {} : { 'mcp-name': named }) });
    return { r, ...(r.json?.error ? { error: r.json.error } : { result: r.json?.result }) };
  };
  const disc = await newRpc('server/discover');
  check(`http, newer revision: server/discover is 200 application/json and lists ${REVISION}`, disc.r.status === 200 && isJson(disc.r) && (disc.result?.supportedVersions ?? []).includes(REVISION), show(disc.r));
  check('http, newer revision: the answer allows any origin', cors(disc.r), disc.r.headers.get('access-control-allow-origin'));
  checkCapabilities('http, newer revision', disc.result?.capabilities);
  await checkSkill('http, newer revision', async (m, p) => { const x = await newRpc(m, p); return x.error ? { error: x.error } : { result: x.result }; });
  const newTools = await newRpc('tools/list');
  check('http, newer revision: tools/list answers', (newTools.result?.tools ?? []).length > 0, show(newTools.r));
  check('http: both handshakes list the same tool names', JSON.stringify((newTools.result?.tools ?? []).map(t => t.name)) === JSON.stringify((oldTools.result?.tools ?? []).map(t => t.name)), (newTools.result?.tools ?? []).map(t => t.name));
  const newCall = await newRpc('tools/call', toolCall);
  check('http, newer revision: a tool call answers with content', newCall.r.status === 200 && (newCall.result?.content ?? []).length > 0 && newCall.result?.isError !== true, show(newCall.r));
  check('http: both handshakes give the same answer to the same tool call', JSON.stringify(newCall.result?.content) === JSON.stringify(oldCall.result?.content), `${JSON.stringify(newCall.result?.content)?.slice(0, 160)} against ${JSON.stringify(oldCall.result?.content)?.slice(0, 160)}`);
  const listen = await send('POST', { jsonrpc: '2.0', id: 'listen:0', method: 'subscriptions/listen', params: { notifications: { toolsListChanged: true, resourcesListChanged: true }, _meta: META } }, { 'mcp-protocol-version': REVISION, 'mcp-method': 'subscriptions/listen' });
  check('http, newer revision: subscriptions/listen is answered and closed at once, never held open', listen.status === 200 && listen.ended && listen.ms < 3000, show(listen));

  // The rest of what the route passes through.
  const pre = await send('OPTIONS', undefined, { origin: 'https://example.com', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type, mcp-protocol-version, mcp-method, mcp-name' });
  const allowed = (pre.headers.get('access-control-allow-headers') ?? '').toLowerCase().split(',').map(s => s.trim());
  check('http: a browser preflight is answered 204 for any origin', pre.status === 204 && cors(pre), show(pre));
  for (const h of ['content-type', 'mcp-protocol-version', 'mcp-method', 'mcp-name']) check(`http: the preflight allows the ${h} header`, allowed.includes('*') || allowed.includes(h), pre.headers.get('access-control-allow-headers'));
  const get = await send('GET');
  check('http: a GET is 405 with the short note on how to connect', get.status === 405 && get.raw.includes('https://taxonomy.coppica.com/mcp'), show(get));
  check('http: describeRequest names a tool call without its arguments', JSON.stringify(mod.describeRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'x', arguments: { secret: 1 } } })) === JSON.stringify([{ method: 'tools/call', tool: 'x' }]), mod.describeRequest({ method: 'tools/call', params: { name: 'x', arguments: { secret: 1 } } }));
  check('http: describeRequest names a skills call', JSON.stringify(mod.describeRequest({ jsonrpc: '2.0', id: 1, method: 'skills/get', params: { uri: want.uri } })) === JSON.stringify([{ method: 'skills/get' }]), mod.describeRequest({ method: 'skills/get' }));
}

if (mode === 'stdio') await overStdio(rest[0], rest.slice(1));
else await overHttp(rest[0], rest[1] ?? '{"name":"get_persuasion_technique","arguments":{"id":"curiosity-gap"}}');

console.log(`${mode}: ${passed} checks passed, ${failures.length} failed (skill ${want.uri}, ${want.size} bytes, ${want.digest.slice(0, 23)}…)`);
if (failures.length) {
  console.log(failures.map(f => ` * ${f}`).join('\n'));
  process.exit(1);
}
process.exit(0);
