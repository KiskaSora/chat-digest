// Chat Digest: одно короткое AI-описание на каждый чат, считается один раз и кэшируется.
(() => {
    const MODULE = 'chat_digest';
    const DEFAULTS = {
        enabled: true,
        auto: true,
        profileId: '',
        samples: 12,        // сколько сообщений брать из чата (2 начало, 2 середина, остальное конец)
        ver: 0,
        charsPerMsg: 350,   // сколько символов от каждого
        maxTokens: 300,     // с запасом на «думающие» модели
        delayMs: 1500,      // пауза между запросами
        itemSel: '.select_chat_block',
        nameSel: '',        // пусто = ищем имя файла по шаблону ...@00h00m00s000ms
        previewSel: '',     // пусто = берём самый длинный текстовый узел
        prompt: 'Ты делаешь краткую аннотацию к чату ролевой игры. Тебе даны выдержки с метками [НАЧАЛО ЧАТА], [СЕРЕДИНА], [КОНЕЦ ЧАТА]. Ответ строго в формате: Начало: <кто кем друг другу был в начале, в чём завязка>. Сейчас: <на каком моменте остановились, что изменилось в отношениях и сюжете, например стали ли парой, поссорились, расстались>. Всего до 40 слов, без вступлений и кавычек, по-русски. Ничего не выдумывай: если из выдержек неясно, пиши осторожно и коротко.',
        digests: {},
    };

    const ctx = () => SillyTavern.getContext();
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const NAME_RE = /^(.*?@\d\dh\d\dm\d\ds(?:\d+ms)?)/;

    function S() {
        const { extensionSettings } = ctx();
        const s = (extensionSettings[MODULE] ??= {});
        for (const k in DEFAULTS) if (!(k in s)) s[k] = structuredClone(DEFAULTS[k]);
        if (s.ver !== 3) { // v3: чинит определение имени файла, чистит кэш
            s.prompt = DEFAULTS.prompt; s.samples = 12; s.charsPerMsg = 350; s.maxTokens = 300;
            s.digests = {}; s.ver = 3; save();
        }
        return s;
    }
    const save = () => ctx().saveSettingsDebounced();

    function curChar() {
        const c = ctx();
        const ch = c.characters?.[c.characterId];
        return ch ? { name: ch.name, avatar: ch.avatar } : null;
    }

    const clean = (t) => String(t || '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .replace(/<datetime>[\s\S]*?<\/datetime>/gi, '')
        .replace(/<horae[\s\S]*?<\/horae\w*>/gi, '')
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<[^>]+>/g, '')
        .replace(/\s+/g, ' ')
        .trim();

    async function fetchChat(char, fileName) {
        const r = await fetch('/api/chats/get', {
            method: 'POST',
            headers: ctx().getRequestHeaders(),
            body: JSON.stringify({ ch_name: char.name, file_name: fileName, avatar_url: char.avatar }),
        });
        if (!r.ok) throw new Error('chat fetch ' + r.status);
        const data = await r.json();
        if (!Array.isArray(data)) throw new Error('bad chat data');
        return data.filter(m => m && m.mes && !m.is_system);
    }

    // 2 из начала, 2 из середины, остальное из последней трети (включая самое последнее)
    function sample(msgs, n) {
        const L = msgs.length;
        const startN = 2, midN = 2;
        const t = Math.floor(L * 2 / 3);
        let idx;
        if (L <= n) {
            idx = msgs.map((_, i) => i);
        } else {
            const set = new Set();
            for (let i = 0; i < startN; i++) set.add(i);
            for (let i = 1; i <= midN; i++) set.add(Math.round(startN + i * (t - startN) / (midN + 1)));
            const endN = Math.max(3, n - startN - midN);
            for (let i = 0; i < endN; i++) set.add(Math.round(t + i * (L - 1 - t) / (endN - 1)));
            idx = [...set].sort((x, y) => x - y);
        }
        const g = { start: [], mid: [], end: [] };
        for (const i of idx) (i < startN ? g.start : i < t ? g.mid : g.end).push(msgs[i]);
        return g;
    }

    async function generate(job) {
        const s = S();
        const key = job.avatar + '|' + job.fileName;
        const msgs = await fetchChat(job, job.fileName);
        if (!msgs.length) { s.digests[key] = '(пустой чат)'; save(); return; }
        const g = sample(msgs, s.samples);
        const fmt = (arr) => arr.map(m => `${m.name}: ${clean(m.mes).slice(0, s.charsPerMsg)}`).join('\n');
        const text = [
            g.start.length ? `[НАЧАЛО ЧАТА]\n${fmt(g.start)}` : '',
            g.mid.length ? `[СЕРЕДИНА]\n${fmt(g.mid)}` : '',
            g.end.length ? `[КОНЕЦ ЧАТА]\n${fmt(g.end)}` : '',
        ].filter(Boolean).join('\n\n');
        const res = await ctx().ConnectionManagerRequestService.sendRequest(
            s.profileId,
            [{ role: 'system', content: s.prompt }, { role: 'user', content: text }],
            s.maxTokens,
        );
        const out = clean(res?.content).slice(0, 400);
        if (!out) throw new Error('empty response');
        s.digests[key] = out;
        save();
        applyAll();
    }

    // ---------- очередь ----------
    const queue = [];
    const failed = new Set();
    const failMsg = new Map();
    let running = false;
    let warned = false;
    const pendingKeys = new Set();
    let done = 0, errs = 0;

    let total = 0;
    let startedAt = 0, endedAt = 0, ticker = null;
    const fmtT = (ms) => { const t = Math.floor(ms / 1000); return t < 60 ? `${t} с` : `${Math.floor(t / 60)} мин ${t % 60} с`; };
    const elapsed = () => startedAt ? fmtT((endedAt || Date.now()) - startedAt) : '';
    function tick() {
        progress();
        status(`Готово: ${done}, ошибок: ${errs}, осталось: ${queue.length} · прошло: ${elapsed()}`);
    }
    function status(txt) { $('#cd_status').text(txt || ''); }
    function progress(final) {
        const fin = done + errs;
        const pct = final ? 100 : (total ? Math.round(fin / total * 100) : 0);
        $('#cd_bar_fill').css('width', pct + '%');
        const tm = startedAt ? ' · ' + elapsed() : '';
        $('#cd_hdr').text(final ? `✓ ${fin}${tm}` : (total ? `${fin}/${total}${tm}` : ''));
    }

    function enqueue(job) {
        const s = S();
        const key = job.avatar + '|' + job.fileName;
        if (s.digests[key] || failed.has(key) || pendingKeys.has(key)) return;
        if (!s.profileId) {
            if (!warned) { warned = true; toastr.warning('Chat Digest: выберите профиль подключения в настройках расширения.'); }
            return;
        }
        queue.push(job);
        pendingKeys.add(key);
        total++;
        progress();
        schedule();
        run();
    }

    async function run() {
        if (running) return;
        running = true;
        startedAt = Date.now(); endedAt = 0;
        ticker = setInterval(tick, 1000);
        while (queue.length) {
            const job = queue.shift();
            try { await generate(job); done++; }
            catch (e) { errs++; console.warn('[Chat Digest]', job.fileName, e); failed.add(job.avatar + '|' + job.fileName); failMsg.set(job.avatar + '|' + job.fileName, String(e?.message || e)); }
            pendingKeys.delete(job.avatar + '|' + job.fileName);
            applyAll();
            renderList();
            tick();
            await sleep(S().delayMs);
        }
        running = false;
        clearInterval(ticker); ticker = null; endedAt = Date.now();
        applyAll();
        if (done || errs) {
            const msg = `Chat Digest: всё готово. Описаний: ${done}` + (errs ? `, ошибок: ${errs} (см. консоль F12)` : '');
            errs ? toastr.warning(msg) : toastr.success(msg);
            status(`Очередь пуста. Готово: ${done}, ошибок: ${errs} · заняло: ${elapsed()}`);
            progress(true);
            toastr.info(`Chat Digest: заняло ${elapsed()}`);
            done = 0; errs = 0; total = 0;
        }
        startedAt = 0; endedAt = 0;
    }

    async function generateAll(ch = curChar()) {
        if (!ch) return toastr.info('Откройте персонажа или окно «Сохранения» на книжной полке.');
        const r = await fetch('/api/characters/chats', {
            method: 'POST',
            headers: ctx().getRequestHeaders(),
            body: JSON.stringify({ avatar_url: ch.avatar }),
        });
        const j = await r.json();
        const list = Array.isArray(j) ? j : Object.values(j || {});
        let n = 0;
        for (const c of list) {
            const fileName = String(c.file_name || '').replace(/\.jsonl$/, '');
            if (!fileName) continue;
            const before = queue.length;
            enqueue({ ...ch, fileName });
            if (queue.length > before || running) n++;
        }
        toastr.info(`Chat Digest: в очереди ${queue.length}`);
    }

    // ---------- DOM ----------
    const CSS = `
.cd-on{white-space:normal!important;overflow:visible!important;text-overflow:clip!important;-webkit-line-clamp:unset!important;display:grid!important;grid-template-columns:auto 1fr;gap:6px 10px;line-height:1.45;margin-top:8px;max-height:none!important}
.cd-l{font-size:.72em;letter-spacing:.06em;text-transform:uppercase;padding:2px 8px;border-radius:10px;height:max-content;margin-top:2px;white-space:nowrap}
.cd-l1{background:rgba(160,120,220,.22);color:#d7c4f0}
.cd-l2{background:rgba(224,116,157,.24);color:#ffc2d8}
.cd-plain{grid-column:1/-1}
.cd-pend{opacity:.6;font-style:italic}
.cd-ov{position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;padding:16px}
.cd-pn{width:min(720px,100%);max-height:85vh;overflow:auto;box-sizing:border-box;padding:20px;border-radius:18px;background:var(--SmartThemeBlurTintColor,#1b1218);color:var(--SmartThemeBodyColor,#f3e8ef);border:1px solid var(--SmartThemeBorderColor,#4a3340);display:flex;flex-direction:column;gap:12px}
.cd-hd{display:flex;align-items:center;justify-content:space-between;font-size:1.15em}
.cd-x{width:40px;height:40px;border-radius:50%;border:1px solid var(--SmartThemeBorderColor,#4a3340);background:transparent;color:inherit;cursor:pointer}
.cd-bar2{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.cd-row{display:flex;gap:12px;align-items:flex-start;padding:12px;border-radius:14px;border:1px solid var(--SmartThemeBorderColor,#3a2733)}
.cd-ic{width:26px;height:26px;border-radius:50%;display:grid;place-items:center;flex:0 0 auto;font-weight:700}
.cd-done{background:rgba(110,200,140,.25);color:#9fe3b5}
.cd-queue{background:rgba(255,255,255,.12)}
.cd-err{background:rgba(240,90,90,.25);color:#ffb0b0}
.cd-mid{flex:1;min-width:0;display:flex;flex-direction:column;gap:6px}
.cd-rt{font-weight:600}
.cd-m{opacity:.7;font-size:.9em}
.cd-rg{display:grid;grid-template-columns:auto 1fr;gap:6px 10px;line-height:1.4}
.cd-btn{margin-top:8px;height:32px;padding:0 14px;border-radius:16px;border:1px solid var(--SmartThemeQuoteColor,#e0749d);background:transparent;color:inherit;cursor:pointer}`;

    function mk(tag, cls, txt) {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (txt != null) e.textContent = txt;
        return e;
    }

    function itemInfo(item) {
        const s = S();
        let fileName = item.getAttribute('file_name');
        if (!fileName) {
            const nameEl = s.nameSel ? item.querySelector(s.nameSel) : null;
            const m = (nameEl ? nameEl.textContent : item.textContent).trim().match(NAME_RE);
            fileName = m ? m[1] : '';
        }
        fileName = String(fileName).replace(/\.jsonl$/, '').trim();
        const prev = (s.previewSel ? item.querySelector(s.previewSel) : null) || item.querySelector('.select_chat_block_mes');
        return fileName && prev ? { fileName, prev } : null;
    }

    function keepOrig(prev) { if (prev.dataset.orig === undefined) prev.dataset.orig = prev.textContent; }

    function fill(el, d) {
        const m = d.match(/^\s*Начало:\s*([\s\S]*?)\s*Сейчас:\s*([\s\S]*)$/i);
        if (m) el.append(mk('span', 'cd-l cd-l1', 'Начало'), mk('span', '', m[1]), mk('span', 'cd-l cd-l2', 'Сейчас'), mk('span', '', m[2]));
        else el.append(mk('span', 'cd-plain', '✦ ' + d));
    }

    function render(prev, d, pending) {
        keepOrig(prev);
        const sig = pending ? '…' : d;
        if (prev.dataset.digest === sig) return;
        prev.dataset.digest = sig;
        prev.classList.add('cd-on');
        prev.replaceChildren();
        if (pending) { prev.append(mk('span', 'cd-plain cd-pend', '✦ описание создаётся…')); return; }
        fill(prev, d);
    }

    function restore(prev) {
        if (prev.dataset.digest === undefined) return;
        prev.classList.remove('cd-on');
        prev.textContent = prev.dataset.orig ?? '';
        delete prev.dataset.digest;
    }

    // Где показывать описания: родной список Таверны и окно «Сохранения» книжной полки
    function targets() {
        const s = S();
        const out = [];
        const cur = curChar();
        if (cur) {
            document.querySelectorAll(s.itemSel).forEach(item => {
                const info = itemInfo(item);
                if (info) out.push({ ...info, ch: cur, native: true });
            });
        }
        document.querySelectorAll('.jd-archives-dialog[open] .jd-save-row').forEach(row => {
            const ent = row.closest('.jd-archives-dialog')?.dataset.entity || '';
            if (!ent.startsWith('char:')) return; // групповые чаты пока не поддерживаются
            const avatar = ent.slice(5);
            const c = charByAvatar(avatar);
            const prev = row.querySelector('.jd-save-preview');
            const fileName = row.dataset.filename;
            if (c && prev && fileName) out.push({ fileName, prev, ch: { name: c.name, avatar }, native: false });
        });
        return out;
    }

    function addDialogButtons() {
        document.querySelectorAll('.jd-archives-dialog[open]').forEach(dlg => {
            const ent = dlg.dataset.entity || '';
            if (!ent.startsWith('char:')) return;
            const foot = dlg.querySelector('.jd-dialog-footer');
            if (!foot || foot.querySelector('.cd-gen')) return;
            const avatar = ent.slice(5);
            const c = charByAvatar(avatar);
            if (!c) return;
            const b = mk('button', 'jd-text-button cd-gen', '✦ Описания для всех сохранений');
            b.type = 'button';
            b.addEventListener('click', () => { warned = false; failed.clear(); failMsg.clear(); generateAll({ name: c.name, avatar }); });
            foot.append(b);
        });
    }

    function applyAll() {
        const s = S();
        if (!s.enabled) return;
        addDialogButtons();
        for (const t of targets()) {
            const key = t.ch.avatar + '|' + t.fileName;
            const d = s.digests[key];
            if (d) { render(t.prev, d, false); continue; }
            if (pendingKeys.has(key)) { render(t.prev, '', true); continue; }
            restore(t.prev);
            const job = { ...t.ch, fileName: t.fileName };
            if (s.auto) enqueue(job);
            else if (t.native && !t.prev.querySelector('.cd-btn')) {
                keepOrig(t.prev);
                const b = mk('button', 'cd-btn', '✦ Создать описание');
                b.type = 'button';
                b.addEventListener('click', (e) => { e.stopPropagation(); b.remove(); warned = false; failed.delete(key); enqueue(job); });
                t.prev.append(b);
            }
        }
    }

    // ---------- список сделанного ----------
    let listBox = null;
    const parseKey = (key) => { const i = key.indexOf('|'); return { avatar: key.slice(0, i), fileName: key.slice(i + 1) }; };
    const niceDate = (fn) => {
        const m = fn.match(/(\d{4})-(\d\d)-(\d\d)@(\d\d)h(\d\d)m(\d\d)/);
        return m ? `${m[3]}.${m[2]}.${m[1]} ${m[4]}:${m[5]}` : '';
    };
    const charByAvatar = (av) => ctx().characters?.find(c => c.avatar === av);

    function listRows() {
        const s = S();
        const keys = new Set([...Object.keys(s.digests), ...failed, ...pendingKeys]);
        return [...keys].map(key => ({
            key, ...parseKey(key),
            st: s.digests[key] ? 'done' : pendingKeys.has(key) ? 'queue' : 'err',
        })).sort((a, b) => a.avatar.localeCompare(b.avatar) || b.fileName.localeCompare(a.fileName));
    }

    function renderList() {
        if (!listBox) return;
        const s = S();
        const filter = listBox.querySelector('.cd-f').value;
        const rows = listRows();
        const cnt = { done: 0, queue: 0, err: 0 };
        rows.forEach(r => cnt[r.st]++);
        listBox.querySelector('.cd-cnt').textContent = `Готово: ${cnt.done} · в очереди: ${cnt.queue} · ошибок: ${cnt.err}`;
        const body = listBox.querySelector('.cd-body');
        body.replaceChildren();
        for (const r of rows.filter(r => filter === 'all' || r.st === filter)) {
            const row = mk('div', 'cd-row');
            const mid = mk('div', 'cd-mid');
            const ch = charByAvatar(r.avatar);
            mid.append(mk('div', 'cd-rt', `${ch ? ch.name : r.avatar} · ${niceDate(r.fileName) || r.fileName}`));
            if (r.st === 'done') { const g = mk('div', 'cd-rg'); fill(g, s.digests[r.key]); mid.append(g); }
            else if (r.st === 'queue') mid.append(mk('div', 'cd-m', 'В очереди…'));
            else mid.append(mk('div', 'cd-m', 'Ошибка: ' + (failMsg.get(r.key) || 'см. консоль (F12)')));
            row.append(mk('span', 'cd-ic cd-' + r.st, r.st === 'done' ? '✓' : r.st === 'queue' ? '…' : '✕'), mid);
            if (r.st !== 'queue' && ch) {
                const b = mk('button', 'cd-btn', r.st === 'done' ? 'Пересоздать' : 'Повторить');
                b.type = 'button';
                b.style.marginTop = '0';
                b.addEventListener('click', () => {
                    if (!s.profileId) return toastr.warning('Выберите профиль подключения.');
                    delete s.digests[r.key]; failed.delete(r.key); failMsg.delete(r.key); save();
                    enqueue({ name: ch.name, avatar: r.avatar, fileName: r.fileName });
                    renderList(); applyAll();
                });
                row.append(b);
            }
            body.append(row);
        }
        if (!body.children.length) body.append(mk('p', 'cd-m', 'Пока пусто.'));
    }

    function closeList() { listBox?.remove(); listBox = null; }

    function openList() {
        closeList();
        listBox = mk('div', 'cd-ov');
        listBox.innerHTML = `<div class="cd-pn" role="dialog" aria-label="Описания чатов">
<div class="cd-hd"><b>Описания чатов</b><button class="cd-x" type="button" aria-label="Закрыть">✕</button></div>
<div class="cd-cnt cd-m"></div>
<div class="cd-bar2"><select class="cd-f text_pole" aria-label="Фильтр"><option value="all">Все</option><option value="done">Готово</option><option value="queue">В очереди</option><option value="err">Ошибки</option></select><button class="cd-btn cd-copy" type="button" style="margin-top:0">Копировать список</button></div>
<div class="cd-body"></div></div>`;
        listBox.addEventListener('click', (e) => { if (e.target === listBox) closeList(); });
        listBox.querySelector('.cd-x').addEventListener('click', closeList);
        listBox.querySelector('.cd-f').addEventListener('change', renderList);
        listBox.querySelector('.cd-copy').addEventListener('click', async () => {
            const s = S();
            const text = listRows().filter(r => r.st === 'done').map(r => {
                const ch = charByAvatar(r.avatar);
                return `${ch ? ch.name : r.avatar} | ${niceDate(r.fileName) || r.fileName} | ${s.digests[r.key]}`;
            }).join('\n');
            try { await navigator.clipboard.writeText(text); toastr.success('Список скопирован'); }
            catch { toastr.error('Не удалось скопировать'); }
        });
        document.body.append(listBox);
        renderList();
    }

    let t = null;
    const schedule = () => { clearTimeout(t); t = setTimeout(applyAll, 300); };

    // ---------- настройки ----------
    function renderSettings() {
        const s = S();
        const profiles = ctx().extensionSettings?.connectionManager?.profiles || [];
        const opts = ['<option value="">— не выбран —</option>']
            .concat(profiles.map(p => `<option value="${p.id}" ${p.id === s.profileId ? 'selected' : ''}>${p.name}</option>`)).join('');
        const html = `
<div class="inline-drawer" id="chat_digest_settings">
  <div class="inline-drawer-toggle inline-drawer-header"><b>Chat Digest</b><span id="cd_hdr" style="margin-left:auto;margin-right:8px;opacity:.85"></span><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
  <div id="cd_bar" style="height:6px;margin:4px 0;border-radius:3px;background:rgba(255,255,255,.12);overflow:hidden"><div id="cd_bar_fill" style="height:100%;width:0;background:var(--SmartThemeQuoteColor,#e0749d);transition:width .3s"></div></div>
  <div class="inline-drawer-content">
    <label class="checkbox_label"><input type="checkbox" id="cd_enabled" ${s.enabled ? 'checked' : ''}> Включено</label>
    <label class="checkbox_label"><input type="checkbox" id="cd_auto" ${s.auto ? 'checked' : ''}> Авто-генерация при открытии списка чатов</label>
    <label>Профиль подключения</label>
    <select id="cd_profile" class="text_pole">${opts}</select>
    <label>Сообщений из чата (выборка)</label><input id="cd_samples" class="text_pole" type="number" min="2" max="40" value="${s.samples}">
    <label>Символов на сообщение</label><input id="cd_chars" class="text_pole" type="number" min="50" max="2000" value="${s.charsPerMsg}">
    <label>Макс. токенов ответа</label><input id="cd_tokens" class="text_pole" type="number" min="30" max="2000" value="${s.maxTokens}">
    <label>Пауза между запросами, мс</label><input id="cd_delay" class="text_pole" type="number" min="0" value="${s.delayMs}">
    <label>Селектор элемента чата</label><input id="cd_item" class="text_pole" value="${s.itemSel}">
    <label>Селектор имени файла (необязательно)</label><input id="cd_name" class="text_pole" value="${s.nameSel}">
    <label>Селектор превью (необязательно)</label><input id="cd_prev" class="text_pole" value="${s.previewSel}">
    <label>Промпт</label><textarea id="cd_prompt" class="text_pole" rows="4">${s.prompt}</textarea>
    <div id="cd_status" style="margin-top:8px;opacity:.8"></div>
    <div class="flex-container" style="margin-top:8px">
      <div id="cd_list" class="menu_button">Список описаний</div>
      <div id="cd_all" class="menu_button">Сгенерировать для всех чатов персонажа</div>
      <div id="cd_reset" class="menu_button">Сбросить кэш</div>
    </div>
  </div>
</div>`;
        $('#extensions_settings2').append(html);
        const bind = (id, key, num) => $(id).on('input change', function () {
            const v = this.type === 'checkbox' ? this.checked : (num ? Number(this.value) : this.value);
            s[key] = v; save(); if (key === 'enabled' || key === 'itemSel') schedule();
        });
        bind('#cd_enabled', 'enabled'); bind('#cd_auto', 'auto'); bind('#cd_profile', 'profileId');
        bind('#cd_samples', 'samples', 1); bind('#cd_chars', 'charsPerMsg', 1); bind('#cd_tokens', 'maxTokens', 1);
        bind('#cd_delay', 'delayMs', 1); bind('#cd_item', 'itemSel'); bind('#cd_name', 'nameSel');
        bind('#cd_prev', 'previewSel'); bind('#cd_prompt', 'prompt');
        $('#cd_list').on('click', openList);
        $('#cd_all').on('click', () => { warned = false; failed.clear(); failMsg.clear(); generateAll(); });
        $('#cd_reset').on('click', () => {
            if (!confirm('Удалить все сохранённые описания?')) return;
            s.digests = {}; save(); failed.clear(); failMsg.clear(); renderList(); applyAll(); toastr.info('Кэш очищен');
        });
    }

    jQuery(() => {
        S();
        $('head').append(`<style id="cd_css">${CSS}</style>`);
        renderSettings();
        new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
        schedule();
    });
})();
