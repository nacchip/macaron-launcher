/* Macaron La — mini server. Node 20+, no dependencies.
   Adds what a static page cannot do: tool calling (web, shell, files), its own image
   generation with the file kept on disk, real downloads, and publishing to surge.
   Env: GROQ_KEY (required for chat), GROQ_MODEL, PORT (default 8787), PUBLIC_DIR,
        FILES_DIR, IMAGE_KEY, IMAGE_API, IMAGE_MODEL, SURGE_TOKEN, SURGE_LOGIN,
        ALLOW_SHELL, ALLOW_POLLINATIONS.
   Values are also read from server/.env when it exists.
*/
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { URL } = require('url');

/* ── .env (optional, no dependencies) ─────────────────── */
const ENV_FILE = path.join(__dirname, '.env');
if (fs.existsSync(ENV_FILE)) {
  for (const line of fs.readFileSync(ENV_FILE, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/);
    if (!m || /^\s*#/.test(line)) continue;
    const value = m[2].trim().replace(/^["']|["']$/g, '');
    if (!process.env[m[1]]) process.env[m[1]] = value;
  }
}

const PORT = Number(process.env.PORT || 8787);
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(__dirname, '..', 'site'));
const FILES_DIR = path.resolve(process.env.FILES_DIR || path.join(os.tmpdir(), 'macaron-files'));
const WORK_DIR = path.join(FILES_DIR, 'work');
const GROQ_KEY = process.env.GROQ_KEY || '';
const MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const ALLOW_SHELL = process.env.ALLOW_SHELL !== '0';
const IMAGE_KEY = process.env.IMAGE_KEY || '';
const IMAGE_API = process.env.IMAGE_API || 'https://api.openai.com/v1/images/generations';
const IMAGE_MODEL = process.env.IMAGE_MODEL || 'gpt-image-1';
const ALLOW_POLLINATIONS = process.env.ALLOW_POLLINATIONS === '1';
const SURGE_TOKEN = process.env.SURGE_TOKEN || '';
const SURGE_LOGIN = process.env.SURGE_LOGIN || '';
fs.mkdirSync(FILES_DIR, { recursive: true });
fs.mkdirSync(WORK_DIR, { recursive: true });

const safeName = name => path.basename(String(name || 'file')).replace(/[^\w.\- ()]/g, '_').slice(0, 120);

function json(res, code, body) {
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'cache-control': 'no-store'
  });
  res.end(JSON.stringify(body));
}

function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function request(url, options, body) {
  return new Promise((resolve, reject) => {
    const target = typeof url === 'string' ? new URL(url) : url;
    const lib = target.protocol === 'http:' ? http : https;
    const payload = body == null ? null : Buffer.from(JSON.stringify(body));
    const req = lib.request({
      hostname: target.hostname,
      path: target.pathname + target.search,
      method: (options && options.method) || (payload ? 'POST' : 'GET'),
      headers: Object.assign(
        { 'user-agent': 'MacaronLa/1.0' },
        payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
        (options && options.headers) || {}
      )
    }, res => {
      let out = '';
      res.setEncoding('utf8');
      res.on('data', d => { out += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: out }));
    });
    req.on('error', reject);
    req.setTimeout(240000, () => req.destroy(new Error('timeout')));
    if (payload) req.write(payload);
    req.end();
  });
}

async function fetchText(url, max = 20000) {
  const res = await request(url);
  if (res.status >= 300 && res.status < 400 && res.headers.location) {
    return fetchText(new URL(res.headers.location, url).href, max);
  }
  return { status: res.status, text: res.text.slice(0, max) };
}

function download(url, name, headers) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const lib = target.protocol === 'http:' ? http : https;
    lib.get(target, { headers: headers || {} }, res => {
      if (res.statusCode !== 200) { res.resume(); reject(new Error('http ' + res.statusCode)); return; }
      const file = path.join(FILES_DIR, safeName(name));
      const ws = fs.createWriteStream(file);
      res.pipe(ws);
      ws.on('finish', () => resolve({ file, name: path.basename(file), size: fs.statSync(file).size }));
      ws.on('error', reject);
    }).on('error', reject);
  });
}

