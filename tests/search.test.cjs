/* Throwaway checks for js/search.js (run inside the dev container). */
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

const code = fs.readFileSync(require('path').join(__dirname, '..', 'js', 'search.js'), 'utf8');
const ctx = {
  console, URL, URLSearchParams, TextEncoder, AbortController, atob,
  setTimeout, clearTimeout,
  fetch: async () => { throw new Error('fetch not mocked'); },
};
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(code, ctx);

const S = ctx.Search;
assert(S, 'Search global missing');
const t = S._test;

const bing = `Title: python asyncio - Bing

URL Source: https://www.bing.com/search?q=python+asyncio&format=rss

Markdown Content:
### [Python asyncio documentation](https://docs.python.org/3/library/asyncio.html)

asyncio is a library to write concurrent code using the async/await syntax.

[https://docs.python.org/3/library/asyncio.html](https://docs.python.org/3/library/asyncio.html)

Mon, 01 Dec 2025 10:00:00 GMT

### [Real Python: Async IO](https://realpython.com/async-io-python/?utm_source=bing)

A complete walkthrough of async IO in Python.

### [Broken](javascript:alert(1))

bad
`;
const parsed = t.parseBing(bing);
assert.strictEqual(parsed.length, 2, 'two valid bing results');
assert.strictEqual(parsed[0].url, 'https://docs.python.org/3/library/asyncio.html');
assert.ok(parsed[0].snippet.includes('concurrent'));
assert.ok(!parsed[1].url.includes('utm_source'), 'tracking params stripped');
assert.ok(!parsed.some((x) => x.url.startsWith('javascript')), 'non-http url dropped');

assert.strictEqual(
  t.unwrapUrl('http://www.bing.com/news/apiclick.aspx?ref=FexRss&aid=&tid=1&url=https%3a%2f%2fwww.mk.ru%2fscience%2f2026%2f12%2f09%2fa.html&c=7&mkt=ru-ru'),
  'https://www.mk.ru/science/2026/12/09/a.html'
);

const deduped = t.dedupe([
  { url: 'https://a.com/x?utm_source=q', title: 'A' },
  { url: 'https://a.com/x', title: 'A2' },
  { url: 'https://b.com/' },
]);
assert.strictEqual(deduped.length, 2);
assert.strictEqual(deduped[0].title, 'A');

const garbage = [
  { title: 'my.xfinity.com', url: 'http://my.xfinity.com/', snippet: 'We would like to show you a description here.' },
  { title: 'How to create an app password for Outlook', url: 'https://forums.xfinity.com/conversations/email/x', snippet: 'Outlook is requesting an app password.' },
];
assert.strictEqual(t.relevant('site:python.org asyncio', garbage).length, 0, 'garbage bing fallback dropped');
assert.strictEqual(t.relevant('python asyncio', [{ title: 'asyncio — Python documentation', url: 'https://docs.python.org/3/library/asyncio.html', snippet: '' }]).length, 1);
assert.strictEqual(t.relevant('курс доллара', [{ title: 'Курс Доллара США к рублю', url: 'https://www.banki.ru/products/currency/usd/', snippet: '' }]).length, 1);
assert.strictEqual(t.relevant('погода завтра', [{ title: 'Погода в Москве', url: 'https://yandex.ru/pogoda', snippet: 'завтра тепло' }]).length, 1);

ctx.Store = { state: { settings: { search: true, searchEngine: 'auto', searchKeys: { jina: '', tavily: '', serper: '' } } } };

assert.strictEqual(JSON.stringify(t.planFor('general')), JSON.stringify(['bing', 'wikipedia']));
assert.strictEqual(JSON.stringify(t.planFor('code')), JSON.stringify(['github', 'stack']));
assert.strictEqual(JSON.stringify(t.planFor('news')), JSON.stringify(['news']));
ctx.Store.state.settings.searchKeys.tavily = 'tvly-test';
assert.strictEqual(JSON.stringify(t.planFor('general')), JSON.stringify(['tavily', 'wikipedia']));
assert.strictEqual(JSON.stringify(t.planFor('news')), JSON.stringify(['tavily']));
ctx.Store.state.settings.searchKeys.tavily = '';

const calls = [];
function mockFetch(map) {
  ctx.fetch = async (url) => {
    calls.push(String(url));
    for (const [re, fn] of map) {
      if (re.test(String(url))) return fn(String(url));
    }
    return new Response('not found', { status: 404 });
  };
}
const json = (obj, status) => new Response(JSON.stringify(obj), { status: status || 200, headers: { 'Content-Type': 'application/json' } });

