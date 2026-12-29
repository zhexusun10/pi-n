// Provider/Auth host: load the pinned Pi model runtime without the general SDK.
import { createInterface } from "node:readline";
import { loadDisabledProviders, ProviderAuthAdapter } from "./provider-auth-adapter.mjs";
import { root, verifyRuntimeBaseline } from "../scripts/pi-baseline.mjs";
import { configureAgentDir } from "./agent-dir.mjs";
import type { ExtensionCommands } from "./extension-commands.ts";

configureAgentDir();
verifyRuntimeBaseline({ installationRoot: root });
const { createProviderRuntime, getProviderDeviceId, getModelThinkingCapabilities } = await import("./pi-provider-compat.ts");
// The credential bridge is on the critical path for the first model
// selection. Do not synchronously write hundreds of V8 files before it
// can read stdin. The idle execution spare publishes shared SDK code;
// this process still uses Node's normal compile cache on clean exit.

let workbench: Record<string, any> | undefined;
let radius: import('./radius/remote.mjs').RadiusAccess | undefined;
let commandHost: ExtensionCommands | undefined;
let commandHostLoading: Promise<ExtensionCommands> | undefined;
async function dispatch(request: Record<string, any>) {
  const configuring = request.version === 1 && ['radius_settings', 'configure_radius'].includes(request.operation);
  // A new host may first be claimed by an unrelated catalog or login
  // request. Failure to read Radius settings must not break that request.
  const activating = !!request.workbench;
  if (activating) {
    workbench ??= request.workbench;
    delete request.workbench;
  }
  if (workbench && !radius && (configuring || activating)) {
    try {
      const { RadiusAccess, radiusToken } = await import('./radius/remote.mjs');
      if (!inputClosed && !stopping) {
        radius = new RadiusAccess((signal: AbortSignal) => radiusToken(adapter, loadDisabledProviders, signal), { workbench });
      }
    } catch {
      if (configuring) throw new Error('Radius unavailable');
    }
  }
  if (configuring && radius) {
    if (request.operation === 'radius_settings') return radius.view();
    return radius.configure(request.enabled);
  }
  if (request.version === 1 && ['a2a_settings', 'configure_a2a'].includes(request.operation)) {
    const { a2aSettingsView, saveA2aAccess } = await import('./a2a/settings.mjs');
    if (request.operation === 'configure_a2a') saveA2aAccess(request.enabled);
    return a2aSettingsView();
  }
  if (request.version === 1 && request.operation === 'add_to_t3') {
    const { addToT3 } = await import('./acp/t3.mjs');
    return addToT3();
  }
  if (request.version === 1 && ['acp_settings', 'configure_acp'].includes(request.operation)) {
    const { acpSettingsView, saveAcpSettings } = await import('./acp/settings.mjs');
    return await acpSettingsView(request.operation === 'configure_acp' ? saveAcpSettings(request.change) : undefined);
  }
  if (request.operation !== 'extension_command') return adapter.dispatch(request);
  if (request.version !== 1 || !request.command || typeof request.command !== 'object') {
    throw new Error('Invalid extension command protocol');
  }
  commandHostLoading ??= import('./extension-commands.ts')
    .then(({ ExtensionCommands }) => commandHost = new ExtensionCommands())
    .catch((error) => {
      commandHostLoading = undefined;
      throw error;
    });
  return (await commandHostLoading).dispatch(request.command);
}

const adapter = new ProviderAuthAdapter(
  createProviderRuntime,
  {
    getThinkingCapabilities: getModelThinkingCapabilities,
    getDeviceId: getProviderDeviceId,
    credentialsChanging(provider: string, changing: boolean) {
      if (provider === 'radius' && !inputClosed && !stopping) radius?.credentialsChanging(changing);
    },
  }
);
const input = createInterface({ input: process.stdin, terminal: false });
let pending = 0;
let inputClosed = false;
const finish = () => {
  // A pipe may close immediately after its last line, while catalog/login is
  // still resolving. Drain replies before exiting; signals still cancel now.
  if (inputClosed && pending === 0) void stop();
};
input.on("line", async (line) => {
  pending++;
  let reply;
  try {
    if (line.length > 131072) throw new Error("Request too large");
    const request = JSON.parse(line);
    // Private readiness probe: imports and baseline verification only. Do not
    // construct ModelRuntime, check credentials, refresh tokens or call a model.
    reply = request.version === 1 && request.operation === 'pi_n_prepare' && typeof request.id === 'string'
      ? { version: 1, id: request.id, result: { ready: true } }
      : { version: 1, result: await dispatch(request) };
  } catch {
    // No raw exception, request body, or credential object crosses this boundary.
    reply = { version: 1, error: "Provider/Auth operation failed. Refresh providers or restart login." };
  }
  // stdout is a pipe: a large catalog may still be buffered after write().
  // Exiting on stdin EOF before the write callback truncates the JSON reply.
  process.stdout.write(`${JSON.stringify(reply)}\n`, () => { pending--; finish(); });
});
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  radius?.stop();
  if (!commandHost && commandHostLoading) {
    try { commandHost = await commandHostLoading; } catch {}
  }
  try { await commandHost?.close(); } catch {}
  try { await adapter.close(); } catch {}
  process.exit(0);
};
process.stdout.on("error", () => { void stop(); });
input.on("close", () => {
  inputClosed = true;
  radius?.stop();
  // A vanished parent must not leave an interactive login child alive forever.
  if (pending) setTimeout(() => { void stop(); }, 40000).unref();
  finish();
});
process.on("SIGTERM", () => { void stop(); });
process.on("SIGINT", () => { void stop(); });
