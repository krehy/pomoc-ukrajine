// Cloudflare Worker: obsluhuje statický web (složka public/) a endpoint /api/ucet,
// který stáhne aktuální pohyby z veřejné stránky transparentního účtu KB.
// Stav účtu se stahuje z KB na pozadí (cron každých 5 minut) a ukládá do KV,
// takže návštěvník dostane data hned a nečeká na pomalou stránku KB.

const ACCOUNT = '115246668';              // číslo účtu bez kódu banky (bez předčíslí)
const ACCOUNT_API = ACCOUNT.padStart(10, '0'); // KB API chce 10 číslic
const PAGE_URL = `https://www.kb.cz/cs/transparentni-ucty/${ACCOUNT}`;
const API_URL = 'https://www.kb.cz/api/transparentaccount/detail';
const CACHE_SECONDS = 300;
const MAX_DAYS = 1100; // jak daleko do historie se ptát (KB ukáže jen to, co majitel povolil)

const UA = 'Mozilla/5.0 (compatible; transparent-account-viewer/1.0)';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;
    if (p === '/api/ucet') return apiUcet(env, ctx);
    if (p === '/api/poznamky') return json({ poznamky: await nactiPoznamky(env) }, 200, { 'cache-control': 'no-store' });
    if (p.startsWith('/foto/') && env.DATA) {
      const { value, metadata } = await env.DATA.getWithMetadata('foto:' + p.slice(6), { type: 'arrayBuffer' });
      if (value) return new Response(value, { headers: { 'content-type': metadata?.ct || 'image/jpeg', 'cache-control': 'public, max-age=31536000, immutable' } });
    }
    if (p.startsWith('/api/sprava/')) return sprava(request, env, p.slice(12));
    if (!env.ASSETS) return new Response('Not found', { status: 404 });
    const res = await env.ASSETS.fetch(request);
    // OG tagy potřebují absolutní adresy: __ORIGIN__ v HTML nahradíme skutečnou doménou
    if ((res.headers.get('content-type') || '').includes('text/html')) {
      const html = (await res.text()).replaceAll('__ORIGIN__', url.origin);
      return new Response(html, { status: res.status, headers: res.headers });
    }
    return res;
  },
  // Cron (každých 5 minut): stáhne čerstvá data z KB do KV
  async scheduled(event, env, ctx) {
    ctx.waitUntil(obnovUcet(env));
  },
};

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
}

async function nactiPoznamky(env) {
  if (!env.DATA) return [];
  return (await env.DATA.get('poznamky', { type: 'json' })) || [];
}

// ===== Správa (jen s heslem) =====
// Heslo je uložené jako šifrovaný secret HESLO v nastavení Workeru, ne v kódu.
async function overHeslo(request, env) {
  const ip = request.headers.get('cf-connecting-ip') || 'x';
  const zamek = 'zamek:' + ip;
  const pokusy = Number(await env.DATA.get(zamek)) || 0;
  if (pokusy >= 5) return json({ chyba: 'Moc špatných pokusů. Zkuste to za 15 minut.' }, 429);
  const zadane = request.headers.get('x-heslo') || '';
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(zadane)), crypto.subtle.digest('SHA-256', enc.encode(env.HESLO || crypto.randomUUID()))]);
  if (env.HESLO && crypto.subtle.timingSafeEqual(a, b)) return null;
  await env.DATA.put(zamek, String(pokusy + 1), { expirationTtl: 900 });
  return json({ chyba: 'Špatné heslo.' }, 401);
}

