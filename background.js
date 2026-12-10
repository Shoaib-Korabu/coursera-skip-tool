/**
 * Background service worker.
 *
 * Intentionally does not read or store Coursera authentication cookies.
 * Handles Gemini API proxy calls from content script (MV3 restriction workaround).
 */

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Legacy: storage get
  if (message.action === 'getStorage') {
    chrome.storage.local.get(['userId'], (data) => {
      sendResponse(data);
    });
    return true;
  }

  // Multi-Provider AI Configuration & Key Management
  if (message.action === 'getAiConfig') {
    chrome.storage.local.get(
      ['aiProvider', 'geminiApiKey', 'openaiApiKey', 'groqApiKey', 'nvidiaApiKey', 'coarenaApiKey'],
      (data) => {
        const provider = data.aiProvider || 'gemini';
        const keys = {
          gemini: data.geminiApiKey || null,
          openai: data.openaiApiKey || null,
          groq: data.groqApiKey || null,
          nvidia: data.nvidiaApiKey || null,
          coarena: data.coarenaApiKey || null,
        };
        sendResponse({
          provider,
          activeProvider: provider,
          keys,
          apiKey: keys[provider] || null,
        });
      }
    );
    return true;
  }

  if (message.action === 'setAiKey') {
    let { provider, key } = message;
    const trimmedKey = key ? key.trim() : '';
    // Auto-route NVIDIA NIM (nvapi-...) and Coarena (coa_...) keys even if pasted under another tab
    if (trimmedKey.startsWith('nvapi-')) {
      provider = 'nvidia';
    } else if (trimmedKey.startsWith('coa_')) {
      provider = 'coarena';
    }
    const propMap = {
      gemini: 'geminiApiKey',
      openai: 'openaiApiKey',
      groq: 'groqApiKey',
      nvidia: 'nvidiaApiKey',
      coarena: 'coarenaApiKey',
    };
    const prop = propMap[provider] || 'geminiApiKey';
    if (!trimmedKey) {
      chrome.storage.local.remove([prop], () => {
        sendResponse({ ok: true, provider });
      });
    } else {
      chrome.storage.local.set({ [prop]: trimmedKey, aiProvider: provider }, () => {
        sendResponse({ ok: true, provider });
      });
    }
    return true;
  }

  if (message.action === 'setAiProvider') {
    const { provider } = message;
    if (provider) {
      chrome.storage.local.set({ aiProvider: provider }, () => {
        sendResponse({ ok: true });
      });
    }
    return true;
  }

  if (message.action === 'removeAiKey') {
    const { provider } = message;
    const propMap = {
      gemini: 'geminiApiKey',
      openai: 'openaiApiKey',
      groq: 'groqApiKey',
      nvidia: 'nvidiaApiKey',
      coarena: 'coarenaApiKey',
    };
    const prop = propMap[provider] || 'geminiApiKey';
    chrome.storage.local.remove([prop], () => {
      sendResponse({ ok: true });
    });
    return true;
  }

  // Legacy Gemini Key Management for backward compatibility
  if (message.action === 'getGeminiApiKey') {
    chrome.storage.local.get(['geminiApiKey'], (data) => {
      sendResponse({ apiKey: data.geminiApiKey || null });
    });
    return true;
  }

  if (message.action === 'setGeminiApiKey') {
    if (!message.key) {
      chrome.storage.local.remove(['geminiApiKey'], () => {
        sendResponse({ ok: true });
      });
    } else {
      chrome.storage.local.set({ geminiApiKey: message.key, aiProvider: 'gemini' }, () => {
        sendResponse({ ok: true });
      });
    }
    return true;
  }

  if (message.action === 'removeGeminiApiKey') {
    chrome.storage.local.remove(['geminiApiKey'], () => {
      sendResponse({ ok: true });
    });
    return true;
  }

  // Unified AI Proxy: routes to Gemini, OpenAI, Groq, NVIDIA NIM, or Coarena
  if (message.action === 'callAiApi') {
    const { provider = 'gemini', apiKey, prompt } = message;
    if (!apiKey) {
      sendResponse({ ok: false, error: 'No API key provided' });
      return true;
    }

    const trimmedKey = apiKey.trim();
    const effectiveProvider = trimmedKey.startsWith('nvapi-')
      ? 'nvidia'
      : (trimmedKey.startsWith('coa_') ? 'coarena' : provider);

    if (effectiveProvider === 'coarena') {
      callCoarenaProxy(trimmedKey, prompt).then(sendResponse);
    } else if (effectiveProvider === 'nvidia') {
      callNvidiaProxy(trimmedKey, prompt).then(sendResponse);
    } else if (effectiveProvider === 'openai') {
      callOpenAiProxy(trimmedKey, prompt).then(sendResponse);
    } else if (effectiveProvider === 'groq') {
      callGroqProxy(trimmedKey, prompt).then(sendResponse);
    } else {
      callGeminiProxy(trimmedKey, prompt).then(sendResponse);
    }
    return true;
  }

  // Legacy Gemini API proxy
  if (message.action === 'callGeminiApi') {
    const { apiKey, prompt } = message;
    if (!apiKey) {
      sendResponse({ ok: false, error: 'No API key provided' });
      return true;
    }
    callGeminiProxy(apiKey, prompt).then(sendResponse);
    return true;
  }
});

