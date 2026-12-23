// The catalog and actual Pi requests project the same policy. Offline
// estimates in Rust consume this data too, never a second set of constants.
import policy from './model-context.json' with { type: 'json' };

/** @param {{provider: string, contextWindow: number}} model */
export function modelContextWindow({ provider, contextWindow }) {
  return contextWindow < policy.minimumWindow && policy.providers.includes(provider)
    ? policy.minimumWindow : contextWindow;
}
