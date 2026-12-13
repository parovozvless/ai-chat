/* OpenAI-compatible chat client: provider-aware, streaming, tool calls. */
(function (global) {
  'use strict';

  class ApiError extends Error {
    constructor(message, status, code, retryAfter, provider) {
      super(message);
      this.name = 'ApiError';
      this.status = status || 0;
      this.code = code || '';
      this.retryAfter = retryAfter || 0;
      this.provider = provider || '';
      this.retryDaily = false;
      this.raw = '';
      this.waitedMs = 0;
    }
  }

  /* Rate limits are usually per minute: wait for the provider to let us in
     again instead of failing the whole answer. Long or daily limits are not
     waited out — the user gets a clear message instead. */
  const RETRY_TOTAL_MS = 180000;
  const RETRY_SINGLE_MS = 90000;
  const RETRY_ATTEMPTS = 6;
  const WAIT_MIN_MS = 1200;
  const WAIT_MAX_MS = 90000;

  function parseDuration(text) {
    const s = String(text == null ? '' : text).trim().toLowerCase();
    if (!s) return 0;
    if (/^\d+(?:[.,]\d+)?$/.test(s)) return parseFloat(s.replace(',', '.'));
    let total = 0;
    const re = /(\d+(?:[.,]\d+)?)\s*(ms|milliseconds?|мс|s|secs?|seconds?|с|m|mins?|minutes?|мин|м|h|hours?|ч)/g;
    let m;
    while ((m = re.exec(s))) {
      const v = parseFloat(m[1].replace(',', '.'));
      const u = m[2];
      if (/^(ms|milliseconds?|мс)/.test(u)) total += v / 1000;
      else if (/^(h|hours?|ч)/.test(u)) total += v * 3600;
      else if (/^(m|mins?|minutes?|мин|м)$/.test(u)) total += v * 60;
      else total += v;
    }
    return total;
  }

  function humanWait(seconds) {
    const s = Math.max(1, Math.round(Number(seconds) || 0));
    if (s < 60) return s + ' с';
    const m = Math.floor(s / 60);
    const rest = s % 60;
    return rest ? m + ' мин ' + rest + ' с' : m + ' мин';
  }

  function sleep(ms, signal) {
    return new Promise((resolve) => {
      if (signal && signal.aborted) return resolve({ aborted: true });
      const done = () => { cleanup(); resolve({}); };
      const timer = setTimeout(done, ms);
      const onAbort = () => { clearTimeout(timer); cleanup(); resolve({ aborted: true }); };
      const cleanup = () => { if (signal) signal.removeEventListener('abort', onAbort); };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  const API = {
    modelsCache: null,

    provider() {
      return global.Providers ? Providers.current() : null;
    },

    base() {
      const p = this.provider();
      if (global.Providers) return Providers.baseUrl(p ? p.id : undefined);
      if (p) return p.baseUrl.replace(/\/+$/, '');
      return 'https://api.groq.com/openai/v1';
    },

    key() {
      return global.Providers ? Providers.key() : '';
    },

    headers(extra) {
      const h = global.Providers ? Providers.headers() : { 'Content-Type': 'application/json' };
      const k = this.key();
      if (k && !h.Authorization) h.Authorization = 'Bearer ' + k;
      return Object.assign(h, extra || {});
    },

    async _readError(res) {
      const p = this.provider();
      const name = p ? p.name : 'API';
      let text = '';
      try { text = await res.text(); } catch (e) { /* ignore */ }
      let msg = text;
      let code = '';
      try {
        const j = JSON.parse(text);
        const e = j.error || j;
        msg = e.message || e.detail || (Array.isArray(e) ? e[0] && (e[0].message || e[0].msg) : '') || text;
        code = e.code || e.type || '';
        if (Array.isArray(msg)) msg = msg.join('; ');
      } catch (e) { /* plain text */ }
      const raw = String(msg || text || '');
      const rawAll = String(text || raw);
      const lower = rawAll.toLowerCase();

      // Retry hints: headers first, then the provider's error text.
      const hints = [];
      const ra = res.headers.get('retry-after');
      if (ra) {
        if (/^\d+(?:[.,]\d+)?$/.test(ra.trim())) hints.push(parseFloat(ra.replace(',', '.')));
        else {
          const at = Date.parse(ra);
          if (!isNaN(at)) hints.push((at - Date.now()) / 1000);
        }
      }
      ['x-ratelimit-reset-requests', 'x-ratelimit-reset-tokens', 'ratelimit-reset', 'x-ratelimit-reset'].forEach((h) => {
        const v = res.headers.get(h);
        if (!v) return;
        let sec = parseDuration(v);
        if (sec > 1e12) sec = sec / 1000 - Date.now() / 1000;
        else if (sec > 1e9) sec = sec - Date.now() / 1000;
        if (sec > 0) hints.push(sec);
      });
      const mh = rawAll.match(/try again in\s*(\d+(?:[.,]\d+)?)\s*(ms|s|secs?|seconds?)/i)
        || rawAll.match(/"retryDelay"\s*:\s*"(\d+(?:[.,]\d+)?)s"/i)
        || rawAll.match(/retry_after_seconds"?\s*:\s*"?(\d+(?:[.,]\d+)?)/i)
        || rawAll.match(/retry (?:in|after)\s*(\d+(?:[.,]\d+)?)\s*(ms|s|secs?|seconds?)/i);
      if (mh) {
        const val = parseFloat(mh[1].replace(',', '.'));
        const unit = String(mh[2] || 's').toLowerCase();
        hints.push(/^ms/.test(unit) ? val / 1000 : val);
      }
      const hint = hints.filter((x) => x > 0 && x < 86400).sort((a, b) => a - b)[0] || 0;
      const daily = /per[\s-]?day|per[\s-]?24|daily|tokens? per day|requests? per day|free-models-per-day|\btpd\b|\brpd\b|в день|дневн/.test(lower);

      msg = String(raw || '').slice(0, 400);
      if (res.status === 401) msg = name + ' не принял ключ. Проверьте его в настройках.';
      else if (res.status === 402) msg = 'На ключе ' + name + ' закончились кредиты.';
      else if (res.status === 403) msg = 'Доступ к этой модели закрыт для вашего ключа ' + name + '.';
      else if (res.status === 404) msg = 'Модель не найдена у ' + name + '. Выберите другую.';
      else if (res.status === 429) {
        const type = String(code || '').toLowerCase();
        if (type === 'rate_limit') {
          msg = name + ': не больше одного запроса в минуту.' + (hint ? ' Повторите через ' + humanWait(hint) + '.' : '');
        } else if (type === 'queue_full') {
          msg = name + ': очередь заполнена. Подождите немного — запрос повторится автоматически.';
        } else if (type === 'queue_timeout') {
          msg = name + ': модель долго занята. Запрос повторится автоматически.';
        } else if (daily) msg = 'Лимит ' + name + ': дневная квота исчерпана. Попробуйте завтра или выберите другого провайдера.';
        else if (hint) msg = 'Лимит ' + name + ': слишком много запросов. Освободится примерно через ' + humanWait(hint) + '.';
        else msg = 'Лимит ' + name + ': слишком много запросов. Подождите немного и попробуйте снова.';
      }
      else if (res.status === 413) msg = 'Запрос слишком большой для ' + name + '. Сократите историю или вложения.';
      else if (res.status >= 500) msg = 'Сервер ' + name + ' временно недоступен. Попробуйте ещё раз.';
      else if (/context|too many tokens|maximum.*token/i.test(raw)) msg = 'История не помещается в контекст модели. Начните новый чат или сократите сообщение.';
      else if (!msg) msg = 'Ошибка ' + res.status;
      const err = new ApiError(msg, res.status, code || raw, hint, name);
      err.raw = rawAll.slice(0, 1200);
      err.retryDaily = daily;
      return err;
    },

    /** Delay before the next attempt, honouring the provider's retry hint. */
    retryDelay(err, attempt) {
      const sec = Number(err && err.retryAfter) || 0;
      let ms = sec > 0 ? sec * 1000 : (attempt === 0 ? 1500 : Math.min(30000, 1500 * Math.pow(2, attempt)));
      ms = Math.max(WAIT_MIN_MS, Math.min(WAIT_MAX_MS, ms));
      return Math.round(ms + Math.random() * 400);
    },

    limitFinalMessage(err, waitedMs) {
      const name = (err && err.provider) || 'сервис';
      if (err && err.retryDaily) {
        return 'Лимит ' + name + ': дневная квота исчерпана. Попробуйте завтра или выберите другого провайдера.';
      }
      if (waitedMs > 0) {
        return 'Лимит ' + name + ' не снялся за ' + humanWait(waitedMs / 1000) + '. Подождите ещё немного, смените модель или провайдера.';
      }
      const hint = Number(err && err.retryAfter) || 0;
      return 'Лимит ' + name + (hint ? ': освободится примерно через ' + humanWait(hint) : '') +
        '. Слишком долго ждать автоматически — повторите позже или выберите другую модель.';
    },

    /* ---------- messages ---------- */

    /**
     * Converts stored chat messages to the API shape and trims old turns so the
     * request fits the model window. Trimming is silent but reported back.
     */
    buildMessages(history, systemPrompt, opts) {
      const o = opts || {};
      const model = o.modelInfo || null;
      const context = (model && model.context) || 131072;
      const maxOut = Math.max(512, Number(o.maxTokens) || 4096);
      const reserve = Math.min(maxOut, Math.max(1024, Math.floor(context * 0.35)));
      const budget = Math.max(2000, Math.floor(context * 0.80) - reserve);

      const out = [];
      if (systemPrompt && systemPrompt.trim()) out.push({ role: 'system', content: systemPrompt.trim() });
      history.forEach((m) => {
        if (m.role === 'assistant' && (!m.content || m.error)) return;
        if (m.role === 'user') {
          if (m.attachments && m.attachments.length) {
            const parts = [];
            if (m.content) parts.push({ type: 'text', text: m.content });
            m.attachments.forEach((a) => {
              if (a.dataUrl && /^data:image\//.test(a.dataUrl)) parts.push({ type: 'image_url', image_url: { url: a.dataUrl } });
            });
            if (parts.length) out.push({ role: 'user', content: parts });
            else out.push({ role: 'user', content: m.content || '' });
          } else {
            out.push({ role: 'user', content: m.content || '' });
          }
        } else if (m.role === 'assistant') {
          out.push({ role: 'assistant', content: m.content || '' });
        }
      });

      // Trim from the oldest side, always keeping the system prompt.
      let trimmed = 0;
      if (global.Providers && out.length > 2) {
        let total = Providers.estimateMessages(out);
        while (total > budget && out.length > 2) {
          const idx = out[0].role === 'system' ? 1 : 0;
          out.splice(idx, 1);
          trimmed++;
          total = Providers.estimateMessages(out);
        }
        // A single oversized message: cut its text so the request still works.
        const last = out[out.length - 1];
        if (total > budget && last && typeof last.content === 'string' && last.content.length > 2000) {
          const over = Math.ceil((total - budget) * 3.2);
          last.content = '[…начало сообщения сокращено…]\n' + last.content.slice(Math.max(0, over));
        }
      }
      out.trimmed = trimmed;
      return out;
    },

    /* ---------- models ---------- */
    async listModels(force, providerId) {
      if (!global.Providers) throw new ApiError('Модуль провайдеров не загрузился.');
      const id = providerId || (Store.state.settings.provider || 'groq');
      return Providers.listModels(id, force);
    },

    /** Resolves the model descriptor for the active chat. */
    modelInfo(id) {
      const st = global.App && App.state;
      const list = (st && st.models && st.models.length) ? st.models : null;
      if (list) {
        const hit = list.find((m) => m.id === id);
        if (hit) return hit;
      }
      if (global.Providers) {
        const cached = Providers.cachedModels(Store.state.settings.provider);
        return cached.find((m) => m.id === id) || null;
      }
      return null;
    },

    /* ---------- chat ---------- */

    _body(opts) {
      const s = Store.state.settings;
      const p = this.provider();
      const caps = (p && p.caps) || {};
      const body = {
        model: opts.model,
        messages: opts.messages,
        stream: opts.stream !== false,
      };
      if (typeof opts.temperature === 'number') body.temperature = opts.temperature;
      else if (typeof s.temperature === 'number') body.temperature = s.temperature;
      if (typeof opts.topP === 'number') body.top_p = opts.topP;
      else if (typeof s.topP === 'number') body.top_p = s.topP;
      let max = opts.maxTokens || s.maxTokens || 4096;
      const info = opts.modelInfo || this.modelInfo(opts.model);
      if (info && info.context) {
        const ctx = Number(info.context) || 0;
        if (ctx > 0) {
          const used = global.Providers ? Providers.estimateMessages(opts.messages) : 0;
          const room = Math.max(256, ctx - used - 192);
          max = Math.min(max, Math.floor(ctx * 0.5), room);
          max = Math.max(256, Math.floor(max));
        }
      }
      if (p && p.id === 'groq') body.max_completion_tokens = max;
      else body.max_tokens = max;
      if (body.stream && caps.streamUsage) body.stream_options = { include_usage: true };
      if (opts.tools && opts.tools.length) {
        body.tools = opts.tools;
        body.tool_choice = opts.toolChoice || 'auto';
        if (opts.parallelTools === false) body.parallel_tool_calls = false;
      }
      if (opts.reasoning && p && p.id === 'groq') body.reasoning_effort = opts.reasoning;
      return body;
    },

    /**
     * Streams a completion.
     * Returns { content, reasoning, usage, model, toolCalls, finishReason,
     *           aborted, elapsed, ttft }.
     * Callbacks: onDelta(text), onReasoning(text), onUsage(usage).
     */
    async chat(opts) {
      const started = performance.now();
      const body = this._body(opts);
      const p = this.provider();
      const turnId = opts.turnId || ('turn-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8));

      const sendOnce = async (b) => {
        let res;
        try {
          const headers = this.headers();
          // Only the built-in model needs turn grouping: its proxy allows one
          // user turn per minute but must let agent tool-calls continue.
          if (p && p.id === 'local') {
            headers['X-Turn-Id'] = turnId;
            const cid = Store.state.settings.clientId;
            if (cid) headers['X-Client-Id'] = cid;
          }
          res = await fetch(this.base() + '/chat/completions', {
            method: 'POST',
            headers,
            body: JSON.stringify(b),
            signal: opts.signal,
          });
        } catch (e) {
          if (e && e.name === 'AbortError') return { aborted: true };
          throw new ApiError('Нет связи с ' + (p ? p.name : 'API') + '. Проверьте интернет.', 0, 'network', 0, p && p.name);
        }
        if (!res.ok) throw await this._readError(res);
        return { res, body: b };
      };

      // A per-minute rate limit is transient: wait for the provider and repeat
      // instead of failing the answer. Daily limits and long waits stop at once.
      const send = async (b) => {
        let attempt = 0;
        let waited = 0;
        while (true) {
          try {
            return await sendOnce(b);
          } catch (err) {
            if (!err || err.status !== 429 || err.retryDaily) throw err;
            const hintMs = (Number(err.retryAfter) || 0) * 1000;
            const wait = this.retryDelay(err, attempt);
            if (attempt >= RETRY_ATTEMPTS - 1 || hintMs > RETRY_SINGLE_MS || wait > RETRY_SINGLE_MS + 500 || waited + wait > RETRY_TOTAL_MS) {
              err.waitedMs = waited;
              err.message = this.limitFinalMessage(err, waited);
              throw err;
            }
            attempt++;
            if (opts.onRetry) {
              try {
                opts.onRetry({
                  provider: err.provider || (p && p.name) || 'сервис',
                  delayMs: wait,
                  until: Date.now() + wait,
                  attempt,
                  daily: false,
                });
              } catch (e) { /* ignore */ }
            }
            const slept = await sleep(wait, opts.signal);
            if (slept.aborted) return { aborted: true };
            waited += wait;
          }
        }
      };

      let first;
      try {
        first = await send(body);
      } catch (err) {
        // Providers differ in what they accept: retry with leaner bodies.
        if (err && err.status === 400) {
          const lean = { ...body };
          delete lean.stream_options;
          delete lean.parallel_tool_calls;
          delete lean.reasoning_effort;
          try {
            first = await send(lean);
          } catch (e2) {
            if (e2 && e2.status === 400 && lean.tools) {
              const plain = { ...lean };
              delete plain.tools;
              delete plain.tool_choice;
              first = await send(plain);
            } else {
              throw e2;
            }
          }
        } else {
          throw err;
        }
      }
      if (first.aborted) return { content: '', reasoning: '', aborted: true, elapsed: performance.now() - started };

      const res = first.res;
      const sentBody = first.body;

      if (!sentBody.stream) {
        const j = await res.json();
        const choice = (j.choices && j.choices[0]) || {};
        const msg = choice.message || {};
        return {
          content: msg.content || '',
          reasoning: msg.reasoning || msg.reasoning_content || '',
          toolCalls: (msg.tool_calls || []).map((tc) => ({
            id: tc.id || 'call_' + Math.random().toString(36).slice(2, 8),
            type: 'function',
            function: { name: tc.function && tc.function.name, arguments: tc.function && tc.function.arguments },
          })),
          finishReason: choice.finish_reason || '',
          usage: j.usage || null,
          model: j.model || opts.model,
          elapsed: performance.now() - started,
        };
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let content = '';
      let reasoning = '';
      let usage = null;
      let model = opts.model;
      let firstTokenAt = 0;
      let finished = false;
      let finishReason = '';
      const toolAcc = [];

      const handleChunk = (json) => {
        if (!json) return;
        if (json.model) model = json.model;
        if (json.usage) usage = json.usage;
        if (json.x_groq && json.x_groq.usage) usage = json.x_groq.usage;
        const choice = json.choices && json.choices[0];
        if (!choice) return;
        const d = choice.delta || choice.message || {};
        const r = d.reasoning || d.reasoning_content || '';
        const c = d.content || '';
        if (r) {
          if (!firstTokenAt) firstTokenAt = performance.now();
          reasoning += r;
          if (opts.onReasoning) opts.onReasoning(r, reasoning);
        }
        if (c) {
          if (!firstTokenAt) { firstTokenAt = performance.now(); if (opts.onFirstToken) opts.onFirstToken(firstTokenAt - started); }
          content += c;
          if (opts.onDelta) opts.onDelta(c, content);
        }
        if (Array.isArray(d.tool_calls)) {
          d.tool_calls.forEach((tc, i) => {
            const idx = typeof tc.index === 'number' ? tc.index : i;
            if (!toolAcc[idx]) toolAcc[idx] = { id: '', type: 'function', function: { name: '', arguments: '' } };
            const slot = toolAcc[idx];
            if (tc.id) slot.id = tc.id;
            if (tc.type) slot.type = tc.type;
            const fn = tc.function || {};
            if (fn.name) slot.function.name = fn.name;
            if (fn.arguments) slot.function.arguments += fn.arguments;
          });
        }
        if (choice.finish_reason) { finished = true; finishReason = choice.finish_reason; }
      };

      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let nl;
          while ((nl = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, nl).replace(/\r$/, '').trim();
            buffer = buffer.slice(nl + 1);
            if (!line || line.startsWith(':')) continue;
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (payload === '[DONE]') { finished = true; continue; }
            try { handleChunk(JSON.parse(payload)); } catch (e) { /* partial json, ignore */ }
          }
        }
        const tail = buffer.trim();
        if (tail.startsWith('data:')) {
          const payload = tail.slice(5).trim();
          if (payload && payload !== '[DONE]') { try { handleChunk(JSON.parse(payload)); } catch (e) { /* ignore */ } }
        }
      } catch (e) {
        if (e && e.name === 'AbortError') {
          return { content, reasoning, usage, model, toolCalls: compactTools(toolAcc), aborted: true, elapsed: performance.now() - started };
        }
        throw e;
      }

      return {
        content,
        reasoning,
        usage,
        model,
        toolCalls: compactTools(toolAcc),
        finishReason,
        finished,
        elapsed: performance.now() - started,
        ttft: firstTokenAt ? firstTokenAt - started : 0,
      };
    },

    async testKey(providerId) {
      const models = await this.listModels(true, providerId);
      return models.length;
    },
  };

  function compactTools(acc) {
    return acc
      .filter(Boolean)
      .map((tc, i) => ({
        id: tc.id || 'call_' + i + '_' + Math.random().toString(36).slice(2, 7),
        type: 'function',
        function: { name: tc.function.name, arguments: tc.function.arguments || '{}' },
      }))
      .filter((tc) => tc.function.name);
  }

  global.API = API;
  global.ApiError = ApiError;
})(typeof globalThis !== 'undefined' ? globalThis : this);
