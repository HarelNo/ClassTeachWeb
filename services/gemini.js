const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
// Aliases maintained by Google that always point at the current free-tier-eligible models.
const DEFAULT_MODEL = 'gemini-flash-lite-latest';
const ALTERNATE_MODEL = 'gemini-flash-latest';
const REQUEST_TIMEOUT_MS = 60000;
// Provider responses that mean "this model is busy right now", so another model may succeed.
const RETRYABLE_STATUSES = new Set([429, 500, 503]);

// Appended to every request: the app renders AI output as escaped plain text.
const PLAIN_TEXT_RULES = 'Format the response as plain text only. Do not use Markdown or any markup: '
  + 'no #, *, **, _, or backticks. Use short headings written as plain lines ending with a colon, '
  + 'lists with lines starting with "- ", and a blank line between sections.';

function cleanModelName(value) {
  return (value || '').trim().replace(/^models\//, '');
}

function getModel() {
  return cleanModelName(process.env.GEMINI_MODEL) || DEFAULT_MODEL;
}

// Set GEMINI_FALLBACK_MODEL=none to disable the automatic fallback.
function getFallbackModel() {
  const configured = cleanModelName(process.env.GEMINI_FALLBACK_MODEL);
  if (configured.toLowerCase() === 'none') return null;
  const primary = getModel();
  const fallback = configured || (primary === DEFAULT_MODEL ? ALTERNATE_MODEL : DEFAULT_MODEL);
  return fallback === primary ? null : fallback;
}

function aiError(message, status = 502, extra = {}) {
  const error = new Error(message);
  error.status = status;
  Object.assign(error, extra);
  return error;
}

function friendlyProviderError(httpStatus, providerMessage, model) {
  if ((httpStatus === 400 && /api key/i.test(providerMessage)) || httpStatus === 401 || httpStatus === 403) {
    return 'Gemini rejected the API key. Check GEMINI_API_KEY.';
  }
  if (httpStatus === 404) {
    return `Gemini model "${model}" was not found. Check GEMINI_MODEL.`;
  }
  if (httpStatus === 429) {
    return 'Gemini usage limit reached. Wait a minute and try again, or check your quota in Google AI Studio.';
  }
  if (httpStatus >= 500) {
    return 'Gemini is temporarily unavailable. Try again shortly.';
  }
  return `Gemini request failed (${httpStatus}).`;
}

async function requestModel(model, apiKey, instructions, input) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    let response;
    try {
      response = await fetch(`${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: {
          'x-goog-api-key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: `${instructions}\n\n${PLAIN_TEXT_RULES}` }] },
          contents: [{ role: 'user', parts: [{ text: input }] }],
        }),
        signal: controller.signal,
      });
    } catch (networkError) {
      if (networkError.name === 'AbortError') {
        throw aiError('Gemini did not respond in time. Try again with shorter text.', 504);
      }
      console.error('Gemini network error:', networkError.message);
      throw aiError('Could not reach Gemini. Check the server network connection.');
    }

    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const providerMessage = (result && result.error && result.error.message) || '';
      // Log provider details server-side only; never log the API key.
      console.error(`Gemini request to ${model} failed (${response.status}): ${providerMessage}`);
      throw aiError(friendlyProviderError(response.status, providerMessage, model), 502, {
        retryable: RETRYABLE_STATUSES.has(response.status),
      });
    }

    if (result.promptFeedback && result.promptFeedback.blockReason) {
      throw aiError(`Gemini declined to process this text (${result.promptFeedback.blockReason}).`);
    }

    const candidate = Array.isArray(result.candidates) ? result.candidates[0] : null;
    const parts = candidate && candidate.content && Array.isArray(candidate.content.parts)
      ? candidate.content.parts
      : [];
    const text = parts
      .filter((part) => typeof part.text === 'string' && !part.thought)
      .map((part) => part.text)
      .join('');
    if (!text.trim()) {
      const reason = candidate && candidate.finishReason ? ` (${candidate.finishReason})` : '';
      throw aiError(`Gemini returned no text output${reason}.`);
    }
    return text.trim();
  } finally {
    clearTimeout(timeout);
  }
}

async function generateText(instructions, input) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw aiError('Gemini is not configured. Set GEMINI_API_KEY to enable AI features.', 503);
  }

  try {
    return await requestModel(getModel(), apiKey, instructions, input);
  } catch (error) {
    const fallback = getFallbackModel();
    if (!error.retryable || !fallback) throw error;
    console.warn(`Gemini model ${getModel()} is busy; retrying with ${fallback}.`);
    return requestModel(fallback, apiKey, instructions, input);
  }
}

module.exports = { generateText, getModel, getFallbackModel, DEFAULT_MODEL, PLAIN_TEXT_RULES };
