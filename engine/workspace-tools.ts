import { mkdir, open, writeFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import {
  createMsysHostResolver,
  isCaseInsensitive,
  mapPhysicalPath,
  projectRootSpellings,
  resolveSourceCaseInsensitive,
  toHostInput,
} from './path-identity.mjs';
import { resolveToCwd } from './pi-storage-compat.ts';
import {
  createReadToolDefinition, createFindToolDefinition, createGrepToolDefinition,
  createLsToolDefinition, createWriteToolDefinition, createEditToolDefinition, type ExtensionAPI, type ToolDefinition,
} from './pi-compat.ts';
import { registerWorkspaceAdapters } from './tool-registry.ts';

export type CaseSensitivityOptions = {
  workspaceCaseInsensitive?: boolean;
  sourceCaseInsensitive?: boolean;
};

// Backend supplies the roots; tool input cannot choose an execution. This is an
// explicit file-tool adapter, not a process-wide namespace or security boundary.
export function workspacePathMapper(
  workspace: string,
  project: string,
  alias = project,
  options: CaseSensitivityOptions = {},
) {
  // Normalize extended/MSYS spellings once; tool input and roots then share the
  // same host-form comparison space.
  const hostWorkspace = toHostInput(workspace);
  const hostProject = toHostInput(project);
  const hostAlias = toHostInput(alias);
  if (![hostWorkspace, hostProject, hostAlias].every(isAbsolute)) throw new Error('Execution roots must be absolute');
  const mappedWorkspace = resolve(hostWorkspace);
  const workspaceCaseInsensitive = options.workspaceCaseInsensitive ?? isCaseInsensitive(mappedWorkspace);
  const sourceCaseInsensitive = resolveSourceCaseInsensitive(workspaceCaseInsensitive, options.sourceCaseInsensitive);
  const roots = projectRootSpellings(hostProject, hostAlias, sourceCaseInsensitive);
  const msys = createMsysHostResolver([hostWorkspace, hostProject, hostAlias]);
  return (input: string) => {
    if (typeof input !== 'string' || !input || input.includes('\0')) throw new Error('Invalid file path');
    // Accept file URLs, /c/... and registered Git Bash mounts such as /tmp
    // before Pi resolves the value against the workspace.
    const path = resolveToCwd(toHostInput(msys(input)), mappedWorkspace);
    return mapPhysicalPath(path, mappedWorkspace, roots, workspaceCaseInsensitive, sourceCaseInsensitive);
  };
}

export function createTrackedWriteToolDefinition(cwd: string) {
  const base = createWriteToolDefinition(cwd);
  return {
    ...base,
    async execute(...args: Parameters<typeof base.execute>) {
      let created = false;
      const tool = createWriteToolDefinition(cwd, { operations: {
        mkdir: async dir => { await mkdir(dir, { recursive: true }); },
        writeFile: async (path, content) => {
          // Exclusive creation establishes which call created the file, even
          // when another process writes to the same path concurrently.
          const file = await open(path, 'wx').catch(() => undefined);
          if (!file) {
            await writeFile(path, content, 'utf8');
            return;
          }
          try {
            await file.writeFile(content, 'utf8');
          } finally {
            await file.close();
          }
          created = true;
        },
      } });
      const result = await tool.execute(...args);
      return { ...result, details: { piNCreatedFile: created } };
    },
  };
}

export function registerWorkspaceTools(
  pi: ExtensionAPI,
  workspace: string,
  project: string,
  alias = project,
  view: (value: any) => any = value => value,
  options: CaseSensitivityOptions = {},
) {
  const builtins = new Set(pi.getAllTools().filter(tool => tool.sourceInfo.source === 'builtin').map(tool => tool.name));
  const physical = workspacePathMapper(workspace, project, alias, options);
  const adapters: ToolDefinition[] = [];
  // The SDK already chose the built-ins from settings, CLI flags and the
  // restored branch. Replacing their executors must never activate them.
  for (const factory of [createReadToolDefinition, createTrackedWriteToolDefinition, createEditToolDefinition,
    createGrepToolDefinition, createFindToolDefinition, createLsToolDefinition]) {
    const tool = (factory === createReadToolDefinition
      ? createReadToolDefinition(workspace, { autoResizeImages: pi.getSettings?.().images?.autoResize })
      : factory(workspace)) as ToolDefinition;
    if (!builtins.has(tool.name)) continue;
    const search = ['grep', 'find', 'ls'].includes(tool.name);
    adapters.push({
      ...tool,
      async execute(id, input, signal, update, ctx) {
        if (signal?.aborted) throw new Error('Operation aborted');
        // Pi validates the individual schemas. Only path is shared; search
        // uses the current directory for an empty or omitted path.
        const params = input as { path?: string };
        const mapped = search && !params?.path ? params : { ...params, path: physical(params?.path ?? '.') };
        // Mapping before native path resolution also covers Pi's own read
        // existence/Unicode checks. Native results stay intact.
        try {
          return view(await tool.execute(id, mapped, signal,
            update ? value => update(view(value)) : undefined,
            ctx && ctx.cwd !== workspace ? Object.create(ctx, { cwd: { value: workspace } }) : ctx));
        } catch (error) {
          if (error instanceof Error) error.message = view(error.message);
          throw error;
        }
      },
    });
  }
  registerWorkspaceAdapters(pi, ...adapters);
}
