// 零依赖的 OpenAI 兼容 Chat Completions 适配器，仅供 eval/bench.mjs 运行合成基准评测使用。
// 通过环境变量配置模型端点，不在仓库里硬编码任何服务商或密钥：
//   SW_LLM_URL    例如 https://api.openai.com/v1/chat/completions 或本地 vLLM/Ollama 地址
//   SW_LLM_KEY    API Key（本地免鉴权端点可留空）
//   SW_LLM_MODEL  模型名
import { SwError } from '../lib/scope.mjs';

export function createOpenAIChat({
  url = process.env.SW_LLM_URL || (process.env.OPENAI_BASE_URL ? `${process.env.OPENAI_BASE_URL.replace(/\/+$/, '')}/chat/completions` : ''),
  apiKey = process.env.SW_LLM_KEY || process.env.OPENAI_API_KEY || '',
  model = process.env.SW_LLM_MODEL || '',
} = {}) {
  if (!url || !model) {
    throw new SwError(
      '运行 eval/bench.mjs 需要配置 OpenAI 兼容端点：设置环境变量 SW_LLM_URL（或 OPENAI_BASE_URL）、SW_LLM_MODEL，以及可选的 SW_LLM_KEY（或 OPENAI_API_KEY）。',
    );
  }
  return async function chat({ messages, tools, maxTokens = 2000, effort, forceTool, budgetMs = 90000 }) {
    const t0 = performance.now();
    const body = { model, messages, max_tokens: maxTokens };
    if (Array.isArray(tools) && tools.length) {
      body.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
      if (forceTool) body.tool_choice = { type: 'function', function: { name: forceTool } };
    }
    if (effort && effort !== 'none') body.reasoning_effort = effort;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), Math.max(5000, budgetMs));
    try {
      const headers = { 'content-type': 'application/json' };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;
      const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ac.signal });
      const text = await res.text();
      if (!res.ok) throw new SwError(`模型接口返回 HTTP ${res.status}：${text.slice(0, 300)}`);
      const data = JSON.parse(text);
      const choice = data.choices && data.choices[0];
      const message = (choice && choice.message) || {};
      const u = data.usage || {};
      return {
        message,
        usage: {
          prompt: u.prompt_tokens || 0,
          cached: u.prompt_tokens_details?.cached_tokens || u.prompt_cache_hit_tokens || 0,
          completion: u.completion_tokens || 0,
        },
        ms: performance.now() - t0,
      };
    } finally {
      clearTimeout(timer);
    }
  };
}