// ==========================================
// Provider API Proxies
// ==========================================

async function callGeminiProxy(apiKey, prompt) {
  const candidateModels = ['gemini-3.8-flash', 'gemini-2.5-flash', 'gemini-1.5-flash'];

  async function tryCallGemini(modelIndex = 0, withThinkingConfig = true) {
    if (modelIndex >= candidateModels.length) {
      return { ok: false, error: 'Tất cả các model Gemini đều không khả dụng. Vui lòng kiểm tra lại API key.' };
    }

    const model = candidateModels[modelIndex];
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

    const generationConfig = {
      temperature: 0.1,
      maxOutputTokens: 8192,
      responseMimeType: 'application/json',
    };

    if (withThinkingConfig && !model.includes('1.5')) {
      generationConfig.thinkingConfig = {
        thinkingBudget: 0,
      };
    }

    try {
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig,
        }),
      });

      // 404 (model không tồn tại) hoặc lỗi tạm thời/quá tải (429, 5xx): thử model dự phòng kế tiếp
      const retryNextModel = r.status === 404 || r.status === 429 || r.status >= 500;
      if (retryNextModel && modelIndex + 1 < candidateModels.length) {
        return await tryCallGemini(modelIndex + 1, withThinkingConfig);
      }

      if (r.status === 400 && withThinkingConfig && generationConfig.thinkingConfig) {
        return await tryCallGemini(modelIndex, false);
      }

      if (!r.ok) {
        const t = await r.text();
        return { ok: false, error: `HTTP ${r.status}: ${t.slice(0, 200)}` };
      }

      const data = await r.json();
      return { ok: true, data };
    } catch (err) {
      if (modelIndex + 1 < candidateModels.length) {
        return await tryCallGemini(modelIndex + 1, withThinkingConfig);
      }
      return { ok: false, error: err.message };
    }
  }

  return await tryCallGemini(0);
}

async function callOpenAiProxy(apiKey, prompt) {
  const candidateModels = ['gpt-4o-mini', 'gpt-4o', 'gpt-3.5-turbo'];

  async function tryCallOpenAi(modelIndex = 0) {
    if (modelIndex >= candidateModels.length) {
      return { ok: false, error: 'Không thể kết nối đến OpenAI API. Vui lòng kiểm tra lại API key.' };
    }

    const model = candidateModels[modelIndex];
    const endpoint = 'https://api.openai.com/v1/chat/completions';

    try {
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages: [
            {
              role: 'system',
              content: 'You are an AI assistant helping answer a graded online quiz. Return ONLY a valid JSON array of answers in this exact format: [{"q":1,"answers":[0]}]. Do not include markdown code block syntax. Do not include any explanations.',
            },
            { role: 'user', content: prompt }
          ],
          temperature: 0.1,
        }),
      });

      if (r.status === 404 && modelIndex + 1 < candidateModels.length) {
        return await tryCallOpenAi(modelIndex + 1);
      }

      if (!r.ok) {
        const t = await r.text();
        if (r.status === 401) return { ok: false, error: 'API Key OpenAI không hợp lệ hoặc hết hạn.' };
        if (r.status === 429) return { ok: false, error: 'OpenAI rate limit hoặc hết quota tín dụng.' };
        return { ok: false, error: `OpenAI HTTP ${r.status}: ${t.slice(0, 200)}` };
      }

      const data = await r.json();
      const content = data?.choices?.[0]?.message?.content || '';
      return { ok: true, data: { text: content, raw: data } };
    } catch (err) {
      if (modelIndex + 1 < candidateModels.length) {
        return await tryCallOpenAi(modelIndex + 1);
      }
      return { ok: false, error: `OpenAI error: ${err.message}` };
    }
  }

  return await tryCallOpenAi(0);
}

