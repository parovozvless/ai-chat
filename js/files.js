/* Chat workspace: files produced by the interpreter, uploads, previews. */
(function (global) {
  'use strict';

  const MAX_FILE = 50 * 1024 * 1024;
  const MAX_TOTAL = 120 * 1024 * 1024;
  const cache = {}; // chatId -> [file]
  const urls = new Map(); // name -> object URL

  function chatId() {
    const chat = global.Store && Store.activeChat();
    return chat ? chat.id : 'scratch';
  }

  function guessMime(name) {
    const ext = String(name).toLowerCase().split('.').pop();
    return ({
      png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
      csv: 'text/csv', tsv: 'text/tab-separated-values', json: 'application/json', txt: 'text/plain', md: 'text/markdown',
      py: 'text/x-python', js: 'text/javascript', html: 'text/html', css: 'text/css', xml: 'application/xml',
      pdf: 'application/pdf', zip: 'application/zip',
      xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      parquet: 'application/octet-stream',
    })[ext] || 'application/octet-stream';
  }

  const Files = {
    MAX_FILE,
    MAX_TOTAL,

    /** Hidden bookkeeping files (docgen report state) stay inside the chat but
        are never shown to the user or to the model's list_files/read_file. */
    isInternal(name) {
      return /^\.docgen-[\w.-]+\.json$/i.test(String(name || ''));
    },

    async loadAll(id) {
      const key = id || chatId();
      if (cache[key]) return cache[key];
      const rows = await Store.listFiles(key);
      cache[key] = rows
        .filter((f) => f && f.name && f.bytes)
        .map((f) => ({ name: f.name, mime: f.mime || guessMime(f.name), size: f.bytes.byteLength, bytes: new Uint8Array(f.bytes), createdAt: f.createdAt, source: f.source }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return cache[key];
    },

    async load(id) {
      return (await this.loadAll(id)).filter((f) => !this.isInternal(f.name));
    },

    peek(id) {
      return (cache[id || chatId()] || []).filter((f) => !this.isInternal(f.name));
    },

    async refresh(id) {
      delete cache[id || chatId()];
      return this.load(id);
    },

    /** Replaces the workspace with what the sandbox reports (source of truth). */
    async syncFromSandbox(id, sandboxFiles) {
      const key = id || chatId();
      const current = await this.loadAll(key);
      const seen = new Set();
      const next = [];
      for (const f of sandboxFiles || []) {
        if (!f || !f.name || !f.bytes) {
          const old = current.find((c) => c.name === f.name);
          if (old) { next.push(old); seen.add(old.name); }
          continue;
        }
        seen.add(f.name);
        const size = f.bytes.byteLength;
        if (size > MAX_FILE) continue;
        next.push({ name: f.name, mime: guessMime(f.name), size, bytes: new Uint8Array(f.bytes), createdAt: Date.now(), source: 'run' });
      }
      // Report state survives runs that do not touch docgen (and the fresh
      // server working directory of the next call).
      for (const f of current) {
        if (this.isInternal(f.name) && !seen.has(f.name)) {
          next.push(f);
          seen.add(f.name);
        }
      }
      const removed = current.filter((c) => !seen.has(c.name));
      for (const f of removed) {
        await Store.deleteFile(key, f.name);
        this.revoke(key, f.name);
      }
      for (const f of next) await Store.putFile(key, f);
      cache[key] = next.sort((a, b) => a.name.localeCompare(b.name));
      return this.peek(key);
    },

    /** Files in the shape the sandbox expects before a run. */
    async forSandbox(id) {
      const files = await this.loadAll(id);
      return files
        .filter((f) => f.bytes && f.size <= MAX_FILE)
        .map((f) => ({ name: f.name, bytes: f.bytes, size: f.size }));
    },

    async addUpload(id, file) {
      const key = id || chatId();
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (bytes.byteLength > MAX_FILE) throw new Error('Файл больше ' + Math.round(MAX_FILE / 1048576) + ' МБ');
      const name = uniqueName(await this.load(key), file.name || 'upload.bin');
      return this.addBytes(key, name, bytes, file.type || guessMime(name), 'upload');
    },

    async addBytes(id, name, bytes, mime, source) {
      const key = id || chatId();
      if (bytes.byteLength > MAX_FILE) throw new Error('Файл больше ' + Math.round(MAX_FILE / 1048576) + ' МБ');
      const list = await this.load(key);
      const clean = String(name).replace(/^\/+/, '') || 'file.bin';
      const total = list.reduce((n, f) => n + f.size, 0) + bytes.byteLength;
      if (total > MAX_TOTAL) throw new Error('Слишком много файлов в чате: лимит ' + Math.round(MAX_TOTAL / 1048576) + ' МБ');
      const item = { name: clean, mime: mime || guessMime(clean), size: bytes.byteLength, bytes, createdAt: Date.now(), source: source || 'run' };
      const idx = list.findIndex((f) => f.name === clean);
      if (idx >= 0) list[idx] = item; else list.push(item);
      cache[key] = list.sort((a, b) => a.name.localeCompare(b.name));
      this.revoke(key, clean);
      await Store.putFile(key, item);
      return item;
    },

    async remove(id, name) {
      const key = id || chatId();
      await Store.deleteFile(key, name);
      cache[key] = (cache[key] || []).filter((f) => f.name !== name);
      this.revoke(key, name);
    },

    async clear(id) {
      const key = id || chatId();
      await Store.clearFiles(key);
      cache[key] = [];
      for (const name of Array.from(urls.keys())) if (name.startsWith(key + '::')) this.revoke(key, name.slice(key.length + 2));
    },

    url(id, file) {
      const key = (id || chatId()) + '::' + file.name;
      if (urls.has(key)) return urls.get(key);
      const url = URL.createObjectURL(new Blob([file.bytes], { type: file.mime || guessMime(file.name) }));
      urls.set(key, url);
      return url;
    },

    revoke(id, name) {
      const key = (id || chatId()) + '::' + name;
      const url = urls.get(key);
      if (url) { URL.revokeObjectURL(url); urls.delete(key); }
    },

    download(id, file) {
      const a = document.createElement('a');
      a.href = this.url(id, file);
      a.download = file.name.split('/').pop();
      document.body.appendChild(a);
      a.click();
      a.remove();
    },

    downloadAll(id) {
      return this.load(id).then((files) => {
        if (!files.length) return;
        if (files.length === 1) { this.download(id, files[0]); return; }
        const zip = zipStore(files);
        const a = document.createElement('a');
        a.href = URL.createObjectURL(zip);
        a.download = 'files.zip';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      });
    },

    async text(file, max) {
      const bytes = file.bytes.subarray(0, max || 200000);
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    },

    kindOf(name) {
      const ext = String(name || '').toLowerCase().split('.').pop();
      if (/^(png|jpe?g|gif|webp|svg|bmp|avif)$/.test(ext)) return 'image';
      if (ext === 'pdf') return 'pdf';
      if (/^(docx?|rtf|odt|pages)$/.test(ext)) return 'doc';
      if (/^(xlsx?|csv|tsv|ods|numbers)$/.test(ext)) return 'sheet';
      if (/^(zip|tar|gz|tgz|7z|rar|bz2|xz)$/.test(ext)) return 'archive';
      if (/^(py|js|ts|jsx|tsx|html|css|json|xml|sql|sh|bash|ya?ml|ini|toml|ipynb)$/.test(ext)) return 'code';
      return 'file';
    },

    isImage(file) { return /^image\//.test(file.mime || ''); },
    isText(file) {
      return /^text\//.test(file.mime || '') || /json|xml|csv|javascript|python|x-sh|tsv/i.test(file.mime || '') || /\.(csv|tsv|txt|md|json|py|js|css|html|xml|sql|ya?ml|ini|log)$/i.test(file.name);
    },
    isPdf(file) { return /pdf/i.test(file.mime || '') || /\.pdf$/i.test(file.name); },

    human(size) {
      if (size < 1024) return size + ' Б';
      if (size < 1024 * 1024) return (size / 1024).toFixed(1).replace('.0', '') + ' КБ';
      return (size / 1048576).toFixed(1).replace('.0', '') + ' МБ';
    },
  };

  function uniqueName(list, name) {
    const taken = new Set(list.map((f) => f.name));
    if (!taken.has(name)) return name;
    const dot = name.lastIndexOf('.');
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    let i = 2;
    while (taken.has(base + '-' + i + ext)) i++;
    return base + '-' + i + ext;
  }

  /* ---- minimal ZIP (store only): enough to hand several files over at once ---- */
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[i] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function zipStore(files) {
    const enc = new TextEncoder();
    const locals = [];
    const centrals = [];
    let offset = 0;
    files.forEach((f) => {
      const name = enc.encode(f.name);
      const data = f.bytes;
      const crc = crc32(data);
      const local = new Uint8Array(30 + name.length);
      const dv = new DataView(local.buffer);
      dv.setUint32(0, 0x04034b50, true);
      dv.setUint16(4, 20, true);
      dv.setUint16(6, 0x0800, true);
      dv.setUint16(8, 0, true);
      dv.setUint16(10, 0, true);
      dv.setUint16(12, 0x21, true);
      dv.setUint32(14, crc, true);
      dv.setUint32(18, data.length, true);
      dv.setUint32(22, data.length, true);
      dv.setUint16(26, name.length, true);
      dv.setUint16(28, 0, true);
      local.set(name, 30);
      locals.push(local, data);

      const central = new Uint8Array(46 + name.length);
      const cv = new DataView(central.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, 0, true);
      cv.setUint16(14, 0x21, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, data.length, true);
      cv.setUint32(24, data.length, true);
      cv.setUint16(28, name.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      central.set(name, 46);
      centrals.push(central);
      offset += local.length + data.length;
    });
    const centralSize = centrals.reduce((n, c) => n + c.length, 0);
    const end = new Uint8Array(22);
    const ev = new DataView(end.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, files.length, true);
    ev.setUint16(10, files.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    return new Blob([...locals, ...centrals, end], { type: 'application/zip' });
  }

  global.Files = Files;
})(typeof globalThis !== 'undefined' ? globalThis : this);