async function sprava(request, env, akce) {
  if (!env.DATA) return json({ chyba: 'Chybí úložiště.' }, 500);
  if (request.method !== 'POST') return json({ chyba: 'Nepovolená metoda.' }, 405);
  const odmitnuto = await overHeslo(request, env);
  if (odmitnuto) return odmitnuto;

  if (akce === 'prihlaseni') return json({ ok: true });

  if (akce === 'foto') {
    const ct = request.headers.get('content-type') || '';
    if (!/^image\/(jpeg|png|webp)$/.test(ct)) return json({ chyba: 'Jen obrázky JPG, PNG nebo WebP.' }, 400);
    const data = await request.arrayBuffer();
    if (data.byteLength > 5 * 1024 * 1024) return json({ chyba: 'Fotka je větší než 5 MB.' }, 413);
    const id = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    await env.DATA.put('foto:' + id, data, { metadata: { ct } });
    return json({ id });
  }

  if (akce === 'ulozit' || akce === 'smazat') {
    const vstup = await request.json().catch(() => ({}));
    const txid = String(vstup.txid || '').slice(0, 40);
    if (!txid) return json({ chyba: 'Chybí platba.' }, 400);
    let seznam = await nactiPoznamky(env);
    const stara = seznam.find((n) => n.txid === txid);
    seznam = seznam.filter((n) => n.txid !== txid);
    if (akce === 'ulozit') {
      const fotky = (Array.isArray(vstup.fotky) ? vstup.fotky : []).map(String).filter((f) => /^[a-f0-9]{16}$/.test(f)).slice(0, 12);
      seznam.push({
        txid,
        datum: String(vstup.datum || '').slice(0, 10),
        castka: Number(vstup.castka) || 0,
        nadpis: String(vstup.nadpis || '').slice(0, 140),
        text: String(vstup.text || '').slice(0, 3000),
        fotky,
      });
      for (const f of stara?.fotky || []) if (!fotky.includes(f)) await env.DATA.delete('foto:' + f);
    } else {
      for (const f of stara?.fotky || []) await env.DATA.delete('foto:' + f);
    }
    await env.DATA.put('poznamky', JSON.stringify(seznam));
    return json({ ok: true });
  }
  return json({ chyba: 'Neznámá akce.' }, 404);
}

async function obnovUcet(env) {
  const data = await nactiUcet();
  if (!env.DATA) return data;
  if (!data.sedi) {
    // nesedí se zůstatkem: necháme poslední dobrá data, pokud nějaká máme
    const stara = await env.DATA.get('ucet', { type: 'json' });
    if (stara) return stara;
  }
  await env.DATA.put('ucet', JSON.stringify(data));
  return data;
}

async function apiUcet(env, ctx) {
  let body = null, status = 200;
  if (env.DATA) body = await env.DATA.get('ucet', { type: 'json' });
  if (body) {
    // starší data vrátíme hned a v pozadí je obnovíme (pojistka, kdyby cron vynechal)
    const stari = Date.now() - Date.parse(body.aktualizovano || 0);
    if (stari > CACHE_SECONDS * 1000 * 2) ctx.waitUntil(obnovUcet(env).catch(() => {}));
  } else {
    try {
      body = await obnovUcet(env);
    } catch (e) {
      status = 502;
      body = { chyba: 'Nepodařilo se načíst data z KB: ' + e.message };
    }
  }
  return json(body, status, { 'cache-control': 'no-store' });
}

