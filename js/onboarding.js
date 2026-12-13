/* First-run onboarding: the visitor brings a free key from one of the supported
   providers. Nothing is proxied through this site. */
(function (global) {
  'use strict';

  const cfg = global.APP_CONFIG || {};
  const ic = (name, size) => global.Icons.render(name, size);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let node = null;
  let busy = false;
  let providerId = 'groq';

  function el(html) {
    const t = document.createElement('template');
    t.innerHTML = html.trim();
    return t.content.firstElementChild;
  }

  function providers() {
    return global.Providers ? Providers.all() : [];
  }

  function show() {
    if (node) return;
    const st = global.Store && Store.state;
    if (!st) return;
    if (global.Providers && Providers.hasKey()) return;
    providerId = st.settings.provider || 'groq';

    node = el(`
      <div class="onboarding" role="dialog" aria-modal="true" aria-labelledby="onbTitle">
        <div class="onboarding__card" id="onbCard">
          <div class="onboarding__brand">
            <div class="brand-mark" aria-hidden="true">${ic('sparkles', 24)}</div>
            <div>
              <div class="onboarding__brand-name">${esc(cfg.name || 'AI Chat')}</div>
              <div class="onboarding__brand-sub">${esc(cfg.sub || 'чат с нейросетью')}</div>
            </div>
          </div>

          <h1 id="onbTitle">Подключим нейросеть</h1>
          <p class="onboarding__lead">Выберите сервис с бесплатным тарифом и вставьте свой ключ. Ключ остаётся в этом браузере, запросы идут напрямую в API.</p>

          <div class="onb-providers" id="onbProviders"></div>

          <div class="onb-steps" id="onbSteps"></div>

          <div class="onboarding__field">
            <label class="onboarding__field-label" for="onbKey" id="onbKeyLabel">Ключ API</label>
            <div class="onboarding__keyrow">
              <input class="input" id="onbKey" type="password" placeholder="gsk_..." autocomplete="off" spellcheck="false" aria-describedby="onbStatus">
              <button class="icon-btn" id="onbEye" type="button" aria-label="Показать ключ">${ic('globe', 18)}</button>
            </div>
          </div>

          <div class="onboarding__row">
            <div>
              <div class="onboarding__row-title">Запомнить на этом устройстве</div>
              <div class="onboarding__row-desc">Иначе ключ удалится при закрытии вкладки</div>
            </div>
            <button class="switch" id="onbRemember" role="switch" aria-checked="true" aria-label="Запомнить ключ"></button>
          </div>

          <div class="onboarding__actions">
            <button class="btn btn--filled" id="onbGo" type="button">Подключиться</button>
          </div>
          <div class="onboarding__status" id="onbStatus" aria-live="polite"></div>

          <div class="onboarding__note">Встроенный интерпретатор работает без ключа: модель сможет писать код и создавать файлы. Ключ нужен только для самих ответов.</div>
          <button class="onboarding__skip" id="onbSkip" type="button">Осмотреть интерфейс без ключа</button>
        </div>
      </div>`);

    document.body.appendChild(node);
    const splash = document.getElementById('bootSplash');
    if (splash) splash.remove();

    const card = node.querySelector('#onbCard');
    const input = node.querySelector('#onbKey');
    const status = node.querySelector('#onbStatus');
    const go = node.querySelector('#onbGo');
    const remember = node.querySelector('#onbRemember');
    const provHost = node.querySelector('#onbProviders');
    const stepsHost = node.querySelector('#onbSteps');

    function renderProvider() {
      const list = providers();
      provHost.innerHTML = list.map((p) => `<button class="onb-provider ${p.id === providerId ? 'is-selected' : ''}" type="button" data-onb-provider="${esc(p.id)}">
        <span class="onb-provider__name">${esc(p.name)}</span>
        <span class="onb-provider__desc">${esc(p.blurb || '')}</span>
      </button>`).join('');
      const p = global.Providers ? Providers.get(providerId) : null;
      if (!p) return;
      if (p.id === 'local') {
        input.placeholder = 'https://mgeparovoz.duckdns.org:8443/v1';
        node.querySelector('#onbKeyLabel').textContent = 'Адрес встроенной нейросети';
        stepsHost.innerHTML = `<ol class="onboarding__steps">
          <li><span>Встроенная модель уже настроена. Ключ не нужен.</span></li>
          <li><span>Работает с нашего сервера (Gemma 4 E2B Q8) — доступна из любой точки мира.</span></li>
          <li><span>Один запрос в минуту; остальные встают в очередь и не теряются.</span></li>
          <li><span>Адрес: <code>https://mgeparovoz.duckdns.org:8443/v1</code>.</span></li>
        </ol>`;
      } else {
        input.placeholder = (p.keyPrefix || '') + '…';
        node.querySelector('#onbKeyLabel').textContent = 'Ключ ' + p.name;
        stepsHost.innerHTML = `<ol class="onboarding__steps">
          <li><span>Откройте <a href="${esc(p.keyUrl)}" target="_blank" rel="noopener noreferrer">${esc(p.keyUrl.replace(/^https?:\/\//, ''))}</a></span></li>
          <li><span>${esc(p.keyHint || 'Создайте ключ в консоли сервиса.')}</span></li>
          <li><span>Скопируйте ключ и вставьте его ниже${p.keyPrefix ? ` — он начинается с <code>${esc(p.keyPrefix)}</code>` : ''}.</span></li>
        </ol>`;
      }
    }

    renderProvider();
    setTimeout(() => input.focus({ preventScroll: true }), 120);

    provHost.addEventListener('click', (e) => {
      const b = e.target.closest('[data-onb-provider]');
      if (!b) return;
      providerId = b.getAttribute('data-onb-provider');
      input.value = (Store.state.settings.keys && Store.state.settings.keys[providerId]) || '';
      renderProvider();
      input.focus();
    });

    node.querySelector('#onbEye').addEventListener('click', () => {
      input.type = input.type === 'password' ? 'text' : 'password';
      input.focus();
    });

    remember.addEventListener('click', () => {
      remember.setAttribute('aria-checked', remember.getAttribute('aria-checked') === 'true' ? 'false' : 'true');
    });

    const setError = (msg) => {
      status.textContent = msg || '';
      status.classList.remove('is-ok');
      input.classList.toggle('is-error', !!msg);
      if (msg) {
        card.classList.remove('is-shake');
        void card.offsetWidth;
        card.classList.add('is-shake');
      }
    };

    const setBusy = (v) => {
      busy = v;
      go.disabled = v;
      go.textContent = v ? 'Проверяем…' : 'Подключиться';
      input.disabled = v;
    };

    async function connect() {
      if (busy) return;
      const key = input.value.trim();
      const p = Providers.get(providerId);
      if (p && p.id !== 'local') {
        if (!key) { setError('Вставьте ключ от ' + p.name); return; }
        if (key.length < 16) { setError('Ключ выглядит слишком коротким. Скопируйте его целиком.'); return; }
      }
      setError('');
      setBusy(true);
      status.textContent = p && p.id === 'local' ? 'Проверяем встроенную нейросеть…' : 'Проверяем ключ…';
      status.classList.remove('is-ok');
      try {
        const useRemember = remember.getAttribute('aria-checked') === 'true';
        Store.state.settings.provider = providerId;
        if (!Store.state.settings.keys) Store.state.settings.keys = {};
        if (p && p.id === 'local') {
          Store.state.settings.localBaseUrl = key || 'https://mgeparovoz.duckdns.org:8443/v1';
        } else {
          Store.state.settings.keys[providerId] = key;
        }
        Store.state.settings.persistKey = useRemember;
        Store.save(true);

        const models = await Providers.listModels(providerId, true);
        const pick = models.find((m) => m.tools) || models[0];
        if (pick) {
          Store.state.settings.model = pick.id;
          Store.state.settings.modelByProvider = { ...(Store.state.settings.modelByProvider || {}), [providerId]: pick.id };
        }
        Store.save(true);

        status.textContent = 'Готово · ключ работает, моделей: ' + models.length;
        status.classList.add('is-ok');
        setTimeout(() => {
          hide();
          if (global.App) {
            App.applySettings({});
            App.loadModels(true);
            App.Renderer.header();
            const ta = document.querySelector('#input');
            if (ta) ta.focus();
          }
        }, 420);
      } catch (err) {
        setBusy(false);
        setError(err && err.message ? err.message : 'Не удалось проверить ключ');
      }
    }

    go.addEventListener('click', connect);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); connect(); }
    });

    node.querySelector('#onbSkip').addEventListener('click', () => {
      hide();
      if (global.UI) global.UI.snackbar('Можно осмотреться. Для ответов понадобится ключ.');
    });
  }

  function hide() {
    if (!node) return;
    const n = node;
    node = null;
    n.classList.add('is-out');
    setTimeout(() => n.remove(), 240);
  }

  global.Onboarding = { show, hide };
})(typeof globalThis !== 'undefined' ? globalThis : this);
