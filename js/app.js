/* Groq Chat — app logic */
(function (global) {
  'use strict';

  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const esc = UI.esc;
  const ic = UI.ic;
  const fmt = UI.fmtNum;
  const settings = () => Store.state.settings;
  const CFG = Object.assign({
    name: 'Groq Chat',
    sub: 'личный клиент',
    assistant: 'Groq',
    provider: 'Groq',
    requireKey: false,
    about: 'личный клиент на Groq API',
  }, global.APP_CONFIG || {});

  function mdHTML(src) {
    return MD.render(src || '').replace(
      /(<button class="codeblock__copy"[^>]*>)Copy(<\/button>)/g,
      '$1Копировать$2'
    );
  }

  const FALLBACK_MODELS = [
    { id: 'openai/gpt-oss-120b', name: 'GPT OSS 120B', vendor: 'OpenAI', context: 131072, vision: false, tools: true, reasoning: true, active: true },
    { id: 'openai/gpt-oss-20b', name: 'GPT OSS 20B', vendor: 'OpenAI', context: 131072, vision: false, tools: true, reasoning: true, active: true },
    { id: 'qwen/qwen3.8-27b', name: 'Qwen 3.8 27B', vendor: 'Qwen', context: 131072, vision: true, tools: true, reasoning: true, active: true },
  ];

  const SUGGESTIONS = [
    { icon: 'sparkles', title: 'Придумай идеи', desc: '10 идей для пет-проекта на выходные', prompt: 'Придумай 10 идей для пет-проекта, который можно сделать за выходные. Разные по сложности, с кратким описанием стека и фишкой каждой идеи.' },
    { icon: 'file', title: 'Сделай файл', desc: 'таблица, график и готовый xlsx', prompt: 'Сгенерируй данные о продажах за год по пяти категориям, построй два графика и сохрани всё в Excel-файл sales.xlsx. Покажи итоговую таблицу.' },
    { icon: 'code', title: 'Разбери код', desc: 'баги, запахи и улучшения', prompt: 'Выступи в роли строгого код-ревьюера. Найди баги, слабые места и предложи конкретные улучшения. Вот код:\n\n```\n\n```' },
    { icon: 'book', title: 'Объясни сложное', desc: 'как будто мне двенадцать', prompt: 'Объясни, как работает HTTPS, так, чтобы понял двенадцатилетний. С примерами, без лишнего жаргона.' },
  ];

  const state = {
    models: [],
    modelsLoaded: false,
    modelError: null,
    loadingModels: false,
    streaming: false,
    controller: null,
    attachments: [],
    search: '',
    stick: true,
    current: null,
    paintQueued: false,
    visibleCount: 40,
    workspaceFiles: 0,
    retryTimer: null,
  };

  const native = (() => {
    try {
      return global.webkit && global.webkit.messageHandlers && global.webkit.messageHandlers.native
        ? global.webkit.messageHandlers.native
        : null;
    } catch (e) { return null; }
  })();

  const uid = () => (global.crypto && crypto.randomUUID ? crypto.randomUUID() : 'm-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7));

  /* ============================================================
     Theme
     ============================================================ */
  const kebab = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();

  function isDark() {
    const t = settings().theme;
    if (t === 'dark') return true;
    if (t === 'light') return false;
    return global.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches;
  }

  function applyTheme() {
    const dark = isDark();
    const root = document.documentElement;
    root.dataset.theme = dark ? 'dark' : 'light';
    let scheme;
    try {
      scheme = Palette.scheme(settings().seedColor, dark);
    } catch (e) { scheme = null; }
    if (scheme) {
      Object.keys(scheme).forEach((k) => {
        if (k === 'scrim' || k === 'shadow') return;
        root.style.setProperty('--' + kebab(k), scheme[k]);
      });
    }
    let meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) { meta = document.createElement('meta'); meta.name = 'theme-color'; document.head.appendChild(meta); }
    if (scheme) meta.content = scheme.surface;
    if (native) { try { native.postMessage({ type: 'appearance', dark: dark, background: scheme ? scheme.surface : '#141218' }); } catch (e) {} }
  }

  function cycleTheme() {
    const dark = isDark();
    const next = dark ? 'light' : 'dark';
    settings().theme = next;
    Store.save();
    applyTheme();
    UI.snackbar(next === 'dark' ? 'Тёмная тема' : 'Светлая тема');
    Renderer.settingsRefresh();
  }

  /* ============================================================
     Models
     ============================================================ */
  function modelById(id) {
    return state.models.find((m) => m.id === id) || null;
  }

  function prettyName(id) {
    if (!id) return 'Модель';
    const base = id.split('/').pop();
    return base.replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
      .replace(/\bGpt\b/g, 'GPT').replace(/\bOss\b/g, 'OSS').replace(/\bLlm\b/g, 'LLM');
  }

  function modelName(id) {
    const m = modelById(id);
    return m ? m.name : prettyName(id);
  }

  function currentModelId() {
    const chat = Store.activeChat();
    return (chat && chat.model) || settings().model;
  }

  async function loadModels(force) {
    if (state.loadingModels) return;
    state.loadingModels = true;
    try {
      const models = await API.listModels(force);
      state.models = models.length ? models : FALLBACK_MODELS.slice();
      state.modelsLoaded = true;
      state.modelError = null;
      if (!modelById(settings().model)) {
        const first = state.models[0];
        if (first) {
          settings().model = first.id;
          Store.save();
        }
      }
      Renderer.header();
      Renderer.composerMeta();
    } catch (err) {
      state.modelError = err;
      if (!state.models.length) state.models = FALLBACK_MODELS.slice();
      Renderer.header();
      if (err.status === 401) {
        UI.snackbar((global.Providers ? Providers.current().name : 'Сервис') + ' не принял ключ API', { action: 'Настройки', onAction: openSettings });
      }
    } finally {
      state.loadingModels = false;
    }
  }

  function setModel(id) {
    const chat = Store.activeChat();
    if (chat) { chat.model = id; Store.save(); }
    settings().model = id;
    if (global.Providers) {
      settings().modelByProvider = { ...(settings().modelByProvider || {}), [settings().provider]: id };
    }
    Store.save();
    Renderer.header();
    Renderer.composerMeta();
    const active = Store.activeChat();
    if (!active || !active.messages.length) Renderer.thread();
  }

  /* ============================================================
     Header / sidebar / composer rendering
     ============================================================ */
  const Renderer = {
    all() {
      this.sidebar();
      this.header();
      this.thread();
      this.composerMeta();
      this.sendButton();
      updateFilesButton();
      UI.Icons.hydrate(document);
    },

    sidebar() {
      const q = state.search.trim().toLowerCase();
      const chats = Store.state.chats
        .filter((c) => !q || c.title.toLowerCase().includes(q) || c.messages.some((m) => (m.content || '').toLowerCase().includes(q)))
        .sort((a, b) => b.updatedAt - a.updatedAt);
      const list = $('#chatlist');
      $('#chatCount').textContent = chats.length ? String(chats.length) : '';
      const clearBtn = $('.search__clear');
      if (clearBtn) clearBtn.hidden = !state.search;
      if (!chats.length) {
        list.innerHTML = `<div class="chatlist__empty">${q ? 'Ничего не нашлось. Попробуйте другое слово.' : 'Пока пусто. Задайте первый вопрос — чат появится здесь.'}</div>`;
        return;
      }
      const groups = new Map();
      const now = new Date();
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      chats.forEach((c) => {
        const t = c.updatedAt;
        let label = 'Раньше';
        if (t >= startOfToday) label = 'Сегодня';
        else if (t >= startOfToday - 86400000) label = 'Вчера';
        else if (t >= startOfToday - 6 * 86400000) label = 'На этой неделе';
        if (!groups.has(label)) groups.set(label, []);
        groups.get(label).push(c);
      });
      let html = '';
      groups.forEach((items, label) => {
        html += `<div class="chatgroup-label">${esc(label)}</div>`;
        items.forEach((c) => {
          const active = c.id === Store.state.activeChatId;
          html += `<div class="chatitem ${active ? 'is-active' : ''}" data-chat-id="${esc(c.id)}" role="button" tabindex="0">
            <span class="chatitem__icon">${ic(active ? 'message' : 'message', 17)}</span>
            <span class="chatitem__title">${esc(c.title)}</span>
            <button class="chatitem__more" data-chat-more="${esc(c.id)}" aria-label="Действия с чатом">${ic('more', 17)}</button>
          </div>`;
        });
      });
      list.innerHTML = html;
    },

    header() {
      const chat = Store.activeChat();
      const titleInput = $('#chatTitle');
      titleInput.value = chat ? chat.title : 'Новый чат';
      titleInput.readOnly = !chat;
      const modelId = currentModelId();
      const sub = $('#chatSub');
      if (state.streaming && chat) {
        sub.innerHTML = `<span class="dot"></span>печатает…`;
      } else if (chat && chat.messages.length) {
        const n = chat.messages.length;
        sub.textContent = `${n} ${plural(n, 'сообщение', 'сообщения', 'сообщений')} · ${modelName(modelId)}`;
      } else {
        sub.innerHTML = `<span class="dot"></span>новая беседа · ${esc(modelName(modelId))}`;
      }
      $('#modelChipName').textContent = modelName(modelId);
      $('#modelPillName').textContent = modelName(modelId);
      $('#modelCardValue').textContent = modelName(modelId);
      $('#themeBtn').innerHTML = ic(isDark() ? 'sun' : 'moon');
      document.title = (chat && chat.messages.length ? chat.title + ' — ' : '') + CFG.name;
      const bn = $('.brand-name');
      if (bn) bn.textContent = CFG.name;
      const bs = $('#brandSub');
      if (bs) bs.textContent = CFG.sub;
    },

    thread() {
      const chat = Store.activeChat();
      const thread = $('#thread');
      if (!chat || !chat.messages.length) {
        thread.innerHTML = this.hero();
        return;
      }
      thread.innerHTML = chat.messages.map((m) => messageHTML(m)).join('');
      queueMicrotask(() => scrollToBottom(false, true));
    },

    hero() {
      const modelId = currentModelId();
      const m = modelById(modelId);
      const vision = m && m.vision;
      return `<div class="hero">
        <div class="hero__orb">${ic('sparkles', 46)}</div>
        <h2 class="hero__title">Чем займёмся сегодня?</h2>
        <p class="hero__sub">${esc(CFG.heroLine || `Спросите что угодно — ${CFG.provider} отвечает почти мгновенно${vision ? ', а ещё понимает картинки' : ''}.`)} История хранится только на этом устройстве.</p>
        <button class="hero__model" data-action="open-models">
          Модель: <strong>${esc(modelName(modelId))}</strong>
          <span class="icon-btn">${ic('chevron-up-down', 16)}</span>
        </button>
        <div class="suggestions">
          ${SUGGESTIONS.map((s) => `<button class="suggestion" data-suggestion="${esc(s.prompt)}" title="${esc(s.prompt.slice(0, 90))}">
            <span class="suggestion__icon">${ic(s.icon, 19)}</span>
            <span class="suggestion__text">
              <span class="suggestion__title">${esc(s.title)}</span>
              <span class="suggestion__desc">${esc(s.desc)}</span>
            </span>
          </button>`).join('')}
        </div>
      </div>`;
    },

    composerMeta() {
      $('#modelPillName').textContent = modelName(currentModelId());
      const pill = $('#searchPill');
      if (pill) {
        const on = !!settings().search;
        pill.classList.toggle('is-on', on);
        pill.setAttribute('aria-pressed', on ? 'true' : 'false');
        pill.title = on ? 'Веб-поиск включён' : 'Веб-поиск выключен';
      }
      renderLocalLlmPill();
      const hint = $('#composerHint');
      if (!hint) return;
      if (state.streaming) hint.textContent = 'Генерация… Esc — остановить';
      else hint.textContent = settings().enterToSend ? 'Enter — отправить · Shift+Enter — строка' : '⌘ или Ctrl + Enter — отправить';
      const ta = $('#input');
      const count = $('#counter');
      const len = ta.value.length;
      count.textContent = len ? `${len} симв.` : '';
    },

    sendButton() {
      const btn = $('#sendBtn');
      if (!btn) return;
      if (state.streaming) {
        btn.dataset.action = 'stop';
        btn.classList.add('is-stop');
        btn.disabled = false;
        btn.innerHTML = ic('stop', 20);
        btn.setAttribute('aria-label', 'Остановить');
      } else {
        btn.dataset.action = 'send';
        btn.classList.remove('is-stop');
        btn.disabled = !canSend();
        btn.innerHTML = ic('arrow-up', 22);
        btn.setAttribute('aria-label', 'Отправить');
      }
    },

    settingsRefresh() {
      if (UI.overlayOpen()) {
        const body = $('#setBody');
        if (body) { /* settings sheet has its own live bindings; theme only affects colors */ }
      }
    },

    scrollShadow() {
      const sc = $('#scroll');
      const bar = $('.appbar');
      if (sc && bar) bar.classList.toggle('is-scrolled', sc.scrollTop > 6);
    },
  };

  function plural(n, one, few, many) {
    const a = Math.abs(n) % 100;
    const b = a % 10;
    if (a > 10 && a < 20) return many;
    if (b > 1 && b < 5) return few;
    if (b === 1) return one;
    return many;
  }

  function timeOf(ts) {
    try { return new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; }
  }

  /* ============================================================
     Message markup
     ============================================================ */
  function reasoningHTML(msg, live) {
    const words = (msg.reasoning || '').trim().split(/\s+/).filter(Boolean).length;
    return `<div class="reasoning ${live ? 'is-live is-open' : ''}" data-reasoning>
      <button class="reasoning__head" data-action="toggle-reasoning" type="button">
        <span class="reasoning__spark">${ic('sparkles', 16)}</span>
        <span class="reasoning__label">${live ? 'Размышляет' : 'Размышления'}</span>
        <span class="reasoning__meta">${words ? '· ' + words + ' ' + plural(words, 'слово', 'слова', 'слов') : ''}</span>
        <span class="reasoning__chev">${ic('expand-more', 17)}</span>
      </button>
      <div class="reasoning__body"><div class="md">${mdHTML(msg.reasoning || '')}</div></div>
    </div>`;
  }

  function statsHTML(msg) {
    const bits = [];
    if (msg.elapsed) bits.push(`<span class="stat">${ic('clock', 13)} ${(msg.elapsed / 1000).toFixed(msg.elapsed < 10000 ? 1 : 0)} с</span>`);
    const u = msg.usage || {};
    if (u.completion_tokens && u.completion_time) {
      bits.push(`<span class="stat">${ic('bolt', 13)} ${Math.round(u.completion_tokens / u.completion_time)} tok/s</span>`);
    }
    if (u.total_tokens) bits.push(`<span class="stat">${ic('cpu', 13)} ${fmt(u.total_tokens)} токенов</span>`);
    if (msg.steps) bits.push(`<span class="stat">${ic('code', 13)} ${msg.steps} ${plural(msg.steps, 'шаг', 'шага', 'шагов')}</span>`);
    const fileCount = (msg.parts || []).reduce((n, p) => n + (p.type === 'tool' ? (p.files || []).length : 0), 0);
    if (fileCount) bits.push(`<span class="stat">${ic('file', 13)} ${fileCount} ${plural(fileCount, 'файл', 'файла', 'файлов')}</span>`);
    const sourceCount = collectSources(msg.parts).length;
    if (sourceCount) bits.push(`<span class="stat">${ic('globe', 13)} ${sourceCount} ${plural(sourceCount, 'источник', 'источника', 'источников')}</span>`);
    if (msg.contextDropped) bits.push(`<span class="stat" title="Старые сообщения не поместились в контекст">${ic('info', 13)} сокращено</span>`);
    if (msg.aborted) bits.push('<span class="stat">остановлено</span>');
    return bits.length ? `<div class="msg__stats">${bits.join('')}</div>` : '';
  }

  const TOOL_META = {
    run_python: { label: 'Python', icon: 'code', lang: 'python' },
    run_shell: { label: 'Shell', icon: 'server', lang: 'bash' },
    list_files: { label: 'Список файлов', icon: 'file', lang: '' },
    read_file: { label: 'Чтение файла', icon: 'file', lang: '' },
    write_file: { label: 'Запись файла', icon: 'file', lang: '' },
    web_search: { label: 'Поиск в интернете', icon: 'search', lang: '' },
    open_url: { label: 'Открываю страницу', icon: 'globe', lang: '' },
  };

  function stepStatus(part) {
    if (part.status === 'error') return 'ошибка';
    if (part.status === 'stopped') return 'остановлено';
    if (part.status === 'running') return part.meta ? esc(part.meta) : 'выполняется…';
    if (part.status === 'done') {
      const n = (part.sources || []).length;
      if (part.tool === 'web_search' && n) return n + ' ' + plural(n, 'источник', 'источника', 'источников');
      if (part.tool === 'open_url' && n) return 'прочитано';
      return 'готово';
    }
    return 'в очереди';
  }

  function stepFilesHTML(part) {
    const files = (part.files || []).filter((f) => f && f.name);
    if (!files.length) return '';
    return `<div class="step__files">${files.map((f) => `<button class="filechip" data-action="download-file" data-file="${esc(f.name)}" title="Скачать ${esc(f.name)}">
      <span class="filechip__icon">${ic('file', 16)}</span>
      <span class="filechip__name">${esc(f.name)}</span>
      <span class="filechip__size">${f.size ? esc(Files.human(f.size)) : ''}</span>
      <span class="filechip__dl">${ic('download', 14)}</span>
    </button>`).join('')}</div>`;
  }

  function sourceHost(url) {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return ''; }
  }

  function sourceKey(url) {
    try {
      const u = new URL(url);
      u.hash = '';
      ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'fbclid', 'gclid', 'yclid'].forEach((k) => u.searchParams.delete(k));
      return u.href.replace(/\/$/, '').toLowerCase();
    } catch (e) {
      return String(url || '').toLowerCase();
    }
  }

  function collectSources(parts) {
    const seen = new Set();
    const out = [];
    (parts || []).forEach((p) => {
      if (!p || p.type !== 'tool') return;
      (p.sources || []).forEach((s) => {
        if (!s || !s.url) return;
        const k = sourceKey(s.url);
        if (!k || seen.has(k)) return;
        seen.add(k);
        out.push(s);
      });
    });
    return out.slice(0, 12);
  }

  function stepSourcesHTML(part) {
    const list = (part.sources || []).slice(0, 8);
    if (!list.length) return '';
    return `<div class="step__sources">${list.map((s) => `<a class="step__source" href="${esc(s.url)}" target="_blank" rel="noopener noreferrer" title="${esc(s.snippet || s.url)}">
      <span class="step__source-title">${esc(s.title || sourceHost(s.url))}</span>
      <span class="step__source-host">${esc(sourceHost(s.url))}</span>
    </a>`).join('')}</div>`;
  }

  function sourcesHTML(list) {
    if (!list.length || settings().searchShowSources === false) return '';
    return `<div class="sources">
      <div class="sources__head"><span class="sources__icon">${ic('globe', 15)}</span>Источники<span class="sources__count">${list.length}</span></div>
      <div class="sources__list">${list.map((s, i) => `<a class="source" href="${esc(s.url)}" target="_blank" rel="noopener noreferrer" title="${esc(s.snippet || s.title || s.url)}">
        <span class="source__num">${i + 1}</span>
        <span class="source__main">
          <span class="source__title">${esc(s.title || sourceHost(s.url))}</span>
          <span class="source__host">${esc(sourceHost(s.url))}${s.provider ? ' · ' + esc(s.provider) : ''}</span>
        </span>
        <span class="source__open">${ic('external', 14)}</span>
      </a>`).join('')}</div>
    </div>`;
  }

  function stepCardHTML(part) {
    const meta = TOOL_META[part.tool] || { label: part.tool || 'Инструмент', icon: 'code', lang: '' };
    const code = part.code || '';
    const open = part.open === true || part.status === 'running' || part.status === 'error';
    const out = [];
    if (part.stdout) out.push(`<div class="step__label">Вывод</div><pre class="step__out">${esc(part.stdout)}</pre>`);
    if (part.stderr) out.push(`<div class="step__label">stderr</div><pre class="step__out step__out--err">${esc(part.stderr)}</pre>`);
    if (part.result) out.push(`<div class="step__label">Результат</div><pre class="step__out">${esc(part.result)}</pre>`);
    if (part.error) out.push(`<div class="step__err">${ic('alert', 15)} ${esc(part.error)}</div>`);
    if (part.note) out.push(`<div class="step__note">${esc(part.note)}</div>`);
    if (part.preview) out.push(`<div class="step__label">Начало страницы</div><pre class="step__out step__out--preview">${esc(part.preview)}</pre>`);
    const argLine = part.tool === 'read_file' ? `Файл: ${esc(part.args && part.args.name || '')}`
      : part.tool === 'write_file' ? `Файл: ${esc(part.args && part.args.name || '')} · ${Files.human(new TextEncoder().encode(String(part.args && part.args.content || '')).length)}`
      : part.tool === 'list_files' ? 'Рабочая папка /mnt/data'
      : part.tool === 'web_search' ? `Запрос: ${esc(part.args && part.args.query || '')}${part.args && part.args.topic && part.args.topic !== 'general' ? ' · ' + esc(part.args.topic) : ''}`
      : part.tool === 'open_url' ? `Страница: ${esc(part.args && part.args.url || '')}`
      : '';
    return `<div class="step ${open ? 'is-open' : ''} step--${esc(part.status || 'queued')}" data-step="${esc(part.id)}">
      <button class="step__head" type="button" data-action="toggle-step">
        <span class="step__icon">${ic(meta.icon, 15)}</span>
        <span class="step__name">${esc(meta.label)}</span>
        ${part.status === 'running' ? '<span class="step__spinner"></span>' : ''}
        <span class="step__status">${stepStatus(part)}</span>
        <span class="step__meta">${part.ms ? (part.ms / 1000).toFixed(part.ms < 1000 ? 2 : 1) + ' с' : ''}</span>
        <span class="step__meta">${part.engine === 'remote' ? 'blitz' : part.engine === 'local' ? 'браузер' : part.engine === 'web' ? 'интернет' : ''}</span>
        <span class="step__chev">${ic('expand-more', 16)}</span>
      </button>
      <div class="step__body">
        ${argLine ? `<div class="step__arg">${argLine}</div>` : ''}
        ${code ? `<div class="codeblock codeblock--step">
          <div class="codeblock__head"><span class="codeblock__lang">${esc(meta.lang || 'код')}</span><span class="codeblock__tools"><button class="codeblock__run" type="button" data-run-code="${esc(meta.lang || 'python')}" aria-label="Выполнить ещё раз">Ещё раз</button><button class="codeblock__copy" type="button" aria-label="Copy code">Копировать</button></span></div>
          <pre><code>${esc(code)}</code></pre>
        </div>` : ''}
        ${out.join('')}
        ${stepSourcesHTML(part)}
        ${stepFilesHTML(part)}
      </div>
    </div>`;
  }

  function partHTML(part, streaming) {
    if (!part) return '';
    if (part.type === 'text') {
      return `<div class="md" data-part="${esc(part.id)}">${mdHTML(part.text || '')}${streaming && part.done === false ? '<span class="caret"></span>' : ''}</div>`;
    }
    if (part.type === 'tool') return stepCardHTML(part);
    return '';
  }

  function messageHTML(msg, opts) {
    const o = opts || {};
    if (msg.role === 'user') {
      const atts = (msg.attachments || []).map((a) => `<img src="${esc(a.dataUrl)}" alt="${esc(a.name || 'изображение')}" data-action="open-image">`).join('');
      const files = (msg.files || []).map((f) => `<button class="filechip" data-action="download-file" data-file="${esc(f.name)}" title="Скачать ${esc(f.name)}">
        <span class="filechip__icon">${ic('file', 16)}</span>
        <span class="filechip__name">${esc(f.name)}</span>
        <span class="filechip__size">${f.size ? esc(Files.human(f.size)) : ''}</span>
        <span class="filechip__dl">${ic('download', 14)}</span>
      </button>`).join('');
      return `<article class="msg msg--user" data-msg="${esc(msg.id)}">
        <div class="msg__head"><span class="msg__meta">Вы · ${timeOf(msg.createdAt)}</span></div>
        <div class="msg__body">
          ${msg.content ? `<div class="msg__bubble">${esc(msg.content)}</div>` : ''}
          ${atts ? `<div class="msg__attachments">${atts}</div>` : ''}
          ${files ? `<div class="msg__files">${files}</div>` : ''}
        </div>
        <div class="msg__actions">
          <button class="icon-btn" data-action="copy-msg" title="Копировать">${ic('copy', 18)}</button>
          <button class="icon-btn" data-action="edit-msg" title="Изменить">${ic('pencil', 18)}</button>
          <button class="icon-btn" data-action="delete-msg" title="Удалить">${ic('trash', 18)}</button>
        </div>
      </article>`;
    }

    const model = msg.model || currentModelId();
    const body = [];
    if (msg.reasoning && settings().showReasoning) body.push(reasoningHTML(msg, !!msg.streaming));
    if (msg.error) {
      body.push(`<div class="msg__error">${ic('alert', 20)}<div><strong>Не получилось</strong>${esc(msg.error)}${msg.status === 401 ? `<br><button data-action="open-settings">${ic('key', 15)} Открыть настройки</button>` : ''}<br><button data-action="regenerate">${ic('refresh', 15)} Попробовать снова</button></div></div>`);
    }
    if (msg.parts && msg.parts.length) {
      msg.parts.forEach((p) => body.push(partHTML(p, msg.streaming)));
      if (msg.streaming && !msg.content && !msg.parts.some((p) => p.type === 'text' && p.text)) {
        const last = msg.parts[msg.parts.length - 1];
        if (last && last.type === 'tool' && last.status === 'running') {
          const label = last.tool === 'run_python' ? 'Выполняю код…'
            : last.tool === 'web_search' ? 'Ищу в интернете…'
            : last.tool === 'open_url' ? 'Открываю страницу…'
            : 'Работаю с файлами…';
          body.push(`<div class="thinking"><span class="thinking__dots"><i></i><i></i><i></i></span>${esc(label)}</div>`);
        }
      }
    } else if (msg.content) {
      body.push(`<div class="md">${mdHTML(msg.content)}${msg.streaming ? '<span class="caret"></span>' : ''}</div>`);
    }
    const sources = collectSources(msg.parts);
    if (sources.length) body.push(sourcesHTML(sources));
    if (msg.streaming && !msg.parts && !msg.content) {
      body.push(`<div class="thinking"><span class="thinking__dots"><i></i><i></i><i></i></span>${msg.reasoning ? 'Думает…' : 'Готовит ответ…'}</div>`);
    }
    if (!msg.streaming) body.push(statsHTML(msg));
    const actions = msg.streaming ? '' : `<div class="msg__actions">
        <button class="icon-btn" data-action="copy-msg" title="Копировать">${ic('copy', 18)}</button>
        <button class="icon-btn" data-action="regenerate" title="Перегенерировать">${ic('refresh', 18)}</button>
        <button class="icon-btn" data-action="delete-msg" title="Удалить">${ic('trash', 18)}</button>
      </div>`;
    return `<article class="msg msg--assistant" data-msg="${esc(msg.id)}">
      <div class="msg__head">
        <span class="msg__avatar">${ic('sparkles', 15)}</span>
        <span class="msg__name">${esc(CFG.assistant)}</span>
        <span class="msg__meta"><span class="sep"></span>${esc(modelName(model))}</span>
        <span class="msg__meta" style="margin-left:auto">${o.streaming ? '' : timeOf(msg.createdAt)}</span>
      </div>
      <div class="msg__body">${body.join('')}</div>
      ${actions}
    </article>`;
  }

  /* ============================================================
     Scrolling
     ============================================================ */
  function nearBottom() {
    const sc = $('#scroll');
    return sc.scrollHeight - sc.scrollTop - sc.clientHeight < 120;
  }
  function scrollToBottom(smooth, force) {
    const sc = $('#scroll');
    if (!sc) return;
    if (force || state.stick) {
      sc.scrollTo({ top: sc.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
      state.stick = true;
    }
  }
  function updateScrollButton() {
    const sc = $('#scroll');
    const btn = $('#scrollBottom');
    if (!sc || !btn) return;
    const show = sc.scrollHeight - sc.scrollTop - sc.clientHeight > 240;
    btn.classList.toggle('is-visible', show);
  }

  /* ============================================================
     Local LLM control (host-only, via local control proxy)
     ============================================================ */
  const LOCAL_LLM = {
    controlUrl: 'http://127.0.0.1:11435',
    state: { running: false, healthy: false, busy: false, starting: false, queued: 0, active: 0, model: 'Gemma 4 E2B Q8' },
    poll: null,
  };

  async function localLlmFetch(path, opts) {
    const o = opts || {};
    const res = await fetch(LOCAL_LLM.controlUrl + path, {
      method: o.method || 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: o.body ? JSON.stringify(o.body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = { raw: text }; }
    if (!res.ok) {
      const msg = (data && data.error && (data.error.message || data.error)) || ('HTTP ' + res.status);
      throw new Error(msg);
    }
    return data;
  }

  function renderLocalLlmPill() {
    const pill = document.getElementById('localLlmPill');
    const text = document.getElementById('localLlmPillText');
    if (!pill) return;
    const st = LOCAL_LLM.state;
    pill.classList.toggle('is-on', !!st.healthy);
    pill.classList.toggle('is-off', !st.healthy);
    pill.classList.toggle('is-busy', !!st.busy);
    pill.classList.toggle('is-starting', !!st.starting && !st.healthy);
    pill.setAttribute('aria-pressed', st.healthy ? 'true' : 'false');
    const label = st.busy
      ? (st.starting ? 'Локальная LLM: запуск…' : 'Локальная LLM: остановка…')
      : (st.healthy ? 'Локальная LLM: вкл' : 'Локальная LLM: выкл');
    if (text) text.textContent = label;
    pill.title = st.healthy
      ? `Gemma 4 E2B Q8 работает локально (iGPU). Очередь: ${st.queued || 0}, активно: ${st.active || 0}. Нажмите чтобы выключить.`
      : 'Локальная Gemma 4 E2B Q8 выключена. Нажмите чтобы запустить на этом ПК (iGPU).';
  }

  async function refreshLocalLlmStatus() {
    try {
      const data = await localLlmFetch('/control/status');
      LOCAL_LLM.state.running = !!data.running;
      LOCAL_LLM.state.healthy = !!data.healthy;
      LOCAL_LLM.state.queued = (data.queue && data.queue.queued) || 0;
      LOCAL_LLM.state.active = (data.queue && data.queue.active) || 0;
      LOCAL_LLM.state.model = data.model || LOCAL_LLM.state.model;
      if (LOCAL_LLM.state.healthy) LOCAL_LLM.state.starting = false;
    } catch (e) {
      LOCAL_LLM.state.running = false;
      LOCAL_LLM.state.healthy = false;
      LOCAL_LLM.state.starting = false;
    }
    renderLocalLlmPill();
  }

  async function toggleLocalLlm() {
    if (LOCAL_LLM.state.busy) return;
    const wantStart = !LOCAL_LLM.state.healthy;
    LOCAL_LLM.state.busy = true;
    LOCAL_LLM.state.starting = wantStart;
    renderLocalLlmPill();
    try {
      if (wantStart) {
        UI.snackbar('Запускаю локальную Gemma 4 E2B (iGPU)…');
        Store.set({ provider: 'local' });
        if (!Store.state.settings.modelByProvider) Store.state.settings.modelByProvider = {};
        if (global.Providers) Providers.activate('local').catch(() => {});
        Renderer.composerMeta();
        const data = await localLlmFetch('/control/start', { method: 'POST', body: {} });
        if (data && data.ok === false) throw new Error(data.status || 'Не удалось запустить');
        // pick actual model id from server
        try {
          const models = await Providers.listModels('local', true);
          const pick = (models && models[0] && models[0].id) || 'gemma-4-e2b-it-q8_0';
          Store.state.settings.model = pick;
          Store.state.settings.modelByProvider.local = pick;
          Store.save();
          Renderer.composerMeta();
        } catch (e) { /* ignore */ }
        UI.snackbar('Локальная модель запущена (Gemma 4 E2B Q8, iGPU)');
      } else {
        await localLlmFetch('/control/stop', { method: 'POST', body: {} });
        UI.snackbar('Локальная модель выключена');
      }
    } catch (e) {
      const msg = (e && e.message) ? e.message : 'ошибка';
      if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) {
        UI.snackbar('Не найден локальный control-сервис (127.0.0.1:11435). Запустите: python3 ~/llm-host/llm-control.py');
      } else {
        UI.snackbar('Локальная LLM: ' + msg);
      }
    } finally {
      LOCAL_LLM.state.busy = false;
      LOCAL_LLM.state.starting = false;
      await refreshLocalLlmStatus();
    }
  }

  /* ============================================================
     Composer
     ============================================================ */
  function autoGrow() {
    const ta = $('#input');
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 216) + 'px';
  }

  function canSend() {
    const text = $('#input').value.trim();
    return !!(text || state.attachments.length || state.workspaceFiles);
  }

  function renderAttachments() {
    const host = $('#attachments');
    if (!state.attachments.length) { host.hidden = true; host.innerHTML = ''; return; }
    host.hidden = false;
    host.innerHTML = state.attachments.map((a) => `<div class="attachment" data-att="${esc(a.id)}">
      <img src="${esc(a.dataUrl)}" alt="${esc(a.name || '')}">
      <button class="attachment__remove" data-action="remove-attachment" data-att-id="${esc(a.id)}" aria-label="Убрать">${ic('close', 12)}</button>
    </div>`).join('');
  }

  function addAttachment(file) {
    const m = modelById(currentModelId());
    if (m && !m.vision) {
      UI.snackbar(`Модель ${m.name} не понимает изображения`, { action: 'Выбрать', onAction: openModelPicker });
      return;
    }
    compressImage(file).then((dataUrl) => {
      state.attachments.push({ id: uid(), name: file.name || 'image', type: 'image/jpeg', dataUrl });
      renderAttachments();
      Renderer.sendButton();
      autoGrow();
    }).catch(() => UI.snackbar('Не удалось прочитать изображение'));
  }

  /* Images go to the model, everything else becomes a workspace file for the
     interpreter (and is listed in the composer). */
  function addFiles(fileList) {
    const files = Array.from(fileList || []);
    files.forEach((file) => {
      if (/^image\//.test(file.type)) { addAttachment(file); return; }
      const chat = Store.ensureChat();
      Files.addUpload(chat.id, file).then(async () => {
        UI.snackbar(`Файл ${file.name} добавлен в рабочую папку`, { action: 'Файлы', onAction: openFiles });
        updateFilesButton();
        Renderer.thread();
      }).catch((err) => UI.snackbar(err.message || 'Не удалось добавить файл'));
    });
  }

  function compressImage(file) {
    return new Promise((resolve, reject) => {
      if (!file.type.startsWith('image/')) { reject(new Error('not an image')); return; }
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        try {
          const max = 1400;
          let w = img.naturalWidth, h = img.naturalHeight;
          if (w > max || h > max) {
            const k = max / Math.max(w, h);
            w = Math.round(w * k); h = Math.round(h * k);
          }
          const canvas = document.createElement('canvas');
          canvas.width = w; canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', 0.87));
        } catch (e) { reject(e); } finally { URL.revokeObjectURL(url); }
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('decode')); };
      img.src = url;
    });
  }

  function resetComposer() {
    const ta = $('#input');
    ta.value = '';
    autoGrow();
    state.attachments = [];
    renderAttachments();
    Renderer.sendButton();
    Renderer.composerMeta();
  }

  /* ============================================================
     Sending / streaming
     ============================================================ */
  function titleFromChat(chat) {
    const firstUser = chat.messages.find((m) => m.role === 'user');
    if (!firstUser) return 'Новый чат';
    let text = (firstUser.content || '').replace(/\s+/g, ' ').trim();
    if (/^Опиши, что на изображении\./.test(text)) text = 'Изображение';
    else if (/^Посмотри файлы в рабочей папке/.test(text)) text = 'Файлы';
    if (text === 'Изображение' || text === 'Файлы') return text;
    if (!text && firstUser.attachments && firstUser.attachments.length) text = 'Изображение';
    if (!text) return 'Новый чат';
    const raw = text;
    text = text.replace(/^(привет|здравствуй|хай|hello|hi)[,!\s]*/i, '').trim();
    if (!text) text = raw;
    if (text.length > 44) {
      text = text.slice(0, 44);
      const cut = text.lastIndexOf(' ');
      if (cut > 20) text = text.slice(0, cut);
      text += '…';
    }
    return text.charAt(0).toUpperCase() + text.slice(1);
  }

  async function send() {
    if (state.streaming) return;
    if (global.Providers && !Providers.hasKey()) {
      if (global.Onboarding) global.Onboarding.show();
      else UI.snackbar('Сначала добавьте бесплатный API-ключ');
      return;
    }
    const ta = $('#input');
    const text = ta.value.trim();
    const chat = Store.ensureChat();
    if (!chat.model) chat.model = settings().model;
    const workspace = await Files.load(chat.id).catch(() => []);
    if (!text && !state.attachments.length && !workspace.length) return;
    let promptText = text || (state.attachments.length ? 'Опиши, что на изображении.' : 'Посмотри файлы в рабочей папке и скажи, что с ними можно сделать.');
    if (workspace.length) {
      promptText += `\n\n[Файлы в рабочей папке: ${workspace.map((f) => f.name).join(', ')}]`;
    }
    const model = modelById(currentModelId());
    if (state.attachments.length && model && !model.vision) {
      UI.snackbar(`Выберите модель с поддержкой изображений`, { action: 'Модели', onAction: openModelPicker });
      return;
    }
    const msg = {
      id: uid(),
      role: 'user',
      content: promptText,
      createdAt: Date.now(),
      model: currentModelId(),
      attachments: state.attachments.slice(),
      files: workspace.map((f) => ({ name: f.name, size: f.size })),
    };
    chat.messages.push(msg);
    if (!chat.messages.some((m) => m.role === 'assistant' && chat.messages.indexOf(m) < chat.messages.length - 1) && chat.title === 'Новый чат') {
      chat.title = titleFromChat(chat);
    }
    chat.updatedAt = Date.now();
    resetComposer();
    state.stick = true;
    Renderer.thread();
    Renderer.sidebar();
    Renderer.header();
    Store.save();
    await generate(chat);
  }

  function appendOrUpdateStreaming(msg, chat) {
    const thread = $('#thread');
    const existing = thread.querySelector(`[data-msg="${cssEsc(msg.id)}"]`);
    if (existing) { existing.outerHTML = messageHTML(msg, { streaming: true }); return thread.querySelector(`[data-msg="${cssEsc(msg.id)}"]`); }
    const tmp = document.createElement('div');
    tmp.innerHTML = messageHTML(msg, { streaming: true });
    const node = tmp.firstElementChild;
    thread.appendChild(node);
    return node;
  }

  function cssEsc(s) {
    if (global.CSS && CSS.escape) return CSS.escape(s);
    return String(s).replace(/"/g, '\\"');
  }

  /* ---------- rate-limit waiting ---------- */

  function retryNoteHTML(info, leftSec) {
    const name = esc(info.provider || 'сервис');
    if (leftSec > 0) {
      return `<span class="retry-note__pulse"></span>Лимит ${name}: жду ${leftSec} с и повторю автоматически. Можно остановить.`;
    }
    return `<span class="retry-note__pulse"></span>Лимит ${name}: повторяю запрос…`;
  }

  function paintRetry(msg) {
    const cur = state.current;
    if (!cur || cur.msg !== msg || !cur.el || !cur.el.isConnected) return;
    const body = cur.el.querySelector('.msg__body');
    if (!body) return;
    let el = body.querySelector('.retry-note');
    if (!msg.retry) {
      if (el) el.remove();
      return;
    }
    const left = Math.max(0, Math.ceil((msg.retry.until - Date.now()) / 1000));
    if (!el) {
      el = document.createElement('div');
      el.className = 'retry-note';
      body.appendChild(el);
    }
    el.innerHTML = retryNoteHTML(msg.retry, left);
    if (state.stick) scrollToBottom(false);
  }

  function setRetryStatus(msg, info) {
    msg.retry = info ? { ...info, until: info.until || (Date.now() + (info.delayMs || 0)) } : null;
    paintRetry(msg);
    if (state.retryTimer) {
      clearInterval(state.retryTimer);
      state.retryTimer = null;
    }
    if (!msg.retry) return;
    state.retryTimer = setInterval(() => {
      const cur = state.current;
      if (!cur || cur.msg !== msg || !msg.retry) {
        clearInterval(state.retryTimer);
        state.retryTimer = null;
        return;
      }
      if (Date.now() > msg.retry.until + 1500) {
        msg.retry = null;
        paintRetry(msg);
        clearInterval(state.retryTimer);
        state.retryTimer = null;
        return;
      }
      paintRetry(msg);
    }, 500);
  }

  function patchStreaming() {
    const cur = state.current;
    if (!cur || !cur.el || !cur.el.isConnected) return;
    const msg = cur.msg;
    const body = cur.el.querySelector('.msg__body');
    if (!body) return;
    let mdEl = body.querySelector('.md');
    let reasoning = body.querySelector('.reasoning');
    const thinking = body.querySelector('.thinking');

    if (msg.reasoning && settings().showReasoning && !reasoning) {
      const wrap = document.createElement('div');
      wrap.innerHTML = reasoningHTML(msg, true);
      reasoning = wrap.firstElementChild;
      body.insertBefore(reasoning, mdEl || body.firstChild);
    }
    if (reasoning) {
      const rmd = reasoning.querySelector('.reasoning__body .md');
      if (rmd && msg.reasoning !== rmd.__src) { rmd.innerHTML = mdHTML(msg.reasoning); rmd.__src = msg.reasoning; }
      const words = (msg.reasoning || '').trim().split(/\s+/).filter(Boolean).length;
      const meta = reasoning.querySelector('.reasoning__meta');
      if (meta) meta.textContent = words ? '· ' + words + ' ' + plural(words, 'слово', 'слова', 'слов') : '';
    }
    if (msg.content) {
      if (thinking) thinking.remove();
      if (!mdEl) {
        mdEl = document.createElement('div');
        mdEl.className = 'md';
        body.appendChild(mdEl);
      }
      mdEl.innerHTML = mdHTML(msg.content) + '<span class="caret"></span>';
    } else if (!thinking && !msg.reasoning) {
      body.insertAdjacentHTML('beforeend', `<div class="thinking"><span class="thinking__dots"><i></i><i></i><i></i></span>Готовит ответ…</div>`);
    }
    if (state.stick) scrollToBottom(false);
    updateScrollButton();
  }

  function schedulePaint() {
    if (state.paintQueued) return;
    state.paintQueued = true;
    requestAnimationFrame(() => { state.paintQueued = false; patchStreaming(); });
  }

  function scheduleAgentPaint() {
    if (state.paintQueued) return;
    state.paintQueued = true;
    requestAnimationFrame(() => { state.paintQueued = false; agentPaint(); });
  }

  function agentPaint() {
    const cur = state.current;
    if (!cur || !cur.el || !cur.el.isConnected) return;
    const msg = cur.msg;
    const body = cur.el.querySelector('.msg__body');
    if (!body) return;
    const thinking = body.querySelector('.thinking');
    if (thinking) thinking.remove();

    if (msg.reasoning && settings().showReasoning) {
      let reasoning = body.querySelector('.reasoning');
      if (!reasoning) {
        const tmp = document.createElement('div');
        tmp.innerHTML = reasoningHTML(msg, true);
        reasoning = tmp.firstElementChild;
        body.insertBefore(reasoning, body.firstChild);
      }
      const rmd = reasoning.querySelector('.reasoning__body .md');
      if (rmd && msg.reasoning !== rmd.__src) { rmd.innerHTML = mdHTML(msg.reasoning); rmd.__src = msg.reasoning; }
      const words = (msg.reasoning || '').trim().split(/\s+/).filter(Boolean).length;
      const meta = reasoning.querySelector('.reasoning__meta');
      if (meta) meta.textContent = words ? '· ' + words + ' ' + plural(words, 'слово', 'слова', 'слов') : '';
    }

    (msg.parts || []).forEach((part) => {
      if (part.type === 'text') {
        let node = body.querySelector(`[data-part="${cssEsc(part.id)}"]`);
        if (!node) {
          const tmp = document.createElement('div');
          tmp.innerHTML = partHTML(part, msg.streaming);
          node = tmp.firstElementChild;
          body.appendChild(node);
          node.__src = part.text;
        } else if (msg.streaming && part.text !== node.__src) {
          node.innerHTML = mdHTML(part.text || '') + (part.done === false ? '<span class="caret"></span>' : '');
          node.__src = part.text;
        }
      } else if (part.type === 'tool') {
        const sig = JSON.stringify([part.status, part.stdout, part.stderr, part.result, part.error, part.files, part.ms, part.note, part.open, part.meta, part.sources, part.preview]);
        const node = body.querySelector(`[data-step="${cssEsc(part.id)}"]`);
        if (!node) {
          const tmp = document.createElement('div');
          tmp.innerHTML = stepCardHTML(part);
          const fresh = tmp.firstElementChild;
          fresh.__sig = sig;
          body.appendChild(fresh);
        } else if (node.__sig !== sig) {
          const tmp = document.createElement('div');
          tmp.innerHTML = stepCardHTML(part);
          const fresh = tmp.firstElementChild;
          fresh.__sig = sig;
          node.replaceWith(fresh);
        }
      }
    });

    const liveSources = collectSources(msg.parts);
    let sourcesNode = body.querySelector('.sources');
    if (liveSources.length) {
      const html = sourcesHTML(liveSources);
      if (!sourcesNode) body.insertAdjacentHTML('beforeend', html);
      else if (sourcesNode.__count !== liveSources.length || sourcesNode.__sig !== liveSources.map((s) => s.url).join('|')) {
        const tmp = document.createElement('div');
        tmp.innerHTML = html;
        sourcesNode.replaceWith(tmp.firstElementChild);
      }
      sourcesNode = body.querySelector('.sources');
      if (sourcesNode) {
        sourcesNode.__count = liveSources.length;
        sourcesNode.__sig = liveSources.map((s) => s.url).join('|');
        const thinking = body.querySelector('.thinking');
        if (thinking) body.insertBefore(sourcesNode, thinking);
        else body.appendChild(sourcesNode);
      }
    } else if (sourcesNode) {
      sourcesNode.remove();
    }

    if (msg.streaming && !(msg.parts || []).some((p) => p.type === 'text' && p.text) && !body.querySelector('.thinking')) {
      const running = (msg.parts || []).some((p) => p.type === 'tool' && p.status === 'running');
      if (!running) {
        body.insertAdjacentHTML('beforeend', `<div class="thinking"><span class="thinking__dots"><i></i><i></i><i></i></span>Готовит ответ…</div>`);
      }
    }
    if (state.stick) scrollToBottom(false);
    updateScrollButton();
  }

  async function generate(chat) {
    if (state.streaming) return;
    const modelId = chat.model || settings().model;
    const modelInfo = modelById(modelId);
    const placeholder = {
      id: uid(),
      role: 'assistant',
      content: '',
      reasoning: '',
      parts: [],
      model: modelId,
      createdAt: Date.now(),
      streaming: true,
    };
    chat.messages.push(placeholder);
    state.streaming = true;
    state.controller = new AbortController();
    state.current = { msg: placeholder, el: null };
    state.stick = true;
    $('#thread').querySelector('.hero')?.remove();
    const el = appendOrUpdateStreaming(placeholder, chat);
    state.current.el = el;
    Renderer.sendButton();
    Renderer.header();
    Renderer.composerMeta();
    scrollToBottom(false);
    const history = chat.messages.slice(0, -1);
    const wantsTools = !!settings().interpreter || !!settings().search;
    const useAgent = wantsTools && !(modelInfo && modelInfo.tools === false);

    try {
      if (useAgent) {
        const engine = settings().interpreter ? await Sandbox.pick() : 'web';
        const tools = []
          .concat(settings().interpreter ? Sandbox.tools(engine) : [])
          .concat(settings().search && global.Search ? Search.tools() : []);
        const res = await Agent.run({
          chat,
          model: modelId,
          modelInfo: modelInfo || {},
          history,
          tools,
          systemPrompt: Agent.systemPrompt(settings().systemPrompt, {
            search: !!settings().search,
            interpreter: !!settings().interpreter,
          }),
          maxSteps: settings().agentSteps || 6,
          signal: state.controller.signal,
          confirmExtended,
          onPart: () => scheduleAgentPaint(),
          onDelta: () => {
            if (placeholder.retry) setRetryStatus(placeholder, null);
            scheduleAgentPaint();
          },
          onPartUpdate: () => scheduleAgentPaint(),
          onReasoning: (text) => {
            if (placeholder.retry) setRetryStatus(placeholder, null);
            placeholder.reasoning = text;
            scheduleAgentPaint();
          },
          onRetry: (info) => setRetryStatus(placeholder, info),
        });
        placeholder.parts = res.parts || [];
        placeholder.content = res.content || '';
        placeholder.reasoning = res.reasoning || placeholder.reasoning;
        placeholder.usage = res.usage || placeholder.usage;
        placeholder.elapsed = res.elapsed || 0;
        placeholder.aborted = !!res.aborted;
        placeholder.steps = res.steps || 0;
        placeholder.contextDropped = res.contextDropped || 0;
        placeholder.engine = engine;
        placeholder.streaming = false;
        if (!placeholder.content && !placeholder.parts.length) {
          if (placeholder.aborted) {
            chat.messages = chat.messages.filter((m) => m !== placeholder);
            el.remove();
            UI.snackbar('Генерация остановлена');
          } else {
            placeholder.error = 'Модель вернула пустой ответ. Попробуйте другую модель или переформулируйте запрос.';
          }
        }
        if (placeholder.aborted && placeholder.content) placeholder.error = null;
      } else {
        const messages = API.buildMessages(history, settings().systemPrompt, { modelInfo, maxTokens: settings().maxTokens });
        const res = await API.chat({
          model: modelId,
          messages,
          signal: state.controller.signal,
          stream: settings().streaming !== false,
          onDelta: (d) => {
            if (placeholder.retry) setRetryStatus(placeholder, null);
            placeholder.content += d;
            schedulePaint();
          },
          onReasoning: (d) => {
            if (placeholder.retry) setRetryStatus(placeholder, null);
            placeholder.reasoning += d;
            schedulePaint();
          },
          onUsage: (u) => { placeholder.usage = u; },
          onRetry: (info) => setRetryStatus(placeholder, info),
        });
        placeholder.streaming = false;
        placeholder.content = res.content != null ? res.content : placeholder.content;
        placeholder.reasoning = res.reasoning || placeholder.reasoning;
        placeholder.usage = res.usage || placeholder.usage;
        placeholder.elapsed = res.elapsed || 0;
        placeholder.ttft = res.ttft || 0;
        placeholder.aborted = !!res.aborted;
        if (!placeholder.content && !placeholder.reasoning) {
          if (placeholder.aborted) {
            chat.messages = chat.messages.filter((m) => m !== placeholder);
            el.remove();
            UI.snackbar('Генерация остановлена');
          } else {
            placeholder.error = 'Модель вернула пустой ответ. Попробуйте другую модель или переформулируйте запрос.';
          }
        }
        if (placeholder.aborted && (placeholder.content || placeholder.reasoning)) {
          placeholder.error = null;
        }
      }
    } catch (err) {
      placeholder.streaming = false;
      placeholder.error = err && err.message ? err.message : 'Неизвестная ошибка';
      placeholder.status = err && err.status;
    } finally {
      placeholder.retry = null;
      if (state.retryTimer) {
        clearInterval(state.retryTimer);
        state.retryTimer = null;
      }
      if (state.current && state.current.msg === placeholder) {
        if (el.isConnected) {
          const finalHTML = messageHTML(placeholder, { streaming: false });
          const tmp = document.createElement('div');
          tmp.innerHTML = finalHTML;
          el.replaceWith(tmp.firstElementChild);
        }
      }
      state.current = null;
      state.streaming = false;
      state.controller = null;
      Renderer.sendButton();
      Renderer.composerMeta();
      Renderer.sidebar();
      Renderer.header();
      updateFilesButton();
      Store.save(true);
      if (placeholder.error) scrollToBottom(false, true);
    }
  }

  function stopGeneration() {
    if (state.controller) {
      try { state.controller.abort(); } catch (e) {}
    }
  }

  /* ============================================================
     Message actions
     ============================================================ */
  function msgById(id) {
    const chat = Store.activeChat();
    if (!chat) return null;
    return chat.messages.find((m) => m.id === id) || null;
  }

  async function copyText(text) {
    if (!text) return;
    if (native) {
      try { native.postMessage({ type: 'copy', text: text }); UI.snackbar('Скопировано'); return; } catch (e) { /* fallback */ }
    }
    try {
      await navigator.clipboard.writeText(text);
      UI.snackbar('Скопировано');
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); UI.snackbar('Скопировано'); } catch (err) { UI.snackbar('Не удалось скопировать'); }
      ta.remove();
    }
  }

  async function regenerate(msgId) {
    if (state.streaming) { UI.snackbar('Сначала остановите генерацию'); return; }
    const chat = Store.activeChat();
    if (!chat) return;
    let idx = msgId ? chat.messages.findIndex((m) => m.id === msgId) : -1;
    if (idx < 0) {
      // last assistant
      for (let i = chat.messages.length - 1; i >= 0; i--) {
        if (chat.messages[i].role === 'assistant') { idx = i; break; }
      }
    }
    if (idx < 0) return;
    if (chat.messages[idx].role === 'assistant') chat.messages.splice(idx, 1);
    else return;
    // drop anything after (usually nothing)
    chat.messages.splice(idx);
    Renderer.thread();
    Store.save();
    await generate(chat);
  }

  async function editMessage(msgId) {
    if (state.streaming) return;
    const chat = Store.activeChat();
    if (!chat) return;
    const idx = chat.messages.findIndex((m) => m.id === msgId);
    if (idx < 0) return;
    const msg = chat.messages[idx];
    const ta = $('#input');
    ta.value = msg.content || '';
    state.attachments = (msg.attachments || []).slice();
    renderAttachments();
    autoGrow();
    Renderer.sendButton();
    Renderer.composerMeta();
    chat.messages.splice(idx);
    Renderer.thread();
    Store.save();
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
    scrollToBottom(false, true);
  }

  function deleteMessage(msgId) {
    const chat = Store.activeChat();
    if (!chat) return;
    const idx = chat.messages.findIndex((m) => m.id === msgId);
    if (idx < 0) return;
    const backup = chat.messages[idx];
    chat.messages.splice(idx, 1);
    Renderer.thread();
    Store.save();
    UI.snackbar('Сообщение удалено', {
      action: 'Отменить',
      onAction: () => {
        chat.messages.splice(Math.min(idx, chat.messages.length), 0, backup);
        Renderer.thread();
        Store.save();
      },
    });
  }

  function toggleReasoning(btn) {
    const card = btn.closest('.reasoning');
    if (!card) return;
    card.classList.toggle('is-open');
    card.dataset.userToggled = '1';
  }

  /* ============================================================
     Chat management
     ============================================================ */
  function newChat() {
    if (state.streaming) stopGeneration();
    const chat = Store.activeChat();
    if (chat && !chat.messages.length) {
      $('#input').focus();
      return;
    }
    Store.state.activeChatId = null;
    Store.save();
    Renderer.all();
    closeDrawer();
    setTimeout(() => $('#input').focus(), 60);
  }

  function selectChat(id) {
    if (state.streaming) stopGeneration();
    const chat = Store.getChat(id);
    if (!chat) return;
    Store.state.activeChatId = id;
    Store.save();
    state.search = '';
    const s = $('#search');
    if (s) s.value = '';
    Renderer.all();
    closeDrawer();
  }

  async function deleteChat(id) {
    const chat = Store.getChat(id);
    if (!chat) return;
    const ok = await UI.confirm({ title: 'Удалить чат?', text: `«${chat.title}» будет удалён без возможности восстановить.`, confirmText: 'Удалить', danger: true });
    if (!ok) return;
    Store.deleteChat(id);
    Renderer.all();
    UI.snackbar('Чат удалён');
  }

  async function renameChat(id) {
    const chat = Store.getChat(id);
    if (!chat) return;
    const val = await UI.prompt({ title: 'Название чата', label: 'Заголовок', value: chat.title, confirmText: 'Сохранить' });
    if (val == null) return;
    Store.renameChat(id, val);
    Renderer.all();
  }

  function clearChat(id) {
    const chat = Store.getChat(id);
    if (!chat) return;
    chat.messages = [];
    chat.title = 'Новый чат';
    Store.save();
    Renderer.all();
    UI.snackbar('Чат очищен');
  }

  function chatMenu(anchor, id) {
    const chat = Store.getChat(id);
    if (!chat) return;
    UI.menu(anchor, [
      { label: 'Переименовать', icon: 'pencil', action: () => renameChat(id) },
      { label: 'Экспорт в Markdown', icon: 'download', action: () => exportChat(chat) },
      { label: 'Очистить', icon: 'refresh', action: () => clearChat(id) },
      { sep: true },
      { label: 'Удалить', icon: 'trash', danger: true, action: () => deleteChat(id) },
    ], { alignRight: true });
  }

  /* ============================================================
     Export / import
     ============================================================ */
  function downloadFile(name, content, mime) {
    if (native) {
      try { native.postMessage({ type: 'saveFile', name: name, content: content, mime: mime || 'text/plain' }); return; } catch (e) {}
    }
    const blob = new Blob([content], { type: (mime || 'text/plain') + ';charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  function chatToMarkdown(chat) {
    const lines = [`# ${chat.title}`, ''];
    const model = chat.model || settings().model;
    lines.push(`_${modelName(model)} · ${new Date(chat.createdAt).toLocaleString('ru-RU')}_`, '');
    chat.messages.forEach((m) => {
      if (m.role === 'user') {
        lines.push('## Вы', '', m.content || '', '');
        (m.attachments || []).forEach((a) => lines.push(`![${a.name || 'изображение'}](вложение)`, ''));
      } else {
        lines.push(`## ${CFG.assistant} · ${modelName(m.model)}`, '');
        if (m.reasoning) lines.push('<details><summary>Размышления</summary>', '', m.reasoning, '', '</details>', '');
        lines.push(m.content || (m.error ? `> Ошибка: ${m.error}` : ''), '');
      }
    });
    lines.push('---', '', `_Создано в ${CFG.name}_`);
    return lines.join('\n');
  }

  function exportChat(chat) {
    const c = chat || Store.activeChat();
    if (!c || !c.messages.length) { UI.snackbar('В чате пока нечего экспортировать'); return; }
    const safe = (c.title || 'chat').replace(/[\\/:*?"<>|]+/g, '-').slice(0, 60);
    downloadFile(`${safe}.md`, chatToMarkdown(c), 'text/markdown');
    UI.snackbar('Markdown сохранён');
  }

  function exportMenu(anchor) {
    UI.menu(anchor, [
      { label: 'Чат в Markdown', icon: 'file', action: () => exportChat() },
      { label: 'Чат в JSON', icon: 'code', action: () => {
        const c = Store.activeChat();
        if (!c) { UI.snackbar('Нет активного чата'); return; }
        downloadFile(`${(c.title || 'chat').slice(0, 50)}.json`, JSON.stringify(c, null, 2), 'application/json');
      } },
      { label: 'Скопировать чат', icon: 'clipboard', action: () => {
        const c = Store.activeChat();
        if (c) copyText(chatToMarkdown(c));
      } },
      { sep: true },
      { label: 'Скачать все чаты', icon: 'download', action: exportAll },
      { label: 'Импортировать…', icon: 'upload', action: importFile },
    ], { alignRight: true });
  }

  function exportAll() {
    downloadFile('ai-chat-export.json', JSON.stringify(Store.exportAll(), null, 2), 'application/json');
    UI.snackbar('Экспорт готов');
  }

  function importFile() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'application/json,.json';
    input.addEventListener('change', () => {
      const file = input.files && input.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const data = JSON.parse(String(reader.result));
          const n = Store.importAll(data);
          Renderer.all();
          UI.snackbar(`Импортировано чатов: ${n}`);
        } catch (e) {
          UI.snackbar('Не удалось прочитать файл');
        }
      };
      reader.readAsText(file);
    });
    input.click();
  }

  /* ============================================================
     Files panel
     ============================================================ */
  async function downloadNamedFile(name) {
    const chat = Store.activeChat();
    if (!chat || !name) return;
    const files = await Files.load(chat.id);
    const file = files.find((f) => f.name === name);
    if (file) Files.download(chat.id, file);
    else UI.snackbar('Файл не найден в рабочей папке');
  }

  async function updateFilesButton() {
    const btn = $('#filesBtn');
    if (!btn) return;
    const chat = Store.activeChat();
    let files = [];
    try { files = chat ? await Files.load(chat.id) : []; } catch (e) { files = []; }
    btn.hidden = false;
    state.workspaceFiles = files.length;
    if (!state.streaming) Renderer.sendButton();
    const badge = $('#filesBadge');
    if (badge) {
      badge.hidden = !files.length;
      badge.textContent = files.length ? String(files.length) : '';
    }
  }

  function filePreview(file) {
    if (Files.isImage(file)) {
      UI.lightbox(Files.url(Store.activeChat()?.id, file));
      return;
    }
    if (Files.isPdf(file)) {
      global.open(Files.url(Store.activeChat()?.id, file), '_blank', 'noopener');
      return;
    }
    if (Files.isText(file)) {
      Files.text(file, 100000).then((text) => {
        const node = UI.el(`<div class="dialog dialog--wide">
          <div class="sheet__head"><div class="sheet__titles"><div class="sheet__title">${esc(file.name)}</div><div class="sheet__sub">${esc(Files.human(file.size))}</div></div><button class="icon-btn" data-act="close" aria-label="Закрыть">${ic('close', 20)}</button></div>
          <div class="sheet__body"><pre class="step__out filepreview">${esc(text)}</pre></div>
        </div>`);
        const close = UI.openOverlay(node);
        node.querySelector('[data-act="close"]').addEventListener('click', close);
      });
      return;
    }
    UI.snackbar('Предпросмотра нет — можно скачать файл');
  }

  function openFiles() {
    const chat = Store.activeChat();
    const node = UI.el(`<div class="dialog dialog--wide">
      <div class="sheet__head">
        <div class="sheet__titles"><div class="sheet__title">Рабочая папка</div><div class="sheet__sub" id="fpSub">Файлы этого чата · /mnt/data</div></div>
        <button class="icon-btn" data-act="close" aria-label="Закрыть">${ic('close', 20)}</button>
      </div>
      <div class="sheet__body"><div id="fpList" class="filelist"></div></div>
      <div class="sheet__footer">
        <button class="btn btn--text" data-act="upload">${ic('upload', 18)} Загрузить</button>
        <span class="spacer"></span>
        <button class="btn btn--tonal" data-act="zip">${ic('download', 18)} Скачать всё</button>
      </div>
    </div>`);
    const close = UI.openOverlay(node);
    const list = node.querySelector('#fpList');

    async function render() {
      if (!chat) {
        list.innerHTML = '<div class="model-list-empty">Начните чат, чтобы получить рабочую папку.</div>';
        return;
      }
      const files = await Files.load(chat.id);
      node.querySelector('#fpSub').textContent = files.length ? `${files.length} ${plural(files.length, 'файл', 'файла', 'файлов')} · /mnt/data` : 'Папка пуста · /mnt/data';
      if (!files.length) {
        list.innerHTML = `<div class="model-list-empty">Пока пусто. Попросите модель сделать файл или загрузите свой — код в песочнице увидит его в /mnt/data.</div>`;
        return;
      }
      list.innerHTML = files.map((f) => `<div class="filerow" data-name="${esc(f.name)}">
        <span class="filerow__icon">${Files.isImage(f) ? ic('image', 18) : ic('file', 18)}</span>
        <span class="filerow__text"><span class="filerow__name">${esc(f.name)}</span><span class="filerow__meta">${esc(Files.human(f.size))}${f.source === 'upload' ? ' · загружен' : ''}</span></span>
        <button class="icon-btn" data-file-act="preview" title="Открыть">${ic('external', 17)}</button>
        <button class="icon-btn" data-file-act="download" title="Скачать">${ic('download', 17)}</button>
        <button class="icon-btn" data-file-act="delete" title="Удалить">${ic('trash', 17)}</button>
      </div>`).join('');
    }

    list.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-file-act]');
      if (!btn || !chat) return;
      const row = btn.closest('[data-name]');
      const name = row.getAttribute('data-name');
      const files = await Files.load(chat.id);
      const file = files.find((f) => f.name === name);
      if (!file) return;
      const act = btn.getAttribute('data-file-act');
      if (act === 'preview') filePreview(file);
      if (act === 'download') Files.download(chat.id, file);
      if (act === 'delete') {
        await Files.remove(chat.id, name);
        render();
        updateFilesButton();
        Renderer.thread();
      }
    });

    node.querySelector('[data-act="close"]').addEventListener('click', close);
    node.querySelector('[data-act="upload"]').addEventListener('click', () => {
      const input = document.createElement('input');
      input.type = 'file';
      input.multiple = true;
      input.addEventListener('change', async () => {
        if (!chat) return;
        for (const file of Array.from(input.files || [])) {
          try { await Files.addUpload(chat.id, file); } catch (err) { UI.snackbar(err.message || 'Не удалось добавить файл'); }
        }
        render();
        updateFilesButton();
        Renderer.thread();
      });
      input.click();
    });
    node.querySelector('[data-act="zip"]').addEventListener('click', () => Files.downloadAll(chat && chat.id));
    render();
  }

  /* Manual run of a code block from an answer. */

  /** Asks the user before a browser-limit job is sent to the server. */
  function confirmExtended(reason, left) {
    const quota = left === Infinity
      ? 'Лимит снят кодом разблокировки.'
      : 'Осталось сегодня: ' + left + ' из 10.';
    return UI.confirm({
      title: 'Нужен расширенный режим',
      text: reason.charAt(0).toUpperCase() + reason.slice(1) + '. Выполнить этот код на сервере? До 60 секунд, 400 МБ памяти, любые pip-пакеты и файлы до 50 МБ. ' + quota,
      confirmText: 'Да, выполнить',
      cancelText: 'Прервать',
    });
  }

  async function runCodeBlock(btn) {
    if (state.manualRun) { UI.snackbar('Код уже выполняется'); return; }
    const block = btn.closest('.codeblock');
    const codeEl = block && block.querySelector('code');
    if (!codeEl) return;
    const lang = String(btn.getAttribute('data-run-code') || 'python').toLowerCase();
    const code = codeEl.textContent || '';
    if (!code.trim()) return;
    const chat = Store.ensureChat();
    state.manualRun = true;
    btn.disabled = true;
    btn.textContent = 'Выполняю…';
    const part = {
      id: uid(), type: 'tool', tool: /bash|sh|shell|zsh/.test(lang) ? 'run_shell' : 'run_python',
      args: { code }, code, status: 'running', startedAt: Date.now(),
      stdout: '', stderr: '', result: '', error: '', files: [], meta: '',
    };
    const msg = { id: uid(), role: 'assistant', content: '', parts: [part], model: currentModelId(), createdAt: Date.now() };
    chat.messages.push(msg);
    Renderer.thread();
    let declined = false;
    try {
      if (part.tool === 'run_shell') {
        if (Sandbox.Remote.state !== 'up') await Sandbox.Remote.probe(20000);
        if (Sandbox.Remote.state !== 'up') throw new Error('Shell доступен только на серверной песочнице, а она сейчас недоступна.');
        const data = await Sandbox.execTool('run_shell', { command: code }, { chatId: chat.id });
        part.stdout = data.text || '';
        part.status = 'done';
      } else {
        const files = await Files.forSandbox(chat.id);
        const res = await Sandbox.runSmart(code, {
          files,
          onStatus: (phase, detail) => { part.meta = detail || phase; Renderer.thread(); },
          confirmExtended,
        });
        await Files.syncFromSandbox(chat.id, res.files);
        const saved = await Files.peek(chat.id);
        declined = !!res.declined;
        part.stdout = res.stdout || '';
        part.stderr = res.stderr || '';
        part.result = res.result || '';
        part.error = res.error || '';
        part.ms = res.ms || 0;
        part.engine = res.engine || '';
        part.note = res.note || '';
        part.files = (res.files || []).filter((f) => f && f.name).map((f) => {
          const hit = saved.find((x) => x.name === f.name);
          return { name: f.name, size: f.size || (hit && hit.size) || 0 };
        });
        part.status = res.declined || res.ok !== false ? 'done' : 'error';
      }
    } catch (err) {
      part.status = 'error';
      part.error = String(err.message || err);
    } finally {
      state.manualRun = false;
      if (btn.isConnected) { btn.disabled = false; btn.textContent = 'Выполнить'; }
      Store.save(true);
      Renderer.thread();
      updateFilesButton();
      UI.snackbar(declined ? 'Выполнение прервано' : part.status === 'error' ? 'Код завершился с ошибкой' : 'Код выполнен', { action: 'Файлы', onAction: openFiles });
    }
  }

  /* ============================================================
     Dialogs
     ============================================================ */
  function openModelPicker() {
    UI.modelPicker({
      selectedId: currentModelId(),
      onSelect: (m) => {
        setModel(m.id);
        const m2 = modelById(m.id);
        if (m2) UI.snackbar(`Модель: ${m2.name}`);
      },
    });
  }

  function openSettings() {
    UI.settingsSheet({});
  }

  function openPalette() {
    const items = [];
    items.push({ group: 'Действия', label: 'Новый чат', icon: 'edit', sub: '⌘N', run: newChat });
    items.push({ group: 'Действия', label: 'Выбрать модель', icon: 'bolt', sub: modelName(currentModelId()), run: openModelPicker });
    items.push({ group: 'Действия', label: 'Настройки', icon: 'tune', sub: '⌘,', run: openSettings });
    items.push({ group: 'Действия', label: isDark() ? 'Светлая тема' : 'Тёмная тема', icon: isDark() ? 'sun' : 'moon', run: cycleTheme });
    items.push({ group: 'Действия', label: 'Свернуть / показать панель', icon: 'panel-left', sub: '⌘B', run: toggleSidebar });
    items.push({ group: 'Действия', label: 'Экспорт чата в Markdown', icon: 'download', sub: '⌘E', run: () => exportChat() });
    items.push({ group: 'Действия', label: 'Скачать все чаты', icon: 'download', run: exportAll });
    Store.state.chats.slice(0, 8).forEach((c) => {
      items.push({ group: 'Чаты', label: c.title, icon: 'message', sub: new Date(c.updatedAt).toLocaleDateString('ru-RU'), run: () => selectChat(c.id) });
    });
    state.models.slice(0, 20).forEach((m) => {
      items.push({
        group: 'Модели',
        label: m.name,
        icon: 'cpu',
        sub: m.id === currentModelId() ? 'выбрана' : (m.context ? fmt(m.context) + ' контекст' : ''),
        run: () => setModel(m.id),
      });
    });
    UI.palette({ items });
  }

  /* ============================================================
     Sidebar / drawer
     ============================================================ */
  function isMobile() { return global.innerWidth <= 860; }

  function toggleSidebar() {
    if (isMobile()) {
      $('#app').classList.toggle('drawer-open');
      return;
    }
    const next = !$('#app').classList.contains('sidebar-collapsed');
    $('#app').classList.toggle('sidebar-collapsed', next);
    Store.set({ sidebarCollapsed: next });
  }
  function openDrawer() { $('#app').classList.add('drawer-open'); }
  function closeDrawer() { $('#app').classList.remove('drawer-open'); }

  /* ============================================================
     Event wiring
     ============================================================ */
  function bind() {
    refreshLocalLlmStatus();
    setInterval(refreshLocalLlmStatus, 5000);
    document.addEventListener('click', (e) => {
      const actionEl = e.target.closest('[data-action]');
      const chatItem = e.target.closest('[data-chat-id]');
      const moreBtn = e.target.closest('[data-chat-more]');
      if (moreBtn) {
        e.preventDefault();
        e.stopPropagation();
        chatMenu(moreBtn, moreBtn.getAttribute('data-chat-more'));
        return;
      }
      if (chatItem && !actionEl) {
        selectChat(chatItem.getAttribute('data-chat-id'));
        return;
      }
      if (!actionEl) return;
      const act = actionEl.dataset.action;
      const msgId = actionEl.closest('[data-msg]')?.dataset.msg;
      switch (act) {
        case 'new-chat': newChat(); break;
        case 'open-models': openModelPicker(); break;
        case 'open-settings': openSettings(); break;
        case 'open-palette': openPalette(); break;
        case 'toggle-theme': cycleTheme(); break;
        case 'toggle-sidebar': toggleSidebar(); break;
        case 'open-drawer': openDrawer(); break;
        case 'close-drawer': closeDrawer(); break;
        case 'export-menu': exportMenu(actionEl); break;
        case 'clear-search': {
          state.search = '';
          $('#search').value = '';
          Renderer.sidebar();
          break;
        }
        case 'open-files': openFiles(); break;
        case 'toggle-search': {
          const next = !settings().search;
          Store.set({ search: next });
          applySettings({ search: next });
          UI.snackbar(next ? 'Веб-поиск включён' : 'Веб-поиск выключен');
          break;
        }
        case 'toggle-local-llm': {
          toggleLocalLlm();
          break;
        }
        case 'toggle-step': {
          const step = actionEl.closest('[data-step]');
          if (!step) break;
          const chat = Store.activeChat();
          const sid = step.getAttribute('data-step');
          if (chat) {
            chat.messages.some((m) => (m.parts || []).some((p) => {
              if (p.id !== sid) return false;
              p.open = !step.classList.contains('is-open');
              return true;
            }));
            Store.save();
          }
          step.classList.toggle('is-open');
          break;
        }
        case 'download-file': downloadNamedFile(actionEl.getAttribute('data-file')); break;
        case 'attach': $('#fileInput').click(); break;
        case 'send': send(); break;
        case 'stop': stopGeneration(); break;
        case 'scroll-bottom': state.stick = true; scrollToBottom(true, true); break;
        case 'copy-msg': {
          const m = msgById(msgId);
          if (m) copyText(m.content || '');
          break;
        }
        case 'regenerate': regenerate(msgId); break;
        case 'edit-msg': editMessage(msgId); break;
        case 'delete-msg': deleteMessage(msgId); break;
        case 'toggle-reasoning': toggleReasoning(actionEl); break;
        case 'open-image': {
          const src = actionEl.dataset.src || actionEl.querySelector('img')?.src;
          if (src) UI.lightbox(src);
          break;
        }
        case 'remove-attachment': {
          state.attachments = state.attachments.filter((a) => a.id !== actionEl.dataset.attId);
          renderAttachments();
          Renderer.sendButton();
          break;
        }
        default: break;
      }
    });

    // suggestion chips
    document.addEventListener('click', (e) => {
      const sug = e.target.closest('[data-suggestion]');
      if (!sug) return;
      const ta = $('#input');
      ta.value = sug.getAttribute('data-suggestion');
      autoGrow();
      Renderer.sendButton();
      Renderer.composerMeta();
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
      scrollToBottom(false, true);
    });

    // chat list keyboard
    $('#chatlist').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const item = e.target.closest('[data-chat-id]');
      if (!item) return;
      e.preventDefault();
      selectChat(item.getAttribute('data-chat-id'));
    });

    // code blocks: copy and run (delegated)
    $('#thread').addEventListener('click', (e) => {
      const runBtn = e.target.closest('.codeblock__run');
      if (runBtn) { runCodeBlock(runBtn); return; }
      const copyBtn = e.target.closest('.codeblock__copy');
      if (!copyBtn) return;
      const code = copyBtn.closest('.codeblock').querySelector('code');
      if (code) {
        copyText(code.textContent).then(() => {
          const prev = copyBtn.innerHTML;
          copyBtn.innerHTML = `${ic('check', 13)} Готово`;
          setTimeout(() => { copyBtn.innerHTML = prev; }, 1400);
        });
      }
    });

    // links open externally
    $('#thread').addEventListener('click', (e) => {
      const a = e.target.closest('.md a');
      if (!a) return;
      const href = a.getAttribute('href');
      if (!href) return;
      e.preventDefault();
      if (native) {
        try { native.postMessage({ type: 'openExternal', url: new URL(href, location.href).href }); return; } catch (err) {}
      }
      global.open(href, '_blank', 'noopener');
    });

    // title editing
    const title = $('#chatTitle');
    title.addEventListener('change', () => {
      const chat = Store.activeChat();
      if (!chat) return;
      Store.renameChat(chat.id, title.value);
      Renderer.sidebar();
      document.title = (chat.title || CFG.name) + ' — ' + CFG.name;
    });
    title.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); title.blur(); }
      if (e.key === 'Escape') { title.value = Store.activeChat()?.title || 'Новый чат'; title.blur(); }
    });

    // search
    $('#search').addEventListener('input', (e) => {
      state.search = e.target.value;
      Renderer.sidebar();
    });
    $('#search').addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.target.value = ''; state.search = ''; Renderer.sidebar(); e.target.blur(); }
    });

    // composer
    const ta = $('#input');
    ta.addEventListener('input', () => { autoGrow(); Renderer.sendButton(); Renderer.composerMeta(); });
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        const sendWithEnter = settings().enterToSend || e.metaKey || e.ctrlKey;
        if (sendWithEnter) {
          e.preventDefault();
          if (!state.streaming && canSend()) send();
        }
      }
      if (e.key === 'Escape') { if (state.streaming) stopGeneration(); else ta.blur(); }
    });
    ta.addEventListener('paste', (e) => {
      const items = Array.from((e.clipboardData && e.clipboardData.items) || []);
      const files = items.filter((i) => i.type.startsWith('image/')).map((i) => i.getAsFile()).filter(Boolean);
      if (!files.length) return;
      e.preventDefault();
      files.forEach(addAttachment);
    });

    $('#fileInput').addEventListener('change', (e) => {
      addFiles(e.target.files);
      e.target.value = '';
    });

    // drag & drop
    let dragDepth = 0;
    const dz = $('#dropzone');
    const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
    document.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth++;
      dz.hidden = false;
      document.body.classList.add('dragging');
    });
    document.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
    document.addEventListener('dragleave', (e) => {
      if (!hasFiles(e)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) { dz.hidden = true; document.body.classList.remove('dragging'); }
    });
    document.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth = 0;
      dz.hidden = true;
      document.body.classList.remove('dragging');
      Array.from(e.dataTransfer.files || []).forEach((f) => {
        if (/^image\//.test(f.type)) addAttachment(f);
        else addFiles([f]);
      });
    });

    // scroll
    $('#scroll').addEventListener('scroll', () => {
      state.stick = nearBottom();
      Renderer.scrollShadow();
      updateScrollButton();
    }, { passive: true });

    // overlay scrim / drawer scrim
    document.querySelectorAll('[data-action="close-overlay"]').forEach((b) => b.addEventListener('click', () => UI.closeOverlay()));

    // global shortcuts
    document.addEventListener('keydown', (e) => {
      const meta = e.metaKey || e.ctrlKey;
      const inField = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target.tagName || '').toUpperCase());
      if (meta && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); return; }
      if (meta && e.key.toLowerCase() === 'n' && !e.shiftKey) { e.preventDefault(); newChat(); return; }
      if (meta && e.key === ',') { e.preventDefault(); openSettings(); return; }
      if (meta && e.key.toLowerCase() === 'b') { e.preventDefault(); toggleSidebar(); return; }
      if (meta && e.key.toLowerCase() === 'e' && !inField) { e.preventDefault(); exportChat(); return; }
      if (meta && e.key === 'Enter') { e.preventDefault(); if (!state.streaming && canSend()) send(); return; }
      if (e.key === 'Escape') {
        if (UI.overlayOpen()) return;
        if (state.streaming) { e.preventDefault(); stopGeneration(); return; }
        if ($('#app').classList.contains('drawer-open')) { closeDrawer(); return; }
        UI.closeMenu();
      }
    });

    // theme follows system
    if (global.matchMedia) {
      const mq = matchMedia('(prefers-color-scheme: dark)');
      const onChange = () => { if (settings().theme === 'system') { applyTheme(); Renderer.header(); } };
      if (mq.addEventListener) mq.addEventListener('change', onChange);
      else if (mq.addListener) mq.addListener(onChange);
    }

    // mobile: hide drawer when resizing up
    global.addEventListener('resize', () => {
      if (!isMobile()) closeDrawer();
      Renderer.scrollShadow();
    });

    global.addEventListener('store:error', () => UI.snackbar('Не удалось сохранить историю: на устройстве мало места'));
    global.addEventListener('beforeunload', () => Store.save(true));
    document.addEventListener('visibilitychange', () => { if (document.hidden) Store.save(true); });

    // keep scroll button fresh on content changes
    if (global.ResizeObserver) {
      const ro = new ResizeObserver(() => updateScrollButton());
      ro.observe($('#thread'));
    }
  }

  /* ============================================================
     Settings reaction
     ============================================================ */
  function applySettings(patch) {
    if (patch) Object.assign(settings(), patch);
    applyTheme();
    const root = document.documentElement;
    root.style.setProperty('--chat-size', (15.5 * (settings().fontScale || 1)).toFixed(2) + 'px');
    $('#app').classList.toggle('sidebar-collapsed', !!settings().sidebarCollapsed && !isMobile());
    Renderer.header();
    Renderer.composerMeta();
    Renderer.sendButton();
    if (patch && patch.model) {
      const chat = Store.activeChat();
      if (chat && !chat.messages.length) chat.model = patch.model;
      if (!chat || !chat.messages.length) Renderer.thread();
    }
    if (patch && patch.theme) Renderer.header();
  }

  function hardReset() {
    state.attachments = [];
    Store.state.activeChatId = null;
    applySettings({});
    Renderer.all();
    resetComposer();
    UI.snackbar('Всё удалено');
    if (global.Onboarding && global.Providers && !Providers.hasKey()) setTimeout(() => global.Onboarding.show(), 320);
    else loadModels(true);
  }

  /* ============================================================
     Boot
     ============================================================ */
  async function init() {
    try {
    global.__INIT_STEPS__ = 'hydrate';
    UI.Icons.hydrate(document);
    global.__INIT_STEPS__ = 'store';
    await Store.init();
    global.__INIT_STEPS__ = 'store-ok:' + !!Store.state;
    if (global.__GROQ_NATIVE__) document.body.classList.add('is-native');
    applySettings({});
    Renderer.all();
    bind();
    const ta = $('#input');
    autoGrow();
    Renderer.sendButton();
    Renderer.composerMeta();
    setTimeout(() => { if (!isMobile()) ta.focus(); }, 120);
    if (global.Providers && Providers.hasKey()) loadModels(false);
    else {
      state.models = global.Providers ? Providers.cachedModels(settings().provider) : FALLBACK_MODELS.slice();
      if (!state.models.length) state.models = FALLBACK_MODELS.slice();
      Renderer.header();
      if (global.Onboarding) setTimeout(() => global.Onboarding.show(), 220);
    }
    updateFilesButton();
    if (global.Sandbox && settings().interpreter) Sandbox.warmup();

    if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
    } catch (e) {
      global.__INIT_ERROR__ = String((e && e.message) || '') + ' || ' + String((e && e.stack) || e);
      console.error('INIT FAIL', global.__INIT_ERROR__);
      throw e;
    }
  }

  /* Developer helper used by the screenshot harness */
  function seedDemo() {
    const chat = Store.createChat('openai/gpt-oss-120b');
    chat.title = 'Дизайн чата и быстрый старт';
    chat.messages = [
      {
        id: uid(), role: 'user', createdAt: Date.now() - 120000,
        content: 'Привет! Помоги придумать, как оформить личный чат-клиент: хочу чисто, спокойно и без визуального шума. Нужны конкретные идеи по палитре, сетке и типографике.',
      },
      {
        id: uid(), role: 'assistant', createdAt: Date.now() - 110000, elapsed: 1450,
        model: 'openai/gpt-oss-120b',
        usage: { total_tokens: 842, completion_tokens: 512, completion_time: 1.42 },
        reasoning: 'Пользователь просит идеи по оформлению чата. Нужно дать конкретные рекомендации: нейтральные поверхности, один акцент, широкая колонка текста, крупные скругления у полей и аккуратные карточки инструментов.',
        content: `Отличная задача. Вот как я бы собрал **чистый чат-интерфейс**, чтобы он не выглядел как обычная админка.\n\n### 1. Цвет\nОставьте **один акцент** — синий или близкий к бренду. Все поверхности делайте нейтральными: белый холст, почти белая панель, светло-серые разделители.\n\n- \`primary\` — кнопка отправки и ссылки\n- \`surface\` — основной холст\n- \`surface-container-low\` — сайдбар и карточки инструментов\n- \`outline-variant\` — тонкие границы\n\n\`\`\`js\nconst accent = Palette.scheme('#4D6BFE', dark);\nroot.style.setProperty('--primary', accent.primary);\nroot.style.setProperty('--surface', accent.surface);\n\`\`\`\n\n### 2. Сетка\nКолонка сообщений — 720–780 px, поле ввода той же ширины. Воздух важнее украшений: 24–28 px между сообщениями и 12–16 px внутри карточек.\n\n### 3. Типографика\n| Роль | Размер | Начертание |\n| --- | --- | --- |\n| Заголовок | 28–32 px | 600 |\n| Текст | 15 px | 400 |\n| Подписи | 10–11 px | 500 |\n\n> Главное — сдержанность: один акцент, много воздуха и ритм отступов 8 px.\n\nЕсли хотите, могу набросать тёмную тему и состояния для инструментов.`,
      },
      {
        id: uid(), role: 'user', createdAt: Date.now() - 30000,
        content: 'А как сделать так, чтобы приложение не жрало ресурсы в фоне?',
      },
    ];
    Store.state.activeChatId = chat.id;
    Store.save(true);
    Renderer.all();
  }

  function sendText(text) {
    const ta = $('#input');
    ta.value = text;
    autoGrow();
    Renderer.sendButton();
    return send();
  }

  const App = {
    init, applySettings, setModel, loadModels, newChat, openModelPicker, openSettings, openPalette,
    exportAll, importFile, hardReset, seedDemo, applyTheme, state, Renderer, sendText, send,
    exportActiveChat: () => exportChat(),
    toggleSidebar,
    openFiles,
    runBlock: runCodeBlock,
    refreshModels: (force) => loadModels(force),
  };
  global.App = App;

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})(typeof globalThis !== 'undefined' ? globalThis : this);