(async () => {
  // happy path: bing + wikipedia, dedupe by canonical URL
  calls.length = 0;
  mockFetch([
    [/r\.jina\.ai.*bing\.com\/search/, () => new Response(bing, { status: 200 })],
    [/wikipedia\.org\/w\/api\.php/, () => json({
      query: { pages: {
        1: { pageid: 1, index: 1, title: 'Python', fullurl: 'https://en.wikipedia.org/wiki/Python', extract: 'Python is a language.' },
        2: { pageid: 2, index: 2, title: 'Asyncio', fullurl: 'https://en.wikipedia.org/wiki/Asyncio', extract: 'Asyncio is a library.' },
      } },
    })],
  ]);
  let out = await S.search({ query: 'python asyncio', count: 5 }, {});
  assert.strictEqual(out.result.ok, true, out.text);
  assert.strictEqual(out.result.sources.length, 4, 'bing 2 + wiki 2');
  assert.ok(out.result.sources.some((s) => s.provider === 'wikipedia'));
  assert.ok(out.text.includes('Поиск: «python asyncio»'));
  assert.ok(out.text.includes('https://docs.python.org'));

  // fallback when bing fails
  calls.length = 0;
  mockFetch([
    [/r\.jina\.ai/, () => new Response('nope', { status: 429 })],
    [/wikipedia\.org\/w\/api\.php/, () => json({
      query: { pages: { 1: { pageid: 1, index: 1, title: 'OpenAI', fullurl: 'https://en.wikipedia.org/wiki/OpenAI', extract: 'OpenAI is a lab.' } } },
    })],
  ]);
  out = await S.search({ query: 'OpenAI', count: 3 }, {});
  assert.strictEqual(out.result.ok, true);
  assert.strictEqual(out.result.sources.length, 1);
  assert.ok(/Bing/.test(out.result.note), 'notes mention failed provider: ' + out.result.note);

  // no results at all
  mockFetch([
    [/r\.jina\.ai/, () => new Response('x', { status: 500 })],
    [/wikipedia\.org/, () => new Response('x', { status: 500 })],
  ]);
  out = await S.search({ query: 'zzzz', count: 3 }, {});
  assert.strictEqual(out.result.ok, false);
  assert.ok(out.text.includes('не дал результатов'));

  // disabled in settings
  ctx.Store.state.settings.search = false;
  out = await S.search({ query: 'x' }, {});
  assert.strictEqual(out.result.ok, false);
  assert.ok(out.text.includes('выключен'));
  ctx.Store.state.settings.search = true;

  // empty query
  out = await S.search({ query: '   ' }, {});
  assert.strictEqual(out.result.ok, false);

  // open_url guard
  out = await S.open({ url: 'file:///etc/passwd' }, {});
  assert.strictEqual(out.result.ok, false);
  assert.ok(out.text.includes('http(s)'));

  // open_url page
  mockFetch([
    [/r\.jina\.ai\/https:\/\/example\.com\/a/, () => new Response('Title: Example A\n\nURL Source: https://example.com/a\n\nMarkdown Content:\n# Hello\n\nBody text here.', { status: 200 })],
  ]);
  out = await S.open({ url: 'https://example.com/a?utm_source=x' }, {});
  assert.strictEqual(out.result.ok, true, out.text);
  assert.strictEqual(out.result.title, 'Example A');
  assert.ok(out.text.includes('Body text here'));
  assert.ok(!out.result.url.includes('utm_source'));

  // Jina JSON error with HTTP 200 is surfaced
  mockFetch([[/r\.jina\.ai/, () => new Response(JSON.stringify({ code: 403, name: 'Abuse', readableMessage: 'blocked' }), { status: 200 })]]);
  out = await S.search({ query: 'x', count: 2 }, {});
  assert.strictEqual(out.result.ok, false);
  assert.ok(/blocked/.test(out.result.error || out.text), out.text);

  // abort is honored
  const ac = new AbortController();
  ctx.fetch = (url, opts) => new Promise((resolve, reject) => {
    opts.signal.addEventListener('abort', () => {
      const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
    });
    setTimeout(() => resolve(new Response('late', { status: 200 })), 50);
  });
  const p = S.search({ query: 'slow', count: 2 }, { signal: ac.signal });
  ac.abort();
  out = await p;
  assert.strictEqual(out.result.ok, false);
  assert.ok(/остановлен/i.test(out.text), out.text);

  console.log('search.js checks: OK (' + calls.length + ' network calls logged)');
})().catch((err) => { console.error(err); process.exit(1); });
