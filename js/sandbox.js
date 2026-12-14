/* Code execution: Pyodide in a sandboxed iframe, or the optional blitz backend.
   The agent only ever sees the small tool surface at the bottom of this file. */
(function (global) {
  'use strict';

  const settings = () => global.Store.state.settings;
  const LOCAL_TIMEOUT = 20000;
  const REMOTE_TIMEOUT = 300000;
  const LOCAL_MAX_INPUT = 40 * 1024 * 1024;
  const EXTENDED_PER_DAY = 50;
  const FRAME_URL = 'sandbox/frame.html?v=7';
  const DOC_LIB_URL = 'sandbox/docgen.py?v=6';

  /* docgen.py is shipped with the app and injected into both engines, so the
     browser and the server use exactly the same document builder. */
  const DocLib = {
    source: '',
    promise: null,
    async get() {
      if (this.source) return this.source;
      if (!this.promise) {
        this.promise = fetch(DOC_LIB_URL, { cache: 'force-cache' })
          .then((res) => (res.ok ? res.text() : ''))
          .then((text) => { this.source = text || ''; return this.source; })
          .catch(() => '');
      }
      return this.promise;
    },
  };

  function todayKey() {
    return new Date().toISOString().slice(0, 10);
  }

  /* ------------------------------------------------------------------ *
   * Local engine: Pyodide inside sandbox/frame.html (opaque origin)
   * ------------------------------------------------------------------ */
  const Local = {
    frame: null,
    seq: 0,
    pending: new Map(),
    ready: null,
    status: '',
    resolver: null,
    listening: false,
    pingTimer: 0,

    mount() {
      if (this.frame && this.frame.isConnected) return this.ready;
      // Listen before the frame boots: a warm cache can fire `ready` in the
      // same tick, and a listener added after the append would miss it.
      if (!this.listening) {
        window.addEventListener('message', (e) => this.onMessage(e));
        this.listening = true;
      }
      const frame = document.createElement('iframe');
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.setAttribute('aria-hidden', 'true');
      frame.tabIndex = -1;
      frame.title = 'Python sandbox';
      frame.src = FRAME_URL;
      frame.style.cssText = 'position:absolute;width:0;height:0;border:0;opacity:0;pointer-events:none';
      document.body.appendChild(frame);
      this.frame = frame;
      this.status = 'boot';
      this.ready = new Promise((resolve, reject) => {
        this.resolver = { resolve, reject };
        setTimeout(() => { clearInterval(this.pingTimer); reject(new Error('Python не загрузился за 120 секунд')); }, 120000);
      });
      this.ready.catch(() => {});
      // Handshake for the case where the frame was already ready before the
      // listener was attached. The frame answers `ping` with `pong`.
      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (!this.frame || this.status === 'ready') { clearInterval(this.pingTimer); return; }
        try { this.frame.contentWindow.postMessage({ type: 'ping', id: 'boot' }, '*'); } catch (e) { /* ignore */ }
      }, 500);
      return this.ready;
    },

    resolveReady() {
      this.status = 'ready';
      clearInterval(this.pingTimer);
      if (this.resolver) this.resolver.resolve();
    },

    onMessage(e) {
      if (!this.frame || e.source !== this.frame.contentWindow) return;
      const msg = e.data || {};
      if (msg.type === 'ready' || msg.type === 'pong') {
        this.resolveReady();
        return;
      }
      if (msg.type === 'status') {
        this.status = msg.phase;
        if (this.onStatus) this.onStatus(msg.phase, msg.detail);
        return;
      }
      if (msg.type === 'fatal') {
        if (this.resolver) this.resolver.reject(new Error(msg.error || 'Python не запустился'));
        this.destroy();
        return;
      }
      if (msg.type === 'result') {
        const job = this.pending.get(msg.id);
        if (!job) return;
        this.pending.delete(msg.id);
        clearTimeout(job.timer);
        job.resolve({
          ok: !!msg.ok,
          stdout: msg.stdout || '',
          stderr: msg.stderr || '',
          result: msg.result || '',
          error: msg.error || '',
          files: msg.files || [],
          ms: msg.ms || 0,
          engine: 'local',
        });
      }
    },

    destroy() {
      if (this.frame) { try { this.frame.remove(); } catch (e) { /* ignore */ } }
      clearInterval(this.pingTimer);
      this.frame = null;
      this.ready = null;
      this.resolver = null;
      this.status = '';
      this.pending.forEach((job) => { clearTimeout(job.timer); job.resolve({ ok: false, error: 'Python был перезапущен', files: [], engine: 'local' }); });
      this.pending.clear();
    },

    reset() {
      this.destroy();
      this.mount().catch(() => {});
    },

    async run(code, opts) {
      const o = opts || {};
      try {
        await this.mount();
        await this.ready;
      } catch (err) {
        this.destroy();
        return { ok: false, error: String(err.message || err), files: [], engine: 'local', stdout: '', stderr: '' };
      }
      const id = 'job-' + (++this.seq);
      const timeout = o.timeout || LOCAL_TIMEOUT;
      this.onStatus = o.onStatus || null;
      const libSource = await DocLib.get();
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          // A frozen Python cannot be interrupted without SharedArrayBuffer.
          // Killing the frame is the only safe option; files live in the parent.
          this.destroy();
          resolve({
            ok: false,
            error: 'Выполнение превысило ' + Math.round(timeout / 1000) + ' с — Python перезапущен, переменные сброшены.',
            stdout: '', stderr: '', files: [], engine: 'local', timedOut: true,
          });
        }, timeout + 1500);
        this.pending.set(id, { resolve, timer });
        this.frame.contentWindow.postMessage({
          type: 'exec', id, code, files: o.files || [], quiet: !!o.quiet,
          libs: libSource ? { 'docgen.py': libSource } : {},
        }, '*');
      });
    },
  };

  /* ------------------------------------------------------------------ *
   * Remote engine: FastAPI sandbox on blitz.cloud (optional)
   * ------------------------------------------------------------------ */
  const Remote = {
    state: 'unknown', // unknown | up | down
    checkedAt: 0,
    token: '',
    tokenUntil: 0,
    unlockToken: '',
    limits: null,
    lastRemaining: null,

    base() {
      return String(settings().remoteUrl || '').replace(/\/+$/, '');
    },

    enabled() {
      return !!this.base();
    },

    /* Server runs each job in its own temp dir (cwd), not /mnt/data. Older
       deployments do not rewrite the path themselves, so map it here too. */
    mapPaths(code) {
      return String(code == null ? '' : code).split('/mnt/data').join('.');
    },

    headers(json) {
      const h = {};
      if (json) h['Content-Type'] = 'application/json';
      if (this.token) h.Authorization = 'Bearer ' + this.token;
      const unlock = this.unlockToken || (global.Store && settings().unlockToken) || '';
      if (unlock) h['X-Unlock'] = unlock;
      const clientId = settings().clientId;
      if (clientId) h['X-Client-Id'] = clientId;
      return h;
    },

    async request(path, opts) {
      const o = opts || {};
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), o.timeout || 45000);
      try {
        const res = await fetch(this.base() + path, {
          method: o.method || 'GET',
          headers: this.headers(!!o.body),
          body: o.body ? JSON.stringify(o.body) : undefined,
          signal: ctrl.signal,
        });
        this.lastRemaining = res.headers.get('x-ratelimit-remaining');
        if (!res.ok) {
          let msg = 'Песочница ответила ' + res.status;
          try {
            const j = await res.json();
            if (j && j.detail) msg = typeof j.detail === 'string' ? j.detail : JSON.stringify(j.detail);
          } catch (e) { /* ignore */ }
          const err = new Error(msg);
          err.status = res.status;
          throw err;
        }
        return await res.json();
      } finally {
        clearTimeout(timer);
      }
    },

    async probe(timeout) {
      if (!this.enabled()) { this.state = 'down'; return false; }
      try {
        const info = await this.request('/v1/health', { timeout: timeout || 2500 });
        this.state = info && info.ok ? 'up' : 'down';
        this.checkedAt = Date.now();
        if (info && info.limits) this.limits = info.limits;
        return this.state === 'up';
      } catch (e) {
        this.state = 'down';
        this.checkedAt = Date.now();
        return false;
      }
    },

    async session() {
      if (this.token && Date.now() < this.tokenUntil - 60000) return this.token;
      const data = await this.request('/v1/session', { method: 'POST', body: { client: 'web' }, timeout: 20000 });
      this.token = data.token || '';
      this.tokenUntil = Date.now() + (data.expiresIn || 3600) * 1000;
      if (data.limits) {
        this.limits = data.limits;
        if (typeof data.limits.execLeftToday === 'number' && global.Sandbox) {
          global.Sandbox.syncUsage(EXTENDED_PER_DAY - data.limits.execLeftToday);
        }
      }
      return this.token;
    },

    async unlock(code) {
      const data = await this.request('/v1/unlock', { method: 'POST', body: { code }, timeout: 15000 });
      this.unlockToken = data.token || '';
      this.limits = data.limits || this.limits;
      return data;
    },

    async fetchFiles(list) {
      const out = [];
      for (const f of list || []) {
        if (!f || !f.name) continue;
        if (f.b64) {
          const bytes = fromB64(f.b64);
          out.push({ name: f.name, size: bytes.length, bytes, remoteUrl: f.url ? this.base() + f.url : '' });
          continue;
        }
        if (f.url) {
          try {
            const res = await fetch(this.base() + f.url);
            if (!res.ok) continue;
            const bytes = new Uint8Array(await res.arrayBuffer());
            out.push({ name: f.name, size: bytes.length, bytes, remoteUrl: this.base() + f.url });
          } catch (e) { /* keep going: a missing artefact should not fail the run */ }
        }
      }
      return out;
    },

    async run(code, opts) {
      const o = opts || {};
      await this.session();
      const files = (o.files || []).map((f) => ({ name: f.name, b64: toB64(f.bytes) }));
      const libSource = await DocLib.get();
      const data = await this.request('/v1/exec', {
        method: 'POST',
        timeout: (o.timeout || 30000) + 15000,
        body: {
          code: this.mapPaths(code), files, timeout: Math.round((o.timeout || 30000) / 1000), lang: o.lang || 'python',
          libs: libSource ? { 'docgen.py': libSource } : {},
        },
      });
      const outFiles = await this.fetchFiles(data.files);
      return {
        ok: data.ok !== false,
        stdout: data.stdout || '',
        stderr: data.stderr || '',
        result: data.result || '',
        error: data.error || '',
        files: outFiles,
        ms: data.ms || 0,
        engine: 'remote',
      };
    },
  };

  function toB64(u8) {
    let s = '';
    const chunk = 0x8000;
    for (let i = 0; i < u8.length; i += chunk) s += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
    return btoa(s);
  }

  function fromB64(b64) {
    const bin = atob(b64 || '');
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  }

  /* ------------------------------------------------------------------ *
   * Router + tools
   * ------------------------------------------------------------------ */
  const Sandbox = {
    Local,
    Remote,
    EXTENDED_PER_DAY,
    REMOTE_TIMEOUT,
    LOCAL_MAX_INPUT,

    engineLabel() {
      return settings().sandbox === 'remote' ? 'blitz' : settings().sandbox === 'local' ? 'браузер' : 'авто';
    },

    /* ---------- extended-mode quota (per browser, 50 runs a day) ---------- */

    unlocked() {
      return !!(this.Remote.unlockToken || settings().unlockToken);
    },

    usage() {
      const u = settings().extendedUsage || {};
      const date = todayKey();
      if (u.date !== date) return { date, count: 0 };
      return { date, count: Math.max(0, Number(u.count) || 0) };
    },

    extendedLeft() {
      if (this.unlocked()) return Infinity;
      return Math.max(0, EXTENDED_PER_DAY - this.usage().count);
    },

    syncUsage(count) {
      const n = Math.max(0, Math.floor(Number(count) || 0));
      if (!Number.isFinite(n)) return;
      const u = this.usage();
      if (u.count === n) return;
      settings().extendedUsage = { date: todayKey(), count: n };
      if (global.Store && global.Store.save) global.Store.save();
    },

    consumeExtended() {
      const u = this.usage();
      u.count += 1;
      settings().extendedUsage = u;
      if (global.Store && global.Store.save) global.Store.save();
      return Math.max(0, EXTENDED_PER_DAY - u.count);
    },

    markExtendedUsedUp() {
      settings().extendedUsage = { date: todayKey(), count: EXTENDED_PER_DAY };
      if (global.Store && global.Store.save) global.Store.save();
    },

    /** Limits advertised by the current server deployment (for UI copy). */
    serverLimits() {
      const all = this.Remote.limits || {};
      const l = (this.unlocked() ? all.unlocked : all.anon) || all.anon || {};
      return {
        timeout: Number(l.timeout) || Math.round(REMOTE_TIMEOUT / 1000),
        memory: Number(l.memory_mb) || 320,
        file: Number(l.file_mb) || 64,
        files: Number(l.files) || 500,
      };
    },

    /** Why the browser sandbox is not enough for this job ('' when it is fine). */
    localLimit(res, inputBytes) {
      if (inputBytes > LOCAL_MAX_INPUT) {
        return 'файлы больше ' + Math.round(LOCAL_MAX_INPUT / 1048576) + ' МБ';
      }
      if (!res) return '';
      if (res.timedOut) return 'не успел за ' + Math.round(LOCAL_TIMEOUT / 1000) + ' с';
      const msg = String(res.error || '') + '\n' + String(res.stderr || '');
      if (/MemoryError|out of memory|Cannot allocate memory|bad_alloc/i.test(msg)) return 'не хватило памяти';
      if (/ModuleNotFoundError|No module named/i.test(msg)) return 'нет нужного пакета';
      if (/ImportError/i.test(msg)) return 'не работает нужная библиотека';
      return '';
    },

    limitNote(reason) {
      const lim = this.serverLimits();
      return 'Браузерная песочница не справилась: ' + reason + '. Этот же код можно выполнить в расширенном режиме на сервере: до ' + lim.timeout + ' с, ' + lim.memory + ' МБ, любые pip-пакеты и файлы до ' + lim.file + ' МБ.';
    },

    /** Names of files whose size changed (or that are new) during a run. */
    changedNames(before, after) {
      const old = new Map((before || []).map((f) => [f.name, Number(f.size) || 0]));
      return (after || [])
        .filter((f) => f && f.name && old.get(f.name) !== (Number(f.size) || 0))
        .map((f) => f.name);
    },

    async warmup() {
      if (settings().sandbox !== 'remote') return;
      if (this.Remote.state === 'unknown' || Date.now() - this.Remote.checkedAt > 5 * 60 * 1000) {
        this.Remote.probe(2500);
      }
    },

    /** The browser engine is the default; the server is an explicit opt-in. */
    async pick() {
      if (settings().sandbox === 'remote') {
        if (this.Remote.state !== 'up') await this.Remote.probe(45000);
        return this.Remote.state === 'up' ? 'remote' : 'local';
      }
      return 'local';
    },

    /** Runs code and returns a normalised result. Files are NOT synced here. */
    async run(code, opts) {
      const o = opts || {};
      const engine = o.engine || await this.pick();
      if (engine === 'remote') {
        try {
          if (o.onStatus) o.onStatus('remote', 'blitz');
          return await this.Remote.run(code, o);
        } catch (err) {
          if (o.onStatus) o.onStatus('fallback', String(err.message || err));
          const res = await this.Local.run(code, o);
          res.note = 'Песочница blitz недоступна (' + String(err.message || err) + '), выполнил в браузере.';
          return res;
        }
      }
      return this.Local.run(code, o);
    },

    /**
     * Local-first run. When the browser hits a hard limit the user is asked to
     * opt in to the extended server run (quota: 10 a day per browser).
     * opts.confirmExtended(reason, left) must resolve true to continue.
     */
    async runSmart(code, opts) {
      const o = opts || {};
      const inputBytes = (o.files || []).reduce((n, f) => n + (f.bytes ? f.bytes.length : 0), 0);

      if (settings().sandbox === 'remote' && this.Remote.enabled()) {
        const res = await this.runExtended(code, o);
        if (res.quota || res.declined) return res;
        if (res.remoteFailed) {
          const local = await this.Local.run(code, { ...o, timeout: LOCAL_TIMEOUT });
          const why = String(res.error || 'ошибка').replace(/^Расширенный режим:\s*/, '');
          local.note = 'Расширенный режим недоступен (' + why + '), выполнил в браузере.';
          return local;
        }
        return res;
      }

      if (inputBytes > LOCAL_MAX_INPUT) {
        return this.escalate(code, o, null, this.localLimit(null, inputBytes));
      }
      const res = await this.run(code, { ...o, engine: 'local', timeout: LOCAL_TIMEOUT });
      const reason = this.localLimit(res, inputBytes);
      if (!reason) return res;
      return this.escalate(code, o, res, reason);
    },

    /** Local run is not enough: offer the extended server run. */
    async escalate(code, o, localRes, reason) {
      const res = localRes || { ok: false, engine: 'local', files: [], stdout: '', stderr: '', error: '' };
      res.limitReason = reason;
      res.note = this.limitNote(reason);
      if (!this.Remote.enabled()) return res;
      if (typeof o.confirmExtended !== 'function') return res;

      const left = this.extendedLeft();
      if (left <= 0) {
        res.note += ' Лимит расширенных запусков на сегодня исчерпан (' + EXTENDED_PER_DAY + ' из ' + EXTENDED_PER_DAY + ').';
        res.declined = true;
        return res;
      }
      if (o.onStatus) o.onStatus('limit', 'браузер не справился: ' + reason);
      const ok = await o.confirmExtended(reason, left);
      if (!ok) {
        return { ...res, declined: true, note: this.limitNote(reason) + ' Пользователь отказался от расширенного режима — останавливаюсь.' };
      }
      return this.runExtended(code, { ...o, onStatus: o.onStatus });
    },

    async runExtended(code, opts) {
      const o = opts || {};
      if (!this.unlocked() && this.extendedLeft() <= 0) {
        return {
          ok: false, files: [], engine: 'remote', stdout: '', stderr: '',
          error: 'Лимит расширенных запусков на сегодня исчерпан (' + EXTENDED_PER_DAY + ' из ' + EXTENDED_PER_DAY + '). Завтра счётчик обнулится, либо введите код разблокировки в настройках.',
          note: 'Расширенные запуски на сегодня закончились. Завтра счётчик обнулится; код разблокировки снимает лимит.',
          declined: true,
          quota: true,
        };
      }
      if (o.onStatus) o.onStatus('remote', 'расширенный режим');
      this.Remote.lastRemaining = null;
      // Tool calls carry the short browser timeout. The server has its own
      // larger limit, so never forward 20 s as the server-side timeout.
      const remoteTimeout = Math.max(Number(o.timeout) || 0, REMOTE_TIMEOUT);
      try {
        const res = await this.Remote.run(code, { ...o, timeout: remoteTimeout });
        if (!this.unlocked()) {
          const left = Number(this.Remote.lastRemaining);
          if (Number.isFinite(left)) this.syncUsage(EXTENDED_PER_DAY - left);
          else this.consumeExtended();
        }
        res.extended = true;
        return res;
      } catch (err) {
        const status = err && err.status;
        const message = String(err && err.message || err);
        // Server quota is final: do not retry it and do not fall back to the
        // browser, otherwise the agent would loop against the same limit.
        const exhausted = status === 429 && /лимит|quota/i.test(message) && !/занят|общ|очеред|queue/i.test(message);
        if (exhausted) {
          this.markExtendedUsedUp();
          return {
            ok: false, files: [], engine: 'remote', stdout: '', stderr: '',
            error: 'Расширенный режим: ' + message,
            note: 'Лимит расширенных запусков на сегодня исчерпан. Завтра счётчик обнулится, либо введите код разблокировки в настройках.',
            declined: true,
            quota: true,
          };
        }
        return {
          ok: false, files: [], engine: 'remote', stdout: '', stderr: '',
          error: 'Расширенный режим: ' + message,
          remoteFailed: true,
        };
      }
    },

    async reset() {
      this.Local.reset();
      this.Remote.token = '';
      this.Remote.tokenUntil = 0;
    },

    async health() {
      const local = { engine: 'local', status: this.Local.status || 'idle' };
      const remote = { engine: 'remote', status: this.Remote.state, url: this.Remote.base() };
      return { local, remote };
    },

    /* ---------- tools exposed to the model ---------- */

    tools(engine) {
      const tools = [{
        type: 'function',
        function: {
          name: 'run_python',
          description: 'Execute Python 3 in a sandbox with a persistent working directory (also mounted as /mnt/data). Use it to compute, analyse uploaded data and create files (CSV, XLSX, DOCX, PDF, PNG, ZIP). Print intermediate results. Matplotlib figures and files written to the working directory are delivered to the user automatically.',
          parameters: {
            type: 'object',
            properties: {
              code: { type: 'string', description: 'Python source. Last expression value is returned. Use print() for output.' },
            },
            required: ['code'],
          },
        },
      }, {
        type: 'function',
        function: {
          name: 'list_files',
          description: 'List files in the user workspace.',
          parameters: { type: 'object', properties: {} },
        },
      }, {
        type: 'function',
        function: {
          name: 'read_file',
          description: 'Read a text file from the workspace (first 20000 characters).',
          parameters: {
            type: 'object',
            properties: { name: { type: 'string', description: 'File name, e.g. report.csv' } },
            required: ['name'],
          },
        },
      }, {
        type: 'function',
        function: {
          name: 'write_file',
          description: 'Create or overwrite a text file in the workspace without running Python.',
          parameters: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              content: { type: 'string' },
            },
            required: ['name', 'content'],
          },
        },
      }];
      if (engine === 'remote' && settings().unlockToken) {
        tools.push({
          type: 'function',
          function: {
            name: 'run_shell',
            description: 'Run a shell command in the Linux sandbox (only available when the blitz backend is up).',
            parameters: {
              type: 'object',
              properties: { command: { type: 'string' }, timeout: { type: 'number' } },
              required: ['command'],
            },
          },
        });
      }
      return tools;
    },

    /** Executes one tool call, keeps the workspace in sync, returns model text. */
    async execTool(name, args, ctx) {
      const chatId = (ctx && ctx.chatId) || null;
      const limit = ctx && ctx.maxOutput || 6000;

      if (name === 'run_python') {
        const code = String(args && args.code || '');
        if (!code.trim()) return { text: 'Ошибка: пустой код.' };
        const files = await global.Files.forSandbox(chatId);
        const res = await this.runSmart(code, {
          files,
          timeout: ctx && ctx.timeout,
          onStatus: ctx && ctx.onStatus,
          confirmExtended: ctx && ctx.confirmExtended,
        });
        await global.Files.syncFromSandbox(chatId, res.files);
        res.changed = this.changedNames(files, res.files);
        return { text: formatResult(res, limit), result: res, declined: !!res.declined };
      }

      if (name === 'run_shell') {
        if (this.Remote.state !== 'up') await this.Remote.probe(2500);
        if (this.Remote.state !== 'up') return { text: 'Shell доступен только через песочницу blitz, а она сейчас недоступна.' };
        await this.Remote.session();
        const sec = Math.max(3, Math.min(600, Number(args.timeout) || 30));
        try {
          const data = await this.Remote.request('/v1/exec', {
            method: 'POST',
            timeout: (sec + 20) * 1000,
            body: { code: this.Remote.mapPaths(String(args.command || '')), lang: 'bash', timeout: sec },
          });
          await global.Files.syncFromSandbox(chatId, await this.Remote.fetchFiles(data.files));
          return { text: formatResult({ stdout: data.stdout, stderr: data.stderr, error: data.error, ms: data.ms, ok: data.ok !== false }, limit) };
        } catch (err) {
          return { text: 'Shell не выполнился: ' + String(err.message || err) };
        }
      }

      if (name === 'list_files') {
        const files = await global.Files.load(chatId);
        if (!files.length) return { text: 'Рабочая папка пуста.' };
        return { text: files.map((f) => '- ' + f.name + ' (' + global.Files.human(f.size) + ')').join('\n') };
      }

      if (name === 'read_file') {
        const files = await global.Files.load(chatId);
        const file = files.find((f) => f.name === args.name);
        if (!file) return { text: 'Файла ' + args.name + ' нет. Есть: ' + (files.map((f) => f.name).join(', ') || '(пусто)') };
        if (!global.Files.isText(file)) return { text: 'Файл ' + file.name + ' бинарный, читать его как текст не стоит.' };
        const text = await global.Files.text(file, 20000);
        return { text: 'Файл ' + file.name + ' (' + global.Files.human(file.size) + '):\n' + text };
      }

      if (name === 'write_file') {
        const name = String(args.name || 'file.txt').replace(/^\/+/, '');
        const content = String(args.content == null ? '' : args.content);
        const bytes = new TextEncoder().encode(content);
        if (bytes.byteLength > global.Files.MAX_FILE) return { text: 'Слишком большой файл.' };
        await global.Files.addBytes(chatId, name, bytes, 'text/plain', 'run');
        return { text: 'Файл ' + name + ' сохранён (' + global.Files.human(bytes.byteLength) + ').' };
      }

      return { text: 'Неизвестный инструмент: ' + name };
    },
  };

  function formatResult(res, limit) {
    const parts = [];
    if (res.note) parts.push('! ' + res.note);
    if (res.timedOut && !res.note) parts.push('! ' + res.error);
    else if (!res.ok && !res.note) parts.push('Ошибка выполнения: ' + (res.error || res.stderr || 'неизвестно'));
    const stdout = (res.stdout || '').trim();
    const stderr = (res.stderr || '').trim();
    if (stdout) parts.push('stdout:\n' + stdout);
    if (stderr) parts.push('stderr:\n' + stderr);
    if (res.result) parts.push('Результат: ' + res.result);
    const files = (res.files || []).filter((f) => f && f.name);
    if (files.length) parts.push('Файлы в /mnt/data:\n' + files.map((f) => '- ' + f.name + (f.size ? ' (' + global.Files.human(f.size) + ')' : '')).join('\n'));
    if (!parts.length) parts.push('Код выполнен без вывода за ' + Math.round((res.ms || 0)) + ' мс.');
    let text = parts.join('\n\n');
    if (text.length > limit) text = text.slice(0, limit) + '\n…[вывод обрезан]';
    return text;
  }

  global.Sandbox = Sandbox;
})(typeof globalThis !== 'undefined' ? globalThis : this);
