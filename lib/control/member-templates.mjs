export const MEMBER_TEMPLATES = Object.freeze([
  ['openai', 'OpenAI', 'openai', 'https://api.openai.com/v1', 'openai'],
  ['anthropic', 'Anthropic', 'anthropic', 'https://api.anthropic.com', 'anthropic'],
  ['deepseek', 'DeepSeek', 'openai', 'https://api.deepseek.com/v1', 'deepseek'],
  ['zhipu', '智谱 GLM', 'openai', 'https://open.bigmodel.cn/api/paas/v4', 'zhipu'],
  ['moonshot', 'Moonshot Kimi', 'openai', 'https://api.moonshot.cn/v1', 'moonshot'],
  ['dashscope', '阿里云百炼', 'openai', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'alibaba'],
  ['volcengine', '火山方舟', 'openai', 'https://ark.cn-beijing.volces.com/api/v3', 'volcengine'],
  ['siliconflow', '硅基流动', 'openai', 'https://api.siliconflow.cn/v1', 'siliconflow'],
  ['openrouter', 'OpenRouter', 'openai', 'https://openrouter.ai/api/v1', 'openrouter'],
].map(([id, name, protocol, baseUrl, vendor]) => Object.freeze({ id, name, protocol, baseUrl, vendor })));
