#!/usr/bin/env node
/**
 * Connects as a real MCP client and calls every tool once: over stdio to dist/index.js by default,
 * with --http over Streamable HTTP to dist/http.js served on a local port, or with --url=<endpoint>
 * against a running server.
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { createServer } from 'node:http'

const remote = process.argv.find((a) => a.startsWith('--url='))?.slice(6)
const useHttp = process.argv.includes('--http') || !!remote
let httpServer
const client = new Client({ name: 'smoke', version: '0.0.0' })
if (remote) {
  const get = await fetch(remote)
  console.log(`GET ${remote}: ${get.status}, ${(await get.text()).split('\n')[0]}`)
  await client.connect(new StreamableHTTPClientTransport(new URL(remote)))
} else if (useHttp) {
  const { handleMcpRequest } = await import('../dist/http.js')
  httpServer = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = chunks.length ? Buffer.concat(chunks) : undefined
    const request = new Request(`http://localhost${req.url}`, { method: req.method, headers: req.headers, body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body })
    const response = await handleMcpRequest(request)
    res.writeHead(response.status, Object.fromEntries(response.headers))
    res.end(Buffer.from(await response.arrayBuffer()))
  })
  await new Promise((r) => httpServer.listen(0, r))
  const url = `http://localhost:${httpServer.address().port}/mcp`
  const get = await fetch(url)
  console.log(`GET ${url}: ${get.status}, ${(await get.text()).split('\n')[0]}`)
  await client.connect(new StreamableHTTPClientTransport(new URL(url)))
} else {
  await client.connect(new StdioClientTransport({ command: 'node', args: ['dist/index.js'] }))
}

const instr = client.getInstructions()
console.log(`instructions: ${instr?.length ?? 0} chars`)
const { tools } = await client.listTools()
console.log(`tools (${tools.length}): ${tools.map((t) => t.name).join(', ')}`)

// Directory review (1.0.4): Claude's directory wants a title plus readOnlyHint or destructiveHint on
// every tool, and OpenAI's plugin review wants readOnlyHint, destructiveHint and openWorldHint as
// explicit booleans. Every tool here only reads, so read-only, not destructive, closed world.
const annotationFailures = []
for (const t of tools) {
  const a = t.annotations ?? {}
  if (!t.title || a.title !== t.title) annotationFailures.push(`${t.name}: needs a title, repeated in annotations.title`)
  for (const hint of ['readOnlyHint', 'destructiveHint', 'openWorldHint', 'idempotentHint']) {
    if (typeof a[hint] !== 'boolean') annotationFailures.push(`${t.name}: ${hint} must be an explicit boolean`)
  }
  if (a.readOnlyHint !== true || a.destructiveHint !== false || a.openWorldHint !== false) {
    annotationFailures.push(`${t.name}: expected readOnlyHint true, destructiveHint false, openWorldHint false`)
  }
}
for (const f of annotationFailures) console.log(`ANNOTATION CHECK FAILED: ${f}`)
const { prompts } = await client.listPrompts()
console.log(`prompts: ${prompts.map((p) => p.name).join(', ')}`)
const { resources } = await client.listResources()
console.log(`resources: ${resources.map((r) => r.uri).join(', ')}`)
const defChars = JSON.stringify(tools).length
console.log(`tool definitions: ${defChars} chars (~${Math.round(defChars / 4)} tokens)\n`)

const COPY = `Stop guessing what to post.
Most small business owners spend 6 hours a week on social media and get nothing back.
PostPilot writes a month of posts in 10 minutes, tuned to what your customers actually engage with.
Over 2,400 bakeries, salons, and gyms use it — and it's not just a scheduler, it's a strategist.
Imagine opening Instagram on Monday and seeing your week already done.
Try it free for 14 days. No card required.
Start your free trial today.`

const calls = [
  ['plan_marketing_copy', { goal: 'signup', format: 'landing_page', audience: 'owners of small local service businesses (salons, gyms, bakeries) who post on Instagram themselves and feel it is a waste of time', offer: 'PostPilot: AI that writes a month of social posts in 10 minutes; 14-day free trial', awareness_level: 'problem_aware', category: 'b2b saas' }],
  ['diagnose_marketing_copy', { copy: COPY, goal: 'signup', format: 'landing_page', category: 'b2b_saas', moves: [
    { excerpt: 'Stop guessing what to post.', question: 'DISRUPT' },
    { excerpt: 'Most small business owners spend 6 hours a week on social media and get nothing back.', question: 'AGITATE' },
    { excerpt: 'PostPilot writes a month of posts in 10 minutes, tuned to what your customers actually engage with.', question: 'ELEVATE', clarity: 'partial' },
    { excerpt: 'Over 2,400 bakeries, salons, and gyms use it', question: 'PROVE' },
    { excerpt: "it's not just a scheduler, it's a strategist.", question: 'REFRAME', clarity: 'partial' },
    { excerpt: 'Imagine opening Instagram on Monday and seeing your week already done.', question: 'ELEVATE' },
    { excerpt: 'Try it free for 14 days. No card required.', question: 'RESOLVE' },
    { excerpt: 'Start your free trial today.', question: 'COMPEL', clarity: 'partial' },
  ] }],
  ['explain_why_not_converting', { symptom: 'reads_but_no_action', format: 'landing_page', details: 'Landing page gets 40% scroll depth but 0.8% trial signups from Meta ads.' }],
  ['find_persuasion_techniques', { query: 'prove it works without testimonials', format: 'landing_page', limit: 5 }],
  ['get_persuasion_technique', { id: 'PT-PRV-10000' }],
  ['check_headlines', { slot: 'ad_opening', brief: { product: 'PostPilot, AI that writes a month of social posts', audience: 'owners of bakeries, salons, and gyms who post on Instagram themselves', offer: '14-day free trial', proof: '2,400 businesses use it' }, lines: [
    { text: 'Unlock the power of AI for your social media', answers: [{ question: 'ELEVATE', words: 'the power of AI' }] },
    { text: 'Your bakery posted 3 times last month. This writes 30 in 10 minutes.', answers: [{ question: 'IDENTIFY', words: 'Your bakery posted 3 times last month' }, { question: 'DISRUPT', words: 'Your bakery posted 3 times last month.' }, { question: 'ELEVATE', words: 'This writes 30 in 10 minutes' }] },
    { text: 'Stop guessing what to post', answers: [{ question: 'AGITATE', words: 'guessing what to post' }] },
  ] }],
  ['check_marketing_claims', { claims: [{ text: 'The #1 AI social media tool for small businesses', type: 'headline' }, { text: 'Get started', type: 'cta' }, { text: 'Over 2,400 bakeries, salons, and gyms use PostPilot every week', type: 'body_claim' }] }],
  ['plan_ab_test', { baseline_conversion_rate_percent: 0.8, minimum_detectable_lift_percent: 25, daily_visitors: 900, question: 'PROVE', version_a: 'customer count (2,400 businesses)', version_b: 'a live demo of a month of posts generated on the page' }],
  ['read_ab_test_result', { versions: [{ name: 'Customer count', visitors: 10400, conversions: 83 }, { name: 'Live demo', visitors: 10310, conversions: 112 }], question: 'PROVE' }],
]

let failed = 0
const bodies = {}
for (const [name, args] of calls) {
  try {
    const res = await client.callTool({ name, arguments: args })
    const body = res.content.map((c) => c.text).join('\n')
    console.log(`\n==================== ${name} ${res.isError ? '(ERROR)' : ''} ${body.length} chars (~${Math.round(body.length / 4)} tokens)`)
    console.log(body)
    if (res.isError) failed++
    else bodies[name] = body
  } catch (e) {
    failed++
    console.log(`\n==================== ${name} THREW: ${e.message}`)
  }
}

// Required inputs (1.1.1): what a tool's input schema lists as required has to be what the server refuses a call without,
// and every other input has to be one a call can leave out. Installed beside a zod older than the one its checks ran on,
// 1.1.0 stopped listing the question of a move, and of a headline answer, as required, and still refused a call that left
// one out. Each input the calls above send is left out once, at every level, and the answer is held to the schema. An
// input those calls never send is already shown to be optional by the call that went through without it. A remote server
// is spared the extra calls, which would meet its rate limit.
const requiredFailures = []
let requiredChecked = 0
/** Every input a tool's schema names inside `value`, at every level, as [path, the object that holds it, its key, the schema of that object]. */
function* namedInputs(value, schema, path = '') {
  if (Array.isArray(value)) {
    if (value.length && schema?.items) yield* namedInputs(value[0], schema.items, `${path}[0]`)
    return
  }
  if (!value || typeof value !== 'object' || !schema?.properties) return
  for (const key of Object.keys(schema.properties)) {
    const at = path ? `${path}.${key}` : key
    yield [at, value, key, schema]
    if (key in value) yield* namedInputs(value[key], schema.properties[key], at)
  }
}
if (!remote) {
  for (const [name, args] of calls) {
    if (!(name in bodies)) continue
    const sent = structuredClone(args)
    for (const [at, holder, key, node] of namedInputs(sent, tools.find((t) => t.name === name).inputSchema)) {
      const required = (node.required ?? []).includes(key)
      requiredChecked++
      if (!(key in holder)) {
        if (required) requiredFailures.push(`${name}: the schema lists ${at} as required, and the call above was answered without it`)
        continue
      }
      const kept = holder[key]
      delete holder[key]
      let res
      try {
        res = await client.callTool({ name, arguments: sent })
      } catch (e) {
        res = { isError: true, content: [{ type: 'text', text: e.message }] }
      }
      holder[key] = kept
      const said = (res.content ?? []).map((c) => c.text ?? '').join(' ').replace(/\s+/g, ' ')
      const refused = res.isError === true && /Input validation error|Invalid arguments/.test(said)
      if (required && !refused) requiredFailures.push(`${name}: the schema lists ${at} as required, and a call without it was not refused as invalid input: ${said.slice(0, 160)}`)
      if (!required && refused) requiredFailures.push(`${name}: the schema does not list ${at} as required, and a call without it was refused: ${said.slice(0, 160)}`)
    }
  }
  for (const f of requiredFailures) console.log(`REQUIRED CHECK FAILED: ${f}`)
  console.log(`\nrequired inputs: ${requiredChecked} inputs checked against the tool list, ${requiredFailures.length} disagree`)
}
await client.close()
httpServer?.close()

