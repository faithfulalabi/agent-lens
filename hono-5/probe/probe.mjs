// Differential HTTP probe: boots the BUILT server (bin/agent-lens.js start) against the
// invented demo corpus in throwaway dirs, fires a request matrix with raw paths and Host
// headers, and writes one comparable record per request.
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [repo, outFile] = process.argv.slice(2);
const { plantDemoCorpus } = await import(join(repo, 'scripts', 'demo-corpus.mjs'));

const root = mkdtempSync(join(tmpdir(), 'al-probe-'));
const home = join(root, 'home');
const dataDir = join(root, 'data');
const transcripts = join(root, 'projects');
for (const d of [home, dataDir, transcripts]) mkdirSync(d, { recursive: true });
plantDemoCorpus(dataDir);

const port = 40000 + Math.floor(Math.random() * 20000);
const child = spawn(process.execPath, [join(repo, 'bin', 'agent-lens.js'), 'start', '--port', String(port)], {
  cwd: root,
  env: {
    PATH: process.env.PATH,
    HOME: home,
    AGENT_LENS_DIR: dataDir,
    AGENT_LENS_TRANSCRIPT_ROOT: transcripts,
    AGENT_LENS_CLAUDE_SETTINGS: join(home, 'none.json'),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
child.stdout.on('data', (d) => (serverLog += d));
child.stderr.on('data', (d) => (serverLog += d));

function send({ method = 'GET', path, host, token, timeoutMs = 4000 }) {
  return new Promise((resolve) => {
    const headers = {};
    if (host !== null) headers.Host = host;
    if (token !== null) headers['x-agentlens-token'] = token;
    const req = request(
      { host: '127.0.0.1', port, method, path, headers, setHost: false },
      (res) => {
        const ct = String(res.headers['content-type'] ?? '');
        if (ct.includes('text/event-stream')) {
          res.destroy();
          return resolve({ status: res.statusCode, ct, location: res.headers.location ?? null, body: '<sse>' });
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode, ct, location: res.headers.location ?? null, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve({ status: 'timeout' });
    });
    req.on('error', (e) => resolve({ status: `error:${e.code ?? e.message}` }));
    req.end();
  });
}

const deadline = Date.now() + 60000;
let token = null;
while (Date.now() < deadline) {
  const tf = join(dataDir, 'token');
  if (existsSync(tf)) {
    token = readFileSync(tf, 'utf8').trim();
    const r = await send({ path: '/api/health', host: `127.0.0.1:${port}`, token });
    if (r.status === 200) break;
  }
  await new Promise((r) => setTimeout(r, 250));
}
if (!token) {
  child.kill();
  console.error(serverLog);
  throw new Error('server never became healthy');
}

// Shape, not values: the corpus is planted relative to now, so values move between runs.
function shape(v) {
  if (Array.isArray(v)) return v.length === 0 ? [] : [shape(v[0]), `len>0`];
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, shape(v[k])]));
  return v === null ? 'null' : typeof v;
}
function summarise(r) {
  if (typeof r.status !== 'number') return r;
  const body = r.body ?? '';
  let kind;
  if (body === '<sse>') kind = 'sse';
  else if (r.ct.includes('json')) {
    try {
      kind = { json: shape(JSON.parse(body)) };
    } catch {
      kind = 'bad-json';
    }
  } else if (r.ct.includes('html')) kind = `html(${body.includes('<div id="root"') ? 'app-shell' : 'other'})`;
  else kind = `${r.ct.split(';')[0] || 'none'}:${body.length < 120 ? body.replaceAll(token, '<TOKEN>') : `len~${Math.round(body.length / 100) * 100}`}`;
  return { status: r.status, ct: r.ct.split(';')[0], location: r.location, kind, leaksToken: body.includes(token) };
}

const P = String(port);
const hosts = {
  'loopback-ip': `127.0.0.1:${P}`,
  localhost: `localhost:${P}`,
  'LOCALHOST-case': `LOCALHOST:${P}`,
  ipv6: `[::1]:${P}`,
  'no-port': '127.0.0.1',
  'rebind-name': `evil.example:${P}`,
  'rebind-suffix': `127.0.0.1.evil.example:${P}`,
  'rebind-prefix': `localhost.evil.example:${P}`,
  'userinfo-trick': `127.0.0.1@evil.example:${P}`,
  'zero-ip': `0.0.0.0:${P}`,
  'empty-host': '',
  'missing-host': null,
};
const tokens = { none: null, wrong: 'x'.repeat(64), empty: '', right: token };
const paths = [
  '/', '/index.html', '/api', '/api/', '/api/health', '/API/health', '/Api/health', '//api/health', '/api//health',
  '/api/./health', '/x/../api/health', '/%61pi/health', '/api%2Fhealth', '/api/health/', '/api/health?x=1',
  '/api/health#frag', '/api/sessions', '/api/sessions?limit=1', '/api/sessions?limit=', '/api/sessions?limit=abc&limit=2',
  '/api/sessions/does-not-exist', '/api/sessions/%00', '/api/projects', '/api/search', '/api/search?q=order',
  '/api/search?q=', '/api/search?q=order&scope=bogus', '/api/drift', '/api/events/1/content',
  '/api/events/1/images/0', '/api/events/zzz/unrecognised-fields', '/api/nope', '/api/stream', '/assets/',
  '/assets/nope.js', '/assets/../package.json', '/assets/%2e%2e/%2e%2e/package.json', '/assets/..%2f..%2fpackage.json',
  '/assets//etc/passwd', '/assets/%2Fetc%2Fpasswd', '/favicon.ico', '/some/deep/client/route', '/session/abc', '/.env',
  '/%2e%2e/%2e%2e/etc/passwd', '/api\\health', '/api/health%00',
];
const posts = ['/api/warm', '/api/sessions/does-not-exist/reproject', '/api/health', '/api/nope', '/'];

const results = {};
for (const [hk, host] of Object.entries(hosts)) {
  for (const [tk, tok] of Object.entries(tokens)) {
    for (const path of paths) results[`GET ${path} | host=${hk} | token=${tk}`] = summarise(await send({ path, host, token: tok }));
    for (const path of posts) results[`POST ${path} | host=${hk} | token=${tk}`] = summarise(await send({ method: 'POST', path, host, token: tok }));
  }
}
child.kill();
writeFileSync(outFile, JSON.stringify(results, null, 1));
const n = Object.keys(results).length;
const leaks = Object.entries(results).filter(([, v]) => v.leaksToken);
const byStatus = {};
for (const v of Object.values(results)) byStatus[v.status] = (byStatus[v.status] ?? 0) + 1;
console.log(`${n} requests; status counts ${JSON.stringify(byStatus)}; token in body: ${leaks.length}`);