async function getGroqCandidateModels(apiKey) {
  const fallbackModels = [
    'openai/gpt-oss-120b',
    'openai/gpt-oss-20b',
    'qwen/qwen3.8-27b',
    'llama-3.3-70b-versatile',
    'llama-3.1-8b-instant',
    'llama3-70b-8192',
    'llama3-8b-8192',
    'mixtral-8x7b-32768',
    'gemma2-9b-it',
  ];

  try {
    const r = await fetch('https://api.groq.com/openai/v1/models', {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
      },
    });

    if (!r.ok) return fallbackModels;

    const data = await r.json();
    const rawList = Array.isArray(data?.data) ? data.data : [];

    // Filter out non-chat models (audio, guard, embeddings, vision only, etc.)
    const isExcluded = (id) =>
      /whisper|guard|prompt-guard|orpheus|embed|rerank|tts|audio/i.test(id);

    const availableIds = rawList
      .map((m) => m?.id)
      .filter((id) => typeof id === 'string' && id && !isExcluded(id));

    if (availableIds.length === 0) return fallbackModels;

    // Sort by priority/capability
    const priority = [
      'openai/gpt-oss-120b',
      'openai/gpt-oss-20b',
      'qwen/qwen3.8-27b',
      'llama-3.3-70b-versatile',
      'llama-3.1-8b-instant',
      'llama3-70b-8192',
      'mixtral-8x7b-32768',
      'llama3-8b-8192',
      'gemma2-9b-it',
    ];

    availableIds.sort((a, b) => {
      const idxA = priority.indexOf(a);
      const idxB = priority.indexOf(b);
      if (idxA !== -1 && idxB !== -1) return idxA - idxB;
      if (idxA !== -1) return -1;
      if (idxB !== -1) return 1;
      return 0;
    });

    return availableIds;
  } catch (_) {
    return fallbackModels;
  }
}

async function callGroqProxy(apiKey, prompt) {
  const candidateModels = await getGroqCandidateModels(apiKey);

  async function tryCallGroq(modelIndex = 0) {
    if (modelIndex >= candidateModels.length) {
      return {
        ok: false,
        error: 'Không tìm thấy model khả dụng trên Groq cho tài khoản này. Vui lòng kiểm tra Model Permissions trên console.groq.com hoặc dùng Gemini / OpenAI.',
      };
    }

    const model = candidateModels[modelIndex];
    const endpoint = 'https://api.groq.com/openai/v1/chat/completions';

    try {
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages: [
            {
              role: 'system',
              content: 'You are an AI assistant helping answer a graded online quiz. Return ONLY a valid JSON array of answers in this exact format: [{"q":1,"answers":[0]}]. Do not include markdown code block syntax. Do not include any explanations.',
            },
            { role: 'user', content: prompt }
          ],
          temperature: 0.1,
        }),
      });

      if ((r.status === 404 || r.status === 400) && modelIndex + 1 < candidateModels.length) {
        // Model not found or deprecated, try next model in candidate list
        return await tryCallGroq(modelIndex + 1);
      }

      if (!r.ok) {
        const t = await r.text();
        if (r.status === 401) return { ok: false, error: 'API Key Groq không hợp lệ hoặc hết hạn.' };
        if (r.status === 429) return { ok: false, error: 'Groq rate limit. Vui lòng thử lại sau vài giây.' };
        if (r.status === 404) {
          if (modelIndex + 1 < candidateModels.length) {
            return await tryCallGroq(modelIndex + 1);
          }
          return {
            ok: false,
            error: `Model Groq (${model}) không khả dụng hoặc tài khoản chưa được cấp quyền trên console.groq.com.`,
          };
        }
        return { ok: false, error: `Groq HTTP ${r.status}: ${t.slice(0, 200)}` };
      }

      const data = await r.json();
      const content = data?.choices?.[0]?.message?.content || '';
      return { ok: true, data: { text: content, raw: data, model } };
    } catch (err) {
      if (modelIndex + 1 < candidateModels.length) {
        return await tryCallGroq(modelIndex + 1);
      }
      return { ok: false, error: `Groq error: ${err.message}` };
    }
  }

  return await tryCallGroq(0);
}

