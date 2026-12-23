/* Сховище даних у закритому репозиторії GitHub.
   Ключ доступу (token) зберігається лише в пам'яті цього браузера (localStorage) і
   надсилається тільки на api.github.com. */
const GH = (() => {
  const CFG_KEY = 'gh_cfg';
  const API = 'https://api.github.com';
  const cfg = () => { try { return JSON.parse(localStorage.getItem(CFG_KEY) || 'null') || {}; } catch(e){ return {}; } };
  const setCfg = c => localStorage.setItem(CFG_KEY, JSON.stringify(c));
  const clearCfg = () => localStorage.removeItem(CFG_KEY);
  const ready = () => { const c = cfg(); return !!(c.owner && c.repo && c.token); };

  class GhError extends Error { constructor(msg, status){ super(msg); this.status = status; } }

  const enc = s => s.split('/').map(encodeURIComponent).join('/');
  const contents = path => { const c = cfg(); return `${API}/repos/${enc(c.owner)}/${enc(c.repo)}/contents/${enc(path)}`; };
  const hdr = accept => ({Authorization: 'Bearer ' + cfg().token, Accept: accept || 'application/vnd.github+json',
                          'X-GitHub-Api-Version': '2022-11-28'});

  function b64(str){
    const bytes = new TextEncoder().encode(str);
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function unb64(b){
    const bin = atob(String(b).replace(/\s/g, ''));
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(u);
  }
  async function req(url, opts){
    let r;
    try { r = await fetch(url, Object.assign({cache: 'no-store'}, opts)); }
    catch(e){ throw new GhError('немає з’єднання з GitHub', 0); }
    if (r.status === 401) throw new GhError('ключ доступу недійсний або прострочений (401)', 401);
    if (r.status === 403){
      const t = await r.text().catch(() => '');
      throw new GhError(/rate limit/i.test(t) ? 'GitHub тимчасово обмежив кількість запитів' : 'немає прав доступу до репозиторію (403)', 403);
    }
    return r;
  }

  /* Перевірка ключа: репозиторій існує і доступний */
  async function check(){
    const c = cfg();
    const r = await req(`${API}/repos/${enc(c.owner)}/${enc(c.repo)}`, {headers: hdr()});
    if (r.status === 404) throw new GhError('репозиторій не знайдено (перевірте назву і доступ ключа)', 404);
    if (!r.ok) throw new GhError('GitHub відповів ' + r.status, r.status);
    const j = await r.json();
    return {private: !!j.private, name: j.full_name};
  }

  /* Лише відомості про файл: {sha, size} або null */
  async function meta(path){
    const r = await req(contents(path), {headers: hdr('application/vnd.github.object+json')});
    if (r.status === 404) return null;
    if (!r.ok) throw new GhError(`читання ${path}: ${r.status}`, r.status);
    const j = await r.json();
    return {sha: j.sha, size: j.size, content: j.content, encoding: j.encoding};
  }

  /* Перелік файлів сховища з їхніми sha, без вмісту: {файл: sha}. Одночасні запити — один спільний */
  let listing = null;
  function shas(){
    if (!listing) listing = (async () => {
      const r = await req(contents('').replace(/\/$/, ''), {headers: hdr()});
      if (r.status === 404) return {};
      if (!r.ok) throw new GhError('перелік файлів: ' + r.status, r.status);
      return Object.fromEntries((await r.json()).filter(f => f.type === 'file').map(f => [f.name, f.sha]));
    })().finally(() => { listing = null; });
    return listing;
  }

  /* Файли кешуються (у пам'яті сторінки і в Cache API) і завантажуються, лише коли змінився sha */
  const MEM = {};
  const CACHE = 'gh-files-v1';
  async function cacheGet(path, sha){
    try { const c = await caches.open(CACHE); const r = await c.match('/__gh/' + path + '?sha=' + sha); return r ? await r.text() : null; }
    catch(e){ return null; }
  }
  async function cachePut(path, sha, text){
    try {
      const c = await caches.open(CACHE);
      for (const k of await c.keys()) if (new URL(k.url).pathname === '/__gh/' + path) await c.delete(k);
      await c.put('/__gh/' + path + '?sha=' + sha, new Response(text));
    } catch(e){}
  }

  /* Вміст файлу: {text, sha} або null, якщо файлу ще немає */
  async function get(path){
    const sha = (await shas())[path];
    if (!sha) return null;
    if (MEM[path] && MEM[path].sha === sha) return {text: MEM[path].text, sha};
    const cached = await cacheGet(path, sha);
    if (cached !== null){ MEM[path] = {sha, text: cached}; return {text: cached, sha}; }
    // об'єкт, а не raw: у відповіді є sha саме цього вмісту (файл могли щойно змінити)
    const m = await meta(path);
    if (!m) return null;
    let text;
    if (m.content && m.encoding === 'base64') text = unb64(m.content);
    else {
      const r = await req(contents(path), {headers: hdr('application/vnd.github.raw+json')});
      if (!r.ok) throw new GhError(`читання ${path}: ${r.status}`, r.status);
      text = await r.text();
    }
    MEM[path] = {sha: m.sha, text}; cachePut(path, m.sha, text);
    return {text, sha: m.sha};
  }

  /* Запис; sha — версія, яку ми бачили (null для нового файлу). Конфлікт -> GhError 409 */
  async function put(path, text, sha, message){
    const body = {message: message || ('update ' + path), content: b64(text)};
    if (sha) body.sha = sha;
    const r = await req(contents(path), {method: 'PUT', headers: Object.assign(hdr(), {'Content-Type': 'application/json'}), body: JSON.stringify(body)});
    if (r.status === 409 || r.status === 422) throw new GhError('файл змінено з іншого пристрою', 409);
    if (!r.ok) throw new GhError(`запис ${path}: ${r.status}`, r.status);
    const j = await r.json();
    MEM[path] = {sha: j.content.sha, text}; cachePut(path, j.content.sha, text);
    return j.content.sha;
  }

  /* Прочитати — змінити — записати, з повтором при одночасних змінах.
     mutate(текст або null) -> новий текст (або той самий, тоді запис не потрібен) */
  async function update(path, mutate, message){
    for (let attempt = 0; attempt < 6; attempt++){
      const cur = await get(path);
      const next = mutate(cur ? cur.text : null);
      if (cur && next === cur.text) return {sha: cur.sha, text: cur.text, changed: false};
      try { const sha = await put(path, next, cur ? cur.sha : null, message); return {sha, text: next, changed: true}; }
      catch(e){ if (e.status !== 409) throw e; await new Promise(r => setTimeout(r, 400 + Math.random() * 800)); }
    }
    throw new GhError('не вдалося записати ' + path + ': забагато одночасних змін', 409);
  }

  return {cfg, setCfg, clearCfg, ready, check, meta, get, put, update, GhError};
})();

/* Об'єднання журналу скарг: зміни цього пристрою (додані/видалені записи відносно
   останньої синхронізованої версії) накладаються на віддалену версію. */
function journalKey(j){ return j.ts + '|' + ((j.pairs || [])[0] || {}).infr; }
function mergeJournal(base, local, remote){
  if (!remote) return local.slice();
  base = base || [];
  const bk = new Set(base.map(journalKey)), lk = new Set(local.map(journalKey)), rk = new Set(remote.map(journalKey));
  const added = local.filter(j => !bk.has(journalKey(j)) && !rk.has(journalKey(j)));
  const deleted = new Set(base.filter(j => !lk.has(journalKey(j))).map(journalKey));
  return remote.filter(j => !deleted.has(journalKey(j))).concat(added).sort((a, b) => a.ts - b.ts);
}

/* Екран підключення до GitHub (спільний для черги й бази) */
function ghSetupScreen(container, onDone){
  const c = GH.cfg();
  container.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.style.cssText = 'max-width:520px;margin:40px auto;padding:20px;font:15px/1.5 system-ui,sans-serif';
  wrap.innerHTML = `
    <h2 style="margin-top:0">Підключення до сховища</h2>
    <p style="color:#888;font-size:14px">Дані (черга, теги, журнал скарг) лежать у вашому закритому репозиторії GitHub.
    Ключ зберігається лише в цьому браузері і надсилається тільки на api.github.com.</p>
    <label>Власник (username)<br><input id="gh-o" style="width:100%;padding:8px" value="${(c.owner || 'mwubg-tools').replace(/"/g, '')}"></label><br><br>
    <label>Репозиторій<br><input id="gh-r" style="width:100%;padding:8px" value="${(c.repo || 'data').replace(/"/g, '')}"></label><br><br>
    <label>Ключ доступу (github_pat_…)<br><input id="gh-t" type="password" autocomplete="off" style="width:100%;padding:8px" placeholder="вставте ключ «browsers»"></label><br><br>
    <button id="gh-go" style="padding:9px 18px;font:inherit;font-weight:600;cursor:pointer">Підключити</button>
    <div id="gh-msg" style="margin-top:12px"></div>`;
  container.append(wrap);
  const msg = wrap.querySelector('#gh-msg');
  wrap.querySelector('#gh-go').onclick = async () => {
    const owner = wrap.querySelector('#gh-o').value.trim(), repo = wrap.querySelector('#gh-r').value.trim();
    const token = wrap.querySelector('#gh-t').value.trim() || c.token || '';
    if (!owner || !repo || !token){ msg.textContent = 'Заповніть усі поля.'; return; }
    GH.setCfg({owner, repo, token});
    msg.textContent = 'Перевіряю…';
    try {
      const info = await GH.check();
      if (!info.private){ msg.innerHTML = '<b style="color:#c0392b">Увага: репозиторій ПУБЛІЧНИЙ.</b> Дані з нього бачить будь-хто. Зробіть його закритим (Settings → Danger Zone → Change visibility) і підключіться знову.'; GH.clearCfg(); return; }
      msg.textContent = 'Підключено: ' + info.name; onDone();
    } catch(e){ msg.textContent = 'Помилка: ' + e.message; GH.clearCfg(); }
  };
}
