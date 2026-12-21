// ==UserScript==
// @name         Bossy: збір прихованих посилань
// @namespace    mwubg-tools
// @version      1.1
// @description  Конвеєр: відкриває приховані дописи з черги по одному; після того як ви самі натиснете «Show Player and Link» і пройдете перевірку, записує посилання в сховище і переходить до наступного.
// @match        https://femdomhd.org/*
// @match        https://femdom.zone/*
// @match        https://bestfemaledomination.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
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
    for (let i = 0; i < 6; i++) {
      const cur = await getFile(path);
      const next = mutate(cur ? cur.text : null);
      const body = {message, content: b64enc(next)};
      if (cur) body.sha = cur.sha;
      const r = await api('PUT', path, body);
      if (r.status === 200 || r.status === 201) return;
      if (r.status !== 409 && r.status !== 422) throw new Error(`запис ${path}: ${r.status}`);
      await new Promise(res => setTimeout(res, 500 + Math.random() * 800));
    }
    throw new Error('не вдалося записати: забагато одночасних змін');
  }
  async function saveLinks(posts, links) {
    await updateFile('revealed.json', t => {
      const d = t ? JSON.parse(t) : {};
      for (const p of posts) { const cur = d[p] || []; for (const l of links) if (!cur.includes(l)) cur.push(l); d[p] = cur; }
      return JSON.stringify(d, null, 1);
    }, 'revealed links (collector)');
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
  async function startRun() {
    if (!ensureCfg()) return;
    say('Завантажую чергу…');
    try {
      const [q, rv] = await Promise.all([getFile('queue.json'), getFile('revealed.json')]);
      if (!q) { say('У сховищі ще немає черги.'); return; }
      const cards = JSON.parse(q.text).cards || [];
      const revealed = rv ? JSON.parse(rv.text) : {};
      const byNum = {}, list = [], seen = new Set();
      for (const c of cards) if (c.hidden && c.num != null) (byNum[c.num] = byNum[c.num] || []).push(c.post);
      const todo = cards.filter(c => c.hidden && !(revealed[c.post] || []).length)
                        .sort((a, b) => (b.num || 0) - (a.num || 0));
      for (const c of todo) {
        const key = c.num != null ? 'n' + c.num : c.post;
        if (seen.has(key)) continue;        // той самий файл на іншому сайті / в іншому дописі — один раз
        seen.add(key);
        list.push({post: c.post, num: c.num, title: c.title, all: c.num != null ? byNum[c.num] : [c.post]});
      }
      if (!list.length) {
        say('У черзі немає прихованих дописів без посилання.' +
            (isHiddenPost() ? ' Цей допис стежу окремо: натисніть «Show Player and Link».' :
             ' Нові дописи потрапляють у чергу після перевірки монітором; поки що відкривайте їх самі — посилання збережеться.'));
        return;
      }
      setRun({list, idx: 0, saved: 0, skipped: 0, started: Date.now()});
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
  function finish() {
    const r = run();
    setRun(null);
    say(`Готово. Збережено: ${r ? r.saved : 0}, пропущено: ${r ? r.skipped : 0}. Оновіть чергу — посилання вже там.`);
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
    const r = run();
    if (!r) {
      button('Почати збір', startRun, true);
      if (cfg()) button('Змінити ключ', () => { GM_deleteValue('gh'); say('Ключ видалено з юзерскрипта.'); panelButtons(); });
      return;
    }
    if (onCurrent()) button('Пропустити', () => { const x = run(); x.skipped++; setRun(x); next(); });
    else button('Продовжити', go, true);
    button('Зупинити', () => { setRun(null); say('Зупинено.'); panelButtons(); });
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
    return [...out];
  }
  function watch() {
    const r = run(), item = r.list[r.idx];
    say(`${r.idx + 1} з ${r.list.length}` + (item.num != null ? ` · файл ${item.num}` : '') +
        ` · збережено ${r.saved}.\nНатисніть «Show Player and Link» (і галочку перевірки, якщо з'явиться).`);
    const btn = document.querySelector('.tzl-reveal, .tzl-slot button');
    if (btn) {
      btn.scrollIntoView({block: 'center'});
      btn.style.outline = '4px solid #ff9800'; btn.style.outlineOffset = '4px';
      btn.style.fontSize = '20px'; btn.style.padding = '14px 22px';
    }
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
        await saveLinks([...posts], links);
        const x = run(); x.saved++;
        // наступні пункти з тими самими номерами вже не потрібні
        let skip = 1;
        while (x.idx + skip < x.list.length && x.list[x.idx + skip].num != null && nums.has(x.list[x.idx + skip].num)) skip++;
        setRun(x);
        say('Збережено ✓ Відкриваю наступний…');
        setTimeout(() => next(skip), 400);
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
        if (q && nums.size) for (const c of (JSON.parse(q.text).cards || []))
          if (c.num != null && nums.has(c.num) && c.post) posts.add(c.post);
        await saveLinks([...posts], links);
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

  ui();
  panelButtons();
  const r = run();
  if (r && onCurrent()) watch();
  else if (r) say(`Збір на паузі: ${r.idx + 1} з ${r.list.length}. Ця сторінка не з черги.`);
  else if (isHiddenPost()) { say('Прихований допис. Натисніть «Show Player and Link» — посилання збережу сам.'); watchSingle(); }
  else say('Відкриває приховані дописи з черги по одному. Вам лишається натискати кнопку перевірки на кожному.');
})();
