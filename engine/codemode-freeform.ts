// Per-runtime capability negotiation. Session selection and transcript
// projection live in codemode-request; only codemode-responses sees wire fields.
import { lazyStream } from './pi-compat.ts';
import type { ModelStream } from './pi-provider-compat.ts';
import { scriptRequest } from './codemode-request.ts';
import { rejectedCapability, scriptPayload, type Capability, type ScriptPolicy } from './codemode-responses.ts';

type Model = Parameters<ModelStream>[0];
type Request = NonNullable<ReturnType<typeof scriptRequest>>;
type Attempt = { status?: number; payload?: unknown };
const retryAfterMs = 30 * 60_000;
const maxEndpoints = 128;

// Remember only individually confirmed rejections. Concurrent probes of
// different features must not overwrite each other or extend each other's TTL.
function endpointCapabilities() {
  const limits = new Map<string, Partial<Record<Capability, number>>>();
  return (model: Model, request: Request) => {
    const key = JSON.stringify([model.api, model.provider, model.baseUrl, model.id]);
    // Both attempts read the same snapshot, even if a concurrent request
    // completes or a capability expires while the first is in flight.
    const until = limits.get(key);
    const now = Date.now();
    return {
      plan(rejected?: Capability): ScriptPolicy {
        const allowed = (feature: Capability) => feature !== rejected && (until?.[feature] ?? 0) <= now;
        let format: ScriptPolicy['format'] = 'function';
        if (request.raw && allowed('customTools')) {
          if (allowed('freeform')) format = 'text';
          else if (request.nativeGrammar) format = 'grammar';
        }
        return { format, parallel: allowed('parallelOption') ? 'single' : 'omit' };
      },
      confirm(feature: Capability) {
        const entry = { ...limits.get(key), [feature]: Date.now() + retryAfterMs };
        limits.delete(key);
        limits.set(key, entry);
        if (limits.size > maxEndpoints) limits.delete(limits.keys().next().value!);
      },
    };
  };
}

export function withCodemodeFreeform(send: ModelStream): ModelStream {
  const endpoint = endpointCapabilities();
  return (model, context, options) => {
    const request = scriptRequest(model, context);
    if (!request) return send(model, context, options);

    const capabilities = endpoint(model, request);
    const attempt = (plan: ScriptPolicy, capture?: Attempt) => {
      const projected = request.project(plan.format);
      return send(projected.model, projected.context, {
        ...options,
        async onPayload(payload, target) {
          const next = scriptPayload(payload, plan);
          const result = await options?.onPayload?.(next, target);
          const sent = result === undefined ? next : result;
          if (capture) capture.payload = sent;
          return sent;
        },
        async onResponse(response, target) {
          await options?.onResponse?.(response, target);
          if (capture) capture.status = response.status;
        },
      });
    };

    const capture: Attempt = {};
    const plan = capabilities.plan();
    let response = attempt(plan, capture);
    const negotiate = async function* () {
      for await (const event of response) {
        // Only an error before the first event is replaceable. Never replay
        // an accepted stream or hold its request body during generation.
        if (event.type !== 'error' || !capture.payload) {
          capture.payload = undefined;
          yield event;
          continue;
        }
        const setupRejection = capture.status === 400 || capture.status === 422 ||
          (capture.status === undefined && model.api === 'openai-codex-responses' && options?.transport !== 'sse');
        const feature = setupRejection && event.reason === 'error' && !options?.signal?.aborted
          ? rejectedCapability(capture.payload, event.error.errorMessage ?? '') : undefined;
        capture.payload = undefined;
        const next = feature && capabilities.plan(feature);
        if (!feature || !next || (next.format === plan.format && next.parallel === plan.parallel)) {
          yield event;
          return;
        }
        response = attempt(next);
        for await (const retry of response) {
          if (retry.type === 'done') capabilities.confirm(feature);
          yield retry;
        }
        return;
      }
    };
    // Pi's stream has two channels. Providers may call end(message) without
    // a final event; forward result() from the selected attempt as well.
    return lazyStream(model, async () => ({
      [Symbol.asyncIterator]: negotiate,
      result: () => response.result(),
    }), undefined, options?.signal);
  };
}
