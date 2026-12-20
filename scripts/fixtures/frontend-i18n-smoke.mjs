import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ReactFlow } from "@xyflow/react";
import { createServer } from "vite";

// A fresh process models a fresh page load, including module-level status labels.
const language = process.argv[2];
const preference = process.argv[3] || "auto";
const stored = new Map(preference === "auto" ? [] : [["pi_n_language_v1", preference]]);
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: key => stored.get(key) ?? null,
    setItem: (key, value) => stored.set(key, value),
    removeItem: key => stored.delete(key),
  },
});
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: { languages: [language], language },
});
const vite = await createServer({
  configFile: false, appType: "custom",
  optimizeDeps: { noDiscovery: true, include: [] },
  server: { middlewareMode: true, watch: null, hmr: false, ws: false },
});
const noop = () => {};
const taskNodeCanvas = (component, data) => React.createElement(ReactFlow, {
  nodes: [{ id: data.id, type: "work", position: { x: 0, y: 0 }, width: 236, height: 180, data }],
  nodeTypes: { work: component }, width: 300, height: 240,
  proOptions: { hideAttribution: true },
});
try {
  const { defaultConfig: config, emptySnapshot, example } = await vite.ssrLoadModule("/src/types.ts");
  const { t, locale } = await vite.ssrLoadModule("/src/i18n/index.ts");
  const state = {
    ...emptySnapshot,
    graph: example,
    config,
    runId: "run-123",
    phase: "awaiting_approval",
    plan: {
      executionBatches: [["api_spec"], ["frontend", "backend"], ["qa_review"]],
      terminals: ["qa_review"],
      warnings: ["W303: If <FEEDBACK> from qa_review to frontend is applied, the target and dependency descendants will be invalidated: frontend, qa_review. Completed results must be recomputed; frontend continues its conversation. Nodes outside this set are unaffected."],
    },
  };
  const mergerState = {
    ...state,
    approved: true,
    originalGoal: "merge", graph: { nodes: [{ id: "join", task: "Join results" }], edges: [] },
    nodes: { join: { status: "blocked", revision: 1, head: null, instruction: "", error: "conflict" } },
    mergers: [{ id: "merger-1", node: "merge:join", revision: 1, attempt: 1, sessionId: "merger-1",
      worktree: "/worktrees/join", before: "base", after: null, status: "completed", output: "", startedAt: 1, completedAt: 2 }],
  };
  const failedMergerState = {
    ...mergerState,
    mergers: [{ ...mergerState.mergers[0], id: "merger-failed", status: "failed" }],
  };
  const publicationMergerState = {
    ...mergerState,
    plan: { executionBatches: [["join"]], terminals: ["join"], warnings: [] },
    mergers: [{ ...mergerState.mergers[0], id: "publish-merger", node: "merger", status: "completed" }],
  };
  const runningMergerState = {
    ...mergerState,
    mergers: [{ ...mergerState.mergers[0], id: "merger-running", status: "running", completedAt: null }],
  };
  const cases = [
    ["layout/Sidebar", "Sidebar", { projects: [], activeRepo: "", runs: [], currentRunId: "", runIndicators: {}, onSelectProject: noop, onOpenProject: noop, onRemoveProject: noop, onLoadRun: noop, onDeleteRun: noop, onNewConversation: noop, onOpenSettings: noop }],
    ["modals/SettingsModal", "SettingsModal", { isOpen: true, config, setConfig: noop, dataPath: "", onClose: noop, onSaveConfig: noop }],
    ["ExtensionSettings", "ExtensionItem", { extension: { id: "probe.ts", name: "probe", source: "auto", path: "probe.ts", enabled: true, required: false, bundled: false }, disabled: false, onToggle: noop }],
    ["modals/ApprovalModal", "ApprovalModal", { isOpen: true, state, config, onClose: noop, onAdjustPlan: noop, onApprove: noop }],
    ["modals/EditorModal", "EditorModal", { isOpen: true, initialGraph: example, onClose: noop, onSave: noop, onError: noop }],
    ["modals/ConfirmModal", "ConfirmModal", { config: { title: t("删除历史"), message: t("确定清空当前工作区的所有历史运行记录吗？"), confirmText: t("清空全部"), onConfirm: noop }, onClose: noop }],
    ["views/LandingView", "LandingView", { goal: "", setGoal: noop, onPlanGoal: noop }],
    ["ThinkingCard", "ThinkingCard", { content: "", isStreaming: true }],
    ["ThinkingCard", "ThinkingCard", { content: "Inspect:\n\n```sh\necho hello\n```", isStreaming: false }],
    ["views/NodeTaskCard", "NodeTaskCard", { taskText: "Inspect:\n\n```sh\necho hello\n```", editing: false, draft: "", onDraftChange: noop, onEdit: noop, onCancel: noop, onSave: noop }],
    ["graph/TaskNode", "TaskNode", { data: { id: "review", task: "Review result", status: "completed", attempts: 4, hint: "", reviewer: true, selected: false, worktree: "", feedbackExhaustion: { from: "review", to: "owner", count: 3, limit: 3 } } }],
    ["ToolCallCard", "ToolCallCard", { item: { id: "tool", type: "tool_call", toolName: "bash", status: "running", args: {} } }],
    ["PublicationCompletedDetails", "PublicationCompletedDetails", { state: { ...state, phase: "completed" } }],
    ["views/GraphWorkbench", "GraphWorkbench", { state, activity: [{ kind: "workspace_prepare", nodes: ["foundation_contract"] }], routeType: "graph", selected: "", setSelected: noop, selectedMergerId: "", setSelectedMergerId: noop, effectiveMessages: [], plannerStream: {}, isPlanning: false, onSendMessage: noop, onRequestConfirmation: noop, onControl: noop, onOpenEditor: noop, onOpenApproval: noop, onOpenFile: noop, onPickRepository: noop, onDetectRepository: noop, repoInfo: null, config, goal: "", nodes: [], edges: [], nodeTypes: {}, edgeTypes: {}, tokens: {} }],
    ["views/GraphWorkbench", "GraphWorkbench", { state: mergerState, routeType: "graph", selected: "join", setSelected: noop, selectedMergerId: "merger-1", setSelectedMergerId: noop, effectiveMessages: [], plannerStream: {}, isPlanning: false, onSendMessage: noop, onRequestConfirmation: noop, onControl: noop, onOpenEditor: noop, onOpenApproval: noop, onOpenFile: noop, onPickRepository: noop, onDetectRepository: noop, repoInfo: null, config, goal: "", nodes: [], edges: [], nodeTypes: {}, edgeTypes: {}, tokens: {} }],
    ["views/GraphWorkbench", "GraphWorkbench", { state: failedMergerState, routeType: "graph", selected: "join", setSelected: noop, selectedMergerId: "merger-failed", setSelectedMergerId: noop, effectiveMessages: [], plannerStream: {}, isPlanning: false, onSendMessage: noop, onRequestConfirmation: noop, onControl: noop, onOpenEditor: noop, onOpenApproval: noop, onOpenFile: noop, onPickRepository: noop, onDetectRepository: noop, repoInfo: null, config, goal: "", nodes: [], edges: [], nodeTypes: {}, edgeTypes: {}, tokens: {} }],
    ["views/GraphWorkbench", "GraphWorkbench", { state: publicationMergerState, routeType: "graph", selected: "merger:publication", setSelected: noop, selectedMergerId: "publish-merger", setSelectedMergerId: noop, effectiveMessages: [], plannerStream: {}, isPlanning: false, onSendMessage: noop, onRequestConfirmation: noop, onControl: noop, onOpenEditor: noop, onOpenApproval: noop, onOpenFile: noop, onPickRepository: noop, onDetectRepository: noop, repoInfo: null, config, goal: "", nodes: [], edges: [], nodeTypes: {}, edgeTypes: {}, tokens: {} }],
    ["views/GraphWorkbench", "GraphWorkbench", { state: runningMergerState, routeType: "graph", selected: "join", setSelected: noop, selectedMergerId: "merger-running", setSelectedMergerId: noop, effectiveMessages: [], plannerStream: {}, isPlanning: false, onSendMessage: noop, onRequestConfirmation: noop, onControl: noop, onOpenEditor: noop, onOpenApproval: noop, onOpenFile: noop, onPickRepository: noop, onDetectRepository: noop, repoInfo: null, config, goal: "", nodes: [], edges: [], nodeTypes: {}, edgeTypes: {}, tokens: {} }],
  ];
  for (const [path, name, props] of cases) {
    const module = await vite.ssrLoadModule(`/src/components/${path}.tsx`);
    const element = React.createElement(module[name], props);
    const html = renderToStaticMarkup(name === "TaskNode" ? taskNodeCanvas(module[name], props.data) : element);
    assert.ok(html.length > 0, `${name} must render`);
    if (locale === "en") assert.doesNotMatch(html, /\p{Script=Han}/u, `${name} has untranslated UI copy`);
    if (name === "SettingsModal") {
      assert.ok(html.includes("Settings"));
      assert.ok(html.includes(`>${locale === "en" ? "Provider authentication" : "Provider 认证"}</h5>`));
      assert.ok(!html.includes("Provider配置") && !html.includes("Provider configuration"));
      assert.ok(html.includes(`>${locale === "en" ? "Model configuration" : "模型配置"}</h4>`));
      assert.ok(html.includes(`>${locale === "en" ? "Compile mode settings" : "Compile模式设置"}</h4>`));
      assert.ok(html.includes(`>${locale === "en" ? "UI settings" : "UI设置"}</h4>`));
      assert.ok(html.includes(`>${locale === "en" ? "Desktop settings" : "桌面设置"}</h4>`));
      assert.ok(html.includes(t("开机自启动仅在 Pi^n 桌面端（macOS / Windows）中可用。")));
      const desktop = html.match(/<section\b[^>]*aria-labelledby="autostart-settings-title"[^>]*>([\s\S]*?)<\/section>/)?.[1];
      const languageControl = desktop?.match(/<button\b[^>]*role="combobox"[^>]*>/)?.[0];
      assert.ok(languageControl?.includes(`aria-label="${t("界面语言")}"`), "Desktop settings includes the language selector in browser mode");
      assert.ok(!html.includes('language-settings-title'));
      assert.ok(languageControl.includes(`value="${preference}"`));
      assert.ok(!html.includes('role="alertdialog"'), "confirmation is not shown before a language change");
    }
    if (name === "ExtensionItem") {
      assert.ok(html.includes(`>${locale === "en" ? "Remove" : "移除"}</button>`), "enabled extensions offer removal, not deletion");
      assert.ok(html.includes(`aria-label="${t('{0}扩展 {1}', t('移除'), 'probe')}"`));
    }
    if (name === "ApprovalModal") {
      const shared = locale === "en" ? /edit project files directly/i : /直接修改项目文件/;
      const isolated = locale === "en" ? /private source snapshot/i : /私有源快照/;
      const copy = html.replace(/<[^>]*>/g, " ");
      assert.match(copy, shared);
      assert.match(copy, isolated);
      assert.match(copy, locale === "en" ? /4 or more nodes/ : /4 个及以上节点/);
      assert.match(copy, locale === "en" ? /entire batch succeeds/ : /整批成功后/);
      assert.match(copy, locale === "en" ? /does not stage, commit, move your branch, or replace your index/i : /不创建提交，不改变分支或暂存区/);
      assert.match(copy, locale === "en" ? /excludes Git and Pi\^n internal files/i : /跳过 Git 和 Pi\^n 内部文件/);
      assert.match(copy, locale === "en" ? /up to 4 automatic rework rounds/ : /最多触发 4 次自动返工/);
      // The saved Run takes precedence over current global settings.
      const preview = (settings, graph = state.graph) => renderToStaticMarkup(React.createElement(module[name], {
        ...props, state: { ...state, graph, config: { ...config, ...settings } },
      }));
      for (const sharedOnly of [
        preview({ isolateParallelNodes: false, strictWorkspaceIsolation: true }),
        preview({ maxParallel: 3 }),
        preview({}, { nodes: state.graph.nodes.slice(0, 3), edges: [] }),
      ]) {
        assert.match(sharedOnly, shared);
        assert.doesNotMatch(sharedOnly, isolated);
      }
      const planned = { nodes: state.graph.nodes.map((node, index) => ({ ...node, isolatedWorkspace: index === 0 })), edges: [] };
      const mixed = preview({ maxParallel: 2 }, planned);
      assert.match(mixed, shared);
      assert.match(mixed, isolated);
      assert.match(mixed, locale === "en" ? /when shared nodes need them/ : /按需写回/);
      assert.match(mixed, locale === "en" ? /successful branches are delivered when work settles/ : /执行结束时写回成功分支的其余成果/);
      assert.doesNotMatch(mixed, /entire batch succeeds|整批成功后/);
      assert.ok(mixed.includes(t("节点数：{0}", 1)));
      assert.match(preview({ isolateParallelNodes: false }, planned), isolated);
      assert.doesNotMatch(preview({}, { nodes: planned.nodes.slice(0, 1), edges: [] }), shared);
      assert.doesNotMatch(preview({}, { nodes: planned.nodes.map(node => ({ ...node, isolatedWorkspace: false })), edges: [] }), isolated);
      const strict = preview({ strictWorkspaceIsolation: true, maxParallel: 2 }, planned);
      assert.match(strict, isolated);
      assert.match(strict, shared);
      assert.doesNotMatch(preview({ strictWorkspaceIsolation: true }), shared);
    }
    if (name === "Sidebar") {
      const emptyProjects = locale === "en" ? "No workspaces yet" : "暂无项目";
      assert.ok(html.includes(`<span>${emptyProjects}</span>`), "the workspace empty state must use the active locale");
    }
    if (name === "GraphWorkbench") {
      if (props.activity) {
        for (const [phase, label] of [
          [undefined, "正在准备节点工作区"], // Resumes and mixed concurrent stages have no phase.
          ["verify", "正在准备节点工作区"],
          ["unknown", "正在准备节点工作区"],
          ["copy", "正在复制节点工作区"],
          ["compose", "正在准备节点工作区"],
          ["conflict", "正在准备节点工作区（解决合并冲突）"],
        ]) {
          for (const nodes of [[], ["unique_workspace_one"], ["unique_workspace_one", "unique_workspace_two"]]) {
            const statusHtml = renderToStaticMarkup(React.createElement(module[name], {
              ...props, activity: [{ kind: "workspace_prepare", phase, nodes }],
            }));
            assert.ok(statusHtml.includes(t(label)), "activity status must render localized phase copy");
            assert.equal(statusHtml.includes(t("正在复制节点工作区")), phase === "copy",
              "only an explicit copy phase may claim that workspaces are being copied");
            assert.ok(!statusHtml.includes("unique_workspace_"), "activity status must not list node names");
            assert.doesNotMatch(statusHtml, /\(1\s*\/\s*1\)/, "a single workspace must not show progress");
          }
        }
      }
      if (props.selectedMergerId) {
        assert.ok(html.includes(t("merger · {0}", "join")) || html.includes(t("publication merger")), "merger card heading must render localized copy");
        if (props.selectedMergerId === "merger-running") {
          assert.ok(html.includes('placeholder="Steer..."'), "a live merger composer is labeled Steer");
        } else if (props.selectedMergerId === "merger-failed") {
          assert.ok(html.includes('placeholder="Type..."'), "a failed merger composer accepts repair input");
        } else {
          assert.ok(html.includes(`placeholder="${t("Merger 已完成")}"`),
            "a completed merger composer shows its read-only state");
          assert.ok(!html.includes('placeholder="Type..."') && !html.includes("Steer..."),
            "a completed merger composer does not invite more input");
        }
      }
    }
    if (name === "TaskNode") {
      const titles = markup => Array.from(markup.matchAll(/\stitle="([^"]*)"/g), ([, title]) => title);
      // The task prompt is rendered as visible text; only the duration keeps a tooltip.
      const expectedTitles = [t("耗时")];
      assert.deepEqual(titles(html), expectedTitles, "feedback warnings must not add native hover tooltips");
      assert.ok(html.includes(">Completed</span>"));
      assert.ok(html.includes(t("反馈预算耗尽 {0}/{1}", 3, 3)));
      assert.ok(html.includes(t("反馈次数耗尽，本次反馈未应用；未向 {0} 反馈，后续节点继续执行。", "owner")));
      const plain = renderToStaticMarkup(taskNodeCanvas(module[name], { ...props.data, feedbackExhaustion: undefined }));
      assert.deepEqual(titles(plain), expectedTitles, "plain nodes show only the localized duration tooltip");
    }
    if (name === "ToolCallCard" || name === "ThinkingCard" || name === "NodeTaskCard") {
      assert.doesNotMatch(html, /\stitle=/, `${name} must not show native hover tooltips`);
    }
  }
  assert.equal(locale, preference === "auto" ? (language.startsWith("zh") ? "zh-CN" : "en") : preference);
  assert.equal(t("Build Anything"), "Build Anything");

  // User content is not UI copy and must never be translated or stripped.
  const { EditableUserBubble } = await vite.ssrLoadModule("/src/components/views/ChatBubbles.tsx");
  const html = renderToStaticMarkup(React.createElement(EditableUserBubble, { text: "用户输入保持原样 {0}", editing: false, draft: "", onDraftChange: noop, onCancel: noop, onSend: noop }));
  assert.ok(html.includes("用户输入保持原样 {0}"));
  console.log(`UI smoke passed: ${language}`);
} finally {
  await vite.close();
}
