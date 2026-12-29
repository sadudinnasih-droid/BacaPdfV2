// ============================================================================
// BacaPDF: Cloudflare Worker (pengganti netlify/functions/* dan _redirects)
//
// Rute:
//   /turath/<path>           -> https://api.turath.io/<path>            (pengganti _redirects /turath/*)
//   /kitab?u=<url>           -> <url>, hanya jika diawali https://api.turath.io/  (pengganti kitab-proxy.js)
//   /gateway/<path>          -> https://api.ezkielyna.store/v1/<path>   (pengganti _redirects /gateway/*)
//   /api/ezkielyna?p=<path>  -> https://api.ezkielyna.store/v1/<path>   (pengganti netlify/functions/ezkielyna.mjs)
//   /shamela                 -> mcp.shamela.ws. POST {tool,args} atau GET ?op=tools (pengganti shamela-mcp.js)
// ============================================================================

// Origin halaman yang boleh memanggil Worker ini dari browser.
// Ganti USERNAME dengan username GitHub Anda. Tambahkan domain sendiri jika memakai domain kustom.
const ORIGIN_DIIZINKAN = [
  'https://USERNAME.github.io',
  'http://localhost:8080',
  'http://127.0.0.1:5500',
];

const TURATH = 'https://api.turath.io/';
const EZKIELYNA = 'https://api.ezkielyna.store/v1/';

const SHAMELA_ENDPOINT = 'https://mcp.shamela.ws';
const SHAMELA_PROTOCOL = '2025-03-26';
const SHAMELA_TOOL_DIIZINKAN = ['shamela_find', 'shamela_find_scoped', 'shamela_open', 'shamela_open_many'];
const SESI_MAKS_MS = 10 * 60 * 1000;
let sesiSimpan = { id: '', waktu: 0 };

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');

    // Browser dari origin yang tidak diizinkan ditolak. Permintaan tanpa Origin (server ke server) tetap boleh.
    if (origin && !ORIGIN_DIIZINKAN.includes(origin)) {
      return new Response('origin tidak diizinkan', { status: 403 });
    }
    const cors = corsHeaders(origin);

    // Preflight CORS (wajib karena permintaan dari GitHub Pages ke Worker beda domain)
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    try {
      const p = url.pathname;

      if (p.startsWith('/turath/')) {
        return await teruskan(request, TURATH + p.slice('/turath/'.length) + url.search, cors,
          { Accept: 'application/json' });
      }

      if (p === '/kitab') {
        const target = url.searchParams.get('u') || '';
        if (!target.startsWith(TURATH)) return json({ error: 'URL tidak diizinkan' }, 400, cors);
        return await teruskan(request, target, cors, { Accept: 'application/json' });
      }

      if (p.startsWith('/gateway/')) {
        return await teruskan(request, EZKIELYNA + p.slice('/gateway/'.length) + url.search, cors);
      }

      if (p === '/api/ezkielyna') {
        const sub = url.searchParams.get('p') || '';
        if (!sub) return json({ error: 'parameter p wajib diisi' }, 400, cors);
        return await teruskan(request, EZKIELYNA + sub.replace(/^\/+/, ''), cors);
      }

      if (p === '/shamela') {
        return await handleShamela(request, url, cors);
      }

      return json({ error: 'rute tidak dikenal' }, 404, cors);
    } catch (e) {
      return json({ error: e.message }, 502, cors);
    }
  },
};

// ---------------------------------------------------------------------------
// Penerus umum: meneruskan metode, body (streaming), dan header penting
// ---------------------------------------------------------------------------
async function teruskan(request, target, cors, headerTambahan = {}) {
  const headers = new Headers();
  for (const nama of ['Content-Type', 'Authorization', 'Accept']) {
    const v = request.headers.get(nama);
    if (v) headers.set(nama, v);
  }
  for (const [k, v] of Object.entries(headerTambahan)) headers.set(k, v);

  const init = { method: request.method, headers };
  if (request.method !== 'GET' && request.method !== 'HEAD') init.body = request.body;

  const r = await fetch(target, init);
  const out = new Headers(cors);
  out.set('Content-Type', r.headers.get('content-type') || 'application/json');
  return new Response(r.body, { status: r.status, headers: out });
}

