import type { CodeMode } from './codemode-discovery.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { samePath } from './path-identity.mjs';
import { CONFIG_DIR_NAME, loadMcpConfig, mcpNamespace, validateMcpServerConfig,
  type LoadedMcpConfig, type McpServerEntry } from './pi-compat.ts';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// File entries and pi.registerMcpServer() use the same session policy.
export function applyMcpExposure(config: McpServerEntry['config'], mode: CodeMode | undefined,
  autoEnableCodemode: boolean | undefined): McpServerEntry['config'] {
  if (mode !== 'off') {
    return autoEnableCodemode === false && config.exposure === undefined
      ? { ...config, exposure: 'deferred' } : config;
  }
  const result = { ...config };
  if (!result.exposure || result.exposure === 'codemode') result.exposure = 'deferred';
  if (result.toolExposure) {
    result.toolExposure = { ...result.toolExposure };
    for (const [name, exposure] of Object.entries(result.toolExposure)) {
      if (exposure === 'codemode') result.toolExposure[name] = 'deferred';
    }
  }
  return result;
}

type Scope = 'global' | 'dedicated' | 'project';
type McpOptions = {
  globalDir: string; agentDir: string; cwd: string; projectTrusted: boolean; codeMode?: CodeMode;
};

export function loadPiNMcpConfig(options: McpOptions): LoadedMcpConfig {
  return resolveMcpConfig(options).config;
}

function resolveMcpConfig(options: McpOptions, onAccepted?: (name: string, scope: Scope) => void) {
  let policySource: Scope | undefined;
  const namespaces = new Map<string, string>();
  const servers = new Map<string, McpServerEntry>();
  const errors: string[] = [];
  let autoEnableCodemode: boolean | undefined;
  const add = (entry: McpServerEntry, scope: Scope) => {
    const namespace = mcpNamespace(entry.name);
    const clash = namespaces.get(namespace);
    if (clash !== undefined && clash !== entry.name) errors.push(`${entry.source}: server "${entry.name}" conflicts with "${clash}"`);
    else {
      namespaces.set(namespace, entry.name);
      servers.set(entry.name, entry);
      onAccepted?.(entry.name, scope);
    }
  };
  const directories: [string, Scope][] = samePath(options.globalDir, options.agentDir)
    ? [[resolve(options.agentDir), 'global']]
    : [[resolve(options.globalDir), 'global'], [resolve(options.agentDir), 'dedicated']];
  for (const [agentDir, scope] of directories) {
    const loaded = loadMcpConfig({ agentDir, cwd: options.cwd, projectTrusted: false });
    errors.push(...loaded.errors);
    if (loaded.autoEnableCodemode !== undefined) {
      autoEnableCodemode = loaded.autoEnableCodemode;
      policySource = scope;
    }
    for (const entry of loaded.servers) add(entry, scope);
  }
  const projectConfig = options.projectTrusted ? join(options.cwd, CONFIG_DIR_NAME, 'mcp.json') : undefined;
  if (projectConfig && existsSync(projectConfig)) {
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(projectConfig, 'utf8').replace(/^\uFEFF/, '')); }
    catch (error) { errors.push(`${projectConfig}: ${error instanceof Error ? error.message : String(error)}`); }
    if (parsed !== undefined) {
      if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {
        errors.push(`${projectConfig}: expected an object with an "mcpServers" object`);
      } else {
        if (typeof parsed.autoEnableCodemode === 'boolean') {
          autoEnableCodemode = parsed.autoEnableCodemode;
          policySource = 'project';
        } else if (parsed.autoEnableCodemode !== undefined) errors.push(`${projectConfig}: autoEnableCodemode must be a boolean`);
        for (const [name, value] of Object.entries(parsed.mcpServers ?? {})) {
          const override = isRecord(value) && value.command === undefined && value.url === undefined && value.type === undefined;
          const base = servers.get(name);
          if (override && !base) {
            errors.push(`${projectConfig}: server "${name}" needs "command" or "url", or a global server to override`);
            continue;
          }
          if (override && Object.keys(value).some(key => !['enabled', 'exposure', 'toolExposure'].includes(key))) {
            errors.push(`${projectConfig}: server "${name}": an override can only set enabled, exposure, toolExposure`);
            continue;
          }
          const config = validateMcpServerConfig(name, override ? { ...base!.config, ...value } : value);
          if (typeof config === 'string') {
            errors.push(`${projectConfig}: ${config}`);
          } else if (!override && 'url' in config && config.auth) {
            errors.push(`${projectConfig}: server "${name}": auth is only allowed in the global mcp.json`);
          } else {
            add(override ? { ...base!, config, override: projectConfig }
              : { name, config, source: projectConfig, scope: 'project' }, 'project');
          }
        }
      }
    }
  }
  // Resolve the preference after all layers. Without a discovery tool, Pi's
  // default codemode exposure would advertise tools the model can't reach.
  if (options.codeMode === 'off') autoEnableCodemode = false;
  for (const entry of servers.values()) {
    entry.config = applyMcpExposure(entry.config, options.codeMode, autoEnableCodemode);
  }
  const config: LoadedMcpConfig = {
    servers: [...servers.values()], errors,
    ...(autoEnableCodemode === undefined ? {} : { autoEnableCodemode }),
    ...(projectConfig ? { projectConfig } : {}),
  };
  return { config, policySource };
}

// Preview Direct configuration without connecting. Never expose credentials,
// server commands, paths, tool names, patterns or raw validation errors.
export function projectMcpCatalog(globalDir: string, agentDir: string, repository: string, codeMode?: CodeMode) {
  const sources = new Map<string, Scope[]>();
  const { config, policySource } = resolveMcpConfig({
    globalDir, agentDir, cwd: repository, projectTrusted: true, codeMode,
  }, (name, scope) => {
    const prior = sources.get(name) ?? [];
    prior.push(scope);
    sources.set(name, prior);
  });
  const exposures = new Set<string>();
  const servers = config.servers.map(entry => {
    const enabled = entry.config.enabled !== false;
    const exposure = entry.config.exposure ?? 'codemode';
    const overrides = Object.values(entry.config.toolExposure ?? {});
    if (enabled) {
      exposures.add(exposure);
      for (const mode of overrides) exposures.add(mode);
    }
    return { name: entry.name, enabled, sources: sources.get(entry.name)!, exposure, hasToolOverrides: overrides.length > 0 };
  });
  const autoEnableCodemode = config.autoEnableCodemode ?? true;
  return {
    servers: servers.sort((a, b) => a.name.localeCompare(b.name)),
    errorCount: config.errors.length,
    autoEnableCodemode, policySource,
    // Either indirect mechanism can reach both kinds of MCP tool. A manually
    // enabled tool or extension may still provide access in an actual session.
    needsManualDiscovery: (codeMode ?? 'auto') === 'auto' && !autoEnableCodemode && exposures.has('codemode') && !exposures.has('deferred'),
  };
}
