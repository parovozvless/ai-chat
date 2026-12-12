/* Local persistence: IndexedDB with localStorage fallback. */
(function (global) {
  'use strict';

  const KEY = 'ai-chat-state-v2';
  const LEGACY_KEY = 'groq-chat-state-v1';
  const KEYS_SESSION = 'ai-chat-keys-session';
  const SEARCH_KEYS_SESSION = 'ai-chat-search-keys-session';
  const DEFAULT_MODEL = 'openai/gpt-oss-120b';

  const DEFAULT_SETTINGS = {
    provider: 'local',
    keys: { groq: '', openrouter: '', google: '', cerebras: '', mistral: '' },
    persistKey: true,
    model: 'gemma-4-e2b-it-q8_0',
    modelByProvider: { local: 'gemma-4-e2b-it-q8_0' },
    theme: 'system',            // system | light | dark
    seedColor: '#4D6BFE',
    designVersion: 2,
    temperature: 0.7,
    topP: 1,
    maxTokens: 16384,
    systemPrompt: '',
    streaming: true,
    enterToSend: true,
    showReasoning: true,
    showAllModels: false,
    favorites: [],
    fontScale: 1,
    sidebarCollapsed: false,
    baseUrl: '',
    localBaseUrl: 'https://mgeparovoz.duckdns.org:8443/v1',

    /* Web search */
    search: true,
    searchShowSources: true,
    searchEngine: 'auto',       // auto | free | tavily | serper
    searchKeys: { jina: '', tavily: '', serper: '' },

    /* Code interpreter */
    interpreter: true,
    agentSteps: 40,
    sandbox: 'auto',            // auto (browser first) | local | remote
    remoteUrl: 'https://sandbox.interpretator.prod.page',
    unlockCode: '',
    unlockToken: '',
    showSteps: true,
    clientId: '',               // anonymous per-browser id for extended quota
    extendedUsage: { date: '', count: 0 },
  };

  const uid = () => {
    if (global.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 9);
  };

  const Store = {
    state: null,
    _db: null,
    _saveTimer: null,
    _dirty: false,

    defaults() {
      return {
        version: 2,
        settings: {
          ...DEFAULT_SETTINGS,
          keys: { ...DEFAULT_SETTINGS.keys },
          searchKeys: { ...DEFAULT_SETTINGS.searchKeys },
          modelByProvider: {},
        },
        chats: [],
        activeChatId: null,
      };
    },

    async init() {
      let loaded = null;
      // IndexedDB is unavailable/blocked on file:// in WKWebView: use localStorage there.
      if (global.indexedDB && location.protocol !== 'file:') {
        try {
          loaded = await Promise.race([
            this._readIDB(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('idb timeout')), 2500)),
          ]);
        } catch (e) { loaded = null; }
      }
      if (!loaded) {
        try { loaded = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { loaded = null; }
      }
      if (!loaded) {
        try {
          const legacy = JSON.parse(localStorage.getItem(LEGACY_KEY) || 'null');
          if (legacy && legacy.settings) {
            legacy.settings = this._migrateV1(legacy.settings);
            loaded = legacy;
          }
        } catch (e) { /* ignore */ }
      }
      const base = this.defaults();
      this.state = this._normalize(loaded, base);
      try {
        const session = JSON.parse(sessionStorage.getItem(KEYS_SESSION) || 'null');
        if (session) {
          this.state.settings.keys = { ...this.state.settings.keys, ...session };
          for (const id of Object.keys(session)) if (session[id] && !this.state.settings.keys[id]) this.state.settings.keys[id] = session[id];
        }
      } catch (e) { /* ignore */ }
      if (!this.state.settings.keys.groq) {
        try {
          const sk = sessionStorage.getItem('groq-chat-session-key');
          if (sk) this.state.settings.keys.groq = sk;
        } catch (e) { /* ignore */ }
      }
      try {
        const searchSession = JSON.parse(sessionStorage.getItem(SEARCH_KEYS_SESSION) || 'null');
        if (searchSession) this.state.settings.searchKeys = { ...this.state.settings.searchKeys, ...searchSession };
      } catch (e) { /* ignore */ }
      return this.state;
    },

    /* Old builds stored a single apiKey (Groq). Fold it into the key map. */
    _migrateV1(s) {
      const out = { ...s };
      if (out.apiKey) {
        out.keys = { ...(out.keys || {}), groq: out.keys?.groq || out.apiKey };
        delete out.apiKey;
      }
      if (out.baseUrl && !out.provider) out.provider = 'groq';
      return out;
    },

    _normalize(loaded, base) {
      const st = { ...base, ...(loaded || {}) };
      st.settings = { ...base.settings, ...((loaded && loaded.settings) || {}) };
      st.settings.keys = { ...base.settings.keys, ...((loaded && loaded.settings && loaded.settings.keys) || {}) };
      st.settings.searchKeys = { ...base.settings.searchKeys, ...((loaded && loaded.settings && loaded.settings.searchKeys) || {}) };
      // Migrate old local-LLM defaults to the built-in public endpoint.
      const lb = String(st.settings.localBaseUrl || '');
      if (!lb || lb.includes('127.0.0.1') || lb.includes('localhost') || lb.includes('trycloudflare.com')) {
        st.settings.localBaseUrl = base.settings.localBaseUrl;
      }
      // If user had no real provider key and was on an old default, prefer built-in.
      const hadAnyKey = Object.values(st.settings.keys || {}).some((v) => String(v || '').trim().length > 8);
      if (!hadAnyKey && (st.settings.provider === 'groq' || st.settings.provider === 'local' || !st.settings.provider)) {
        st.settings.provider = 'local';
        if (!st.settings.modelByProvider) st.settings.modelByProvider = {};
        if (!st.settings.modelByProvider.local) st.settings.modelByProvider.local = 'gemma-4-e2b-it-q8_0';
        if (!st.settings.model || st.settings.model === DEFAULT_MODEL) st.settings.model = st.settings.modelByProvider.local;
      }
      if (st.settings.searchEngine !== 'free' && st.settings.searchEngine !== 'tavily' && st.settings.searchEngine !== 'serper') {
        st.settings.searchEngine = 'auto';
      }
      // One-time move from the old purple default to the blue brand accent.
      if (!(loaded && loaded.settings && loaded.settings.designVersion)) {
        if (String(st.settings.seedColor).toUpperCase() === '#6750A4') st.settings.seedColor = '#4D6BFE';
        st.settings.designVersion = 2;
      }
      st.settings.modelByProvider = { ...((loaded && loaded.settings && loaded.settings.modelByProvider) || {}) };
      if (!st.settings.clientId) st.settings.clientId = uid();
      if (!st.settings.extendedUsage || typeof st.settings.extendedUsage !== 'object') {
        st.settings.extendedUsage = { date: '', count: 0 };
      }
      if (!Array.isArray(st.chats)) st.chats = [];
      st.chats = st.chats.filter((c) => c && c.id).map((c) => ({
        id: c.id,
        title: c.title || 'Новый чат',
        createdAt: c.createdAt || Date.now(),
        updatedAt: c.updatedAt || c.createdAt || Date.now(),
        model: c.model || st.settings.model,
        messages: Array.isArray(c.messages) ? c.messages : [],
      }));
      if (st.activeChatId && !st.chats.some((c) => c.id === st.activeChatId)) st.activeChatId = null;
      return st;
    },

    _openIDB() {
      if (!global.indexedDB) return Promise.reject(new Error('no idb'));
      return new Promise((resolve, reject) => {
        const req = indexedDB.open('groq-chat', 2);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
          if (!db.objectStoreNames.contains('files')) db.createObjectStore('files');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error('idb blocked'));
      });
    },

    async _readIDB() {
      if (!this._db) this._db = await this._openIDB();
      return new Promise((resolve, reject) => {
        const tx = this._db.transaction('kv', 'readonly');
        const req = tx.objectStore('kv').get(KEY);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    },

    _writeIDB(payload) {
      return new Promise((resolve, reject) => {
        const tx = this._db.transaction('kv', 'readwrite');
        tx.objectStore('kv').put(payload, KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },

    save(immediate) {
      this._dirty = true;
      if (this._saveTimer) clearTimeout(this._saveTimer);
      const run = async () => {
        this._saveTimer = null;
        if (!this.state) return;
        const payload = JSON.parse(JSON.stringify(this.state));
        if (payload.settings) {
          const keys = payload.settings.keys || {};
          const searchKeys = payload.settings.searchKeys || {};
          if (payload.settings.persistKey === false) {
            payload.settings.keys = {};
            payload.settings.searchKeys = {};
            try { sessionStorage.setItem(KEYS_SESSION, JSON.stringify(keys)); } catch (e) { /* ignore */ }
            try { sessionStorage.setItem(SEARCH_KEYS_SESSION, JSON.stringify(searchKeys)); } catch (e) { /* ignore */ }
          } else {
            try { sessionStorage.removeItem(KEYS_SESSION); } catch (e) { /* ignore */ }
            try { sessionStorage.removeItem(SEARCH_KEYS_SESSION); } catch (e) { /* ignore */ }
          }
          delete payload.settings.apiKey;
        }
        let ok = false;
        try {
          if (global.indexedDB && location.protocol !== 'file:') {
            if (!this._db) this._db = await this._openIDB();
            await this._writeIDB(payload);
            ok = true;
          }
        } catch (e) { ok = false; }
        if (!ok) {
          try {
            localStorage.setItem(KEY, JSON.stringify(payload));
            ok = true;
          } catch (e) { ok = false; }
        }
        if (!ok) {
          try { global.dispatchEvent(new CustomEvent('store:error')); } catch (e) { /* ignore */ }
        }
        this._dirty = false;
      };
      if (immediate) { run(); } else { this._saveTimer = setTimeout(run, 350); }
    },

    /* ---- settings ---- */
    set(patch, immediate) {
      Object.assign(this.state.settings, patch);
      this.save(immediate);
    },

    /* ---- chats ---- */
    activeChat() {
      return this.state.chats.find((c) => c.id === this.state.activeChatId) || null;
    },

    createChat(model) {
      const now = Date.now();
      const chat = {
        id: uid(),
        title: 'Новый чат',
        createdAt: now,
        updatedAt: now,
        model: model || this.state.settings.model,
        messages: [],
      };
      this.state.chats.unshift(chat);
      this.state.activeChatId = chat.id;
      this.save(true);
      return chat;
    },

    ensureChat() {
      return this.activeChat() || this.createChat();
    },

    getChat(id) {
      return this.state.chats.find((c) => c.id === id) || null;
    },

    touch(chat) {
      chat.updatedAt = Date.now();
      const i = this.state.chats.indexOf(chat);
      // keep recency order, but only when browsing history (not while composing a new chat)
      if (i > 0 && this.state.chats[i - 1].updatedAt < chat.updatedAt) {
        this.state.chats.splice(i, 1);
        this.state.chats.unshift(chat);
      }
      this.save();
    },

    renameChat(id, title) {
      const c = this.getChat(id);
      if (!c) return;
      c.title = (title || '').trim().slice(0, 120) || 'Новый чат';
      c.updatedAt = Date.now();
      this.save();
    },

    deleteChat(id) {
      const i = this.state.chats.findIndex((c) => c.id === id);
      if (i < 0) return;
      this.state.chats.splice(i, 1);
      if (this.state.activeChatId === id) this.state.activeChatId = null;
      this.save(true);
    },

    clearAll() {
      const keys = { ...this.state.settings.keys };
      const searchKeys = { ...(this.state.settings.searchKeys || {}) };
      const clientId = this.state.settings.clientId;
      const extendedUsage = { ...(this.state.settings.extendedUsage || {}) };
      this.state = this.defaults();
      this.state.settings.keys = keys;
      this.state.settings.searchKeys = searchKeys;
      this.state.settings.clientId = clientId || this.state.settings.clientId;
      this.state.settings.extendedUsage = extendedUsage;
      this.save(true);
    },

    exportAll() {
      return {
        app: 'ai-chat',
        version: 2,
        exportedAt: new Date().toISOString(),
        settings: {
          ...this.state.settings,
          keys: {},
          searchKeys: {},
          unlockCode: '',
          unlockToken: '',
          clientId: '',
          extendedUsage: null,
        },
        chats: this.state.chats,
      };
    },

    importAll(data) {
      if (!data || !Array.isArray(data.chats)) throw new Error('Неверный формат файла');
      const settings = { ...this.state.settings };
      if (data.settings && typeof data.settings === 'object') {
        const keys = { ...settings.keys };
        const searchKeys = { ...(settings.searchKeys || {}) };
        const clientId = settings.clientId;
        const extendedUsage = settings.extendedUsage;
        Object.assign(settings, data.settings, {
          keys, searchKeys, clientId, extendedUsage, unlockCode: '', unlockToken: '',
        });
      }
      const chats = data.chats.filter((c) => c && c.id).map((c) => ({
        id: c.id || uid(),
        title: c.title || 'Импортированный чат',
        createdAt: c.createdAt || Date.now(),
        updatedAt: c.updatedAt || Date.now(),
        model: c.model || settings.model,
        messages: Array.isArray(c.messages) ? c.messages : [],
      }));
      // merge, overwriting same ids
      const map = new Map(this.state.chats.map((c) => [c.id, c]));
      chats.forEach((c) => map.set(c.id, c));
      this.state.chats = [...map.values()].sort((a, b) => b.updatedAt - a.updatedAt);
      this.state.settings = settings;
      this.save(true);
      return chats.length;
    },

    /* ---- sandbox files (per chat) ---- */
    _fileStore() {
      if (!this._db) throw new Error('no idb');
      if (!this._db.objectStoreNames.contains('files')) {
        this._db.close();
        this._db = null;
        throw new Error('no files store');
      }
      return this._db;
    },

    async putFile(chatId, file) {
      if (!global.indexedDB || location.protocol === 'file:') return false;
      try {
        if (!this._db) this._db = await this._openIDB();
        return await new Promise((resolve, reject) => {
          const tx = this._db.transaction('files', 'readwrite');
          tx.objectStore('files').put({
            id: file.name,
            chatId,
            name: file.name,
            mime: file.mime || 'application/octet-stream',
            size: file.size || (file.bytes ? file.bytes.byteLength : 0),
            bytes: file.bytes || null,
            createdAt: file.createdAt || Date.now(),
            source: file.source || 'run',
          }, chatId + '::' + file.name);
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => reject(tx.error);
        });
      } catch (e) { return false; }
    },

    async listFiles(chatId) {
      if (!global.indexedDB || location.protocol === 'file:') return [];
      try {
        if (!this._db) this._db = await this._openIDB();
        if (!this._db.objectStoreNames.contains('files')) return [];
        return await new Promise((resolve, reject) => {
          const tx = this._db.transaction('files', 'readonly');
          const req = tx.objectStore('files').getAll();
          req.onsuccess = () => resolve((req.result || []).filter((f) => f.chatId === chatId));
          req.onerror = () => reject(req.error);
        });
      } catch (e) { return []; }
    },

    async deleteFile(chatId, name) {
      if (!global.indexedDB || location.protocol === 'file:') return false;
      try {
        if (!this._db) this._db = await this._openIDB();
        return await new Promise((resolve, reject) => {
          const tx = this._db.transaction('files', 'readwrite');
          tx.objectStore('files').delete(chatId + '::' + name);
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => reject(tx.error);
        });
      } catch (e) { return false; }
    },

    async clearFiles(chatId) {
      const files = await this.listFiles(chatId);
      await Promise.all(files.map((f) => this.deleteFile(chatId, f.name)));
    },
  };

  global.Store = Store;
  global.DEFAULT_SETTINGS = DEFAULT_SETTINGS;
})(typeof globalThis !== 'undefined' ? globalThis : this);