// ---------------------------------------------------------------------------
// Shamela: jembatan ke server MCP (Streamable HTTP, balasan JSON atau SSE)
// ---------------------------------------------------------------------------
async function handleShamela(request, url, cors) {
  if (request.method === 'POST') {
    let body;
    try { body = await request.json(); } catch (_) {
      return json({ error: 'body bukan JSON' }, 400, cors);
    }
    if (!SHAMELA_TOOL_DIIZINKAN.includes(body.tool)) {
      return json({ error: 'tool tidak diizinkan' }, 400, cors);
    }
    return json(await panggilTool(body.tool, body.args || {}), 200, cors);
  }
  if (request.method === 'GET' && url.searchParams.get('op') === 'tools') {
    return json(await rpc('tools/list', {}, await sesiAktif()), 200, cors);
  }
  return json({ error: 'gunakan POST {tool,args} atau ?op=tools' }, 400, cors);
}

// Balasan bisa berupa JSON biasa atau aliran SSE (baris "data: {...}")
function bacaBalasan(text, contentType, idDicari) {
  if (/text\/event-stream/.test(contentType || '')) {
    for (const baris of String(text).split(/\r?\n/)) {
      if (!baris.startsWith('data:')) continue;
      try {
        const j = JSON.parse(baris.slice(5).trim());
        if (j.id === idDicari) return j;
      } catch (_) { /* baris bukan JSON, lewati */ }
    }
    return null;
  }
  try { return JSON.parse(text); } catch (_) { return null; }
}

async function kirim(payload, sesi) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  if (sesi) headers['Mcp-Session-Id'] = sesi;
  const r = await fetch(SHAMELA_ENDPOINT, { method: 'POST', headers, body: JSON.stringify(payload) });
  const text = await r.text();
  return { r, text };
}

async function mulaiSesi() {
  const init = {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: SHAMELA_PROTOCOL, capabilities: {}, clientInfo: { name: 'bacapdf', version: '1.0' } },
  };
  const { r, text } = await kirim(init, null);
  if (!r.ok) throw new Error('initialize HTTP ' + r.status + ': ' + text.slice(0, 200));
  const sesi = r.headers.get('mcp-session-id') || '';
  await kirim({ jsonrpc: '2.0', method: 'notifications/initialized' }, sesi);
  return sesi;
}

// Sesi dipakai ulang selama masih baru; jika sudah tua, dibuat yang baru
async function sesiAktif() {
  if (sesiSimpan.waktu && Date.now() - sesiSimpan.waktu < SESI_MAKS_MS) return sesiSimpan.id;
  const id = await mulaiSesi();
  sesiSimpan = { id, waktu: Date.now() };
  return id;
}

async function rpc(method, params, sesi) {
  const id = 2 + Math.floor(Math.random() * 100000);
  const { r, text } = await kirim({ jsonrpc: '2.0', id, method, params }, sesi);
  if (!r.ok) throw new Error(method + ' HTTP ' + r.status + ': ' + text.slice(0, 200));
  const j = bacaBalasan(text, r.headers.get('content-type'), id);
  if (!j) throw new Error(method + ': balasan tidak bisa dibaca');
  if (j.error) throw new Error(method + ': ' + (j.error.message || JSON.stringify(j.error)));
  return j.result;
}

// Bila sesi ternyata kedaluwarsa, sesi baru dibuat sekali lagi
async function panggilTool(tool, args) {
  try {
    return await rpc('tools/call', { name: tool, arguments: args }, await sesiAktif());
  } catch (_) {
    sesiSimpan = { id: '', waktu: 0 };
    return await rpc('tools/call', { name: tool, arguments: args }, await sesiAktif());
  }
}

// ---------------------------------------------------------------------------
// Utilitas
// ---------------------------------------------------------------------------
function corsHeaders(origin) {
  const h = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Accept',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
  if (origin && ORIGIN_DIIZINKAN.includes(origin)) h['Access-Control-Allow-Origin'] = origin;
  return h;
}

function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json' },
  });
}
