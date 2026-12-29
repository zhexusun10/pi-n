// Pi's Code Mode and MCP limiters send the original text to the output
// writer only when they cut the model-facing body. Observe that operation
// before I/O: a failed save still shortened the result. Only the two native
// importers are linked here; ordinary SDK file writes are not evidence.
import { AsyncLocalStorage } from 'node:async_hooks';
import { toolTruncation, withToolTruncation } from './contracts/tool-truncation.ts';
import { writeOutputFile as writeNative } from '../pi/packages/coding-agent/src/utils/output-files.ts';

type Limit = { prefix: 'pi-mcp' | 'pi-codemode'; truncated: boolean };
const output = new AsyncLocalStorage<Limit>();

export const writeOutputFile: typeof writeNative = (prefix, extension, data) => {
  const limit = output.getStore();
  // Binary resources (even ones named .txt) and generated images are
  // separate files, not shortened tool output.
  if (limit?.prefix === prefix && extension === '.txt' && typeof data === 'string') limit.truncated = true;
  return writeNative(prefix, extension, data);
};

// Scope by invocation, never command name or tool ID. Nested MCP calls
// cannot mark the enclosing script, nor can parallel siblings share a bit.
export async function captureOutputLimit<T extends { details?: unknown }>(
  prefix: Limit['prefix'], execute: () => Promise<T>,
): Promise<T> {
  const limit = { prefix, truncated: false };
  const result = await output.run(limit, execute);
  if (toolTruncation(result.details) !== undefined) return result;
  return { ...result, details: withToolTruncation(result.details, limit.truncated) };
}