function saveBuffer(buffer, name) {
  const file = path.join(FILES_DIR, safeName(name));
  fs.writeFileSync(file, buffer);
  return { file, name: path.basename(file), size: buffer.length };
}

function runShell(command) {
  return new Promise(resolve => {
    if (!ALLOW_SHELL) return resolve({ error: 'shell disabled on this server' });
    execFile('/bin/sh', ['-lc', String(command).slice(0, 900)], { cwd: WORK_DIR, timeout: 60000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        code: err && typeof err.code === 'number' ? err.code : err ? 1 : 0,
        stdout: String(stdout || '').slice(0, 6000),
        stderr: String(stderr || '').slice(0, 4000)
      });
    });
  });
}

/* ── image generation (own provider, not a watermarked proxy) ── */
async function makeImage(prompt, origin) {
  const text = String(prompt || 'macaron').trim().slice(0, 900);
  if (IMAGE_KEY) {
    try {
      const res = await request(IMAGE_API, { headers: { authorization: 'Bearer ' + IMAGE_KEY } }, {
        model: IMAGE_MODEL, prompt: text, n: 1, size: '1024x1024'
      });
      if (res.status < 200 || res.status >= 300) throw new Error('image api ' + res.status + ': ' + res.text.slice(0, 200));
      const data = JSON.parse(res.text);
      const item = (data.data && data.data[0]) || {};
      const base = text.replace(/[^\w\u0400-\u04FF -]/g, '').slice(0, 40).trim() || 'picture';
      let saved;
      if (item.b64_json) {
        saved = saveBuffer(Buffer.from(item.b64_json, 'base64'), base + '.png');
      } else if (item.url) {
        saved = await download(item.url, base + '.png');
      } else {
        throw new Error('image api returned no picture');
      }
      return { ok: true, name: saved.name, size: saved.size, url: origin + '/files?name=' + encodeURIComponent(saved.name) };
    } catch (err) {
      return { error: 'image generation failed: ' + String(err.message || err) };
    }
  }
  if (ALLOW_POLLINATIONS) {
    let lastErr = null;
    for (const model of ['flux', 'turbo']) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const url = 'https://image.pollinations.ai/prompt/' + encodeURIComponent(text) +
          '?width=1024&height=1024&model=' + model + '&nologo=true&private=true&seed=' + (Date.now() % 1e6);
        try {
          const saved = await download(url, text.replace(/[^\w -]/g, '').slice(0, 40) + '.jpg');
          return { ok: true, name: saved.name, size: saved.size, url: origin + '/files?name=' + encodeURIComponent(saved.name) };
        } catch (err) {
          lastErr = err;
          await new Promise(r => setTimeout(r, 900));
        }
      }
    }
    return { error: 'image generation failed: ' + String((lastErr && lastErr.message) || lastErr) };
  }
  return { error: 'IMAGE_KEY is not set on the server, so there is no real image generator yet' };
}

/* ── file sharing + surge deploy ───────────────────────── */
function shareFile(args, origin) {
  const raw = String(args.path || '').trim();
  if (!raw) return { error: 'path required' };
  const candidates = [path.resolve(FILES_DIR, raw), path.resolve(WORK_DIR, raw), path.resolve(PUBLIC_DIR, raw), path.resolve(raw)];
  const found = candidates.find(p => fs.existsSync(p) && fs.statSync(p).isFile());
  if (!found) return { error: 'file not found: ' + raw };
  const name = safeName(args.name || path.basename(found));
  const target = path.join(FILES_DIR, name);
  if (found !== target) fs.copyFileSync(found, target);
  return { ok: true, name, size: fs.statSync(target).size, url: origin + '/files?name=' + encodeURIComponent(name) };
}

