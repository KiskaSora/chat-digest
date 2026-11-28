// Chat Digest v1.2: AI-описания чатов (Начало / Сейчас), кэш, устаревание, правка, поиск, экспорт/импорт.
(() => {
    const MODULE = 'chat_digest';
    const DEFAULTS = {
        enabled: true,
        auto: true,
        autoStale: false,   // авто-обновлять устаревшие описания
        staleMin: 20,       // на сколько сообщений должен вырасти чат, чтобы описание считалось устаревшим
        profileId: '',
        ver: 0,
        samples: 12,        // 2 из начала, 2 из середины, остальное из последней трети
        charsPerMsg: 350,
        maxTokens: 300,
        delayMs: 1500,
        itemSel: '.select_chat_block',
        nameSel: '',
        previewSel: '',
        prompt: 'Ты делаешь краткую аннотацию к чату ролевой игры. Тебе даны выдержки с метками [НАЧАЛО ЧАТА], [СЕРЕДИНА], [КОНЕЦ ЧАТА]. Ответ строго в формате: Начало: <кто кем друг другу был в начале, в чём завязка>. Сейчас: <на каком моменте остановились, что изменилось в отношениях и сюжете, например стали ли парой, поссорились, расстались>. Всего до 40 слов, без вступлений и кавычек, по-русски. Ничего не выдумывай: если из выдержек неясно, пиши осторожно и коротко.',
        digests: {},        // "avatar|файл" -> текст
        meta: {},           // "avatar|файл" -> { n: сообщений при создании, at: время, manual: правили вручную }
    };

    const ctx = () => SillyTavern.getContext();
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const NAME_RE = /^(.*?@\d\dh\d\dm\d\ds(?:\d+ms)?)/;
    const save = () => ctx().saveSettingsDebounced();
    const keyOf = (avatar, fileName) => avatar + '|' + fileName;
    const parseKey = (key) => { const i = key.indexOf('|'); return { avatar: key.slice(0, i), fileName: key.slice(i + 1) }; };
    const charByAvatar = (av) => ctx().characters?.find(c => c.avatar === av);
    const niceDate = (fn) => {
        const m = fn.match(/(\d{4})-(\d\d)-(\d\d)@(\d\d)h(\d\d)m(\d\d)/);
        return m ? `${m[3]}.${m[2]}.${m[1]} ${m[4]}:${m[5]}` : '';
    };
    const live = new Map(); // key -> актуальное число сообщений в чате (из списка Таверны)

    function S() {
        const { extensionSettings } = ctx();
        const s = (extensionSettings[MODULE] ??= {});
        for (const k in DEFAULTS) if (!(k in s)) s[k] = structuredClone(DEFAULTS[k]);
        if (s.ver !== 3) {
            s.prompt = DEFAULTS.prompt; s.samples = 12; s.charsPerMsg = 350; s.maxTokens = 300;
            s.digests = {}; s.meta = {}; s.ver = 3; save();
        }
        return s;
    }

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

    // ---------- чтение чата и генерация ----------
    async function fetchChat(char, fileName) {
        const r = await fetch('/api/chats/get', {
            method: 'POST',
            headers: ctx().getRequestHeaders(),
            body: JSON.stringify({ ch_name: char.name, file_name: fileName, avatar_url: char.avatar }),
        });
        if (!r.ok) throw new Error('chat fetch ' + r.status);
        const data = await r.json();
        if (!Array.isArray(data)) throw new Error('bad chat data');
        const msgs = data.filter(m => m && m.mes && !m.is_system);
        msgs.total = Math.max(0, data.length - 1); // первая строка файла служебная
        return msgs;
    }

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
        const key = keyOf(job.avatar, job.fileName);
        const msgs = await fetchChat(job, job.fileName);
        if (!msgs.length) { s.digests[key] = '(пустой чат)'; s.meta[key] = { n: msgs.total, at: Date.now() }; save(); return; }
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
        s.meta[key] = { n: msgs.total, at: Date.now() };
        save();
    }

    // ---------- очередь, прогресс, таймер ----------
    const queue = [];
    const failed = new Set();
    const failMsg = new Map();
    const pendingKeys = new Set();
    let running = false, warned = false, done = 0, errs = 0, total = 0;
    let startedAt = 0, endedAt = 0, ticker = null;
    const fmtT = (ms) => { const t = Math.floor(ms / 1000); return t < 60 ? `${t} с` : `${Math.floor(t / 60)} мин ${t % 60} с`; };
    const elapsed = () => startedAt ? fmtT((endedAt || Date.now()) - startedAt) : '';
    function status(txt) { $('#cd_status').text(txt || ''); }
    function progress(final) {
        const fin = done + errs;
        const pct = final ? 100 : (total ? Math.round(fin / total * 100) : 0);
        $('#cd_bar_fill').css('width', pct + '%');
        const tm = startedAt ? ' · ' + elapsed() : '';
        $('#cd_hdr').text(final ? `✓ ${fin}${tm}` : (total ? `${fin}/${total}${tm}` : ''));
    }
    function tick() {
        progress();
        status(`Готово: ${done}, ошибок: ${errs}, осталось: ${queue.length} · прошло: ${elapsed()}`);
    }

    function enqueue(job) {
        const s = S();
        const key = keyOf(job.avatar, job.fileName);
        if ((s.digests[key] && !job.force) || failed.has(key) || pendingKeys.has(key)) return;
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
            const key = keyOf(job.avatar, job.fileName);
            try { await generate(job); done++; }
            catch (e) { errs++; console.warn('[Chat Digest]', job.fileName, e); failed.add(key); failMsg.set(key, String(e?.message || e)); }
            pendingKeys.delete(key);
            applyAll();
            renderList();
            tick();
            await sleep(S().delayMs);
        }
        running = false;
        clearInterval(ticker); ticker = null; endedAt = Date.now();
        applyAll();
        if (done || errs) {
            const msg = `Chat Digest: всё готово. Описаний: ${done}` + (errs ? `, ошибок: ${errs} (см. консоль F12)` : '') + `, заняло ${elapsed()}`;
            errs ? toastr.warning(msg) : toastr.success(msg);
            status(`Очередь пуста. Готово: ${done}, ошибок: ${errs} · заняло: ${elapsed()}`);
            progress(true);
            done = 0; errs = 0; total = 0;
        }
        startedAt = 0; endedAt = 0;
    }

    async function listChats(avatar) {
        const r = await fetch('/api/characters/chats', {
            method: 'POST',
            headers: ctx().getRequestHeaders(),
            body: JSON.stringify({ avatar_url: avatar }),
        });
        const j = await r.json();
        const list = Array.isArray(j) ? j : Object.values(j || {});
        return list.map(c => ({
            fileName: String(c.file_name || '').replace(/\.jsonl$/, ''),
            count: Number(c.chat_items ?? c.message_count),
        })).filter(c => c.fileName);
    }

    async function generateAll(ch = curChar()) {
        if (!ch) return toastr.info('Откройте персонажа или окно «Сохранения» на книжной полке.');
        const list = await listChats(ch.avatar);
        for (const c of list) enqueue({ ...ch, fileName: c.fileName });
        toastr.info(`Chat Digest: в очереди ${queue.length}`);
    }

    function regen(avatar, fileName, ask = true) {
        const s = S();
        const key = keyOf(avatar, fileName);
        const ch = charByAvatar(avatar);
        if (!ch) return toastr.error('Персонаж не найден.');
        if (!s.profileId) return toastr.warning('Выберите профиль подключения.');
        if (ask && s.meta[key]?.manual && !confirm('Это описание правили вручную. Перезаписать?')) return;
        failed.delete(key); failMsg.delete(key);
        enqueue({ name: ch.name, avatar, fileName, force: true });
        renderList(); applyAll();
    }

    // ---------- устаревание ----------
    function staleBy(key) {
        const s = S(), m = s.meta[key], cur = live.get(key);
        if (!m || m.manual || !Number.isFinite(m.n) || !Number.isFinite(cur)) return 0;
        const d = cur - m.n;
        return d >= s.staleMin ? d : 0;
    }

    async function checkStale() {
        const s = S();
        const avatars = [...new Set(Object.keys(s.digests).map(k => parseKey(k).avatar))];
        for (const av of avatars) {
            try { for (const c of await listChats(av)) if (Number.isFinite(c.count)) live.set(keyOf(av, c.fileName), c.count); }
            catch (e) { console.warn('[Chat Digest] check', av, e); }
        }
    }

    // ---------- вёрстка ----------
    const CSS = `
.cd-on{white-space:normal!important;overflow:visible!important;text-overflow:clip!important;-webkit-line-clamp:unset!important;display:grid!important;grid-template-columns:auto 1fr;gap:6px 10px;line-height:1.45;margin-top:8px;max-height:none!important}
.cd-l{font-size:.72em;letter-spacing:.06em;text-transform:uppercase;padding:2px 8px;border-radius:10px;height:max-content;margin-top:2px;white-space:nowrap}
.cd-l1{background:rgba(160,120,220,.22);color:#d7c4f0}
.cd-l2{background:rgba(224,116,157,.24);color:#ffc2d8}
.cd-plain{grid-column:1/-1}
.cd-pend{opacity:.6;font-style:italic}
.cd-stale{opacity:.85;font-size:.9em;color:#ffd9a8}
.cd-hide{display:none!important}
.cd-search{display:block;width:100%;box-sizing:border-box;margin:0 0 8px;position:sticky;top:0;z-index:2}
.cd-edit-btn{cursor:pointer}
.jd-save-row.cd-has .jd-open-chat>strong,.jd-save-row.cd-has .jd-open-chat>small{padding-right:122px!important}
.cd-ov{position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;padding:16px}
.cd-ov2{z-index:100000}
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
.cd-acts{display:flex;flex-direction:column;gap:6px}
.cd-rt{font-weight:600}
.cd-m{opacity:.7;font-size:.9em}
.cd-rg{display:grid;grid-template-columns:auto 1fr;gap:6px 10px;line-height:1.4}
.cd-ta{width:100%;box-sizing:border-box;min-height:120px}
.cd-btn{margin-top:8px;height:32px;padding:0 14px;border-radius:16px;border:1px solid var(--SmartThemeQuoteColor,#e0749d);background:transparent;color:inherit;cursor:pointer}`;

    function mk(tag, cls, txt) {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (txt != null) e.textContent = txt;
        return e;
    }
    const noMargin = (b) => { b.style.marginTop = '0'; return b; };
    const overlayHost = () => [...document.querySelectorAll('dialog[open]')].pop() || document.body; // поверх окон-диалогов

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

    function render(prev, d, pending, stale = 0) {
        keepOrig(prev);
        const sig = pending ? '…' : d + '#' + stale;
        if (prev.dataset.digest === sig) return;
        prev.dataset.digest = sig;
        prev.classList.add('cd-on');
        prev.replaceChildren();
        if (pending) { prev.append(mk('span', 'cd-plain cd-pend', '✦ описание создаётся…')); return; }
        fill(prev, d);
        if (stale) prev.append(mk('span', 'cd-plain cd-stale', `⟳ в чате уже +${stale} сообщ., описание могло устареть`));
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
                if (!info) return;
                const host = item.parentElement;
                const n = parseInt(item.querySelector('.chat_messages_num')?.textContent, 10);
                out.push({ ...info, row: item, ch: cur, native: true, count: n, host,
                    before: [...host.children].find(c => c.matches?.(s.itemSel)) || host.firstElementChild });
            });
        }
        document.querySelectorAll('.jd-archives-dialog[open] .jd-save-row').forEach(row => {
            const ent = row.closest('.jd-archives-dialog')?.dataset.entity || '';
            if (!ent.startsWith('char:')) return; // групповые чаты пока не поддерживаются
            const avatar = ent.slice(5);
            const c = charByAvatar(avatar);
            const prev = row.querySelector('.jd-save-preview');
            const fileName = row.dataset.filename;
            if (!c || !prev || !fileName) return;
            const list = row.closest('.jd-save-list');
            const m = row.querySelector('.jd-open-chat small')?.textContent.match(/(\d+)\s+сообщен/);
            out.push({ fileName, prev, row, ch: { name: c.name, avatar }, native: false, count: m ? Number(m[1]) : NaN,
                host: list?.parentElement || null, before: list });
        });
        return out;
    }

    function ensureEditBtn(t) {
        const open = (e) => { e.preventDefault(); e.stopPropagation(); openEditor(t.ch.avatar, t.fileName); };
        if (t.native) {
            const box = t.row.querySelector('.select_chat_actions');
            if (!box || box.querySelector('.cd-edit-btn')) return;
            const b = mk('div', 'cd-edit-btn opacity50p hoverglow fa-solid fa-wand-magic-sparkles interactable');
            b.title = 'Править описание'; b.tabIndex = 0; b.setAttribute('role', 'button');
            b.addEventListener('click', open);
            b.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') open(e); });
            box.prepend(b);
        } else {
            const tools = t.row.querySelector('.jd-save-tools');
            if (!tools || tools.querySelector('.cd-edit-btn')) return;
            const b = mk('button', 'jd-icon-button cd-edit-btn', '✦');
            b.type = 'button'; b.title = 'Править описание'; b.setAttribute('aria-label', 'Править описание');
            b.addEventListener('click', open);
            t.row.classList.add('cd-has');
            tools.prepend(b);
        }
    }

    // ---------- поиск по описаниям ----------
    function ensureSearch(host, before) {
        if (host.querySelector(':scope > .cd-search')) return;
        const inp = mk('input', 'cd-search text_pole');
        inp.type = 'search'; inp.placeholder = 'Поиск по описаниям…'; inp.setAttribute('aria-label', 'Поиск по описаниям');
        inp.addEventListener('input', () => applySearch(host));
        inp.addEventListener('click', (e) => e.stopPropagation());
        host.insertBefore(inp, before && before.parentElement === host ? before : host.firstElementChild);
    }

    function applySearch(host) {
        const inp = host.querySelector(':scope > .cd-search');
        const words = (inp?.value || '').toLowerCase().split(/\s+/).filter(Boolean);
        host.querySelectorAll('[data-cd-row]').forEach(row => {
            const orig = row.querySelector('[data-orig]')?.dataset.orig || '';
            const hay = (row.textContent + ' ' + orig).toLowerCase();
            row.classList.toggle('cd-hide', !words.every(w => hay.includes(w)));
        });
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
        const hosts = new Map();
        for (const t of targets()) {
            const key = keyOf(t.ch.avatar, t.fileName);
            if (Number.isFinite(t.count)) live.set(key, t.count);
            t.row.dataset.cdRow = '1';
            ensureEditBtn(t);
            if (t.host) hosts.set(t.host, t.before);
            const d = s.digests[key];
            if (d) {
                const stale = staleBy(key);
                render(t.prev, d, false, stale);
                if (stale && s.autoStale) enqueue({ ...t.ch, fileName: t.fileName, force: true });
                continue;
            }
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
        hosts.forEach((before, host) => { ensureSearch(host, before); applySearch(host); });
    }

    // ---------- правка описания ----------
    function openEditor(avatar, fileName) {
        const s = S();
        const key = keyOf(avatar, fileName);
        const ch = charByAvatar(avatar);
        const ov = mk('div', 'cd-ov cd-ov2');
        ov.innerHTML = `<div class="cd-pn" role="dialog" aria-label="Правка описания">
<div class="cd-hd"><b>Правка описания</b><button class="cd-x" type="button" aria-label="Закрыть">✕</button></div>
<div class="cd-m cd-ttl"></div>
<textarea class="text_pole cd-ta" maxlength="600" aria-label="Текст описания"></textarea>
<div class="cd-m">Формат: «Начало: … Сейчас: …». Правленое описание не перезаписывается автоматически и не помечается устаревшим.</div>
<div class="cd-bar2"><button class="cd-btn cd-save" type="button" style="margin-top:0">Сохранить</button><button class="cd-btn cd-regen" type="button" style="margin-top:0">Пересоздать моделью</button><button class="cd-btn cd-cancel" type="button" style="margin-top:0">Отмена</button></div></div>`;
        ov.querySelector('.cd-ttl').textContent = `${ch ? ch.name : avatar} · ${niceDate(fileName) || fileName}`;
        const ta = ov.querySelector('.cd-ta');
        ta.value = s.digests[key] || 'Начало: \nСейчас: ';
        const close = () => ov.remove();
        ov.addEventListener('click', (e) => { if (e.target === ov) close(); });
        ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
        ov.querySelector('.cd-x').addEventListener('click', close);
        ov.querySelector('.cd-cancel').addEventListener('click', close);
        ov.querySelector('.cd-save').addEventListener('click', () => {
            const v = ta.value.replace(/\s+/g, ' ').trim().slice(0, 600);
            if (!v || /^Начало:\s*Сейчас:\s*$/i.test(v)) return toastr.warning('Описание пустое.');
            s.digests[key] = v;
            s.meta[key] = { ...(s.meta[key] || {}), manual: true, at: Date.now() };
            failed.delete(key); failMsg.delete(key); save(); close(); applyAll(); renderList();
        });
        ov.querySelector('.cd-regen').addEventListener('click', () => {
            if (s.meta[key]) delete s.meta[key].manual;
            close(); regen(avatar, fileName, false);
        });
        overlayHost().append(ov);
        ta.focus();
    }

    // ---------- список сделанного ----------
    let listBox = null;

    function listRows() {
        const s = S();
        const keys = new Set([...Object.keys(s.digests), ...failed, ...pendingKeys]);
        return [...keys].map(key => ({
            key, ...parseKey(key),
            st: s.digests[key] ? 'done' : pendingKeys.has(key) ? 'queue' : 'err',
            stale: staleBy(key),
            manual: !!s.meta[key]?.manual,
        })).sort((a, b) => a.avatar.localeCompare(b.avatar) || b.fileName.localeCompare(a.fileName));
    }

    function renderList() {
        if (!listBox) return;
        const s = S();
        const filter = listBox.querySelector('.cd-f').value;
        const words = listBox.querySelector('.cd-lq').value.toLowerCase().split(/\s+/).filter(Boolean);
        const rows = listRows();
        const cnt = { done: 0, queue: 0, err: 0, stale: 0, manual: 0 };
        rows.forEach(r => { cnt[r.st]++; if (r.stale) cnt.stale++; if (r.manual) cnt.manual++; });
        listBox.querySelector('.cd-cnt').textContent = `Готово: ${cnt.done} · в очереди: ${cnt.queue} · ошибок: ${cnt.err} · устарело: ${cnt.stale} · правленых: ${cnt.manual}`;
        const body = listBox.querySelector('.cd-body');
        body.replaceChildren();
        const keep = rows.filter(r => {
            if (filter === 'stale' ? !r.stale : filter === 'manual' ? !r.manual : (filter !== 'all' && r.st !== filter)) return false;
            if (!words.length) return true;
            const ch = charByAvatar(r.avatar);
            const hay = `${ch ? ch.name : r.avatar} ${niceDate(r.fileName)} ${r.fileName} ${s.digests[r.key] || ''}`.toLowerCase();
            return words.every(w => hay.includes(w));
        });
        for (const r of keep) {
            const row = mk('div', 'cd-row');
            const mid = mk('div', 'cd-mid');
            const ch = charByAvatar(r.avatar);
            mid.append(mk('div', 'cd-rt', `${ch ? ch.name : r.avatar} · ${niceDate(r.fileName) || r.fileName}`));
            if (r.st === 'done') { const g = mk('div', 'cd-rg'); fill(g, s.digests[r.key]); mid.append(g); }
            else if (r.st === 'queue') mid.append(mk('div', 'cd-m', 'В очереди…'));
            else mid.append(mk('div', 'cd-m', 'Ошибка: ' + (failMsg.get(r.key) || 'см. консоль (F12)')));
            if (r.stale) mid.append(mk('div', 'cd-stale', `⟳ устарело: в чате +${r.stale} сообщ.`));
            if (r.manual) mid.append(mk('div', 'cd-m', '✎ правлено вручную'));
            row.append(mk('span', 'cd-ic cd-' + r.st, r.st === 'done' ? '✓' : r.st === 'queue' ? '…' : '✕'), mid);
            if (r.st !== 'queue' && ch) {
                const acts = mk('div', 'cd-acts');
                const edit = noMargin(mk('button', 'cd-btn', 'Править')); edit.type = 'button';
                edit.addEventListener('click', () => openEditor(r.avatar, r.fileName));
                const re = noMargin(mk('button', 'cd-btn', r.st === 'done' ? 'Пересоздать' : 'Повторить')); re.type = 'button';
                re.addEventListener('click', () => regen(r.avatar, r.fileName));
                acts.append(edit, re); row.append(acts);
            }
            body.append(row);
        }
        if (!body.children.length) body.append(mk('p', 'cd-m', 'Ничего не найдено.'));
    }

    function closeList() { listBox?.remove(); listBox = null; }

    function openList() {
        closeList();
        listBox = mk('div', 'cd-ov');
        listBox.innerHTML = `<div class="cd-pn" role="dialog" aria-label="Описания чатов">
<div class="cd-hd"><b>Описания чатов</b><button class="cd-x" type="button" aria-label="Закрыть">✕</button></div>
<div class="cd-cnt cd-m"></div>
<div class="cd-bar2"><input class="cd-lq text_pole" type="search" placeholder="Поиск по описаниям…" aria-label="Поиск по описаниям" style="flex:1;min-width:160px">
<select class="cd-f text_pole" aria-label="Фильтр"><option value="all">Все</option><option value="done">Готово</option><option value="queue">В очереди</option><option value="err">Ошибки</option><option value="stale">Устарело</option><option value="manual">Правленые</option></select></div>
<div class="cd-bar2"><button class="cd-btn cd-chk" type="button" style="margin-top:0">Проверить устаревшие</button><button class="cd-btn cd-upd" type="button" style="margin-top:0">Обновить устаревшие</button><button class="cd-btn cd-copy" type="button" style="margin-top:0">Копировать список</button></div>
<div class="cd-body"></div></div>`;
        listBox.addEventListener('click', (e) => { if (e.target === listBox) closeList(); });
        listBox.querySelector('.cd-x').addEventListener('click', closeList);
        listBox.querySelector('.cd-f').addEventListener('change', renderList);
        listBox.querySelector('.cd-lq').addEventListener('input', renderList);
        const chk = listBox.querySelector('.cd-chk');
        chk.addEventListener('click', async () => {
            chk.disabled = true; chk.textContent = 'Проверяю…';
            await checkStale();
            chk.disabled = false; chk.textContent = 'Проверить устаревшие';
            renderList(); applyAll();
            toastr.info(`Устаревших описаний: ${listRows().filter(r => r.stale).length}`);
        });
        listBox.querySelector('.cd-upd').addEventListener('click', () => {
            const old = listRows().filter(r => r.stale);
            if (!old.length) return toastr.info('Устаревших нет. Сначала нажмите «Проверить устаревшие».');
            warned = false;
            old.forEach(r => regen(r.avatar, r.fileName, false));
            toastr.info(`В очереди на обновление: ${old.length}`);
        });
        listBox.querySelector('.cd-copy').addEventListener('click', async () => {
            const s = S();
            const text = listRows().filter(r => r.st === 'done').map(r => {
                const ch = charByAvatar(r.avatar);
                return `${ch ? ch.name : r.avatar} | ${niceDate(r.fileName) || r.fileName} | ${s.digests[r.key]}`;
            }).join('\n');
            try { await navigator.clipboard.writeText(text); toastr.success('Список скопирован'); }
            catch { toastr.error('Не удалось скопировать'); }
        });
        overlayHost().append(listBox);
        renderList();
    }

    // ---------- экспорт / импорт ----------
    function exportJson() {
        const s = S();
        const data = JSON.stringify({ app: 'chat-digest', v: 1, at: new Date().toISOString(), digests: s.digests, meta: s.meta }, null, 1);
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
        a.download = `chat-digest-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.append(a); a.click();
        setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
        toastr.success(`Экспортировано описаний: ${Object.keys(s.digests).length}`);
    }

    const pickMeta = (m) => {
        const o = {};
        if (Number.isFinite(m?.n)) o.n = m.n;
        if (Number.isFinite(m?.at)) o.at = m.at;
        if (m?.manual) o.manual = true;
        return o;
    };

    function mergeImport(j) {
        if (!j || j.app !== 'chat-digest' || !j.digests || typeof j.digests !== 'object') throw new Error('format');
        const s = S();
        let add = 0, upd = 0, skip = 0;
        for (const [k, v] of Object.entries(j.digests)) {
            if (typeof v !== 'string' || !k.includes('|') || v.length > 600) { skip++; continue; }
            const m = pickMeta(j.meta?.[k]);
            if (!s.digests[k]) { s.digests[k] = v; s.meta[k] = m; add++; }
            else if (m.manual && !s.meta[k]?.manual && s.digests[k] !== v) { s.digests[k] = v; s.meta[k] = m; upd++; }
            else skip++;
        }
        save(); renderList(); applyAll();
        toastr.success(`Импорт: добавлено ${add}, обновлено ${upd}, пропущено ${skip}`);
    }

    function importJson() {
        const inp = document.createElement('input');
        inp.type = 'file'; inp.accept = '.json,application/json';
        inp.onchange = async () => {
            const f = inp.files?.[0];
            if (!f) return;
            try { mergeImport(JSON.parse(await f.text())); }
            catch { toastr.error('Файл не похож на экспорт Chat Digest.'); }
        };
        inp.click();
    }

    // ---------- настройки ----------
    let t = null;
    const schedule = () => { clearTimeout(t); t = setTimeout(applyAll, 300); };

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
    <label class="checkbox_label"><input type="checkbox" id="cd_autostale" ${s.autoStale ? 'checked' : ''}> Авто-обновлять устаревшие описания</label>
    <label>Профиль подключения</label>
    <select id="cd_profile" class="text_pole">${opts}</select>
    <label>Считать устаревшим, если чат вырос на (сообщений)</label><input id="cd_stale" class="text_pole" type="number" min="1" value="${s.staleMin}">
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
      <div id="cd_export" class="menu_button">Экспорт</div>
      <div id="cd_import" class="menu_button">Импорт</div>
      <div id="cd_reset" class="menu_button">Сбросить кэш</div>
    </div>
  </div>
</div>`;
        $('#extensions_settings2').append(html);
        const bind = (id, key, num) => $(id).on('input change', function () {
            const v = this.type === 'checkbox' ? this.checked : (num ? Number(this.value) : this.value);
            s[key] = v; save(); if (['enabled', 'itemSel', 'staleMin', 'autoStale'].includes(key)) schedule();
        });
        bind('#cd_enabled', 'enabled'); bind('#cd_auto', 'auto'); bind('#cd_autostale', 'autoStale'); bind('#cd_profile', 'profileId');
        bind('#cd_stale', 'staleMin', 1); bind('#cd_samples', 'samples', 1); bind('#cd_chars', 'charsPerMsg', 1); bind('#cd_tokens', 'maxTokens', 1);
        bind('#cd_delay', 'delayMs', 1); bind('#cd_item', 'itemSel'); bind('#cd_name', 'nameSel');
        bind('#cd_prev', 'previewSel'); bind('#cd_prompt', 'prompt');
        $('#cd_list').on('click', openList);
        $('#cd_export').on('click', exportJson);
        $('#cd_import').on('click', importJson);
        $('#cd_all').on('click', () => { warned = false; failed.clear(); failMsg.clear(); generateAll(); });
        $('#cd_reset').on('click', () => {
            if (!confirm('Удалить все сохранённые описания (включая правленые вручную)? Сначала можно сделать экспорт.')) return;
            s.digests = {}; s.meta = {}; save(); failed.clear(); failMsg.clear(); renderList(); applyAll(); toastr.info('Кэш очищен');
        });
    }

    jQuery(() => {
        S();
        $('head').append(`<style id="cd_css">${CSS}</style>`);
        renderSettings();
        const ours = (n) => (n.nodeType === 1 ? n : n.parentElement)?.closest('#chat_digest_settings,.cd-ov');
        new MutationObserver((muts) => { if (!muts.every(m => ours(m.target))) schedule(); }).observe(document.body, { childList: true, subtree: true });
        schedule();
    });
})();
