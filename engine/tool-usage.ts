import type { ExtensionAPI } from './pi-compat.ts';

export type UsageAPI = Pick<ExtensionAPI, 'appendUsage'>;
export type Usage = Parameters<UsageAPI['appendUsage']>[0]['usage'];
export type ToolUsageSink = (usage: Usage, kind: 'codemode' | 'bash') => void;

export function appendToolUsage(api: UsageAPI, usage: Usage, kind: 'codemode' | 'bash' | 'nested' = 'codemode') {
  try { api.appendUsage({ kind, provider: 'Tools', model: 'summaries', usage }); }
  catch (error) { console.warn(`Could not record ${kind} usage`, error); }
}

// One result subtotal, not one charge per delivery. Normal Pi messages
// carry their own usage. A synthetic response transfers only this subtotal;
// the nested-call recorder has a separate message commit point.
export class ResultCharge {
  private owner: 'message' | 'entry' | 'committed' = 'message';
  private usage?: Usage;
  private readonly kind: 'bash' | 'codemode';
  private readonly append?: ToolUsageSink;

  constructor(kind: 'bash' | 'codemode', append?: ToolUsageSink) {
    this.kind = kind;
    this.append = append;
  }

  transfer() {
    if (this.owner === 'message') this.owner = 'entry';
  }

  // Middleware replaces the subtotal; a stop before review keeps the
  // executor's charge. Never sum the same usage snapshot twice.
  observe(usage: Usage | undefined) {
    if (this.owner !== 'committed') this.usage = usage;
  }

  commit() {
    const append = this.owner === 'entry';
    this.owner = 'committed';
    if (append && this.usage) this.append?.(this.usage, this.kind);
    this.usage = undefined;
  }
}
