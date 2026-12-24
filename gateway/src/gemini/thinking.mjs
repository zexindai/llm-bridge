import { unsupported } from '../standard/errors.mjs';

const XHIGH_MODELS = new Set(['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-helium', 'gemini-4-helium']);
const DISABLEABLE_RE = /^gemini-2\.5-flash/i;

export function geminiThinking({ model, effort, summary, param = 'reasoning.effort' } = {}) {
  const bare = typeof model === 'string' && model.startsWith('google/') ? model.slice('google/'.length) : model;
  const config = {};

  if (effort === 'none') {
    if (!DISABLEABLE_RE.test(bare ?? '')) {
      unsupported(param, 'This model does not support disabling thinking.');
    }
    config.thinkingBudget = 0;
    return config;
  }

  if (effort != null) {
    if (effort === 'minimal' || effort === 'low') config.thinkingLevel = 'LOW';
    else if (effort === 'medium') config.thinkingLevel = 'MEDIUM';
    else if (effort === 'high') config.thinkingLevel = 'HIGH';
    else if (effort === 'xhigh' || effort === 'max') {
      config.thinkingLevel = XHIGH_MODELS.has(bare) ? 'XHIGH' : 'HIGH';
    }
  }

  if (summary != null && summary !== 'none') config.includeThoughts = true;
  return Object.keys(config).length ? config : undefined;
}