async function getNvidiaCandidateModels(apiKey) {
  const priorityModels = [
    'nvidia/nemotron-3.5-lightning-30b-a3b',
    'nvidia/llama-3.3-nemotron-super-49b-v1.5',
    'nvidia/llama-3.3-nemotron-super-49b-v1',
    'nvidia/llama-3.1-nemotron-ultra-253b-v1',
    'meta/llama-3.3-70b-instruct',
    'meta/llama-3.1-70b-instruct',
    'meta/llama-3.1-8b-instruct',
    'qwen/qwen2.5-72b-instruct',
    'mistralai/mixtral-8x22b-instruct-v0.1',
  ];

  try {
    const r = await fetch('https://integrate.api.nvidia.com/v1/models', {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
      },
    });

    if (!r.ok) return priorityModels;

    const data = await r.json();
    const rawList = Array.isArray(data?.data) ? data.data : [];

    const isExcluded = (id) =>
      /embed|rerank|parse|guard|safety|shield|reward|clip|flux|diffusion|sdxl|cosmos|audio|tts|asr|whisper|parakeet|canary|neva|vila|paligemma|deplot|kosmos|fuyu|kumo/i.test(id);

    const availableIds = rawList
      .map((m) => m?.id)
      .filter((id) => typeof id === 'string' && id && !isExcluded(id));

    if (availableIds.length === 0) return priorityModels;

    const ordered = [];
    const seen = new Set();

    // Always try priority models first (including nvidia/nemotron-3.5-lightning-30b-a3b)
    for (const m of priorityModels) {
      if (availableIds.includes(m) || m === 'nvidia/nemotron-3.5-lightning-30b-a3b') {
        ordered.push(m);
        seen.add(m);
      }
    }

    // Add other Nemotron / Llama / Qwen instruct models from the catalog as fallbacks
    const secondary = availableIds.filter(
      (id) => !seen.has(id) && /nemotron|llama-3|qwen|mistral|gemma/i.test(id)
    );
    for (const m of secondary.slice(0, 8)) {
      ordered.push(m);
      seen.add(m);
    }

    return ordered.length > 0 ? ordered : priorityModels;
  } catch (_) {
    return priorityModels;
  }
}

