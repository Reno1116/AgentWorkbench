import { openaiChat } from './openai-chat.mjs';

export const glm = options => openaiChat({ id: 'glm', label: 'GLM', ...options });