function cookieHeader(resp, jar) {
  const list = resp.headers.getSetCookie ? resp.headers.getSetCookie() : [];
  for (const c of list) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    if (i > 0) jar[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
}

async function nactiUcet() {
  const jar = {};
  const page = await fetch(PAGE_URL, { headers: { 'user-agent': UA, 'accept-language': 'cs' } });
  if (!page.ok) throw new Error(`stránka účtu vrátila ${page.status}`);
  const html = await page.text();
  const cookies = cookieHeader(page, jar);

  const tok = html.match(/"requestVerificationToken":\s*"([^"]+)"/);
  if (!tok) throw new Error('nenalezen ověřovací token (KB možná změnila stránku)');

  const bal = html.match(/"balance":\s*{\s*"amount":\s*"(-?[\d\s]+,[\d\s]+)\s*([A-Z]{3})"/);
  const zustatek = bal ? czNum(bal[1]) : null;

  const headers = {
    'user-agent': UA,
    'content-type': 'application/json',
    'accept': 'application/json',
    '__RequestVerificationToken': tok[1],
    'cookie': cookies,
    'referer': PAGE_URL,
  };
  const zadost = { query: ACCOUNT_API, limit: 1, offset: 0, cultureCode: 'cs-CZ', maxVisibleDays: MAX_DAYS };

  // KB občas vrátí některé platby dvakrát. Součet všech plateb musí sedět se zůstatkem
  // (účet začínal na nule), jinak to zkusíme znovu.
  let data = [], sedi = false;
  for (let pokus = 0; pokus < 3 && !sedi; pokus++) {
    const prvni = await postJson(headers, zadost);
    const pag = prvni?.payload?.pagination;
    data = [];
    if (pag && pag.rowsCount > 0) {
      const vse = await postJson(headers, { ...zadost, limit: pag.rowsCount });
      data = vse?.payload?.data || [];
    }
    sedi = zustatek == null || Math.abs(soucet(data) - zustatek) < 0.5;
    if (!sedi) {
      const unik = [...new Map(data.map((t) => [JSON.stringify(t), t])).values()];
      if (Math.abs(soucet(unik) - zustatek) < 0.5) { data = unik; sedi = true; }
    }
  }

  const transakce = [];
  const videno = {};
  for (const t of data) {
    const tx = prevod(t);
    const zaklad = `${tx.datum}|${tx.castka}|${tx.zprava}|${tx.nazev}`;
    videno[zaklad] = (videno[zaklad] || 0) + 1;
    tx.id = (await sha1(zaklad + '|' + videno[zaklad])).slice(0, 10);
    transakce.push(tx);
  }
  transakce.sort((a, b) => b.datum.localeCompare(a.datum));

  return { ucet: `${ACCOUNT}/0100`, zustatek, aktualizovano: new Date().toISOString(), sedi, transakce };
}

function soucet(data) {
  return data.reduce((a, t) => a + prevod(t).castka, 0);
}

async function postJson(headers, body) {
  const r = await fetch(API_URL, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`API KB vrátilo ${r.status}`);
  return r.json();
}

function czNum(s) {
  return parseFloat(String(s).replace(/\s/g, '').replace(',', '.'));
}

function stripTags(s) {
  return String(s || '').replace(/<br\s*\/?>/gi, ' · ').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

function prevod(t) {
  const m = String(t.amount?.value || '').match(/(-?[\d\s]+,[\d\s]+)\s*([A-Z]{3})/);
  let castka = m ? czNum(m[1]) : 0;
  const mena = m ? m[2] : 'CZK';
  const d = String(t.date || '').match(/(\d{1,2})\.\s*(\d{1,2})\./);
  const ted = new Date();
  let rok = t.year ? Number(t.year) : ted.getFullYear();
  // KB u letošních plateb rok neuvádí: prosincová platba viděná v lednu je z loňska
  if (!t.year && d && new Date(rok, Number(d[2]) - 1, Number(d[1])) > new Date(ted.getTime() + 2 * 864e5)) rok--;
  const datum = d ? `${rok}-${d[2].padStart(2, '0')}-${d[1].padStart(2, '0')}` : '';

  const vydaj = t.amount?.type === 'expense' || castka < 0;
  if (vydaj && castka > 0) castka = -castka;
  let protiucet = '', nazev = String(t.info?.title || '');
  if (!vydaj && nazev.includes('<br')) {
    const [a, b] = nazev.split(/<br\s*\/?>/i);
    protiucet = stripTags(a);
    nazev = b;
  }
  const extra = String(t.info?.additionalInfo || '');
  const vs = (extra.match(/VS:\s*(\d{1,10})/) || [])[1] || '';
  return {
    datum,
    castka,
    mena,
    typ: vydaj ? 'vydaj' : 'prijem',
    nazev: stripTags(nazev),
    protiucet,
    zprava: stripTags(t.info?.transparentAccountInfo),
    vs,
  };
}

async function sha1(s) {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