async function callNvidiaProxy(apiKey, prompt) {
  const candidateModels = await getNvidiaCandidateModels(apiKey);

  async function tryCallNvidia(modelIndex = 0, withExtraParams = true) {
    if (modelIndex >= candidateModels.length) {
      return {
        ok: false,
        error: 'Không tìm thấy model khả dụng trên NVIDIA NIM cho tài khoản này. Vui lòng kiểm tra lại API key trên build.nvidia.com.',
      };
    }

    const model = candidateModels[modelIndex];
    const endpoint = 'https://integrate.api.nvidia.com/v1/chat/completions';

    const payload = {
      model,
      messages: [
        {
          role: 'system',
          content: 'You are an AI assistant helping answer a graded online quiz. Return ONLY a valid JSON array of answers in this exact format: [{"q":1,"answers":[0]}]. Do not include markdown code block syntax. Do not include any explanations.',
        },
        { role: 'user', content: prompt },
      ],
      temperature: 0.1,
      top_p: 0.95,
      max_tokens: 4096,
      stream: false,
    };

    // Disable thinking trace for Nemotron 3.5 / reasoning models so full token budget outputs clean JSON quickly
    if (withExtraParams && /nemotron-3\.5|nemotron-3-|deepseek-r1|qwq/i.test(model)) {
      payload.chat_template_kwargs = { enable_thinking: false };
    }

    try {
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
        },
        body: JSON.stringify(payload),
      });

      // If model rejects chat_template_kwargs with 400/422, retry same model without extra params
      if ((r.status === 400 || r.status === 422) && withExtraParams && payload.chat_template_kwargs) {
        return await tryCallNvidia(modelIndex, false);
      }

      // 404 (not found for account), 403 (model not entitled), 400/422, or 5xx -> fallback to next model
      if ((r.status === 404 || r.status === 403 || r.status === 400 || r.status === 422 || r.status >= 500) && modelIndex + 1 < candidateModels.length) {
        return await tryCallNvidia(modelIndex + 1, true);
      }

      if (!r.ok) {
        const t = await r.text();
        if (r.status === 401) return { ok: false, error: 'API Key NVIDIA không hợp lệ hoặc đã hết hạn (build.nvidia.com).' };
        if (r.status === 403) return { ok: false, error: 'Tài khoản NVIDIA NIM chưa được cấp quyền gọi endpoint này (403 Forbidden).' };
        if (r.status === 429) return { ok: false, error: 'NVIDIA NIM rate limit hoặc hết credit miễn phí. Vui lòng thử lại sau giây lát.' };
        return { ok: false, error: `NVIDIA HTTP ${r.status}: ${t.slice(0, 200)}` };
      }

      const data = await r.json();
      const msg = data?.choices?.[0]?.message || {};
      let content = '';
      if (typeof msg.content === 'string') {
        content = msg.content;
      } else if (Array.isArray(msg.content)) {
        content = msg.content
          .map((part) => (typeof part === 'string' ? part : (part?.text || '')))
          .join('');
      }
      // Strip <think>...</think> blocks if any reasoning model still emitted thinking tags
      if (content.includes('</think>')) {
        content = content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
      }
      // Fallback if content is empty but reasoning_content has the final JSON array
      if (!content.trim() && typeof msg.reasoning_content === 'string') {
        content = msg.reasoning_content;
      }
      return { ok: true, data: { text: content, raw: data, model } };
    } catch (err) {
      if (modelIndex + 1 < candidateModels.length) {
        return await tryCallNvidia(modelIndex + 1, true);
      }
      return { ok: false, error: `NVIDIA error: ${err.message}` };
    }
  }

  return await tryCallNvidia(0, true);
}

async function getCoarenaCandidateModels(apiKey) {
  const priorityModels = [
    'gemini-3-8-flash',
    'gpt-6-luna',
    'deepseek-v4-1-flash-1017',
    'ergo-1-0',
    'glm-5-3-flash',
    'minimax-m3-1-flash',
    'qwen3-8-2-4t-a95b',
    'claude-fable-5',
    'claude-fable-5-2',
    'claude-haiku-5-5',
    'gemini-4-carbon',
    'gpt-6-1-terra',
  ];

  try {
    const r = await fetch('https://coarena.ai/api/v1/models', {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
    });

    if (!r.ok) return priorityModels;

    const data = await r.json();
    const rawList = Array.isArray(data?.data) ? data.data : (Array.isArray(data) ? data : []);

    const isExcluded = (id) =>
      /embed|rerank|whisper|tts|audio|image|flux|diffusion|moderation/i.test(id);

    const validModels = rawList.filter((m) => typeof m?.id === 'string' && m.id && !isExcluded(m.id));
    if (validModels.length === 0) return priorityModels;

    const ordered = [];
    const seen = new Set();
    const addModel = (id) => {
      if (id && !seen.has(id)) {
        seen.add(id);
        ordered.push(id);
      }
    };

    const availableIds = new Set(validModels.map((m) => m.id));

    // 1. If catalog flags free models explicitly, prioritize them first (respecting priority order)
    const freeIds = validModels.filter((m) => m.free === true).map((m) => m.id);
    for (const m of priorityModels) {
      if (freeIds.includes(m)) addModel(m);
    }
    for (const m of freeIds) {
      addModel(m);
    }

    // 2. Add priority models present in the live catalog
    for (const m of priorityModels) {
      if (availableIds.has(m)) addModel(m);
    }

    // 3. Add remaining catalog models as fallbacks
    for (const m of validModels.slice(0, 12)) {
      addModel(m.id);
    }

    return ordered.length > 0 ? ordered : priorityModels;
  } catch (_) {
    return priorityModels;
  }
}

