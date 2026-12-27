// One-shot local Settings transport. Discovery never executes extension factories.
import { readFileSync } from 'node:fs';
import { configureAgentDir } from './agent-dir.mjs';
import { root, verifyRuntimeBaseline } from '../scripts/pi-baseline.mjs';

try {
  verifyRuntimeBaseline({ installationRoot: root });
  const directory = configureAgentDir();
  const { extensionCatalog, globalAgentDir, setExtensionEnabled, webSearchId } = await import('./global-extensions.ts');
  const request = JSON.parse(readFileSync(0, 'utf8'));
  if (!request || typeof request !== 'object' || request.version !== 1) throw new Error('Invalid extension request');
  const { webSearchSettings } = await import('./web-search-settings.ts');
  let result;
  if (request.operation === 'catalog') result = await extensionCatalog(directory);
  else if (request.operation === 'web_search_settings') result = await webSearchSettings(directory);
  else if (request.operation === 'configure_web_search' && request.change && typeof request.change === 'object') {
    result = await webSearchSettings(directory, request.change);
  } else if (request.operation === 'mcp_catalog' && typeof request.repository === 'string') {
    const { projectMcpCatalog } = await import('./mcp-config.ts');
    // Return the file policy even in Off mode so Settings can preview any mode without reloading MCP.
    result = projectMcpCatalog(globalAgentDir(), directory, request.repository);
  } else if (request.operation === 'set_enabled' && typeof request.id === 'string' && typeof request.enabled === 'boolean') {
    if (request.keenablePublic !== undefined && typeof request.keenablePublic !== 'boolean') {
      throw new Error('Invalid extension operation');
    }
    result = await setExtensionEnabled(directory, request.id, request.enabled, {
      keenablePublic: request.keenablePublic,
      fastScope: request.fastScope,
      codeMode: request.codeMode,
    });
  } else throw new Error('Invalid extension operation');
  // Explicit configuration remains available before Add. Passive discovery
  // must not import disabled search package helpers.
  if ('extensions' in result && result.extensions.some(item => item.id === webSearchId && item.enabled)) {
    result = { ...result, searchSettings: await webSearchSettings(directory) };
  }
  process.stdout.write(JSON.stringify({ result }));
} catch (error) {
  process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.message : 'Pi extension operation failed' }));
  process.exitCode = 1;
}