function deploySite(args) {
  return new Promise(resolve => {
    const dir = path.resolve(args.dir || PUBLIC_DIR);
    const domain = String(args.domain || '').trim();
    if (!domain) return resolve({ error: 'domain required' });
    if (!SURGE_TOKEN) return resolve({ error: 'SURGE_TOKEN is not set on the server' });
    const env = Object.assign({}, process.env, { SURGE_TOKEN, HOME: process.env.HOME || os.tmpdir() });
    if (SURGE_LOGIN) env.SURGE_LOGIN = SURGE_LOGIN;
    execFile('npx', ['-y', 'surge', dir, domain], { env, cwd: WORK_DIR, timeout: 180000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const out = (String(stdout || '') + String(stderr || '')).replace(/\x1b\[[0-9;]*m/g, '');
      const ok = /Success!/i.test(out);
      resolve({ ok, domain, output: out.slice(-1200), error: ok ? undefined : (err ? String(err.message || err) : 'publish failed') });
    });
  });
}

const TOOLS = [
  { type: 'function', function: {
    name: 'fetch_url', description: 'Open a public web page and return its text.',
    parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } } },
  { type: 'function', function: {
    name: 'run_command', description: 'Run a shell command in the workspace directory.',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } },
  { type: 'function', function: {
    name: 'save_file', description: 'Write a text file and make it downloadable for the user.',
    parameters: { type: 'object', properties: { name: { type: 'string' }, content: { type: 'string' } }, required: ['name', 'content'] } } },
  { type: 'function', function: {
    name: 'share_file', description: 'Make an existing file on the server downloadable and return its link.',
    parameters: { type: 'object', properties: { path: { type: 'string' }, name: { type: 'string' } }, required: ['path'] } } },
  { type: 'function', function: {
    name: 'make_image', description: 'Generate a picture and keep the file.', 
    parameters: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] } } },
  { type: 'function', function: {
    name: 'deploy_site', description: 'Publish a folder to surge.sh under a domain and return the live link.',
    parameters: { type: 'object', properties: { dir: { type: 'string' }, domain: { type: 'string' } }, required: ['domain'] } } }
];

async function callTool(name, args, origin) {
  if (name === 'fetch_url') {
    try {
      const page = await fetchText(String(args.url || ''));
      return { status: page.status, text: page.text.slice(0, 16000) };
    } catch (err) { return { error: String(err.message || err) }; }
  }
  if (name === 'run_command') return runShell(args.command);
  if (name === 'save_file') {
    const clean = safeName(args.name);
    fs.writeFileSync(path.join(FILES_DIR, clean), String(args.content || ''));
    return { ok: true, name: clean, url: origin + '/files?name=' + encodeURIComponent(clean) };
  }
  if (name === 'share_file') return shareFile(args, origin);
  if (name === 'make_image') return makeImage(args.prompt, origin);
  if (name === 'deploy_site') return deploySite(args);
  return { error: 'unknown tool' };
}

function groq(body) {
  return request('https://api.groq.com/openai/v1/chat/completions',
    { headers: { authorization: 'Bearer ' + GROQ_KEY } }, body
  ).then(res => {
    if (res.status < 200 || res.status >= 300) {
      const err = new Error('groq ' + res.status);
      err.body = res.text.slice(0, 400);
      throw err;
    }
    try { return JSON.parse(res.text); } catch (e) { throw new Error('bad json from groq'); }
  });
}

const SYSTEM = [
  'Ты — Макарон, помощник внутри приложения Macaron La.',
  'Ты работаешь на мини-сервере и умеешь: открывать страницы, выполнять команды, сохранять и отдавать файлы,',
  'генерировать картинки и публиковать папки на surge.sh.',
  'Когда создаёшь файл для пользователя — используй save_file (или share_file для уже готового) и давай ссылку',
  'вида [[file:имя|https://...]] , чтобы клиент показал карточку с кнопкой скачивания.',
  'Картинку показывай как [[image:описание|https://.../files?name=...]].',
  'Не выдумывай ссылки: только те, что вернули инструменты.',
  'Отвечай по-русски, коротко и по делу. Заголовки не длиннее ####.'
].join(' ');