async function callCoarenaProxy(apiKey, prompt) {
  const candidateModels = await getCoarenaCandidateModels(apiKey);

  async function tryCallCoarena(modelIndex = 0, withTemperature = true) {
    if (modelIndex >= candidateModels.length) {
      return {
        ok: false,
        error: 'Không tìm thấy model khả dụng trên Coarena cho tài khoản này. Vui lòng kiểm tra lại API key hoặc hạn mức tại coarena.ai.',
      };
    }

    const model = candidateModels[modelIndex];
    const endpoint = 'https://coarena.ai/api/v1/chat/completions';

    const payload = {
      model,
      messages: [
        {
          role: 'system',
          content: 'You are an AI assistant helping answer a graded online quiz. Return ONLY a valid JSON array of answers in this exact format: [{"q":1,"answers":[0]}]. Do not include markdown code block syntax. Do not include any explanations.',
        },
        { role: 'user', content: prompt },
      ],
      stream: false,
    };

    if (withTemperature) {
      payload.temperature = 0.1;
    }

    try {
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
        },
        body: JSON.stringify(payload),
      });

      // Some reasoning models reject temperature with 400/422: retry same model without temperature
      if ((r.status === 400 || r.status === 422) && withTemperature) {
        return await tryCallCoarena(modelIndex, false);
      }

      if (r.status === 401) {
        return { ok: false, error: 'API Key Coarena không hợp lệ hoặc đã hết hạn (coarena.ai/account/api/keys).' };
      }

      // 402 (credits required), 403 (not in free tier), 404, 400/422, or 5xx -> fallback to next model
      if (
        (r.status === 402 || r.status === 403 || r.status === 404 || r.status === 400 || r.status === 422 || r.status >= 500) &&
        modelIndex + 1 < candidateModels.length
      ) {
        return await tryCallCoarena(modelIndex + 1, true);
      }

      if (!r.ok) {
        const t = await r.text();
        if (r.status === 429) {
          if (/insufficient_quota|daily|limit/i.test(t)) {
            return { ok: false, error: 'Coarena đã hết hạn mức miễn phí hôm nay (reset lúc 00:00 UTC).' };
          }
          return { ok: false, error: 'Coarena rate limit (30 req/min). Vui lòng thử lại sau vài giây.' };
        }
        if (r.status === 402 || r.status === 403) {
          return { ok: false, error: 'Model Coarena yêu cầu credits hoặc không nằm trong gói miễn phí.' };
        }
        return { ok: false, error: `Coarena HTTP ${r.status}: ${t.slice(0, 200)}` };
      }

      const data = await r.json();
      const msg = data?.choices?.[0]?.message || {};
      let content = '';
      if (typeof msg.content === 'string') {
        content = msg.content;
      } else if (Array.isArray(msg.content)) {
        content = msg.content
          .map((part) => (typeof part === 'string' ? part : (part?.text || '')))
          .join('');
      }
      if (content.includes('</think>')) {
        content = content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
      }
      if (!content.trim() && typeof msg.reasoning_content === 'string') {
        content = msg.reasoning_content;
      }
      return { ok: true, data: { text: content, raw: data, model } };
    } catch (err) {
      if (modelIndex + 1 < candidateModels.length) {
        return await tryCallCoarena(modelIndex + 1, true);
      }
      return { ok: false, error: `Coarena error: ${err.message}` };
    }
  }

  return await tryCallCoarena(0, true);
}


