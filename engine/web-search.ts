// Isolate the bundled search plugin's credential and TUI adapters from the SDK.
import { extensionLoaderModules, getAgentDir, type ExtensionFactory } from './pi-compat.ts';
import { fileURLToPath } from 'node:url';
import { readSearchPreferences, withPiNSearchPreferences, withInheritedSearchCredentials } from './search-credentials.mjs';

export async function loadBundledSearchModules() {
  // Reuse Pi's loader and SDK modules for the one bundled compatibility shim.
  const [{ createJiti }, { VIRTUAL_MODULES }] = await extensionLoaderModules();
  const credentialPath = fileURLToPath(new URL('../node_modules/pi-better-web-search/lib/credentials.ts', import.meta.url));
  const preferencesPath = fileURLToPath(new URL('../node_modules/pi-better-web-search/lib/preferences.ts', import.meta.url));
  const loader = createJiti(import.meta.url, { moduleCache: false, virtualModules: VIRTUAL_MODULES, tsconfigPaths: true });
  const local = await loader.import<typeof import('../node_modules/pi-better-web-search/lib/credentials.ts')>(credentialPath);
  const credentials = withInheritedSearchCredentials(local);
  const stored = await loader.import<typeof import('../node_modules/pi-better-web-search/lib/preferences.ts')>(preferencesPath);
  const raw = { ...stored, readProviderPreferences: () => readSearchPreferences(getAgentDir()) };
  const preferences = withPiNSearchPreferences(raw, credentials, getAgentDir);
  const virtualModules = { ...VIRTUAL_MODULES, './credentials.ts': credentials,
    './preferences.ts': preferences, '../preferences.ts': preferences };
  const searchLoader = (overrides = {}) => createJiti(import.meta.url, { moduleCache: false,
    virtualModules: { ...virtualModules, ...overrides }, tsconfigPaths: true });
  return { local, raw, preferences, loader, searchLoader };
}

export async function loadBundledWebSearch() {
  const { loader, searchLoader } = await loadBundledSearchModules();
  const secretInputPath = fileURLToPath(new URL('../node_modules/pi-better-web-search/lib/secret-input.ts', import.meta.url));
  const originalSecretInput = await loader.import<Record<string, any>>(secretInputPath);
  const secretInput = {
    ...originalSecretInput,
    promptApiKey: async (ctx: any, provider: string) => {
      if (ctx?.__piNRpcLogin || ctx?.mode === 'rpc') {
        return ctx.ui.input(
          `${provider} API key`,
          'Hidden input. Saved locally with restricted permissions, not encrypted.',
        );
      }
      return originalSecretInput.promptApiKey(ctx, provider);
    },
  };
  // This relative module belongs only to this package-local loader. Other
  // user extensions keep their own imports and credential implementations.
  const jiti = searchLoader({ './secret-input.ts': secretInput });
  const factory = await jiti.import<ExtensionFactory>(
    fileURLToPath(new URL('../node_modules/pi-better-web-search/extensions/index.ts', import.meta.url)), { default: true });
  // Allow /pi-better-web-search login|logout|status inside Pi^n's trusted
  // local RPC UI by bridging the TUI-only guard to the masked UI input prompt.
  return (pi: any) => {
    const wrappedPi = new Proxy(pi, {
      get(target, prop) {
        if (prop === 'registerCommand') {
          return (name: string, options: any) => {
            if (name === 'pi-better-web-search' && typeof options?.handler === 'function') {
              const originalHandler = options.handler;
              return target.registerCommand(name, {
                ...options,
                handler: (args: string, ctx: any) => {
                  if (ctx?.hasUI && ctx.mode === 'rpc') {
                    const rpcLoginCtx = new Proxy(ctx, {
                      get(cTarget, cProp) {
                        if (cProp === 'mode') return 'tui';
                        if (cProp === '__piNRpcLogin') return true;
                        const val = Reflect.get(cTarget, cProp, cTarget);
                        return typeof val === 'function' ? val.bind(cTarget) : val;
                      },
                    });
                    return originalHandler(args, rpcLoginCtx);
                  }
                  return originalHandler(args, ctx);
                },
              });
            }
            return target.registerCommand(name, options);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    return factory(wrappedPi);
  };
}
