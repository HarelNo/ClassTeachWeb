const test = require('node:test');
const assert = require('node:assert/strict');
const { generateText, getModel, getFallbackModel, DEFAULT_MODEL, PLAIN_TEXT_RULES } = require('./gemini');

function withEnv(values, fn) {
  const previous = {};
  for (const key of Object.keys(values)) {
    previous[key] = process.env[key];
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  const previousFetch = global.fetch;
  const restore = () => {
    global.fetch = previousFetch;
    for (const key of Object.keys(previous)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  };
  return Promise.resolve().then(fn).finally(restore);
}

test('AI features fail explicitly when no API key is configured', () => withEnv(
  { GEMINI_API_KEY: undefined },
  async () => {
    global.fetch = async () => assert.fail('fetch must not be called without a key');
    await assert.rejects(generateText('instructions', 'input'), {
      message: /Set GEMINI_API_KEY/,
      status: 503,
    });
  },
));

test('AI adapter returns provider output without making a real network request', () => withEnv(
  { GEMINI_API_KEY: 'test-key', GEMINI_MODEL: undefined },
  async () => {
    global.fetch = async (url, options) => {
      assert.equal(url, `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_MODEL}:generateContent`);
      assert.equal(options.headers['x-goog-api-key'], 'test-key');
      const body = JSON.parse(options.body);
      assert.equal(body.systemInstruction.parts[0].text, `summarize\n\n${PLAIN_TEXT_RULES}`);
      assert.equal(body.contents[0].parts[0].text, 'transcript');
      return {
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: '  A concise ' }, { text: 'summary.  ' }] } }],
        }),
      };
    };
    assert.equal(await generateText('summarize', 'transcript'), 'A concise summary.');
  },
));

test('AI adapter uses the configured model', () => withEnv(
  { GEMINI_MODEL: ' models/gemini-custom ' },
  () => assert.equal(getModel(), 'gemini-custom'),
));

test('AI adapter reports quota errors without exposing provider details', () => withEnv(
  { GEMINI_API_KEY: 'test-key' },
  async () => {
    const originalError = console.error;
    const originalWarn = console.warn;
    console.error = () => {};
    console.warn = () => {};
    global.fetch = async () => ({
      ok: false,
      status: 429,
      json: async () => ({ error: { message: 'Resource exhausted' } }),
    });
    try {
      await assert.rejects(generateText('i', 'x'), { message: /usage limit/, status: 502 });
    } finally {
      console.error = originalError;
      console.warn = originalWarn;
    }
  },
));

test('AI adapter reports blocked or empty responses', () => withEnv(
  { GEMINI_API_KEY: 'test-key' },
  async () => {
    global.fetch = async () => ({
      ok: true,
      json: async () => ({ candidates: [{ finishReason: 'SAFETY', content: { parts: [] } }] }),
    });
    await assert.rejects(generateText('i', 'x'), { message: /no text output \(SAFETY\)/ });
  },
));

test('AI adapter asks for plain text so pages do not show raw Markdown', () => withEnv(
  { GEMINI_API_KEY: 'test-key' },
  async () => {
    global.fetch = async (url, options) => {
      const body = JSON.parse(options.body);
      assert.ok(body.systemInstruction.parts[0].text.startsWith('summarize'));
      assert.ok(body.systemInstruction.parts[0].text.includes(PLAIN_TEXT_RULES));
      return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }) };
    };
    assert.equal(await generateText('summarize', 'transcript'), 'ok');
  },
));

test('AI adapter falls back to the alternate model when the primary is busy', () => withEnv(
  { GEMINI_API_KEY: 'test-key', GEMINI_MODEL: undefined, GEMINI_FALLBACK_MODEL: undefined },
  async () => {
    const calledModels = [];
    const originalError = console.error;
    const originalWarn = console.warn;
    console.error = () => {};
    console.warn = () => {};
    global.fetch = async (url) => {
      calledModels.push(url.match(/models\/([^:]+):/)[1]);
      if (calledModels.length === 1) {
        return { ok: false, status: 503, json: async () => ({ error: { message: 'high demand' } }) };
      }
      return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: 'from fallback' }] } }] }) };
    };
    try {
      assert.equal(await generateText('i', 'x'), 'from fallback');
      assert.deepEqual(calledModels, ['gemini-flash-lite-latest', 'gemini-flash-latest']);
    } finally {
      console.error = originalError;
      console.warn = originalWarn;
    }
  },
));

test('AI adapter does not fall back for non-retryable errors or when disabled', () => withEnv(
  { GEMINI_API_KEY: 'test-key', GEMINI_FALLBACK_MODEL: undefined },
  async () => {
    let calls = 0;
    const originalError = console.error;
    console.error = () => {};
    global.fetch = async () => {
      calls += 1;
      return { ok: false, status: 403, json: async () => ({ error: { message: 'bad key' } }) };
    };
    try {
      await assert.rejects(generateText('i', 'x'), { message: /rejected the API key/ });
      assert.equal(calls, 1);
      process.env.GEMINI_FALLBACK_MODEL = 'none';
      assert.equal(getFallbackModel(), null);
    } finally {
      console.error = originalError;
    }
  },
));
