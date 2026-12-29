// ==UserScript==
// @name         Bossy: збір прихованих посилань
// @namespace    mwubg-tools
// @version      1.10
// @description  Конвеєр: відкриває приховані дописи з черги по одному; після того як ви самі натиснете «Show Player and Link» і пройдете перевірку, записує посилання в сховище і переходить до наступного.
// @match        https://femdomhd.org/*
// @match        https://femdom.zone/*
// @match        https://bestfemaledomination.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_openInTab
// @grant        GM_addValueChangeListener
// @grant        GM_listValues
// @grant        window.close
// @connect      api.github.com
// @run-at       document-idle
// @noframes
// ==/UserScript==

/* Новий сайт того самого типу: додайте рядок @match угорі.
   Кнопку перевірки юзерскрипт НЕ натискає — це робите ви; він лише помічає посилання,
   яке з'являється після перевірки, зберігає його і відкриває наступний допис. */
(function () {
  'use strict';

  const HOST_RE = /https?:\/\/(?:www\.)?(?:tezfiles\.com|tesfiles\.com|k2s\.cc|keep2share\.(?:cc|com)|wayshare\.cc)\/[^\s"'<>`]+/i;
  const NUM_RE = /(Boss[A-Za-z]*?)(\d+)[^\/\d]*?\.mp4/i;
  const fileNum = u => { try { const m = NUM_RE.exec(decodeURIComponent(String(u).split('?')[0].split('/').pop() || '')); return m ? +m[2] : null; } catch (e) { return null; } };
  const bogus = u => /\$\{|`|\/js\/|\.js(\?|$)|\.css(\?|$)/.test(u);
  const norm = u => String(u).split('#')[0].replace(/\/+$/, '/');

  /* ---------------- сховище GitHub (ключ живе лише в сховищі юзерскрипта) ---------------- */
  const cfg = () => GM_getValue('gh', null);
  function api(method, path, body, accept) {
    const c = cfg();
    return new Promise((resolve, reject) => GM_xmlhttpRequest({
      method, url: `https://api.github.com/repos/${c.owner}/${c.repo}/contents/${path}`,
      headers: {Authorization: 'Bearer ' + c.token, Accept: accept || 'application/vnd.github+json',
                'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json'},
      data: body ? JSON.stringify(body) : undefined, timeout: 60000,
      onload: r => resolve(r), onerror: () => reject(new Error('немає з’єднання з GitHub')),
      ontimeout: () => reject(new Error('GitHub не відповів'))
    }));
  }
  const b64enc = s => { const b = new TextEncoder().encode(s); let t = ''; for (let i = 0; i < b.length; i += 0x8000) t += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(t); };
  const b64dec = s => { const bin = atob(s.replace(/\s/g, '')); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return new TextDecoder().decode(u); };
  async function getFile(path) {
    const r = await api('GET', path, null, 'application/vnd.github.object+json');
    if (r.status === 404) return null;
    if (r.status === 401) throw new Error('ключ доступу недійсний (401)');
    if (r.status !== 200) throw new Error(`читання ${path}: ${r.status}`);
    const j = JSON.parse(r.responseText);
    if (j.content && j.encoding === 'base64') return {text: b64dec(j.content), sha: j.sha};
    const raw = await api('GET', path, null, 'application/vnd.github.raw+json');
    return {text: raw.responseText, sha: j.sha};
  }
  async function updateFile(path, mutate, message) {
    for (let i = 0; i < 12; i++) {   // кілька вкладок можуть зберігати одночасно — тоді повтор
      const cur = await getFile(path);
      const next = mutate(cur ? cur.text : null);
      const body = {message, content: b64enc(next)};
      if (cur) body.sha = cur.sha;
      const r = await api('PUT', path, body);
      if (r.status === 200 || r.status === 201) return;
      if (r.status !== 409 && r.status !== 422) throw new Error(`запис ${path}: ${r.status}`);
      await new Promise(res => setTimeout(res, 500 + Math.random() * 2000));
    }
    throw new Error('не вдалося записати: забагато одночасних змін');
  }
  // refs: {допис: ідентифікатор посилання} — для відкритого допису з поточної сторінки,
  // для інших дописів з тим самим файлом — з черги (який монітор бачив там востаннє)
  async function saveLinks(posts, links, refPost, refs) {
    await updateFile('revealed.json', t => {
      const d = t ? JSON.parse(t) : {};
      for (const p of posts) { const cur = d[p] || []; for (const l of links) if (!cur.includes(l)) cur.push(l); d[p] = cur; }
      return JSON.stringify(d, null, 1);
    }, 'revealed links (collector)');
    // ідентифікатор посилання на сторінці в момент відкриття: монітор порівнює з ним наступні
    const all = Object.assign({}, refs || {});
    if (refPost && PAGE_REF) all[refPost] = PAGE_REF;
    for (const k of Object.keys(all)) if (!all[k] || !posts.concat([refPost]).includes(k)) delete all[k];
    if (Object.keys(all).length) await updateFile('tzlrefs.json', t => {
      const d = t ? JSON.parse(t) : {}; Object.assign(d, all); return JSON.stringify(d, null, 1);
    }, 'tzl ref (collector)');
  }
  /* ---------- відкладений запис: вкладка кладе посилання в сховище Violentmonkey і закривається,
     а на GitHub їх пачкою записує будь-яка відкрита сторінка сайту з цим юзерскриптом ---------- */
  const PEND = 'pend:';
  function addPending(posts, links, refs) {
    GM_setValue(PEND + Date.now() + ':' + Math.random().toString(36).slice(2, 8), {posts, links, refs: refs || {}, ts: Date.now()});
  }
  const pendingKeys = () => GM_listValues().filter(k => k.startsWith(PEND));
  let flushing = false;
  async function flushPending() {
    if (flushing || !cfg()) return 0;
    const keys = pendingKeys(); if (!keys.length) return 0;
    const lock = GM_getValue('flushlock', 0);
    if (lock && Date.now() - lock < 30000) return 0;          // інша вкладка вже записує
    flushing = true; GM_setValue('flushlock', Date.now());
    try {
      const items = keys.map(k => GM_getValue(k, null)).filter(Boolean);
      const refs = {};
      for (const it of items) for (const [p, r] of Object.entries(it.refs || {})) if (r && it.posts.includes(p)) refs[p] = r;
      await updateFile('revealed.json', t => {
        const d = t ? JSON.parse(t) : {};
        for (const it of items) for (const p of it.posts) { const cur = d[p] || []; for (const l of it.links) if (!cur.includes(l)) cur.push(l); d[p] = cur; }
        return JSON.stringify(d, null, 1);
      }, `revealed links (collector, ${items.length})`);
      if (Object.keys(refs).length) await updateFile('tzlrefs.json', t => {
        const d = t ? JSON.parse(t) : {}; Object.assign(d, refs); return JSON.stringify(d, null, 1);
      }, 'tzl refs (collector)');
      for (const k of keys) GM_deleteValue(k);                  // лише після успішного запису
      return items.length;
    } catch (e) {
      return 0;                                                 // лишаються в сховищі — спробуємо ще
    } finally {
      GM_deleteValue('flushlock'); flushing = false;
    }
  }

  // сторінка змінюється посеред запису: зняти замок, щоб наступна дописала одразу, а не за 30 с
  window.addEventListener('pagehide', () => { if (flushing) GM_deleteValue('flushlock'); });
  // дочекатися запису всього зібраного; повертає, скільки лишилось незаписаним
  async function drain(label) {
    for (let i = 0; i < 10 && pendingKeys().length; i++) {
      say(`${label} Дописую на GitHub: ${pendingKeys().length}… не закривайте вкладку`);
      await flushPending(); if (pendingKeys().length) await new Promise(r => setTimeout(r, 1500));
    }
    return pendingKeys().length;
  }
  const UNSENT = n => `Ще не записано на GitHub: ${n} (немає зв'язку?). Нічого не втрачено: допишу, коли буде відкрита будь-яка сторінка сайту.`;

  // ідентифікатори прихованих посилань на сторінці (читаємо одразу, до натискання кнопки)
  const PAGE_REF = (() => { const r = []; document.querySelectorAll('[data-tzl-ref]').forEach(e => {
    const v = (e.getAttribute('data-tzl-ref') || '').trim(); if (v && !r.includes(v)) r.push(v); }); return r.join('|'); })();

  /* ---------------- дані зі сховища ---------------- */
  async function loadAll() {
    const [q, rv, tz] = await Promise.all([getFile('queue.json'), getFile('revealed.json'), getFile('tzlrefs.json')]);
    if (!q) throw new Error('у сховищі ще немає черги');
    const Q = JSON.parse(q.text), rev = rv ? JSON.parse(rv.text) : {}, tzr = tz ? JSON.parse(tz.text) : {};
    const dead = new Set(Q.dead || []), hp = Q.hidden_posts || [], cards = Q.cards || [];
    const byNum = {}, refOf = {};
    for (const h of hp) if (h.ref) refOf[h.post] = h.ref;
    for (const c of cards) if (c.tref) refOf[c.post] = c.tref;
    for (const x of [...hp, ...cards.filter(c => c.hidden)])
      if (x.num != null) { const a = byNum[x.num] = byNum[x.num] || []; if (!a.includes(x.post)) a.push(x.post); }
    // закриті дописи, де всі відомі посилання вже видалені
    const deadHidden = hp.filter(h => (rev[h.post] || []).length && rev[h.post].every(l => dead.has(l)));
    return {Q, rev, tzr, dead, hp, cards, byNum, deadHidden, refOf};
  }
  // порядок сайтів у черзі: спершу всі дописи одного сайту, потім наступного (у кожного своє розміщення кнопки)
  const SITE_ORDER = ['femdomhd.org', 'femdom.zone', 'bestfemaledomination.com'];
  const siteRank = u => { const h = (() => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return ''; } })();
    const i = SITE_ORDER.indexOf(h); return i < 0 ? SITE_ORDER.length : i; };
  function makeList(items, D) {
    const list = [], seen = new Set();
    // для кожного файлу береться допис на «першому» сайті, далі — за сайтом, у межах сайту від найбільшого номера
    const sorted = items.slice().sort((a, b) => siteRank(a.post) - siteRank(b.post) || (b.num || 0) - (a.num || 0));
    for (const c of sorted) {
      const key = c.num != null ? 'n' + c.num : c.post;
      if (seen.has(key)) continue;        // той самий файл на іншому сайті / в іншому дописі — один раз
      seen.add(key);
      list.push({post: c.post, num: c.num, title: c.title, all: c.num != null ? D.byNum[c.num] : [c.post],
                 known: D.rev[c.post] || [], kref: D.tzr[c.post] || c.known || '',
                 refs: Object.fromEntries((c.num != null ? D.byNum[c.num] : [c.post]).map(p => [p, D.refOf[p] || ''])) });
    }
    return list.sort((a, b) => siteRank(a.post) - siteRank(b.post) || (b.num || 0) - (a.num || 0));
  }

  /* ---------------- вигляд допису: без картинок, кнопка по центру ---------------- */
  function hideImages() {
    if (document.getElementById('bossy-noimg')) return;
    const st = document.createElement('style'); st.id = 'bossy-noimg';
    // картинки й рекламні вікна, які довантажуються і зсувають сторінку; перевірку Cloudflare не чіпаємо
    st.textContent = 'img,picture,video,svg image{display:none!important}' +
      'iframe:not([src*="challenges.cloudflare.com"]){display:none!important}';
    (document.head || document.documentElement).append(st);
  }
  function revealBtn() { return document.querySelector('.tzl-reveal, .tzl-slot button'); }
  function markButton(btn) {
    btn.style.outline = '4px solid #ff9800'; btn.style.outlineOffset = '4px';
    btn.style.fontSize = '20px'; btn.style.padding = '14px 22px';
  }
  // тримати кнопку по центру екрана, доки сторінка довантажується; перестає, щойно ви натиснете мишею
  function keepCentered(btn) {
    let stopped = false; const t0 = Date.now();
    const stop = () => { stopped = true; };
    document.addEventListener('mousedown', stop, {capture: true, once: true});
    const tick = () => {
      if (stopped || Date.now() - t0 > 10000 || !btn.isConnected) return;
      const r = btn.getBoundingClientRect(), mid = (r.top + r.bottom) / 2;
      if (r.height && Math.abs(mid - innerHeight / 2) > 40) btn.scrollIntoView({block: 'center'});
      setTimeout(tick, 250);
    };
    btn.scrollIntoView({block: 'center'}); tick();
  }
  function prepButton() {
    const btn = revealBtn(); if (!btn) return null;
    markButton(btn); keepCentered(btn); return btn;
  }

  /* ---------------- стан конвеєра ---------------- */
  const run = () => GM_getValue('run', null);
  const setRun = r => r ? GM_setValue('run', r) : GM_deleteValue('run');

  function ensureCfg() {
    if (cfg()) return true;
    const owner = prompt('Власник сховища (username GitHub):', 'mwubg-tools'); if (!owner) return false;
    const repo = prompt('Репозиторій з даними:', 'data'); if (!repo) return false;
    const token = prompt('Ключ доступу «browsers» (github_pat_…):'); if (!token) return false;
    GM_setValue('gh', {owner: owner.trim(), repo: repo.trim(), token: token.trim()});
    return true;
  }
  async function startRun(mode) {
    mode = mode === 'dead' ? 'dead' : 'todo';
    if (!ensureCfg()) return;
    await drain('Дописую попереднє.');      // інакше щойно відкриті знову потрапили б у список
    say('Завантажую чергу…');
    try {
      const D = await loadAll();
      const items = mode === 'dead' ? D.deadHidden :
        D.cards.filter(c => c.hidden && (!(D.rev[c.post] || []).length || (c.rc && c.tref && D.tzr[c.post] !== c.tref)));
      const list = makeList(items, D);
      if (mode === 'dead' && !list.length) { say('Закритих дописів, де всі відомі посилання видалені, немає.'); return; }
      if (!list.length) {
        say('У черзі немає прихованих дописів без посилання.' +
            (isHiddenPost() ? ' Цей допис стежу окремо: натисніть «Show Player and Link».' :
             ' Нові дописи потрапляють у чергу після перевірки монітором; поки що відкривайте їх самі — посилання збережеться.'));
        return;
      }
      // показати, що саме буде відкрито, — щоб випадково не пройти всі закриті дописи замість змінених
      const isRc = c => c.rc && c.tref && D.tzr[c.post] !== c.tref;
      const files = a => new Set(a.map(c => c.num != null ? 'n' + c.num : c.post)).size;
      const nRc = files(items.filter(isRc)), gen = D.Q.generated || '';
      if (mode === 'dead' ? !confirm(`УСІ закриті дописи з видаленими файлами: ${list.length}.\n\nЦе НЕ лише змінені: більшість посилань будуть старі, вже видалені. Для змінених — кнопка «Почати збір».\n\nВідкривати всі ${list.length}?`)
          : list.length > 15 && !confirm(`Буде відкрито файлів: ${list.length}\n• посилання змінилось: ${nRc}\n• ще ніколи не відкривали: ${Math.max(0, list.length - nRc)}\n\nЧерга: ${gen}\n\nПочати?`)) {
        say('Скасовано.'); panelButtons(); return;
      }
      if (settings().mode === 'batch') { startBatch(list); return; }
      if (settings().mode === 'relay') { startRelay(list); return; }
      setRun({list, idx: 0, saved: 0, skipped: 0, changed: 0, mode, started: Date.now()});
      go();
    } catch (e) { say('Помилка: ' + e.message); }
  }

  /* ---------------- пакет вкладок ----------------
     Контрольна вкладка відкриває по N дописів у фонових вкладках з паузою між ними.
     Кожна вкладка сама чекає на посилання після вашої перевірки, зберігає його і закривається. */
  const settings = () => { const s = Object.assign({on: false, size: 8, gap: 4, noimg: true}, GM_getValue('batchcfg', {}));
    if (!s.mode) s.mode = s.on ? 'batch' : 'one'; return s; };
  const resKey = post => 'bres:' + norm(post);
  const batch = () => GM_getValue('batch', null);
  const setBatch = b => b ? GM_setValue('batch', b) : GM_deleteValue('batch');
  const handles = {};
  function clearResults() { for (const k of GM_listValues()) if (k.startsWith('bres:')) GM_deleteValue(k); }
  function startBatch(list) {
    clearResults();
    setBatch({list, next: 0, opened: [], saved: 0, changed: 0, started: Date.now()});
    openNextPack();
  }
  async function openNextPack() {
    const b = batch(); if (!b) return;
    const {size, gap} = settings();
    const pack = b.list.slice(b.next, b.next + size);
    if (!pack.length) { finishBatch(); return; }
    b.next += pack.length; b.opened = b.opened.concat(pack.map(x => x.post)); setBatch(b);
    btns.innerHTML = ''; button('Зупинити пакет', stopBatch);
    for (let i = 0; i < pack.length; i++) {
      if (!batch()) return;
      say(`Відкриваю вкладку ${i + 1} з ${pack.length}…` + batchLine());
      handles[norm(pack[i].post)] = GM_openInTab(pack[i].post, {active: false, insert: true});
      if (i < pack.length - 1) await new Promise(r => setTimeout(r, (gap * (0.75 + Math.random() * 0.5)) * 1000));
    }
    showBatch();
  }
  function batchLine() {
    const b = batch(); if (!b) return '';
    const res = b.opened.map(p => GM_getValue(resKey(p), null));
    const saved = res.filter(r => r && r.ok).length, changed = res.filter(r => r && r.isNew).length;
    const pend = pendingKeys().length;
    return `\nУсього в списку: ${b.list.length} · відкрито: ${b.opened.length} · збережено: ${saved}` +
           ` (нових посилань: ${changed}) · чекають: ${b.opened.length - saved}` +
           (pend ? ` · ще не записано на GitHub: ${pend}` : '');
  }
  function showBatch() {
    const b = batch(); if (!b) return;
    const left = b.list.length - b.next;
    if (b.kind === 'relay') {
      say('Естафета. У кожній новій вкладці натисніть «Show Player and Link» — наступний допис відкриється сам. ' +
          'Вкладки з посиланням закриються самі; де треба галочка — лишаться з позначкою «☑ ГАЛОЧКА» (Ctrl+Tab).' + batchLine());
      btns.innerHTML = '';
      button('Завершити', finishBatch, left <= 0);
      button('Зупинити естафету', stopBatch);
      return;
    }
    say('Пакет вкладок. У кожній натисніть «Show Player and Link» — далі не чекайте, переходьте до наступної. ' +
        'Вкладки з посиланням закриються самі; ті, де попросить галочку, лишаться відкритими.' + batchLine());
    btns.innerHTML = '';
    if (left > 0) button(`Наступні ${Math.min(settings().size, left)}`, openNextPack, true);
    else button('Завершити', finishBatch, true);
    button('Зупинити пакет', stopBatch);
  }
  async function finishBatch() {
    for (let i = 0; i < 10 && pendingKeys().length; i++) { say('Дописую на GitHub…'); await flushPending(); if (pendingKeys().length) await new Promise(r => setTimeout(r, 1500)); }
    const t = batchLine(); setBatch(null); clearResults();
    say('Пакет завершено.' + t + '\nОновіть чергу — посилання вже там.'); panelButtons();
  }
  async function stopBatch() {
    for (const h of Object.values(handles)) try { h.close(); } catch (e) {}
    setBatch(null); clearResults(); btns.innerHTML = '';
    for (let i = 0; i < 10 && pendingKeys().length; i++) { say(`Зупинено. Дописую на GitHub: ${pendingKeys().length}… не закривайте вкладку`);
      await flushPending(); if (pendingKeys().length) await new Promise(r => setTimeout(r, 1500)); }
    const n = pendingKeys().length;
    say(n ? `Зупинено. Ще не записано на GitHub: ${n} (немає зв'язку?). Нічого не втрачено: допишу, коли буде відкрита будь-яка сторінка сайту.`
          : 'Зупинено. Усе зібране записано на GitHub.');
    panelButtons();
  }
  // вкладка з пакета: чекає на посилання, зберігає, закривається
  function batchItem() {
    const b = batch(); if (!b) return null;
    const me = thisPost(), here = norm(location.href.split('?')[0]);
    if (!b.opened.some(p => norm(p) === me || norm(p) === here)) return null;
    const it = b.list.find(x => norm(x.post) === me || norm(x.post) === here);
    const r = it && GM_getValue(resKey(it.post), null);
    return it && !(r && r.ok) ? it : null;
  }
  function watchBatchTab(item) {
    const relay = (batch() || {}).kind === 'relay';
    const b0 = batch() || {list: []};
    const pos = b0.list.findIndex(x => x.post === item.post) + 1;
    say((relay ? `Естафета · ${pos} з ${b0.list.length}` : 'Пакет') + ` · файл ${item.num != null ? item.num : '?'}.\n` +
        (relay ? 'Натисніть «Show Player and Link» — наступний допис відкриється сам, ця вкладка збереже посилання й закриється.'
               : 'Натисніть «Show Player and Link» і переходьте до наступної вкладки — ця збереже посилання й закриється сама.'));
    let nextOpened = Promise.resolve();
    btns.innerHTML = ''; button('Пропустити (закрити)', async () => { if (relay && !clicked) { clicked = true; await relayNext(); } window.close(); });
    prepButton();
    const title0 = document.title;
    let clicked = false;
    // ваше натискання на кнопку сайту: у естафеті — відкрити наступний; через 8 с без посилання — позначити «галочка»
    document.addEventListener('click', e => {
      if (clicked || !e.isTrusted || !e.target.closest || !e.target.closest('.tzl-reveal, .tzl-slot')) return;
      clicked = true;
      if (relay) nextOpened = relayNext();
      setTimeout(() => { if (!done && !unknownHost) { document.title = '☑ ГАЛОЧКА · ' + title0;
        say('Посилання ще немає — мабуть, треба поставити галочку перевірки. Після неї вкладка закриється сама.'); } }, 8000);
    }, true);
    let done = false;
    const check = async () => {
      if (done) return;
      const links = findLinks(); if (!links.length) return;
      done = true; obs.disconnect(); clearInterval(timer);
      say('Знайдено: ' + links.join(' ') + '\nЗберігаю…');
      try {
        const nums = new Set(links.map(fileNum).filter(n => n != null));
        const posts = new Set(item.all || [item.post]);
        if (item.num != null && nums.size && !nums.has(item.num)) { posts.clear(); posts.add(item.post); }
        // миттєво — у сховище Violentmonkey (на диску); на GitHub запише будь-яка відкрита вкладка сайту
        const refs = Object.assign({}, item.refs || {}); if (PAGE_REF) refs[item.post] = PAGE_REF;
        addPending([...posts], links, refs);
        const isNew = links.some(l => !(item.known || []).includes(l));
        GM_setValue(resKey(item.post), {ok: true, isNew, links, ts: Date.now()});
        say('Збережено ✓ Закриваю вкладку…');
        await nextOpened;                       // спершу відкрити наступний допис, потім закритись
        setTimeout(() => window.close(), 150);
      } catch (e) {
        done = false; say('Не вдалося зберегти: ' + e.message + '\nСпробую ще раз через 5 с.'); setTimeout(check, 5000);
      }
    };
    const obs = new MutationObserver(check);
    obs.observe(document.body, {childList: true, subtree: true, attributes: true, attributeFilter: ['href', 'data-url', 'src']});
    const timer = setInterval(check, 1000);
    check();
  }
  function settingsRow() {
    const st = settings();
    const wrap = document.createElement('div');
    const rowCss = 'margin-top:8px;display:flex;gap:6px;align-items:center;flex-wrap:wrap;font-size:13px;color:#eee';
    const ctl = 'font:inherit;background:#333;color:#fff;border:1px solid #ff9800;border-radius:4px;padding:2px 4px';
    const num = (v, min, max) => { const i = document.createElement('input'); i.type = 'number'; i.value = v; i.min = min; i.max = max;
      i.style.cssText = 'width:46px;' + ctl; return i; };
    const lab = t => { const s = document.createElement('span'); s.textContent = t; return s; };
    const mode = document.createElement('select'); mode.style.cssText = ctl;
    for (const [v, t] of [['relay', 'естафета'], ['batch', 'пакет вкладок'], ['one', 'по одному в цій вкладці']]) {
      const o = document.createElement('option'); o.value = v; o.textContent = t; o.selected = st.mode === v; mode.append(o); }
    const sz = num(st.size, 1, 20), gp = num(st.gap, 2, 30);
    const ni = document.createElement('input'); ni.type = 'checkbox'; ni.checked = st.noimg !== false;
    ni.style.cssText = 'width:18px;height:18px;accent-color:#ff9800';
    const r1 = document.createElement('div'); r1.style.cssText = rowCss;
    const r2 = document.createElement('div'); r2.style.cssText = rowCss;
    const szBox = document.createElement('span'); szBox.style.cssText = 'display:inline-flex;gap:6px;align-items:center';
    szBox.append(lab('по'), sz, lab('вкладок'));
    const upd = () => { szBox.style.display = mode.value === 'batch' ? 'inline-flex' : 'none'; };
    const save = () => { GM_setValue('batchcfg', {mode: mode.value, size: Math.max(1, Math.min(20, +sz.value || 8)),
      gap: Math.max(2, Math.min(30, +gp.value || 4)), noimg: ni.checked}); upd(); };
    mode.onchange = sz.onchange = gp.onchange = ni.onchange = save;
    r1.append(lab('Режим:'), mode, szBox, lab('пауза ~'), gp, lab('с'));
    r2.append(ni, lab('ховати картинки на дописах (кнопка не зсувається)'));
    upd(); wrap.append(r1, r2); return wrap;
  }

  /* ---------------- естафета ----------------
     Ви натискаєте кнопку на сайті — юзерскрипт сам відкриває наступний допис у новій вкладці й переходить туди;
     попередня вкладка у фоні чекає на посилання, зберігає його і закривається. Ті, де треба галочка, лишаються. */
  function startRelay(list) {
    clearResults();
    setBatch({kind: 'relay', list, next: 1, opened: [list[0].post], saved: 0, changed: 0, last: Date.now(), started: Date.now()});
    handles[norm(list[0].post)] = GM_openInTab(list[0].post, {active: true, insert: true});
    showBatch();
  }
  // повертає Promise, що виконується, коли наступна вкладка відкрита: вкладка не закривається раніше
  function relayNext() {
    return new Promise(done => {
    const b = batch(); if (!b || b.kind !== 'relay') return done();
    if (b.next >= b.list.length) { say('Це був останній допис.\nВкладки, що лишились відкритими з позначкою «☑ ГАЛОЧКА», пройдіть по черзі.'); return done(); }
    const gapMs = settings().gap * 1000 * (0.75 + Math.random() * 0.5);
    const wait = Math.max(0, (b.last || 0) + gapMs - Date.now());
    if (wait > 300) say(`Наступний допис відкриється за ${Math.ceil(wait / 1000)} с…`);
    setTimeout(() => {
      const b2 = batch(); if (!b2 || b2.kind !== 'relay' || b2.next >= b2.list.length) return done();
      const it = b2.list[b2.next]; b2.next++; b2.opened.push(it.post); b2.last = Date.now(); setBatch(b2);
      GM_openInTab(it.post, {active: true, insert: true});
      done();
    }, wait);
    });
  }
  /* Пробне відкриття: один випадковий закритий допис, де всі відомі посилання видалені.
     Якщо посилання там уже нове — пірат перезаливає, і варто відкрити решту. */
  async function startProbe() {
    if (!ensureCfg()) return;
    say('Завантажую чергу…');
    try {
      const D = await loadAll();
      const list = makeList(D.deadHidden, D);
      if (!list.length) { say('Закритих дописів, де всі відомі посилання видалені, немає — пробувати нічого.'); return; }
      const item = list[Math.floor(Math.random() * list.length)];
      setRun({list: [item], idx: 0, saved: 0, skipped: 0, changed: 0, mode: 'probe', total: list.length, started: Date.now()});
      go();
    } catch (e) { say('Помилка: ' + e.message); }
  }
  function go() {
    const r = run();
    if (!r) return;
    if (r.idx >= r.list.length) { finish(); return; }
    location.href = r.list[r.idx].post;
  }
  function next(advanceBy) {
    const r = run();
    r.idx += advanceBy || 1;
    setRun(r); go();
  }
  async function finish() {
    const r = run();
    setRun(null); btns.innerHTML = '';
    const left = await drain('Список пройдено.');
    if (left) { say(UNSENT(left)); panelButtons(); return; }
    say(`Готово. Збережено: ${r ? r.saved : 0}, з них нових (замінених) посилань: ${r ? r.changed || 0 : 0}, ` +
        `пропущено: ${r ? r.skipped : 0}. Оновіть чергу — посилання вже там.`);
    panelButtons();
  }

  /* ---------------- панель ---------------- */
  let panel, msg, btns;
  function ui() {
    panel = document.createElement('div');
    panel.style.cssText = 'position:fixed;z-index:2147483647;right:12px;bottom:12px;width:300px;padding:10px 12px;' +
      'background:#1d1d1f;color:#fff;font:13px/1.4 system-ui,sans-serif;border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.4)';
    msg = document.createElement('div'); btns = document.createElement('div');
    btns.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;margin-top:8px';
    const h = document.createElement('div'); h.textContent = 'Збір прихованих посилань'; h.style.cssText = 'font-weight:700;margin-bottom:4px';
    panel.append(h, msg, btns); document.body.append(panel);
  }
  const say = t => { msg.textContent = t; };
  function button(label, fn, main) {
    const b = document.createElement('button'); b.textContent = label;
    b.style.cssText = 'font:inherit;padding:5px 10px;border-radius:6px;cursor:pointer;border:1px solid #555;' +
      (main ? 'background:#2c5fd9;color:#fff;border-color:#2c5fd9;font-weight:600' : 'background:#333;color:#fff');
    b.onclick = fn; btns.append(b);
  }
  function panelButtons() {
    btns.innerHTML = '';
    if (batch()) { showBatch(); return; }
    const r = run();
    if (!r) {
      button('Почати збір (змінені й нові)', () => startRun('todo'), true);
      button('Пробне відкриття', startProbe);
      button('Відкрити ВСІ закриті…', () => startRun('dead'));
      if (cfg()) button('Змінити ключ', () => { GM_deleteValue('gh'); say('Ключ видалено з юзерскрипта.'); panelButtons(); });
      btns.append(settingsRow());
      return;
    }
    if (onCurrent()) button('Пропустити', () => { const x = run(); x.skipped++; setRun(x); next(); });
    else button('Продовжити', go, true);
    button('Зупинити', async () => { setRun(null); btns.innerHTML = ''; const n = await drain('Зупинено.');
      say(n ? 'Зупинено. ' + UNSENT(n) : 'Зупинено. Усе зібране записано на GitHub.'); panelButtons(); });
  }
  const onCurrent = () => {
    const r = run(); if (!r || r.idx >= r.list.length) return false;
    const want = norm(r.list[r.idx].post), canon = document.querySelector('link[rel=canonical]');
    return norm(location.href) === want || (canon && norm(canon.href) === want);
  };

  /* ---------------- очікування посилання на поточному дописі ---------------- */
  function findLinks() {
    const out = new Set();
    const scope = document.querySelector('.entry-content') || document.body;
    scope.querySelectorAll('a[href], [data-url]').forEach(el => {
      for (const v of [el.getAttribute('href'), el.getAttribute('data-url')]) {
        if (!v) continue;
        const m = HOST_RE.exec(v);
        if (m && !bogus(m[0])) out.add(m[0].replace(/[.,;]+$/, ''));
      }
    });
    scope.querySelectorAll('iframe[src]').forEach(f => { const m = HOST_RE.exec(f.src); if (m && !bogus(m[0]) && !/\/video\//.test(m[0])) out.add(m[0]); });
    // «…/file/ID?site=…&utm_…» — той самий файл, що й «…/file/ID/назва.mp4»: хвіст відкидаємо, з пари лишаємо з назвою
    const best = new Map();
    for (const l of out) {
      const u = l.split(/[?#]/)[0], m = /^https?:\/\/(?:www\.)?([^\/]+)\/file\/(\w+)/i.exec(u), k = m ? m[1].toLowerCase() + '/' + m[2] : u;
      if (!best.has(k) || (fileNum(best.get(k)) == null && fileNum(u) != null)) best.set(k, u);
    }
    return [...best.values()];
  }
  /* ---------- незнайомий файлообмінник ----------
     Після натискання кнопки в місці прихованого посилання з'явилась адреса сайту, якого немає в HOST_RE.
     Лише попереджає: нічого не зберігає і вкладку не закриває. */
  let unknownHost = '';
  const SKIP_HOST = /(^|\.)(cloudflare\.com|google\.com|googleapis\.com|gstatic\.com|wordpress\.(org|com)|wp\.com|gravatar\.com|w\.org|youtube\.com|twitter\.com|x\.com|facebook\.com|t\.me|telegram\.me|reddit\.com|pinterest\.com|whatsapp\.com)$/i;
  function watchUnknown() {
    const slot = document.querySelector('.tzl-slot, [data-tzl-ref], .tzl-reveal'); if (!slot) return;
    const box = slot.closest('.tzl-slot') || slot, area = box.parentElement || document.body;
    const grab = () => { const out = [];
      document.querySelectorAll('a[href], [data-url], iframe[src]').forEach(el => {
        const v = el.getAttribute('data-url') || el.getAttribute('href') || el.getAttribute('src') || '';
        let u; try { u = new URL(v, location.href); } catch (e) { return; }
        if (!/^https?:$/.test(u.protocol) || u.hostname === location.hostname || SKIP_HOST.test(u.hostname) || HOST_RE.test(u.href)) return;
        if (area.contains(el) || /Boss[^\/]*\d/i.test(u.pathname)) out.push(u.href); });
      return out; };
    const before = new Set(grab());
    let pressed = false, since = 0;
    document.addEventListener('click', e => { if (e.isTrusted && e.target.closest && e.target.closest('.tzl-reveal, .tzl-slot')) pressed = true; }, true);
    const t = setInterval(() => {
      if (findLinks().length) { clearInterval(t); return; }       // звичайний файлообмінник — усе гаразд
      if (!pressed) return;
      const fresh = grab().filter(u => !before.has(u));
      if (!fresh.length) { since = 0; return; }
      if (!since) { since = Date.now(); return; }
      if (Date.now() - since < 3000) return;                      // дати час з'явитись відомому посиланню
      clearInterval(t);
      const link = fresh.find(u => /Boss[^\/]*\d|\.mp4/i.test(u)) || fresh[0];
      unknownHost = new URL(link).hostname;
      document.title = '❗ НОВИЙ САЙТ · ' + unknownHost;
      say(`❗ Схоже, незнайомий файлообмінник: ${unknownHost}\n${link}\nПосилання НЕ збережено. Якщо це справді файл, а не реклама, — надішли назву сайту Claude, щоб додати.`);
      msg.style.whiteSpace = 'pre-line'; msg.style.wordBreak = 'break-word'; panel.style.outline = '3px solid #e53935';
      button('Скопіювати адресу', async e => { try { await navigator.clipboard.writeText(link); e.target.textContent = 'Скопійовано'; } catch (_) { prompt('Адреса:', link); } }, true);
    }, 500);
  }
  function watch() {
    const r = run(), item = r.list[r.idx];
    say((r.mode === 'probe' ? `Пробне відкриття · файл ${item.num != null ? item.num : '?'} · відомі посилання видалені.` :
        `${r.idx + 1} з ${r.list.length}` + (item.num != null ? ` · файл ${item.num}` : '') + ` · збережено ${r.saved}.`) +
        `\nНатисніть «Show Player and Link» (і галочку перевірки, якщо з'явиться).`);
    prepButton();
    let done = false;
    const check = async () => {
      if (done) return;
      const links = findLinks();
      if (!links.length) return;
      done = true; obs.disconnect(); clearInterval(timer);
      say('Знайдено: ' + links.join(' ') + '\nЗберігаю…');
      try {
        const nums = new Set(links.map(fileNum).filter(n => n != null));
        // посилання записуємо в усі дописи з тим самим номером файлу (інші сайти, дублі)
        const posts = new Set(item.all || [item.post]);
        if (item.num != null && nums.size && !nums.has(item.num)) { posts.clear(); posts.add(item.post); }
        if (run().mode === 'probe') await saveLinks([...posts], links, item.post, item.refs);
        else {      // миттєво — на диск; на GitHub запишеться у фоні, поки відкривається наступний допис
          const refs = Object.assign({}, item.refs || {}); if (PAGE_REF) refs[item.post] = PAGE_REF;
          addPending([...posts], links, refs);
        }
        const isNew = links.some(l => !(item.known || []).includes(l));
        const refChanged = !!(PAGE_REF && item.kref && PAGE_REF !== item.kref);
        if (run().mode === 'probe') {
          const t = run().total; setRun(null);
          say((isNew ? `ПОСИЛАННЯ ЗАМІНЕНО: ${links.join(' ')}\nСхоже, пірат перезаливає видалені файли. ` :
               `Посилання те саме, що й раніше (видалене) — перезаливу не видно. `) +
              (isNew ? (refChanged ? 'Ідентифікатор посилання теж змінився — монітор помічатиме такі заміни сам. ' :
                                     'Ідентифікатор посилання НЕ змінився — монітор такі заміни сам не бачить, потрібні пробні відкриття. ')
                     : '') + `\nЗакритих дописів із видаленими посиланнями: ${t}.`);
          btns.innerHTML = '';
          button(`Відкрити всі (${t})`, () => startRun('dead'), isNew);
          button('Ще одна пробна', startProbe, !isNew);
          button('Готово', () => { say('Гаразд.'); panelButtons(); });
          return;
        }
        const x = run(); x.saved++; if (isNew) x.changed = (x.changed || 0) + 1;
        // наступні пункти з тими самими номерами вже не потрібні
        let skip = 1;
        while (x.idx + skip < x.list.length && x.list[x.idx + skip].num != null && nums.has(x.list[x.idx + skip].num)) skip++;
        setRun(x);
        say('Збережено ✓ Відкриваю наступний…');
        setTimeout(() => next(skip), 150);
      } catch (e) {
        done = false;
        say('Не вдалося зберегти: ' + e.message + '\nСпробую ще раз через 5 с.');
        setTimeout(check, 5000);
      }
    };
    const obs = new MutationObserver(check);
    obs.observe(document.body, {childList: true, subtree: true, attributes: true, attributeFilter: ['href', 'data-url', 'src']});
    const timer = setInterval(check, 1000);
    check();
  }

  /* ---------------- окремий допис, відкритий вручну ---------------- */
  const isHiddenPost = () => !!document.querySelector('.tzl-slot, [data-tzl-ref], .tzl-reveal');
  const thisPost = () => { const c = document.querySelector('link[rel=canonical]'); return norm(c ? c.href : location.href.split('?')[0]); };
  function watchSingle() {
    let done = false;
    const check = async () => {
      if (done) return;
      const links = findLinks();
      if (!links.length) return;
      done = true; obs.disconnect(); clearInterval(timer);
      if (!cfg()) { say('Знайдено: ' + links.join(' ') + '\nЩоб зберегти, задайте ключ (кнопка нижче).');
        btns.innerHTML = ''; button('Задати ключ і зберегти', () => { if (ensureCfg()) { done = false; check(); } }, true); return; }
      say('Знайдено: ' + links.join(' ') + '\nЗберігаю…');
      try {
        const posts = new Set([thisPost()]);
        const nums = new Set(links.map(fileNum).filter(n => n != null));
        const q = await getFile('queue.json');   // той самий файл в інших дописах / на інших сайтах
        const refs = {};
        if (q && nums.size) { const Q = JSON.parse(q.text);
          for (const c of [...(Q.cards || []), ...(Q.hidden_posts || [])])
            if (c.num != null && nums.has(c.num) && c.post) { posts.add(c.post); if (c.tref || c.ref) refs[c.post] = c.tref || c.ref; } }
        await saveLinks([...posts], links, thisPost(), refs);
        say(`Збережено ✓ (дописів: ${posts.size}). Можна відкривати наступний.`);
        panelButtons();
      } catch (e) {
        done = false;
        say('Не вдалося зберегти: ' + e.message + '\nСпробую ще раз через 5 с.');
        setTimeout(check, 5000);
      }
    };
    const obs = new MutationObserver(check);
    obs.observe(document.body, {childList: true, subtree: true, attributes: true, attributeFilter: ['href', 'data-url', 'src']});
    const timer = setInterval(check, 1000);
  }

  if (settings().noimg !== false && isHiddenPost()) hideImages();
  ui();
  if (isHiddenPost()) watchUnknown();
  const bi = batchItem();
  setInterval(flushPending, 3000); setTimeout(flushPending, 800);
  if (bi) { watchBatchTab(bi); return; }
  panelButtons();
  // контрольна вкладка: оновлює лічильники і закриває вкладки, які вже зберегли посилання
  setInterval(() => {
    const b = batch(); if (!b) return;
    for (const p of b.opened) {
      const k = norm(p), r = GM_getValue(resKey(p), null);
      if (r && r.ok && handles[k] && !handles[k].closed) try { handles[k].close(); } catch (e) {}
    }
    if (msg.textContent.includes('Усього в списку')) say(msg.textContent.split('\nУсього')[0] + batchLine());
  }, 2000);
  const r = run();
  if (r && onCurrent()) watch();
  else if (r) say(`Збір на паузі: ${r.idx + 1} з ${r.list.length}. Ця сторінка не з черги.`);
  else if (isHiddenPost()) { say('Прихований допис. Натисніть «Show Player and Link» — посилання збережу сам.'); watchSingle(); }
  else say('Відкриває приховані дописи з черги по одному. Вам лишається натискати кнопку перевірки на кожному.');
})();