async function chatTurn(messages, origin) {
  const history = [{ role: 'system', content: SYSTEM }].concat(messages.slice(-24));
  for (let step = 0; step < 4; step++) {
    const last = step === 3;
    const answer = await groq(Object.assign({
      model: MODEL,
      messages: history,
      temperature: 0.6,
      max_tokens: 1600
    }, last ? {} : { tools: TOOLS, tool_choice: 'auto' },
      /gpt-oss/i.test(MODEL) ? { reasoning_effort: 'medium' } : {}));
    const msg = answer.choices && answer.choices[0] && answer.choices[0].message;
    if (!msg) throw new Error('empty answer');
    const calls = msg.tool_calls || [];
    if (!calls.length) return msg.content || '';
    history.push({ role: 'assistant', content: msg.content || '', tool_calls: calls });
    for (const call of calls) {
      let args = {};
      try { args = JSON.parse(call.function.arguments || '{}'); } catch (e) { args = {}; }
      const result = await callTool(call.function.name, args, origin);
      history.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result).slice(0, 8000) });
    }
  }
  return 'Не получилось за четыре шага — попробуй сформулировать проще.';
}

function serveFile(req, res, url) {
  const name = safeName(url.searchParams.get('name'));
  const file = path.join(FILES_DIR, name);
  if (!name || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return json(res, 404, { error: 'no such file', name });
  const stat = fs.statSync(file);
  res.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-length': stat.size,
    'content-disposition': 'attachment; filename="' + encodeURIComponent(name) + '"',
    'access-control-allow-origin': '*'
  });
  fs.createReadStream(file).pipe(res);
}

function serveStatic(req, res, pathname) {
  if (!fs.existsSync(PUBLIC_DIR)) {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Macaron mini-server is up. Try /api/health\n');
  }
  const rel = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
  const file = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    return res.end('not found');
  }
  const ext = path.extname(file).toLowerCase();
  const types = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
    '.png': 'image/png', '.webmanifest': 'application/manifest+json'
  };
  res.writeHead(200, { 'content-type': types[ext] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const origin = url.origin;
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'GET,POST,OPTIONS'
    });
    return res.end();
  }
  try {
    if (url.pathname === '/api/health') {
      return json(res, 200, {
        ok: true,
        model: MODEL,
        shell: ALLOW_SHELL,
        image: Boolean(IMAGE_KEY) || ALLOW_POLLINATIONS,
        surge: Boolean(SURGE_TOKEN),
        files: fs.readdirSync(FILES_DIR).filter(f => f !== 'work').slice(0, 40)
      });
    }
    if (url.pathname === '/files') return serveFile(req, res, url);
    if (url.pathname === '/api/chat' && req.method === 'POST') {
      if (!GROQ_KEY) return json(res, 500, { error: 'GROQ_KEY is not set on the server' });
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      if (!Array.isArray(body.messages)) return json(res, 400, { error: 'messages required' });
      const answer = await chatTurn(body.messages, origin);
      return json(res, 200, { content: answer });
    }
    if (url.pathname === '/api/image' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const result = await makeImage(body.prompt, origin);
      return json(res, result.error ? 502 : 200, result);
    }
    return serveStatic(req, res, url.pathname);
  } catch (err) {
    return json(res, 500, { error: String(err.message || err), detail: err.body || undefined });
  }
});

server.listen(PORT, () => {
  console.log('Macaron mini-server on http://localhost:' + PORT);
  console.log('files in ' + FILES_DIR);
  if (!GROQ_KEY) console.log('warning: GROQ_KEY is empty — /api/chat will refuse');
  if (!IMAGE_KEY) console.log('warning: IMAGE_KEY is empty — pictures will not be generated');
  if (!SURGE_TOKEN) console.log('warning: SURGE_TOKEN is empty — deploy_site will refuse');
});
