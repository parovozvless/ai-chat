/* Provider catalog: free OpenAI-compatible APIs, their keys and model rules.
   Everything stays in the browser; no request goes anywhere but the chosen API. */
(function (global) {
  'use strict';

  const STORE_CACHE = 'ai-chat-models-v2';
  const CACHE_TTL = 10 * 60 * 1000;
  const EXCLUDE = /(whisper|tts|orpheus|prompt-guard|embed|rerank|guard|moderation|transcribe|image-|dall-e|stable-diffusion|flux)/i;

  /* Fallbacks are only used when /models cannot be reached: the live list wins. */
  const PROVIDERS = [
    {
      id: 'local',
      name: 'Встроенная (рекомендуется)',
      baseUrl: 'https://mgeparovoz.duckdns.org:8443/v1',
      keyPrefix: '',
      keyUrl: 'https://mgeparovoz.duckdns.org:8443/health',
      keyHint: 'Встроенная нейросеть на нашем сервере (Gemma 4 E2B, Q8, iGPU). Ключ не нужен, один запрос в минуту.',
      blurb: 'Встроенная Gemma 4 E2B (Q8) — работает на нашем сервере, без ключа. Один запрос в минуту, остальные ждут в очереди.',
      caps: { streamUsage: false, local: true },
      fallback: [
        { id: 'gemma-4-e2b-it-q8_0', name: 'Gemma 4 E2B IT (Q8_0, встроенная, iGPU)', context: 8192, vision: true, tools: true, reasoning: false, free: true },
      ],
    },
    {
      id: 'groq',
      name: 'Groq',
      baseUrl: 'https://api.groq.com/openai/v1',
      keyPrefix: 'gsk_',
      keyUrl: 'https://console.groq.com/keys',
      keyHint: 'console.groq.com/keys → Create API Key',
      blurb: 'Самый быстрый бесплатный вариант. Лимиты — по запросам и токенам в минуту.',
      caps: { streamUsage: true },
      fallback: [
        { id: 'openai/gpt-oss-120b', name: 'GPT-OSS 120B', context: 131072, vision: false, tools: true, reasoning: true },
        { id: 'openai/gpt-oss-20b', name: 'GPT-OSS 20B', context: 131072, vision: false, tools: true, reasoning: true },
        { id: 'qwen/qwen3-32b', name: 'Qwen 3 32B', context: 131072, vision: false, tools: true, reasoning: true },
        { id: 'meta-llama/llama-4-scout-17b-16e-instruct', name: 'Llama 4 Scout', context: 131072, vision: true, tools: true, reasoning: false },
      ],
    },
    {
      id: 'openrouter',
      name: 'OpenRouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      keyPrefix: 'sk-or-',
      keyUrl: 'https://openrouter.ai/keys',
      keyHint: 'openrouter.ai/keys → Create Key',
      blurb: 'Сотни моделей, у многих есть бесплатная версия с суффиксом «:free».',
      headers: { 'HTTP-Referer': 'https://parovozvless.github.io/ai-chat/', 'X-Title': 'AI Chat' },
      caps: { streamUsage: true },
      fallback: [
        { id: 'openai/gpt-oss-20b:free', name: 'GPT-OSS 20B (free)', context: 131072, vision: false, tools: true, reasoning: true, free: true },
        { id: 'deepseek/deepseek-chat-v3-0324:free', name: 'DeepSeek V3 (free)', context: 163840, vision: false, tools: true, reasoning: false, free: true },
        { id: 'qwen/qwen3-coder:free', name: 'Qwen3 Coder (free)', context: 262144, vision: false, tools: true, reasoning: false, free: true },
        { id: 'meta-llama/llama-3.3-70b-instruct:free', name: 'Llama 3.3 70B (free)', context: 131072, vision: false, tools: true, reasoning: false, free: true },
      ],
    },
    {
      id: 'google',
      name: 'Google AI Studio',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      keyPrefix: 'AIza',
      keyUrl: 'https://aistudio.google.com/app/apikey',
      keyHint: 'aistudio.google.com/app/apikey → Create API key',
      blurb: 'Щедрый бесплатный тариф Gemini, хорошо понимает картинки и файлы.',
      caps: { streamUsage: false },
      fallback: [
        { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', context: 1048576, vision: true, tools: true, reasoning: true },
        { id: 'gemini-2.5-flash-lite', name: 'Gemini 2.5 Flash Lite', context: 1048576, vision: true, tools: true, reasoning: true },
        { id: 'gemini-2.0-flash', name: 'Gemini 2.0 Flash', context: 1048576, vision: true, tools: true, reasoning: false },
      ],
    },
    {
      id: 'cerebras',
      name: 'Cerebras',
      baseUrl: 'https://api.cerebras.ai/v1',
      keyPrefix: 'csk-',
      keyUrl: 'https://cloud.cerebras.ai/',
      keyHint: 'cloud.cerebras.ai → API Keys',
      blurb: 'Очень быстрый инференс, бесплатный тариф с дневными лимитами.',
      caps: { streamUsage: false },
      fallback: [
        { id: 'gpt-oss-120b', name: 'GPT-OSS 120B', context: 131072, vision: false, tools: true, reasoning: true },
        { id: 'llama-3.3-70b', name: 'Llama 3.3 70B', context: 131072, vision: false, tools: true, reasoning: false },
        { id: 'qwen-3-32b', name: 'Qwen 3 32B', context: 131072, vision: false, tools: true, reasoning: true },
      ],
    },
    {
      id: 'mistral',
      name: 'Mistral',
      baseUrl: 'https://api.mistral.ai/v1',
      keyPrefix: '',
      keyUrl: 'https://console.mistral.ai/api-keys',
      keyHint: 'console.mistral.ai → API Keys',
      blurb: 'Бесплатный «Experiment»-план: несколько запросов в минуту без карты.',
      caps: { streamUsage: false },
      fallback: [
        { id: 'mistral-small-latest', name: 'Mistral Small', context: 131072, vision: true, tools: true, reasoning: false },
        { id: 'open-mistral-nemo', name: 'Mistral Nemo', context: 131072, vision: false, tools: true, reasoning: false },
        { id: 'mistral-large-latest', name: 'Mistral Large', context: 131072, vision: true, tools: true, reasoning: false },
      ],
    },
  ];

  const byId = {};
  PROVIDERS.forEach((p) => { byId[p.id] = p; });

  const cache = {}; // id -> { at, models }

  function store() {
    return global.Store && global.Store.state ? global.Store.state.settings : null;
  }

  function readCache(id) {
    if (cache[id]) return cache[id];
    try {
      const raw = JSON.parse(localStorage.getItem(STORE_CACHE + ':' + id) || 'null');
      if (raw && raw.at) { cache[id] = raw; return raw; }
    } catch (e) { /* ignore */ }
    return null;
  }

  function writeCache(id, models) {
    cache[id] = { at: Date.now(), models };
    try { localStorage.setItem(STORE_CACHE + ':' + id, JSON.stringify(cache[id])); } catch (e) { /* ignore */ }
  }

  function prettyName(id) {
    return String(id || '')
      .split('/').pop()
      .replace(/:free$/, '')
      .replace(/[-_]/g, ' ')
      .replace(/\b(\w)/g, (c) => c.toUpperCase())
      .replace(/\bGpt\b/g, 'GPT').replace(/\bOss\b/g, 'OSS').replace(/\bLlm\b/g, 'LLM')
      .replace(/\bAi\b/g, 'AI');
  }

  function vendorOf(id, provider) {
    if (!id.includes('/')) return provider.name;
    const v = id.split('/')[0];
    return v.charAt(0).toUpperCase() + v.slice(1);
  }

  const num = (v) => {
    if (v == null) return 0;
    const n = parseFloat(v);
    return isFinite(n) ? n : 0;
  };

  /* Per-provider normalisation. Unknown shapes fall back to sane defaults so a
     changed API never leaves the picker empty. */
  function normalize(provider, raw) {
    const id = raw.id || raw.name;
    if (!id) return null;
    const base = {
      id: String(id),
      name: raw.display_name || raw.name || prettyName(id),
      vendor: vendorOf(String(id), provider),
      context: 0,
      maxOut: 0,
      vision: false,
      tools: false,
      reasoning: false,
      free: false,
      active: raw.active !== false,
      pricing: raw.pricing || null,
    };
    const feats = raw.supported_features || [];
    const input = raw.input_modalities || (raw.architecture && raw.architecture.input_modalities) || [];
    const params = raw.supported_parameters || [];

    if (provider.id === 'groq') {
      base.context = raw.context_window || 0;
      base.maxOut = raw.max_completion_tokens || 0;
      base.vision = input.includes('image');
      base.tools = feats.includes('tools');
      base.reasoning = feats.includes('reasoning');
      base.free = true;
    } else if (provider.id === 'openrouter') {
      base.context = raw.context_length || (raw.top_provider && raw.top_provider.context_length) || 0;
      base.maxOut = (raw.top_provider && raw.top_provider.max_completion_tokens) || 0;
      base.vision = input.includes('image');
      base.tools = params.includes('tools') || params.includes('tool_choice');
      base.reasoning = params.includes('reasoning') || params.includes('include_reasoning');
      const p = raw.pricing || {};
      base.free = id.endsWith(':free') || (num(p.prompt) === 0 && num(p.completion) === 0);
    } else if (provider.id === 'google') {
      base.context = raw.input_token_limit || raw.context_length || 1048576;
      base.maxOut = raw.output_token_limit || 8192;
      base.vision = true;
      base.tools = /gemini|gemma-3/i.test(id);
      base.reasoning = /2\.5|thinking/i.test(id);
      base.free = true;
    } else if (provider.id === 'cerebras') {
      base.context = raw.context_length || raw.max_context_length || 131072;
      base.maxOut = raw.max_completion_tokens || 0;
      base.vision = false;
      base.tools = true;
      base.reasoning = /gpt-oss|qwen3|reason/i.test(id);
      base.free = true;
    } else if (provider.id === 'mistral') {
      const caps = raw.capabilities || {};
      base.context = raw.max_context_length || 131072;
      base.maxOut = 0;
      base.vision = !!caps.vision;
      base.tools = caps.function_calling !== false;
      base.reasoning = false;
      base.free = true;
    } else if (provider.id === 'local') {
      base.context = raw.context_length || raw.max_context_length || raw.n_ctx || 8192;
      base.maxOut = raw.max_completion_tokens || 0;
      const meta = raw.meta || {};
      base.vision = !!(raw.vision || raw.multimodal || /mmproj|vision/i.test(JSON.stringify(meta)));
      base.tools = true;
      base.reasoning = /thinking|reason/i.test(String(id));
      base.free = true;
      base.vendor = 'Локальная';
    }

    base.name = provider.id === 'openrouter'
      ? String(base.name).replace(/\s*\(free\)$/i, '') + (base.free ? ' · free' : '')
      : base.name;
    return base;
  }

  function isUsable(provider, m) {
    if (!m || !m.active) return false;
    if (EXCLUDE.test(m.id)) return false;
    if (provider.id === 'openrouter' && /:free$/.test(m.id) && !m.tools) {
      /* free non-tool models are still fine for chat, keep them */
    }
    return true;
  }

  function sortModels(list, provider) {
    return list.sort((a, b) => {
      if (provider.id === 'openrouter' && a.free !== b.free) return a.free ? -1 : 1;
      if (a.tools !== b.tools) return a.tools ? -1 : 1;
      if (a.vendor !== b.vendor) return a.vendor.localeCompare(b.vendor);
      return b.context - a.context;
    });
  }

  // The built-in server may run on the same machine as the browser. A direct
  // loopback probe is faster than the public HTTPS name and, unlike it, never
  // enters a VPN or a local proxy. Probe once per page load and remember it.
  let localDirect = false;
  let localProbe = null;

  function probeLocalDirect() {
    if (localProbe) return localProbe;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 1200);
    localProbe = fetch('http://127.0.0.1:11435/v1/models', { signal: ctl.signal, cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        localDirect = !!(data && Array.isArray(data.models) && data.models.length);
        return localDirect;
      })
      .catch(() => false)
      .finally(() => {
        clearTimeout(timer);
        localProbe = null;
      });
    return localProbe;
  }

  const Providers = {
    all: () => PROVIDERS,
    get(id) { return byId[id] || PROVIDERS[0]; },
    current() { return this.get(store() && store().provider); },
    probeLocalDirect,

    key(id) {
      const s = store();
      if (!s) return '';
      const k = (s.keys && s.keys[id || s.provider]) || '';
      return String(k).trim();
    },

    baseUrl(id) {
      const p = this.get(id || (store() && store().provider));
      const s = store();
      const custom = s && s.localBaseUrl ? String(s.localBaseUrl).trim() : '';
      if (p.id === 'local') {
        const host = (global.location && location.hostname) || '';
        const isPublicDefault = !custom || custom.includes('mgeparovoz.duckdns.org') || custom.includes('trycloudflare.com');
        // The model server is reachable on this machine: talk to it directly.
        // This bypasses VPN tunnels and local proxies that cannot hairpin home.
        if (localDirect && isPublicDefault) return 'http://127.0.0.1:11435/v1';
        // When opened on the host itself, use the local queue proxy (it has the
        // same rate limit and streaming behaviour as the public endpoint).
        if (host === 'localhost' || host === '127.0.0.1') {
          if (isPublicDefault) return 'http://127.0.0.1:11435/v1';
          return custom.replace(/\/+$/, '');
        }
        // Public visitors: never use localhost/old tunnel values from stale storage.
        if (custom && !custom.includes('127.0.0.1') && !custom.includes('localhost') && !custom.includes('trycloudflare.com')) {
          return custom.replace(/\/+$/, '');
        }
        return p.baseUrl.replace(/\/+$/, '');
      }
      return p.baseUrl.replace(/\/+$/, '');
    },

    setKey(id, value) {
      const s = store();
      if (!s) return;
      if (!s.keys) s.keys = {};
      s.keys[id] = String(value || '').trim();
      global.Store.save(true);
    },

    hasKey(id) {
      const pid = id || (store() && store().provider);
      if (pid === 'local') return true;
      return !!this.key(pid);
    },

    headers(provider) {
      const p = provider || this.current();
      const h = { 'Content-Type': 'application/json' };
      const k = this.key(p.id);
      if (k) h.Authorization = 'Bearer ' + k;
      Object.assign(h, p.headers || {});
      return h;
    },

    fallbackModels(id) {
      const p = this.get(id);
      return (p.fallback || []).map((m) => Object.assign({
        vendor: vendorOf(m.id, p), maxOut: 0, reasoning: false, free: true,
        active: true, pricing: null, vision: !!m.vision, tools: !!m.tools,
      }, m));
    },

    cachedModels(id) {
      const c = readCache(this.get(id).id);
      if (c && Array.isArray(c.models) && c.models.length) return c.models;
      return this.fallbackModels(id);
    },

    async listModels(id, force) {
      const p = this.get(id);
      const now = Date.now();
      const cached = readCache(p.id);
      if (!force && cached && now - cached.at < CACHE_TTL && cached.models && cached.models.length) return cached.models;

      if (p.id !== 'local' && !this.key(p.id)) return this.fallbackModels(p.id);

      let res;
      try {
        res = await fetch(this.baseUrl(p.id) + '/models', { headers: this.headers(p) });
      } catch (e) {
        if (cached && cached.models && cached.models.length) return cached.models;
        const err = new Error('Нет связи с ' + p.name + '. Проверьте интернет.');
        err.code = 'network';
        throw err;
      }
      if (!res.ok) {
        if (cached && cached.models && cached.models.length) return cached.models;
        const err = new Error(res.status === 401
          ? p.name + ' не принял ключ. Проверьте его в настройках.'
          : 'Не удалось получить список моделей ' + p.name + ' (HTTP ' + res.status + ').');
        err.status = res.status;
        throw err;
      }
      const data = await res.json();
      const rows = Array.isArray(data.data) ? data.data : (Array.isArray(data) ? data : []);
      let models = rows.map((raw) => normalize(p, raw)).filter((m) => isUsable(p, m));
      models = sortModels(models, p);
      if (!models.length) return this.fallbackModels(p.id);
      writeCache(p.id, models);
      return models;
    },

    /* Full reset when the visitor switches provider. */
    async activate(id) {
      const s = store();
      if (!s) return;
      if (id === 'local') await this.probeLocalDirect();
      s.provider = id;
      const models = await this.listModels(id, false).catch(() => this.fallbackModels(id));
      const current = models.find((m) => m.id === s.model);
      if (!current) {
        const tool = models.find((m) => m.tools) || models[0];
        if (tool) s.model = tool.id;
      }
      global.Store.save(true);
      return models;
    },

    /* Rough token estimate: good enough for trimming, no tokenizer shipped. */
    estimateTokens(text) {
      const s = String(text || '');
      if (!s) return 0;
      const cyr = (s.match(/[А-Яа-яЁё]/g) || []).length;
      const rest = s.length - cyr;
      return Math.ceil(cyr / 2.2 + rest / 3.6);
    },

    estimateMessages(messages) {
      return (messages || []).reduce((sum, m) => {
        if (Array.isArray(m.content)) {
          return sum + m.content.reduce((n, part) => {
            if (part.type === 'text') return n + this.estimateTokens(part.text);
            if (part.type === 'image_url') return n + 900;
            return n + 16;
          }, 4);
        }
        return sum + this.estimateTokens(m.content) + 6 + (m.tool_calls ? 60 : 0);
      }, 0);
    },
  };

  global.Providers = Providers;
  global.PROVIDERS = PROVIDERS;
})(typeof globalThis !== 'undefined' ? globalThis : this);
