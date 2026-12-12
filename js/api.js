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
    }
  }

  const API = {
    modelsCache: null,

    provider() {
      return global.Providers ? Providers.current() : null;
    },

    base() {
      const p = this.provider();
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
      msg = String(msg || '').slice(0, 400);
      const raw = msg;
      if (res.status === 401) msg = name + ' не принял ключ. Проверьте его в настройках.';
      else if (res.status === 402) msg = 'На ключе ' + name + ' закончились кредиты.';
      else if (res.status === 403) msg = 'Доступ к этой модели закрыт для вашего ключа ' + name + '.';
      else if (res.status === 404) msg = 'Модель не найдена у ' + name + '. Выберите другую.';
      else if (res.status === 429) msg = 'Лимит запросов ' + name + '. Подождите немного и попробуйте снова.';
      else if (res.status === 413) msg = 'Запрос слишком большой для ' + name + '. Сократите историю или вложения.';
      else if (res.status >= 500) msg = 'Сервер ' + name + ' временно недоступен. Попробуйте ещё раз.';
      else if (/context|too many tokens|maximum.*token/i.test(raw)) msg = 'История не помещается в контекст модели. Начните новый чат или сократите сообщение.';
      else if (!msg) msg = 'Ошибка ' + res.status;
      const ra = parseInt(res.headers.get('retry-after') || '0', 10);
      return new ApiError(msg, res.status, code || raw, ra, name);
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
      const budget = Math.max(2000, Math.floor(context * 0.72) - (o.maxTokens || 4096));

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
      const max = opts.maxTokens || s.maxTokens || 4096;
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

      const send = async (b) => {
        let res;
        try {
          res = await fetch(this.base() + '/chat/completions', {
            method: 'POST',
            headers: this.headers(),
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