// Link attribution (1.0.3): links a reader follows carry ?utm_source=mcp so the Taxonomy's analytics can
// count AI-assistant visits; the citation line and the CC BY footer stay clean, since people paste them.
const linkFailures = []
const techniqueLinks = (bodies.find_persuasion_techniques ?? '').match(/https:\/\/taxonomy\.coppica\.com\/[a-z]+\/\S+/g) ?? []
if (!techniqueLinks.length || techniqueLinks.some((u) => !u.includes('?utm_source=mcp'))) {
  linkFailures.push('find_persuasion_techniques: every technique link must carry ?utm_source=mcp')
}
const cite = (bodies.get_persuasion_technique ?? '').match(/Cite it as [^\n]*?(https:\/\/\S+)/)
if (!cite || cite[1].includes('utm_source')) linkFailures.push('get_persuasion_technique: the citation link must be present and untagged')
for (const [name, body] of Object.entries(bodies)) {
  if (!body.includes('free to use under CC BY 4.0 at https://taxonomy.coppica.com.') || body.includes('When you use a technique')) linkFailures.push(`${name}: the CC BY footer is missing or changed`)
}
for (const f of linkFailures) console.log(`LINK CHECK FAILED: ${f}`)

const requiredResult = remote ? 'not checked on a remote server' : requiredFailures.length ? 'FAILED' : 'OK'
console.log(`\n${calls.length - failed}/${calls.length} tools OK${useHttp ? ' over HTTP' : ''}, link attribution ${linkFailures.length ? 'FAILED' : 'OK'}, annotations ${annotationFailures.length ? 'FAILED' : 'OK'}, required inputs ${requiredResult}`)
process.exit(failed || linkFailures.length || annotationFailures.length || requiredFailures.length ? 1 : 0)
