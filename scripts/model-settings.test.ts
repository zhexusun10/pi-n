import { fixtureBackend } from "./fixtures/settings-backend.ts";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { defaultConfig, normalizeMaxFeedback, normalizeMaxParallel, type Config, type ThinkingLevel } from "../src/types.ts";
import { applyModelConfig, availableCatalogModels, defaultRoleThinkingLevel, normalizeModelThinkingLevels, planningModelRoles, providerIdForModel, resolveExecutionModelAndThinking, resolveRetryModelAndThinking, roleModelConfig, updateRoleModelConfig } from "../src/modelConfig.ts";
import { RoleModelSettings, roleModelFields } from "../src/components/RoleModelSettings.tsx";
import { settingsDefaults } from "../src/services/configFields.ts";
import { openingPreflight } from "../src/features/conversation/application/openingPreflight.ts";
import { resetApiBaseForTest } from "../src/services/apiBase.ts";
import { providerAuth, hasUnsupportedCredentialCharacters, loadStorageCatalog, type ProviderCatalog } from "../src/services/providerAuth.ts";
import { t } from "../src/i18n/index.ts";
import { executionFixture } from "./fixtures/execution.ts";

const catalog: ProviderCatalog = {
  providers: [
    { id: "example", name: "Ready Provider", methods: [], configured: true, authType: "api_key" },
    { id: "closed", name: "Unavailable Provider", methods: [], configured: false, authType: null },
  ],
  models: [
    { provider: "example", id: "default", name: "Ready Model", api: "test", contextWindow: 1000, available: true,
      thinkingLevels: ["off", "low", "high"], thinkingLevelFallbacks: { minimal: "low", medium: "high", xhigh: "high", max: "high" } },
    { provider: "example", id: "plain", name: "Plain Model", api: "test", contextWindow: 1000, available: true,
      thinkingLevels: ["off"], thinkingLevelFallbacks: { minimal: "off", low: "off", medium: "off", high: "off", xhigh: "off", max: "off" } },
    { provider: "example", id: "restricted", name: "Restricted Model", api: "test", contextWindow: 1000, available: true,
      thinkingLevels: ["low", "high", "max"], thinkingLevelFallbacks: { off: "low", minimal: "low", medium: "high", xhigh: "max" } },
    { provider: "example", id: "hidden", name: "Unavailable Model", api: "test", contextWindow: 1000, available: false, thinkingLevels: [], thinkingLevelFallbacks: {} },
    { provider: "closed", id: "old", name: "Old Model", api: "test", contextWindow: 1000, available: false, thinkingLevels: [], thinkingLevelFallbacks: {} },
  ],
  warning: null,
};

const legacy: Config = { ...defaultConfig, roleModels: undefined, model: "example/default", thinkingLevel: "high" };

test("provider matching uses the longest known id for slash-containing providers", () => {
  const providers = [{ id: "http:" }, { id: "http://127.0.0.1:8080/v1" }];
  assert.equal(providerIdForModel("http://127.0.0.1:8080/v1/local", providers), "http://127.0.0.1:8080/v1");
  assert.equal(providerIdForModel("example/default", catalog.providers), "example");
  assert.equal(providerIdForModel("unknown/model", catalog.providers), "unknown");
});

test("Direct and Compile preflight accept URL provider IDs and still check credentials", () => {
  const id = "http://127.0.0.1:8080/v1";
  const config = { ...legacy, repository: "/project", model: `${id}/local` };
  const provider = { ...catalog.providers[0], id, name: "Local Provider" };
  for (const mode of ["serial", "graph"] as const) {
    const preflight = (model: string, providers = [provider]) =>
      openingPreflight({ ...config, model }, mode, {}, undefined, { ...catalog, providers });
    assert.equal(preflight(config.model), undefined);
    assert.equal(preflight(`${id}/family/local`), undefined);
    assert.equal(preflight("unknown/family/local"), undefined);
    for (const invalid of [id, `${id}/`, `${id}/  `]) {
      assert.ok(preflight(invalid, [{ ...provider, id: "http:" }, provider])?.settings, invalid);
    }
    assert.match(preflight(config.model, [{ ...provider, configured: false }])?.error ?? "", /Local Provider/);
    for (const invalid of ["local", "/local", "example/"]) assert.ok(preflight(invalid)?.settings);
  }
});

test("conversation selections replace each other without changing non-model settings", () => {
  const base: Config = { ...legacy, autoApprove: true, maxParallel: 4, roleModels: { planner: { model: "example/default", thinkingLevel: "high" } } };
  const beta = applyModelConfig(base, { model: "example/plain", thinkingLevel: "off", roleModels: { nodeAgent: { model: "example/plain" } } });
  assert.equal(beta.model, "example/plain");
  assert.equal(beta.thinkingLevel, "off");
  assert.deepEqual(beta.roleModels, { nodeAgent: { model: "example/plain" } });
  assert.equal(beta.autoApprove, true);
  assert.equal(beta.maxParallel, 4);
  const unset = applyModelConfig(beta, null);
  assert.equal(unset.model, "");
  assert.equal(unset.thinkingLevel, "max");
  assert.deepEqual(unset.roleModels, defaultConfig.roleModels, "an unconfigured conversation must not inherit another conversation's roles");
  assert.equal(base.model, "example/default", "projection never mutates the input");
});

test("legacy settings inherit models and default thinking level", () => {
  assert.deepEqual(roleModelConfig(legacy, "planner"), { model: "example/default", thinkingLevel: "high" });
  assert.deepEqual(roleModelConfig(legacy, "nodeAgent"), { model: "example/default", thinkingLevel: "high" });
});

test("role selections and thinking levels update independently and round-trip", () => {
  let config = updateRoleModelConfig(legacy, "planner", { model: "example/large", thinkingLevel: "max" });
  config = updateRoleModelConfig(config, "nodeAgent", { model: "example/coder", thinkingLevel: "low" });
  config = JSON.parse(JSON.stringify(config));
  assert.equal(config.model, "example/coder");
  assert.equal(config.thinkingLevel, "low");
  assert.deepEqual(roleModelConfig(config, "planner"), { model: "example/large", thinkingLevel: "max" });
  assert.deepEqual(roleModelConfig(config, "nodeAgent"), { model: "example/coder", thinkingLevel: "low" });
  assert.equal(legacy.roleModels, undefined);
});

test("thinking-only customization keeps model inheritance; environment has precedence", () => {
  const config = updateRoleModelConfig(legacy, "planner", { thinkingLevel: "medium" });
  assert.deepEqual(roleModelConfig(config, "planner"), { model: "example/default", thinkingLevel: "medium" });
  assert.deepEqual(roleModelConfig(config, "planner", { planner: "env/model", plannerThinking: "off" }), { model: "env/model", thinkingLevel: "off" });
});

test("global visibility hides model choices without erasing saved selections, including when all models are hidden", () => {
  const hidden = { ...catalog, hiddenModels: ["example/default"] };
  assert.ok(!availableCatalogModels(hidden).some(model => model.id === "default"));
  assert.ok(availableCatalogModels(hidden, true).some(model => model.id === "default"), "the visibility manager can restore hidden choices");
  const markup = renderToStaticMarkup(React.createElement(RoleModelSettings, { config: legacy, setConfig: () => {}, catalog: hidden, busy: false }));
  assert.ok(!markup.includes("Ready Model (example/default)"));
  assert.ok(markup.includes(t("当前已选模型已隐藏")));
  assert.equal(legacy.model, "example/default");
  assert.deepEqual(availableCatalogModels({ ...catalog, hiddenModels: catalog.models.map(model => `${model.provider}/${model.id}`) }), []);
});

test("preflight uses only the roles required for the selected mode", () => {
  assert.deepEqual(planningModelRoles("serial"), ["nodeAgent"]);
  assert.deepEqual(planningModelRoles("graph"), ["planner", "nodeAgent"]);
});

test("role selectors offer only available models and their providers, without free-text entry", () => {
  const markup = renderToStaticMarkup(React.createElement(RoleModelSettings, { config: legacy, setConfig: () => {}, catalog, busy: false }));
  for (const { model } of roleModelFields(legacy, catalog).fields) {
    assert.deepEqual(model.options.map(option => option.value), ["", "example/plain", "example/default", "example/restricted"]);
  }
  assert.equal((markup.match(/role="combobox"/g) ?? []).length, 4);
  assert.ok(!markup.includes("<select"));
  assert.ok(markup.includes("Ready Model (example/default)"));
  assert.ok(!markup.includes("Unavailable Provider"));
  assert.ok(!markup.includes("<input"));
  assert.ok(!markup.includes("<datalist"));
});

test("model selectors order version numbers descending within alphabetical families", () => {
  const names = ["GPT-5.2", "GPT-4", "GPT-5.10", "Claude 3", "GPT-10", "GPT-5.3", "Claude 10", "GPT-6", "GPT-6.1", "GPT-5.1"];
  const versions: ProviderCatalog = {
    ...catalog,
    models: names.map(name => ({ ...catalog.models[0], id: name, name })),
  };
  const { fields } = roleModelFields(defaultConfig, versions);
  assert.equal(fields.length, 2);
  for (const { model } of fields) {
    const values = model.options.filter(option => option.value).map(option => option.label);
    assert.deepEqual(values, ["Claude 10", "Claude 3", "GPT-10", "GPT-6.1", "GPT-6", "GPT-5.10", "GPT-5.3", "GPT-5.2", "GPT-5.1", "GPT-4"]);
  }
  assert.deepEqual(versions.models.map(model => model.name), names, "sorting must not mutate the catalog");
});

test("role selectors and visibility manager compare full versions before model suffixes", () => {
  const names = [
    "GPT-6 Astra", "GPT-6.2 Sol", "GPT-6.3 Astra", "GPT-6", "GPT-6 Luna", "GPT-6.10 Terra",
    "Claude Opus 5 (Global)", "Claude Opus 5", "Claude Opus 5.5",
  ];
  const versions: ProviderCatalog = {
    ...catalog,
    models: names.map(name => ({ ...catalog.models[0], id: name, name })),
    hiddenModels: ["example/GPT-6.10 Terra"],
  };
  const expected = [
    "Claude Opus 5.5", "Claude Opus 5", "Claude Opus 5 (Global)",
    "GPT-6.10 Terra", "GPT-6.3 Astra", "GPT-6.2 Sol", "GPT-6", "GPT-6 Astra", "GPT-6 Luna",
  ];
  assert.deepEqual(availableCatalogModels(versions, true).map(model => model.name), expected);
  for (const { model } of roleModelFields(defaultConfig, versions).fields) {
    assert.deepEqual(model.options.filter(option => option.value).map(option => option.label),
      expected.filter(name => name !== "GPT-6.10 Terra"));
  }
});

test("role selectors show the provider and preview only a visible inherited Node model", () => {
  const render = (config: Config, models = catalog) => renderToStaticMarkup(React.createElement(RoleModelSettings, {
    config, setConfig: () => {}, catalog: models, busy: false,
  }));
  const markup = render(legacy);
  assert.ok(markup.includes("<small>example</small>"));
  assert.ok(markup.includes("<small>Ready Model</small>"));
  assert.ok(markup.includes(t("已显示 {0} 个模型", 3)));

  const changed = updateRoleModelConfig(legacy, "nodeAgent", { model: "example/plain" });
  assert.ok(render(changed).includes("<small>Plain Model</small>"));
  const explicit = updateRoleModelConfig(changed, "planner", { model: "example/default" });
  assert.ok(!render(explicit).includes("<small>Plain Model</small>"));

  const hidden = render(legacy, { ...catalog, hiddenModels: ["example/default"] });
  assert.ok(!hidden.includes("Ready Model"));
  assert.ok(hidden.includes(t("已显示 {0} 个模型", 2)));
});

test("role sections do not repeat agent names in field labels", () => {
  const markup = renderToStaticMarkup(React.createElement(RoleModelSettings, { config: legacy, setConfig: () => {}, catalog, busy: false }));
  assert.ok(markup.includes(`<span>${t("模型")}</span>`));
  assert.ok(markup.includes(`<span>${t("思维等级")}</span>`));
  assert.ok(!markup.includes("<span>Node 模型</span>"));
  assert.ok(!markup.includes("<span>Node 思维等级</span>"));
  assert.ok(!markup.includes("<span>Planner 模型</span>"));
  assert.ok(!markup.includes("<span>Planner 思维等级</span>"));
});

test("role settings omit the after-saving summary but retain missing-model and override warnings", () => {
  const render = (config: Config, envOverrides = {}) => renderToStaticMarkup(React.createElement(RoleModelSettings, {
    config, setConfig: () => {}, catalog, envOverrides, busy: false,
  }));
  const markup = render(legacy);
  assert.ok(!markup.includes("role-model-effective"));
  assert.ok(!markup.includes("example/default ·"));
  assert.ok(render({ ...legacy, model: "" }).includes(t("未设置模型")));
  assert.ok(render(legacy, { planner: "example/plain", plannerThinking: "off" })
    .includes(`${t("环境变量覆盖：")}example/plain · off`));
});

test("Settings resolves each override against the model that will run, not the saved model's cap", () => {
  const config = settingsDefaults({ model: "example/plain" });
  const [node, planner] = renderRoles(config, catalog, {
    nodeAgent: "example/default", merger: "example/restricted", mergerThinking: "xhigh",
    planner: "example/restricted",
  });
  assert.deepEqual(node.values, ["off"]);
  assert.deepEqual(planner.values, ["off"]);
  assert.ok(node.card.includes(`${t("环境变量覆盖：")}example/default · high`));
  assert.ok(node.card.includes(`${t("Merger 环境变量覆盖：")}example/restricted · max`));
  assert.ok(planner.card.includes(`${t("环境变量覆盖：")}example/restricted · max`));
});

test("partial Merger overrides inherit the effective Node Agent model and thinking", () => {
  const render = (envOverrides: Record<string, string>) => renderToStaticMarkup(React.createElement(RoleModelSettings, {
    config: legacy, setConfig: () => {}, catalog, envOverrides, busy: false,
  }));
  assert.ok(render({ nodeAgent: "env/node", nodeAgentThinking: "off", mergerThinking: "max" })
    .includes(`${t("Merger 环境变量覆盖：")}env/node · max`));
  assert.ok(render({ nodeAgent: "env/node", nodeAgentThinking: "off", merger: "env/merger" })
    .includes(`${t("Merger 环境变量覆盖：")}env/merger · off`));
});

test("an unavailable saved model is preserved as a disabled option with a warning", () => {
  const config = updateRoleModelConfig(legacy, "planner", { model: "closed/old" });
  const markup = renderToStaticMarkup(React.createElement(RoleModelSettings, { config, setConfig: () => {}, catalog, busy: false }));
  const { model } = roleModelFields(config, catalog).fields[1];
  assert.equal(model.value, "closed/old");
  assert.ok(model.options.some(option => option.value === model.value && "disabled" in option && option.disabled));
  assert.ok(markup.includes(t("当前使用的模型不可用，请先认证对应 Provider 或重新选择可用模型。")));
  assert.equal(config.roleModels?.planner?.model, "closed/old");
});

test("missing and empty catalogs guide the user to authentication instead of showing all models", () => {
  const render = (catalog?: ProviderCatalog, busy = false) => renderToStaticMarkup(React.createElement(RoleModelSettings, { config: legacy, setConfig: () => {}, catalog, busy }));
  assert.match(render(undefined, true), /aria-busy="true"/);
  assert.ok(!render(undefined, true).includes('role-model-note'));
  assert.ok(render().includes(t("模型列表暂不可用，请在上方刷新 Provider 状态。")));
  const empty = { ...catalog, models: catalog.models.map(model => ({ ...model, available: false })) };
  assert.ok(render(empty).includes(t("暂无可用模型，请先在上方登录 Provider 或绑定 API Key，然后刷新状态。")));
  assert.ok(!render(empty).includes("example/hidden"));
});

test("credential catalog updates remove and restore choices without changing saved role settings", () => {
  const config = updateRoleModelConfig(legacy, "planner", { model: "example/default", thinkingLevel: "low" });
  const render = (catalog: ProviderCatalog) => renderToStaticMarkup(React.createElement(RoleModelSettings, { config, setConfig: () => {}, catalog, busy: false }));
  const loggedOut = { ...catalog, models: catalog.models.map(model => ({ ...model, available: false })) };
  assert.ok(render(loggedOut).includes(`${t("已选模型不可用：")}example/default`));
  assert.ok(!render(catalog).includes(t("已选模型不可用：")));
  assert.deepEqual(config.roleModels?.planner, { model: "example/default", thinkingLevel: "low" });
});

function renderRoles(config: Config, models: ProviderCatalog | undefined, envOverrides = {}, busy = false) {
  const markup = renderToStaticMarkup(React.createElement(RoleModelSettings, { config, setConfig: () => {}, catalog: models, envOverrides, busy }));
  const { fields } = roleModelFields(config, models);
  return [...markup.matchAll(/<section\b[^>]*>[\s\S]*?<\/section>/g)].map(([card], index) => {
    const select = [...card.matchAll(/<button\b[^>]*role="combobox"[^>]*>/g)][1][0];
    const { options } = fields[index].thinking;
    return { card, select, options, values: options.map(option => option.value) };
  });
}

test("thinking selectors use per-model Pi capabilities, including inherited models", () => {
  const [node, planner] = renderRoles(legacy, catalog);
  for (const field of [node, planner]) assert.deepEqual(field.values, ["off", "low", "high"]);
  const config = updateRoleModelConfig(legacy, "nodeAgent", { model: "example/restricted", thinkingLevel: "xhigh" });
  const roles = renderRoles(config, catalog);
  for (const field of roles) assert.deepEqual(field.values, ["low", "high", "max"]);
  assert.match(roles[0].select, /value="max"/);
  assert.match(roles[1].select, /value="max"/);
  assert.equal(config.thinkingLevel, "xhigh", "rendering must not mutate persisted settings");
});

test("single-level models have a disabled selector and preserve the intent of separately configured roles", () => {
  const config = updateRoleModelConfig({ ...legacy, model: "example/plain" }, "planner", { model: "example/restricted" });
  const normalized = normalizeModelThinkingLevels(config, catalog);
  assert.equal(normalized.thinkingLevel, "off");
  assert.equal(normalized.roleModels?.nodeAgent?.thinkingLevel, "off");
  assert.equal(roleModelConfig(normalized, "planner").thinkingLevel, "high");
  assert.equal(normalized.roleModels?.planner?.model, "example/restricted");
  assert.equal(config.thinkingLevel, "high");
  assert.equal(config.roleModels?.planner?.thinkingLevel, undefined, "choosing a model alone preserves inheritance");
  assert.equal(roleModelConfig(config, "planner").thinkingLevel, "high");
  assert.equal(normalizeModelThinkingLevels(normalized, catalog), normalized, "normalization is idempotent");
  const [node, planner] = renderRoles(config, catalog);
  assert.deepEqual(node.values, ["off"]);
  assert.match(node.select, /disabled=""/);
  assert.match(node.select, /value="off"/);
  assert.doesNotMatch(planner.select, /disabled=""/);
});

test("a fixed reasoning level stays enabled in Pi but is not adjustable; full-capability models still offer all levels", () => {
  const fixed: ProviderCatalog = { ...catalog, models: catalog.models.map(model => model.id === "default"
    ? { ...model, thinkingLevels: ["high"], thinkingLevelFallbacks: { off: "high", low: "high" } } : model) };
  for (const field of renderRoles(legacy, fixed)) {
    assert.deepEqual(field.values, ["high"]);
    assert.match(field.select, /disabled=""/);
    assert.match(field.select, /value="high"/);
  }
  const all = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
  const extended: ProviderCatalog = { ...catalog, models: catalog.models.map(model => ({ ...model, thinkingLevels: [...all], thinkingLevelFallbacks: {} })) };
  for (const field of renderRoles(legacy, extended)) assert.deepEqual(field.values, all);
});

test("clamping an independent Node model does not replace the Planner's inherited model", () => {
  const config = settingsDefaults({
    model: "example/restricted",
    roleModels: { nodeAgent: { model: "example/plain" } },
  });
  const normalized = normalizeModelThinkingLevels(config, catalog);
  assert.deepEqual(roleModelConfig(normalized, "nodeAgent"), { model: "example/plain", thinkingLevel: "off" });
  assert.deepEqual(roleModelConfig(normalized, "planner"), { model: "example/restricted", thinkingLevel: "max" });
  assert.equal(normalizeModelThinkingLevels(normalized, catalog), normalized);
});

test("normalizing Node Agent preserves an unknown model's inherited thinking intent", () => {
  const config: Config = { ...legacy, model: "example/plain", roleModels: { planner: { model: "closed/old" } } };
  const normalized = normalizeModelThinkingLevels(config, catalog);
  assert.equal(normalized.thinkingLevel, "off");
  assert.deepEqual(normalized.roleModels?.planner, { model: "closed/old", thinkingLevel: "high" });
  assert.equal(config.roleModels?.planner?.thinkingLevel, undefined);
});

test("unknown capabilities disable controls and never invent seven choices or overwrite saved values", () => {
  const unknown: ProviderCatalog = { ...catalog, models: catalog.models.map(model => ({
    ...model, thinkingLevels: [], thinkingLevelFallbacks: {},
  })) };
  const older = structuredClone(unknown);
  for (const model of older.models) {
    Reflect.deleteProperty(model, "thinkingLevels");
    Reflect.deleteProperty(model, "thinkingLevelFallbacks");
  }
  for (const models of [undefined, unknown, older]) {
    assert.equal(normalizeModelThinkingLevels(legacy, models), legacy);
    for (const field of renderRoles(legacy, models)) {
      assert.equal(field.values.length, 1);
      assert.match(field.select, /disabled=""/);
      assert.ok("disabled" in field.options[0] && field.options[0].disabled);
      assert.ok(!field.card.includes(t("暂未获取该模型的思维等级，请刷新 Provider 状态。")));
    }
  }
  const unavailable = updateRoleModelConfig(legacy, "planner", { model: "closed/old", thinkingLevel: "max" });
  assert.equal(normalizeModelThinkingLevels(unavailable, catalog), unavailable);
});

test("defaultRoleThinkingLevel targets max for Planner and high for Node", () => {
  // Model with ["off", "low", "high"]
  assert.equal(defaultRoleThinkingLevel("planner", ["off", "low", "high"]), "high");
  assert.equal(defaultRoleThinkingLevel("nodeAgent", ["off", "low", "high"]), "high");

  // Model with ["low", "high", "max"]
  assert.equal(defaultRoleThinkingLevel("planner", ["low", "high", "max"]), "max");
  assert.equal(defaultRoleThinkingLevel("nodeAgent", ["low", "high", "max"]), "high");

  // Model with full 7 levels
  const allLevels: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  assert.equal(defaultRoleThinkingLevel("planner", allLevels), "max");
  assert.equal(defaultRoleThinkingLevel("nodeAgent", allLevels), "high");

  // Single-level model ["off"]
  assert.equal(defaultRoleThinkingLevel("planner", ["off"]), "off");
  assert.equal(defaultRoleThinkingLevel("nodeAgent", ["off"]), "off");

  // Single-level model ["high"]
  assert.equal(defaultRoleThinkingLevel("planner", ["high"]), "high");
  assert.equal(defaultRoleThinkingLevel("nodeAgent", ["high"]), "high");
});

test("when no providers are available or no model is set, neither missing thinking levels nor unconfigured model reasoning levels are displayed", () => {
  const empty: ProviderCatalog = {
    providers: [{ id: "example", name: "Example", methods: [], configured: false, authType: null }],
    models: [{ ...catalog.models[0], available: false, thinkingLevels: [], thinkingLevelFallbacks: {} }],
    warning: null,
  };
  const markup = renderToStaticMarkup(React.createElement(RoleModelSettings, { config: defaultConfig, setConfig: () => {}, catalog: empty, busy: false }));
  assert.ok(!markup.includes("暂未获取该模型的思维等级"));
  assert.ok(!markup.includes(" · low"));
  assert.ok(markup.includes(t("未设置模型")));
  assert.ok(markup.includes(t("暂无可用模型，请先在上方登录 Provider 或绑定 API Key，然后刷新状态。")));
});

test("fresh profiles keep Planner at max and Node at high independently of shared model changes", () => {
  assert.equal(defaultConfig.thinkingLevel, "max");
  const config = settingsDefaults({ model: "example/restricted" });
  const normalized = normalizeModelThinkingLevels(config, catalog);
  assert.equal(roleModelConfig(normalized, "planner").thinkingLevel, "max");
  assert.equal(roleModelConfig(normalized, "nodeAgent").thinkingLevel, "high");
  const changed = updateRoleModelConfig(normalized, "nodeAgent", { thinkingLevel: "medium" });
  assert.deepEqual(roleModelConfig(changed, "planner"), { model: config.model, thinkingLevel: "max" });
  assert.equal(roleModelConfig(changed, "nodeAgent").thinkingLevel, "medium");
});

test("missing or invalid thinking settings use the role default without resetting the model", () => {
  for (const saved of [
    { roleModels: { nodeAgent: { model: "example/default" } } },
    { thinkingLevel: "medium", roleModels: { nodeAgent: { model: "example/default", thinkingLevel: false } } },
  ]) {
    assert.deepEqual(roleModelConfig(settingsDefaults(saved), "nodeAgent"), { model: "example/default", thinkingLevel: "high" });
  }
});

test("saved shared levels remain inherited even when low or max", () => {
  for (const thinkingLevel of ["low", "max"] as const) {
    const saved = settingsDefaults({ model: "example/restricted", thinkingLevel });
    const normalized = normalizeModelThinkingLevels(saved, catalog);
    for (const role of ["planner", "nodeAgent"] as const) {
      assert.equal(roleModelConfig(normalized, role).thinkingLevel, thinkingLevel);
    }
  }
});

test("capability refreshes and model switches use backend fallbacks rather than a frontend level heuristic", () => {
  const refreshed: ProviderCatalog = { ...catalog, models: catalog.models.map(model => model.id === "default"
    ? { ...model, thinkingLevels: ["minimal", "max"], thinkingLevelFallbacks: { low: "max", off: "max", high: "max" } } : model) };
  const normalized = normalizeModelThinkingLevels(legacy, refreshed);
  assert.equal(roleModelConfig(normalized, "planner").thinkingLevel, "max");
  assert.equal(normalized.thinkingLevel, "max");
  const switched = normalizeModelThinkingLevels(updateRoleModelConfig(normalized, "nodeAgent", { model: "example/plain" }), catalog);
  for (const role of ["planner", "nodeAgent"] as const) assert.equal(roleModelConfig(switched, role).thinkingLevel, "off");
});

test("environment overrides stay visible without changing the saved model's supported choices", () => {
  const [, planner] = renderRoles(legacy, catalog, { planner: "example/plain", plannerThinking: "off" });
  assert.deepEqual(planner.values, ["off", "low", "high"]);
  assert.ok(planner.card.includes(`${t("环境变量覆盖：")}example/plain · off`));
  for (const field of renderRoles(legacy, catalog, {}, true)) assert.match(field.select, /disabled=""/);
});

test('only required pi-trim is locked; bundled continuity and user extensions remain selectable', async () => {
  const { createServer } = await import('vite');
  const vite = await createServer({
    configFile: false, appType: 'custom', optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, watch: null, hmr: false, ws: false },
  });
  try {
    const { ExtensionItem } = await vite.ssrLoadModule('/src/components/ExtensionSettings.tsx');
    const render = (bundled: boolean, enabled = true, required = bundled) => renderToStaticMarkup(React.createElement(ExtensionItem, {
      extension: { id: bundled ? (required ? 'npm:pi-trim' : 'npm:pi-continuity') : 'probe.ts',
        name: bundled ? (required ? 'pi-trim' : 'pi-continuity') : 'probe', bundled, required, enabled, path: 'probe.ts', source: 'auto' },
      disabled: false, onToggle() {},
    }));
    const required = render(true);
    assert.ok(!required.includes('<button'));
    assert.match(required, /role="img"/);
    assert.ok(required.includes(t('始终启用，不可移除')));
    assert.ok(required.includes(t('精简冗余系统提示词，节省 Token 消耗，让模型更专注于你的任务。')),
      'pi-trim describes its prompt trimming purpose');
    assert.ok(render(false).includes(t('{0}扩展 {1}', t('移除'), 'probe')));
    assert.ok(render(false, false).includes(t('{0}扩展 {1}', t('添加'), 'probe')));
    assert.ok(render(true, true, false).includes(t('{0}扩展 {1}', t('移除'), 'pi-continuity')));
    assert.ok(render(true, false, false).includes(t('{0}扩展 {1}', t('添加'), 'pi-continuity')));
    assert.ok(!render(true, true, false).includes(t('始终启用，不可移除')));
    assert.ok(render(true, true, false).includes(t('自动从流式中断、网络波动或额度限制中无缝恢复，让长任务稳定跑完。')),
      'continuity describes its recovery guarantees');
    for (const enabled of [true, false]) {
      const path = '/Users/jerry/.pi/agent/npm/node_modules/pi-continuity/extensions/index.ts';
      const markup = renderToStaticMarkup(React.createElement(ExtensionItem, {
        extension: { id: 'npm:pi-continuity', name: 'pi-continuity', source: 'npm:pi-continuity',
          path, bundled: true, required: false, enabled },
        disabled: false, onToggle() {},
      }));
      assert.ok(!markup.includes(path), 'bundled continuity describes its purpose instead of exposing a local path');
      assert.ok(markup.includes(t('{0}扩展 {1}', enabled ? t('移除') : t('添加'), 'pi-continuity')));
    }
    const webSearch = renderToStaticMarkup(React.createElement(ExtensionItem, {
      extension: { id: 'npm:pi-better-web-search', name: 'pi-better-web-search', source: 'npm:pi-better-web-search',
        path: '/Users/jerry/.pi/agent/npm/node_modules/pi-better-web-search/extensions/index.ts', bundled: true,
        required: false, enabled: false },
      disabled: false, onToggle() {},
    }));
    assert.ok(webSearch.replace(/&#x27;/g, "'").includes(t('搜索网页并抓取链接内容。')),
      'web search describes its web search and fetch capabilities');
    assert.ok(!webSearch.includes('extensions/index.ts'), 'bundled web search describes its purpose instead of exposing a local path');
    const webSearchWithNote = renderToStaticMarkup(React.createElement(ExtensionItem, {
      extension: { id: 'npm:pi-better-web-search', name: 'pi-better-web-search', source: 'npm:pi-better-web-search',
        path: '/Users/jerry/.pi/agent/npm/node_modules/pi-better-web-search/extensions/index.ts', bundled: true,
        required: false, enabled: true },
      disabled: false, onToggle() {},
      onConfigure() {}, statusNote: 'Search: Exa',
    }));
    assert.ok(webSearchWithNote.includes(t('配置 Web Search')));
    assert.ok(webSearchWithNote.includes('Search: Exa'));
  } finally { await vite.close(); }
});

test('Compile settings default to automatic approval and review with optional Feedback and private workspaces', async () => {
  assert.equal(defaultConfig.autoApprove, true);
  assert.equal(defaultConfig.postTaskReview, true);
  assert.ok(!('plannerWriteTools' in defaultConfig));
  assert.equal(defaultConfig.isolatedWorkspacesEnabled, false);
  assert.ok(!("isolateParallelNodes" in defaultConfig));
  assert.ok(!("strictWorkspaceIsolation" in defaultConfig));
  assert.equal(defaultConfig.maxParallel, 20);
  assert.equal(defaultConfig.maxFeedback, 4);
  assert.equal(defaultConfig.feedbackEnabled, false);
  assert.equal(normalizeMaxParallel(0), 20);
  assert.equal(normalizeMaxParallel(1), 2);
  assert.equal(normalizeMaxParallel(2), 2);
  assert.equal(normalizeMaxParallel(8), 8);
  assert.equal(normalizeMaxParallel(20), 20);
  assert.equal(normalizeMaxParallel(24), 24);
  assert.equal(normalizeMaxParallel(40), 40);
  assert.equal(normalizeMaxParallel(99), 40);
  assert.equal(normalizeMaxParallel(""), 20);
  assert.equal(normalizeMaxParallel(undefined), 20);
  assert.equal(normalizeMaxParallel(null), 20);
  assert.equal(normalizeMaxParallel("invalid"), 20);
  assert.equal(normalizeMaxFeedback(0), 4);
  assert.equal(normalizeMaxFeedback(1), 2);
  assert.equal(normalizeMaxFeedback(2), 2);
  assert.equal(normalizeMaxFeedback(24), 24);
  assert.equal(normalizeMaxFeedback(40), 40);
  assert.equal(normalizeMaxFeedback(99), 40);
  assert.equal(normalizeMaxFeedback(""), 4);
  assert.equal(normalizeMaxFeedback(undefined), 4);
  assert.equal(normalizeMaxFeedback(null), 4);
  const { createServer } = await import('vite');
  const vite = await createServer({
    configFile: false, appType: 'custom', optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, watch: null, hmr: false, ws: false },
  });
  try {
    const { SettingsModal } = await vite.ssrLoadModule('/src/components/modals/SettingsModal.tsx');
    const checkbox = (config: Config, label: string) => {
      const markup = renderToStaticMarkup(React.createElement(SettingsModal, {
        isOpen: true, onClose() {}, config, dataPath: '', onSaveConfig() {},
      }));
      const input = markup.match(/<input\b[^>]*>/g)?.find(input => input.includes(`aria-label="${t(label)}"`));
      assert.ok(input, `${label} checkbox is present`);
      return input;
    };
    for (const [key, label] of [
      ['autoApprove', 'Auto Approve Planner 图纸'],
      ['postTaskReview', '任务后 Planner 复盘'],
    ] as const) {
      assert.match(checkbox(defaultConfig, label), /checked=""/, `${label} defaults on`);
      const legacy: Partial<Config> = { ...defaultConfig }; delete legacy[key];
      assert.match(checkbox(legacy as Config, label), /checked=""/, `${label} defaults on when absent`);
      assert.doesNotMatch(checkbox({ ...defaultConfig, [key]: false }, label), /checked=""/, `${label} preserves opt-outs`);
    }
    for (const [key, label] of [
      ['isolatedWorkspacesEnabled', '独立工作区'],
      ['feedbackEnabled', '启用 Feedback'],
    ] as const) {
      assert.doesNotMatch(checkbox(defaultConfig, label), /checked=""/);
      assert.doesNotMatch(checkbox({ ...defaultConfig, [key]: undefined }, label), /checked=""/);
      assert.match(checkbox({ ...defaultConfig, [key]: true }, label), /checked=""/);
    }
    // Approval and review remain independent.
    assert.doesNotMatch(checkbox({ ...defaultConfig, autoApprove: true, postTaskReview: false }, '任务后 Planner 复盘'), /checked=""/);
    assert.match(checkbox({ ...defaultConfig, autoApprove: false, postTaskReview: true }, '任务后 Planner 复盘'), /checked=""/);

    // Reasoning cards:
    // - auto-expansion is a display-only, default-on option rendered below plan
    //   approval and above the language selector;
    // - it follows the same contract as the other toggles: staged in the modal
    //   and committed only after the settings save is accepted.
    const prefs = await vite.ssrLoadModule('/src/services/displayPreferences.ts');
    const markup = renderToStaticMarkup(React.createElement(SettingsModal, {
      isOpen: true, onClose() {}, config: defaultConfig, dataPath: '', onSaveConfig() {},
    }));
    const headings = [t('Compile模式设置'), t('UI设置'), t('界面语言')]
      .map(label => markup.indexOf(`>${label}<`));
    assert.ok(headings.every(index => index >= 0), 'all requested setting sections are present');
    assert.deepEqual([...headings].sort((a, b) => a - b), headings,
      'the Harness settings card sits above UI settings and the language selector');
    const planningCard = markup.match(/<section\b[^>]*aria-labelledby="execution-planning-settings-title"[^>]*>([\s\S]*?)<\/section>/)?.[1];
    assert.ok(planningCard, 'the combined execution planning card is present');
    assert.equal(planningCard.match(/type="checkbox"/g)?.length, 4);
    for (const label of ['Auto Approve Planner 图纸', '任务后 Planner 复盘', '独立工作区', '启用 Feedback']) {
      assert.ok(planningCard.includes(`aria-label="${t(label)}"`), `${label} is inside the combined card`);
    }
    assert.ok(planningCard.includes(t('支持在执行图中添加反馈回路，让节点根据下游反馈优化。')));
    assert.doesNotMatch(planningCard, /挂载 Planner|Mount Planner|并行节点独立工作区|严格独立工作区|Isolate parallel node workspaces|Strict workspace isolation/);
    const maxParallelMarkup = (config: Config) => {
      const rendered = renderToStaticMarkup(React.createElement(SettingsModal, {
        isOpen: true, onClose() {}, config, dataPath: '', onSaveConfig() {},
      }));
      return rendered.match(/<input\b[^>]*>/g)?.find(input => input.includes(`aria-label="${t('可并行 Agent 数量')}"`));
    };
    const defaultParallelInput = maxParallelMarkup(defaultConfig);
    assert.ok(defaultParallelInput && planningCard.includes(`aria-label="${t('可并行 Agent 数量')}"`), 'parallel agents input is inside the Harness card');
    assert.match(defaultParallelInput, /type="number"/);
    assert.match(defaultParallelInput, /min="2"/);
    assert.match(defaultParallelInput, /max="40"/);
    assert.match(defaultParallelInput, /value="20"/);
    assert.match(maxParallelMarkup({ ...defaultConfig, maxParallel: 0 }) ?? '', /value="20"/);
    assert.match(maxParallelMarkup({ ...defaultConfig, maxParallel: 8 }) ?? '', /value="8"/);
    assert.match(maxParallelMarkup({ ...defaultConfig, maxParallel: 24 }) ?? '', /value="24"/);
    assert.match(maxParallelMarkup({ ...defaultConfig, maxParallel: 99 }) ?? '', /value="40"/);
    assert.match(maxParallelMarkup({ ...defaultConfig, maxParallel: 1 }) ?? '', /value="2"/);
    const feedbackBudgetLabel = t('Feedback反馈预算');
    assert.ok(planningCard.includes(`<strong>${feedbackBudgetLabel}</strong>`));
    assert.ok(planningCard.includes(`<small>${t('单次运行中允许Feedback自动返工的最大次数（2–40，默认 4）。')}</small>`));
    const maxFeedbackMarkup = (config: Config) => {
      const rendered = renderToStaticMarkup(React.createElement(SettingsModal, {
        isOpen: true, onClose() {}, config, dataPath: '', onSaveConfig() {},
      }));
      return rendered.match(/<input\b[^>]*>/g)?.find(input => input.includes(`aria-label="${feedbackBudgetLabel}"`));
    };
    const defaultFeedbackInput = maxFeedbackMarkup(defaultConfig);
    assert.ok(defaultFeedbackInput && planningCard.includes(`aria-label="${feedbackBudgetLabel}"`), 'feedback budget input is inside the Harness card');
    assert.match(defaultFeedbackInput, /type="number"/);
    assert.match(defaultFeedbackInput, /min="2"/);
    assert.match(defaultFeedbackInput, /max="40"/);
    assert.match(defaultFeedbackInput, /value="4"/);
    assert.match(defaultFeedbackInput, /disabled=""/);
    assert.doesNotMatch(maxFeedbackMarkup({ ...defaultConfig, feedbackEnabled: true }) ?? '', /disabled=""/);
    assert.match(maxFeedbackMarkup({ ...defaultConfig, maxFeedback: 0 }) ?? '', /value="4"/);
    assert.match(maxFeedbackMarkup({ ...defaultConfig, maxFeedback: 24 }) ?? '', /value="24"/);
    assert.match(maxFeedbackMarkup({ ...defaultConfig, maxFeedback: 99 }) ?? '', /value="40"/);
    assert.match(maxFeedbackMarkup({ ...defaultConfig, maxFeedback: 1 }) ?? '', /value="2"/);
    const cotToggle = markup.match(/<input\b[^>]*>/g)?.find(input => input.includes(`aria-label="${t('执行时自动展开思维链')}"`));
    assert.ok(cotToggle, 'reasoning auto-expand checkbox is present');
    assert.match(cotToggle ?? '', /checked=""/, 'reasoning auto-expansion is on by default');
    try {
      prefs.setAutoExpandCot(false);
      const disabled = renderToStaticMarkup(React.createElement(SettingsModal, {
        isOpen: true, onClose() {}, config: defaultConfig, dataPath: '', onSaveConfig() {},
      }));
      const disabledToggle = disabled.match(/<input\b[^>]*>/g)
        ?.find(input => input.includes(`aria-label="${t('执行时自动展开思维链')}"`));
      assert.doesNotMatch(disabledToggle ?? '', /checked=""/, 'the toggle reflects the stored preference on open');
    } finally {
      prefs.setAutoExpandCot(true);
    }
    const uiCard = markup.match(/<section\b[^>]*aria-labelledby="ui-settings-title"[^>]*>([\s\S]*?)<\/section>/)?.[1];
    assert.ok(uiCard, 'the UI settings card is present');
    assert.ok(!uiCard.includes(`aria-label="${t('隐藏 Auto 模式')}"`), 'Hide Auto mode has been removed from UI settings');
    const uiOrder = [t('打开 Compile 模式'), t('执行时自动展开思维链')]
      .map(label => uiCard.indexOf(label));
    assert.ok(uiOrder.every(index => index >= 0), 'all UI settings items are present');
    assert.deepEqual([...uiOrder].sort((a, b) => a - b), uiOrder,
      'Compile precedes reasoning auto-expand');
    const desktopCard = markup.match(/<section\b[^>]*aria-labelledby="autostart-settings-title"[^>]*>([\s\S]*?)<\/section>/)?.[1];
    assert.ok(desktopCard);
    for (const label of [t('重点色'), t('首页背景')]) {
      assert.ok(desktopCard.includes(label) && !uiCard.includes(label), label + ' belongs to Desktop settings');
    }
  } finally { await vite.close(); }
});

test("ProviderAuthAdapter passes device ID to runtime login options", async () => {
  const { ProviderAuthAdapter } = await import("../engine/provider-auth-adapter.mjs");
  let capturedOptions: unknown;
  const mockRuntime = {
    dispose: async () => {},
    getProviders: () => [
      { id: "openai", auth: { oauth: { login: async () => {} } } },
    ],
    login: async (_provider: string, _method: string, _interaction: unknown, options: unknown) => {
      capturedOptions = options;
    },
  };
  const adapter = new ProviderAuthAdapter(
    () => Promise.resolve(mockRuntime as never),
    { getDeviceId: async () => "mock-device-id-1234" }
  );

  const job = await adapter.start("openai", "oauth");
  assert.equal(job.provider, "openai");
  assert.equal(job.status, "pending");
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(capturedOptions, "options were passed to runtime.login");
  assert.equal((capturedOptions as { getDeviceId: () => string }).getDeviceId(), "mock-device-id-1234");
});

test("credentials outside printable ASCII are rejected before reaching Pi", () => {
  assert.equal(hasUnsupportedCredentialCharacters("oc_sk_live-1234._~+/="), false);
  assert.equal(hasUnsupportedCredentialCharacters("sk-ant-api03-abc_DEF"), false);
  assert.equal(hasUnsupportedCredentialCharacters(""), false);
  assert.equal(hasUnsupportedCredentialCharacters("https://github.com/zhexusun10/pi-n 上面"), true);
  assert.equal(hasUnsupportedCredentialCharacters("ｓｋ－１２３"), true);
  assert.equal(hasUnsupportedCredentialCharacters("sk-abc\ndef"), true);
  assert.equal(hasUnsupportedCredentialCharacters("sk-abc\tdef"), true);
});

test("ProviderAuthAdapter refuses to resolve a secret prompt with non-ASCII text", async () => {
  const { ProviderAuthAdapter } = await import("../engine/provider-auth-adapter.mjs");
  let submitted: string | undefined;
  const provider = {
    id: "custom",
    auth: {
      apiKey: {
        name: "API key",
        login: async (interaction: { prompt: (prompt: { type: string; message: string }) => Promise<string> }) => {
          const key = await interaction.prompt({ type: "secret", message: "Enter API key" });
          submitted = key;
          return { type: "api_key", key };
        },
      },
    },
  };
  const mockRuntime = {
    dispose: async () => {},
    getProviders: () => [provider],
    login: async (_providerId: string, _method: string, interaction: Parameters<typeof provider.auth.apiKey.login>[0]) => {
      await provider.auth.apiKey.login(interaction);
    },
  };
  const adapter = new ProviderAuthAdapter(() => Promise.resolve(mockRuntime as never));
  try {
    const job = await adapter.start("custom", "api_key");
    let prompt = adapter.get(job.id).prompt;
    for (let attempt = 0; attempt < 50 && !prompt; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      prompt = adapter.get(job.id).prompt;
    }
    assert.ok(prompt, "the API key prompt is pending");
    assert.throws(
      () => adapter.respond(job.id, prompt.id, "https://example.com 上面这些都只是噪音"),
      /printable ASCII/
    );
    assert.equal(submitted, undefined, "invalid input never reaches the provider login");
    adapter.respond(job.id, prompt.id, "oc_sk_live-1234._~");
    for (let attempt = 0; attempt < 50 && submitted === undefined; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(submitted, "oc_sk_live-1234._~");
  } finally {
    adapter.close();
  }
});

const recordedMetrics = {
  durationSeconds: 50, assistantMessages: 1, tools: 0, toolErrors: 0, contextTokens: 0, contextPeak: 0,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, consumedTokens: 0 },
};

test("historical model labels require durable execution metrics", () => {
  const execution = executionFixture({
    id: "exec-1",
    node: "task-1",
    sessionId: "sess-1",
    worktree: "/path/to/worktree",
    before: "abc1234",
    after: "def5678",
    status: "completed",
    output: [
      JSON.stringify({ type: "session", id: "sess-1" }),
      JSON.stringify({ type: "model_change", provider: "openai-codex", modelId: "gpt-6-sol" }),
      JSON.stringify({ type: "thinking_level_change", thinkingLevel: "high" }),
    ].join("\n"),
    startedAt: 1000,
    completedAt: 2000,
  });

  const result = resolveExecutionModelAndThinking(execution, false, legacy, {});
  assert.equal(result.model, t("未设置模型"));
  assert.equal(result.thinkingLevel, "");
});

test("failed-node model overrides provide the next attempt's fallback without rewriting recorded model events", () => {
  const execution = executionFixture({
    id: "retry", node: "task", revision: 1, attempt: 2, sessionId: "same-session", worktree: "/worktree",
    before: "base", after: null, status: "running", output: "", startedAt: 1000, completedAt: null,
  });
  const replacement = { model: "replacement/coder", thinkingLevel: "high" as const };
  assert.deepEqual(resolveExecutionModelAndThinking(execution, false, legacy, {}, replacement), replacement);
  assert.deepEqual(resolveExecutionModelAndThinking(execution, false, legacy, {
    nodeAgent: "env/model", nodeAgentThinking: "off",
  }, replacement), { model: "env/model", thinkingLevel: "off" });
  assert.equal(resolveExecutionModelAndThinking(execution, true, legacy, {}, replacement).model, legacy.model);
  execution.output = JSON.stringify({ type: "model_change", provider: "recorded", modelId: "original" });
  execution.metrics = { ...recordedMetrics, model: "recorded/original" };
  assert.equal(resolveExecutionModelAndThinking(execution, false, legacy, {}, replacement).model, "recorded/original");
});

test("Merger selections follow saved Node Agent changes unless overridden, without rewriting history", () => {
  const execution = executionFixture({
    id: "merger", node: "merger", sessionId: "session", worktree: "/worktree",
    before: "base", after: null, status: "running", output: "", startedAt: 1, completedAt: null,
  });
  let config = legacy;
  for (const settings of [
    { model: "replacement/merger", thinkingLevel: "high" as const },
    { model: "replacement/retry", thinkingLevel: "off" as const },
  ]) {
    config = updateRoleModelConfig(config, "nodeAgent", settings);
    assert.deepEqual(resolveExecutionModelAndThinking(execution, true, config), settings);
  }
  const env = { nodeAgent: "env/node", nodeAgentThinking: "low" };
  assert.deepEqual(resolveExecutionModelAndThinking(execution, true, config, env),
    { model: "env/node", thinkingLevel: "low" });
  assert.deepEqual(resolveExecutionModelAndThinking(execution, true, config, { ...env, mergerThinking: "max" }),
    { model: "env/node", thinkingLevel: "max" });
  assert.deepEqual(resolveExecutionModelAndThinking(execution, true, config, { ...env, merger: "env/merger" }),
    { model: "env/merger", thinkingLevel: "low" });
  execution.output = [
    JSON.stringify({ type: "model_change", provider: "actual", modelId: "merger" }),
    JSON.stringify({ type: "thinking_level_change", thinkingLevel: "high" }),
  ].join("\n");
  execution.metrics = { ...recordedMetrics, model: "actual/merger", thinkingLevel: "high" };
  assert.deepEqual(resolveExecutionModelAndThinking(execution, true, config, env),
    { model: "actual/merger", thinkingLevel: "high" });
});

test("retry selections are separate from historical attempts and respect environment overrides", () => {
  const failed = executionFixture({
    id: "failed", node: "task", sessionId: "session", worktree: "/worktree",
    before: "base", after: null, status: "failed", output: "", startedAt: 1, completedAt: 2,
  });
  const node = { status: "failed" as const, revision: 1, head: null, instruction: "", error: "quota",
    modelConfig: { model: "replacement/coder", thinkingLevel: "low" as const } };
  assert.deepEqual(resolveRetryModelAndThinking(failed, failed.id, node, legacy), node.modelConfig);
  assert.deepEqual(resolveRetryModelAndThinking(failed, failed.id, node, legacy, {
    nodeAgent: "env/coder", nodeAgentThinking: "off",
  }), { model: "env/coder", thinkingLevel: "off" });
  assert.deepEqual(resolveRetryModelAndThinking(failed, failed.id, { ...node, status: "blocked" }, legacy), node.modelConfig);
  assert.deepEqual(resolveRetryModelAndThinking({ ...failed, status: "paused" }, failed.id,
    { ...node, status: "paused" }, legacy), node.modelConfig);
  assert.equal(resolveRetryModelAndThinking({ ...failed, metrics: { ...recordedMetrics, ...node.modelConfig } },
    failed.id, node, legacy), null, "do not duplicate the model and thinking level that actually ran");
  assert.equal(resolveRetryModelAndThinking(failed, "newer-attempt", node, legacy), null);
  assert.equal(resolveRetryModelAndThinking({ ...failed, status: "running" }, failed.id, node, legacy), null);
  assert.equal(resolveRetryModelAndThinking(failed, failed.id, { ...node, status: "completed" }, legacy), null);
  assert.equal(resolveRetryModelAndThinking(failed, failed.id, { ...node, modelConfig: undefined }, legacy), null);
});

test("execution metrics keep the actual model after a later settings change", () => {
  const execution = executionFixture({
    id: "recorded", node: "task", sessionId: "same-session", worktree: "/worktree",
    before: "base", after: null, status: "failed", output: "", startedAt: 1000, completedAt: 2000,
    metrics: {
      ...recordedMetrics,
      model: "actual/provider-model", thinkingLevel: "xhigh",
    },
  });
  const replacement = { model: "latest/config", thinkingLevel: "high" as const };
  assert.deepEqual(resolveExecutionModelAndThinking(execution, false, legacy, {}, replacement),
    { model: "actual/provider-model", thinkingLevel: "xhigh" });
});

test("completed attempts without metrics do not inherit mutable model selections", () => {
  const execution = executionFixture({
    id: "legacy", node: "task", sessionId: "session", worktree: "/worktree",
    before: "base", after: "head", status: "completed", output: "", startedAt: 1000, completedAt: 2000,
  });
  const nodeOverride = { model: "antigravity/gemini-3.8-flash", thinkingLevel: "high" as const };
  assert.deepEqual(resolveExecutionModelAndThinking(execution, false, legacy, {}, nodeOverride), { model: t("未设置模型"), thinkingLevel: "" });
  execution.metrics = {
    ...recordedMetrics,
    model: "actual/model", thinkingLevel: "xhigh",
  };
  assert.equal(resolveExecutionModelAndThinking(execution, false, legacy, {}, nodeOverride).model, "actual/model");
});

test("launch placeholders resolve current config before execution metrics arrive", () => {
  const execution = executionFixture({
    id: "exec-2",
    node: "task-2",
    sessionId: "sess-2",
    worktree: "/path/to/worktree-2",
    before: "1111111",
    after: null,
    status: "running",
    output: "some regular non-json text\n",
    startedAt: 1000,
    completedAt: null,
  });

  const customConfig: Config = {
    ...defaultConfig,
    model: "fallback/base",
    thinkingLevel: "medium",
    roleModels: {
      nodeAgent: { model: "custom/agent", thinkingLevel: "low" },
    },
  };

  // Node agent role
  const nodeResult = resolveExecutionModelAndThinking(execution, false, customConfig, {});
  assert.equal(nodeResult.model, "custom/agent");
  assert.equal(nodeResult.thinkingLevel, "low");

  // Merger role with env override
  const mergerResult = resolveExecutionModelAndThinking(execution, true, customConfig, {
    merger: "env/merger-model",
    mergerThinking: "xhigh",
  });
  assert.equal(mergerResult.model, "env/merger-model");
  assert.equal(mergerResult.thinkingLevel, "xhigh");
});

test("stored Provider catalogs require current capability fields and reject corrupt entries", () => {
  const read = (value: unknown) => loadStorageCatalog({ getItem: () => JSON.stringify(value) });
  assert.deepEqual(read(catalog), catalog);
  const legacy = { ...catalog, models: catalog.models.map(({ thinkingLevels, thinkingLevelFallbacks, ...model }) => model) };
  assert.equal(read(legacy), null, "older caches without capability fields must refresh");
  for (const invalid of [
    {}, [], "old cache", 1,
    { ...catalog, models: [null] },
    { ...catalog, models: [{ ...catalog.models[0], name: {} }] },
    { ...catalog, models: [{ ...catalog.models[0], thinkingLevels: {} }] },
    { ...catalog, models: [{ ...catalog.models[0], thinkingLevels: [null] }] },
    { ...catalog, models: [{ ...catalog.models[0], thinkingLevelFallbacks: { high: {} } }] },
    { ...catalog, providers: [null] },
    { ...catalog, providers: [{ ...catalog.providers[0], methods: null }] },
    { ...catalog, providers: [{ ...catalog.providers[0], methods: [{ id: "api_key", name: {} }] }] },
    { ...catalog, hiddenModels: {} },
    { ...catalog, hiddenModels: [null] },
    { ...catalog, warning: { error: "Not a React child" } },
  ]) assert.equal(read(invalid), null, JSON.stringify(invalid));
  assert.equal(loadStorageCatalog({ getItem: () => "{broken" }), null);
  assert.equal(loadStorageCatalog({ getItem: () => { throw new Error("Blocked"); } }), null);
});

test("provider catalog subscribers observe replacement and invalidation, but not duplicate snapshots", () => {
  const original = providerAuth.getCachedCatalog();
  const snapshots: Array<ProviderCatalog | null> = [];
  const unsubscribe = providerAuth.subscribeCatalog(() => snapshots.push(providerAuth.getCachedCatalog()));
  try {
    providerAuth.setCachedCatalog(catalog);
    providerAuth.setCachedCatalog(catalog);
    const refreshed = { ...catalog, models: [] };
    providerAuth.setCachedCatalog(refreshed);
    providerAuth.setCachedCatalog(null);
    assert.deepEqual(snapshots, [catalog, refreshed, null]);
    unsubscribe();
    providerAuth.setCachedCatalog(catalog);
    assert.equal(snapshots.length, 3, "unmounted consumers stop receiving updates");
  } finally {
    unsubscribe();
    providerAuth.setCachedCatalog(original);
  }
});

// Exercise the actual subscription and request deadlines. Flush promise
// continuations separately so each clock tick observes the preceding result.
function quotaClock(t: TestContext) {
  const original = providerAuth.getCachedCatalog();
  t.after(() => providerAuth.setCachedCatalog(original));
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_800_000_000_000 });
  const login = () => providerAuth.setCachedCatalog({ ...catalog, providers: ["openai-codex", "anthropic"].map(id =>
    ({ ...catalog.providers[0], id, authType: "oauth" })) });
  login();
  const watch = (provider: "openai-codex" | "anthropic" = "openai-codex") => {
    const session = providerAuth.usageSession(provider)!;
    const unsubscribe = session.subscribe(() => {});
    session.observeRuns({});
    let turns = 0;
    const finish = () => session.observeRuns({ run: {
      working: false, unread: false, phase: "completed", usageProviders: [provider], completion: String(++turns),
    } });
    const data = () => {
      const value = session.getSnapshot();
      assert.ok(value && value !== "error");
      return value;
    };
    return { session, unsubscribe, finish, data };
  };
  const tick = async (ms = 0) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  return { watch, tick, login };
}

test("Codex quota deduplicates reads but never reuses a snapshot across logins", async t => {
  const { watch, tick, login } = quotaClock(t);
  let reads = 0;
  const pending = Promise.withResolvers<Response>();
  let oldSignal: AbortSignal | null | undefined;
  t.mock.method(globalThis, "fetch", fixtureBackend(async (_url, init) => {
    const { operation } = JSON.parse(String(init?.body));
    if (operation === "logout") return Response.json({ result: { loggedOut: true } });
    assert.equal(operation, "codex_usage");
    if (++reads === 2) {
      oldSignal = init?.signal;
      return pending.promise;
    }
    return Response.json({ result: { plan: "Pro", credits: reads, weekly: null, fiveHour: null } });
  }));
  const first = watch(), other = watch();
  assert.equal(first.session, other.session);
  await tick();
  assert.equal(reads, 1);
  assert.equal(first.data().credits, 1);
  first.unsubscribe();
  await tick(60_000);
  assert.equal(reads, 2, "the second subscriber still owns the poll");
  await providerAuth.logout("openai-codex");
  assert.equal(oldSignal?.aborted, true);
  assert.equal(first.session.getSnapshot(), undefined);
  assert.equal(providerAuth.usageSession("openai-codex"), null);
  login();
  const next = watch();
  assert.notEqual(next.session, first.session);
  pending.resolve(Response.json({ result: { credits: 2 } }));
  await tick();
  assert.equal(first.session.getSnapshot(), undefined);
  assert.equal(next.data().credits, 3);
});

test("Codex quota stops polling after the last subscriber and reuses a synchronous rebind", async t => {
  const { tick, watch } = quotaClock(t);
  const pending = Promise.withResolvers<Response>();
  const signals: AbortSignal[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    signals.push(init.signal!);
    return signals.length === 1 ? pending.promise : Response.json({ result: { credits: 2 } });
  });
  const first = watch();
  await tick();
  first.unsubscribe();
  const rebound = watch();
  await tick();
  assert.equal(signals.length, 1);
  assert.equal(signals[0].aborted, false);
  rebound.unsubscribe();
  await tick();
  assert.equal(signals[0].aborted, true);
  pending.resolve(Response.json({ result: { credits: 1 } }));
  await tick(300_000);
  assert.equal(first.session.getSnapshot(), undefined);
  assert.equal(signals.length, 1);
  const next = watch();
  await tick();
  assert.equal(next.data().credits, 2);
  next.unsubscribe();
  await tick(300_000);
  assert.equal(signals.length, 2, "unsubscribed clocks cannot schedule another read");
});

for (const provider of ["openai-codex", "anthropic"] as const) {
  test(`${provider} quota hides expired windows before resubscription without moving the clock`, async t => {
    const { watch, tick } = quotaClock(t);
    const start = Date.now() / 1000;
    const initial = {
      fiveHour: { remaining: 10, resetsAt: start + 3 },
      weekly: { remaining: 40, resetsAt: start + 3600 },
      sonnet: { remaining: 30, resetsAt: start + 4 },
    };
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ result: initial }));
    const first = watch(provider);
    await tick();
    const original = first.data();
    first.unsubscribe();
    await tick(3_000);
    const partial = first.data();
    assert.equal(partial.fiveHour, null);
    assert.equal(partial.sonnet?.remaining, 30);
    assert.equal(first.data(), partial);
    await tick(1_000);
    const current = first.data();
    assert.equal(current.sonnet, null);
    assert.equal(current.weekly, original.weekly);
    assert.equal(first.data(), current);
    assert.equal(original.fiveHour?.remaining, 10);
    assert.equal(fetch.mock.callCount(), 1);
    const rebound = watch(provider);
    assert.equal(rebound.data(), current, "subscribing retains the first rendered snapshot");
    await tick(1_999);
    assert.equal(fetch.mock.callCount(), 1);
    await tick(1);
    assert.equal(fetch.mock.callCount(), 2, "settlement is measured from the first window reset");
    rebound.unsubscribe();
  });
}

test("Codex quota releases the desktop readiness wait when its last subscriber leaves", async t => {
  const host = globalThis as typeof globalThis & { __TAURI_INTERNALS__?: { invoke: () => Promise<string> } };
  const previous = host.__TAURI_INTERNALS__;
  const cold = Promise.withResolvers<string>();
  const invoke = t.mock.fn(() => cold.promise);
  host.__TAURI_INTERNALS__ = { invoke };
  resetApiBaseForTest();
  const { watch, tick } = quotaClock(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ result: { credits: 2 } }));
  try {
    const first = watch();
    assert.equal(invoke.mock.callCount(), 1);
    first.unsubscribe();
    await tick();
    // The shell detached while its IPC wait was unresolved. The replacement
    // subscriber can use the browser backend without waiting for that IPC.
    delete host.__TAURI_INTERNALS__;
    const rebound = watch();
    await tick();
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(rebound.data().credits, 2);
    cold.resolve("http://127.0.0.1:54321");
    await tick();
    assert.equal(fetch.mock.callCount(), 1);
    rebound.unsubscribe();
  } finally {
    host.__TAURI_INTERNALS__ = previous;
    resetApiBaseForTest();
  }
});

test("Codex quota shares visibility and resumes once with the hover age", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  const page = Object.assign(new EventTarget(), { hidden: true });
  Object.defineProperty(globalThis, "document", { value: page, configurable: true });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else Reflect.deleteProperty(globalThis, "document");
  });
  const { watch, tick } = quotaClock(t);
  const reads: number[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    reads.push(JSON.parse(String(init.body)).maxAgeMs);
    return Response.json({ result: { credits: reads.length } });
  });
  const first = watch(), second = watch();
  const visible = (value: boolean) => {
    page.hidden = !value;
    page.dispatchEvent(new Event("visibilitychange"));
  };
  await tick(60_000);
  assert.deepEqual(reads, []);
  visible(true);
  await tick();
  visible(false);
  await tick(65_000);
  assert.deepEqual(reads, [15_000]);
  first.unsubscribe();
  visible(true);
  await tick();
  assert.deepEqual(reads, [15_000, 15_000]);
  second.unsubscribe();
  await tick(60_000);
  visible(true);
  await tick();
  assert.equal(reads.length, 2);
});

test("Codex quota refreshes a warm start, coalesces turns and retires an expired limit during backoff", async t => {
  const { tick, watch } = quotaClock(t);
  let requests = 0;
  const data = { weekly: { remaining: 61 }, fiveHour: { remaining: 9, resetsAt: Date.now() / 1000 + 25 } };
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const { cacheFirst } = JSON.parse(String(init.body));
    assert.equal(cacheFirst, ++requests === 1);
    if (requests === 1) return Response.json({ result: { cached: data, ageMs: 90_000 } });
    if (requests === 4) return Response.json({ result: { retryAfterSeconds: 120 } });
    return Response.json({ result: data });
  });
  const usage = watch();
  await tick();
  assert.deepEqual(usage.data(), data);
  assert.equal(requests, 2);
  await tick(12_000);
  usage.finish();
  await tick(1_000);
  usage.finish();
  assert.equal(requests, 2);
  await tick(1_000);
  assert.equal(requests, 3, "completions wait two seconds and coalesce");
  await tick(8_000);
  usage.finish();
  await tick(2_000);
  assert.equal(requests, 4);
  await tick(1_000);
  assert.equal(usage.data().fiveHour, null, "a failed reset never displays the old five-hour reading");
  assert.equal(usage.data().weekly?.remaining, 61);
  await tick(118_999);
  assert.equal(requests, 4, "retiring a percentage cannot break Retry-After");
  await tick(1);
  assert.equal(requests, 5);
});

test("Codex quota retires a limit even while an earlier hover is still pending", async t => {
  const { tick, watch } = quotaClock(t);
  const pending = Promise.withResolvers<Response>();
  const fetch = t.mock.method(globalThis, "fetch", async () => pending.promise);
  fetch.mock.mockImplementationOnce(async () => Response.json({ result: {
    weekly: { remaining: 61 }, fiveHour: { remaining: 9, resetsAt: Date.now() / 1000 + 16 },
  } }));
  const usage = watch();
  await tick();
  await tick(15_000);
  usage.session.hover();
  await tick(1_000);
  assert.equal(usage.data().fiveHour, null);
  assert.equal(usage.data().weekly?.remaining, 61);
  assert.equal(fetch.mock.callCount(), 2);
  pending.resolve(Response.json({ result: { retryAfterSeconds: 120 } }));
  await tick();
  await tick(30_000);
  assert.equal(fetch.mock.callCount(), 2);
});

test("Codex quota waits for the shared cache to expire when a turn finishes during a slow poll", async t => {
  const { tick, watch } = quotaClock(t);
  const pending = Promise.withResolvers<Response>();
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const { maxAgeMs } = JSON.parse(String(init.body));
    if (++requests === 1) return pending.promise;
    assert.equal(maxAgeMs, 10_000);
    return Response.json({ result: { weekly: { remaining: 75 } } });
  });
  const usage = watch();
  await tick(1_000);
  usage.finish();
  await tick(2_000);
  pending.resolve(Response.json({ result: { weekly: { remaining: 88 } } }));
  await tick();
  await tick(9_999);
  assert.equal(requests, 1);
  await tick(1);
  assert.equal(usage.data().weekly?.remaining, 75);
  assert.equal(requests, 2);
});

for (const source of ["hover", "shared cache", "shared poll"]) test(
  `Codex quota keeps the post-turn check when an earlier ${source} supplies the next reading`, async t => {
    const { tick, watch } = quotaClock(t);
    let requests = 0;
    const ageMs = source === "shared cache" ? 4_000 : 0;
    t.mock.method(globalThis, "fetch", async () => {
      const result = { weekly: { remaining: 90 - ++requests } };
      if (requests !== 2 || source === "hover") return Response.json({ result });
      return Response.json({ result: { cached: result, ageMs, durationMs: 4_000 - ageMs } });
    });
    const usage = watch();
    await tick();
    await tick(15_000);
    usage.finish();
    await tick(source === "hover" ? 500 : 2_000);
    usage.session.hover();
    await tick();
    assert.equal(usage.data().weekly?.remaining, 88);
    await tick(9_999 - ageMs);
    assert.equal(requests, 2);
    await tick(1);
    assert.equal(usage.data().weekly?.remaining, 87);
    await tick(59_999);
    assert.equal(requests, 3);
    await tick(1);
    assert.equal(requests, 4, "a fresh reading restores the ordinary clock");
  },
);

test("Codex quota immediately rechecks a partially reset cache even if it is under 15 seconds old", async t => {
  const { tick, watch } = quotaClock(t);
  const valid = { weekly: { remaining: 80 }, fiveHour: null };
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => Response.json({
    result: JSON.parse(String(init.body)).cacheFirst
      ? { cached: valid, ageMs: 4_000, revalidate: true } : { retryAfterSeconds: 120 },
  }));
  const usage = watch();
  await tick();
  assert.deepEqual(usage.data(), valid);
  usage.session.hover();
  assert.equal(fetch.mock.callCount(), 2);
});

test("Codex quota backs off failed requests and resets the delay after a good response", async t => {
  const { tick, watch } = quotaClock(t);
  let offline = true;
  const fetch = t.mock.method(globalThis, "fetch", async () => offline
    ? Response.json({ error: "offline" }, { status: 503 })
    : Response.json({ result: { weekly: { remaining: 80 } } }));
  const usage = watch();
  await tick();
  for (const delay of [5, 15, 30, 60, 120, 120]) {
    const reads = fetch.mock.callCount();
    assert.equal(usage.session.getSnapshot(), "error");
    await tick(delay * 1000 - 1);
    usage.session.hover();
    assert.equal(fetch.mock.callCount(), reads);
    await tick(1);
    assert.equal(fetch.mock.callCount(), reads + 1);
  }
  offline = false;
  await tick(120_000);
  assert.equal(usage.data().weekly?.remaining, 80);
  const reads = fetch.mock.callCount();
  await tick(14_999);
  usage.session.hover();
  assert.equal(fetch.mock.callCount(), reads);
  await tick(1);
  offline = true;
  usage.session.hover();
  await tick();
  assert.equal(fetch.mock.callCount(), reads + 1);
  assert.equal(usage.data().weekly?.remaining, 80);
  await tick(5_000);
  assert.equal(fetch.mock.callCount(), reads + 2);
});

test("Claude quota respects Retry-After even on completion and does not block Codex", async t => {
  const { watch, tick } = quotaClock(t);
  let reads = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const { operation } = JSON.parse(String(init.body));
    if (operation === "claude_usage" && ++reads === 1) return Response.json({ result: { retryAfterSeconds: 120 } });
    return Response.json({ result: { weekly: { remaining: 75 }, fiveHour: null } });
  });
  const claude = watch("anthropic");
  claude.finish();
  await tick();
  assert.equal(claude.session.getSnapshot(), "error");
  await tick(65_000);
  claude.finish();
  const codex = watch();
  await tick();
  assert.equal(codex.data().weekly?.remaining, 75);
  assert.equal(reads, 1);
  await tick(55_000);
  assert.equal(claude.data().weekly?.remaining, 75);
  assert.equal(reads, 2);
});

test("providerAuth catalog cache stores and returns synchronously without redundant fetches", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;
  try {
    globalThis.fetch = async () => {
      fetchCount++;
      return new Response(JSON.stringify({
        result: {
          providers: [{ id: "mock-provider", name: "Mock", configured: true, methods: [], authType: null }],
          models: [],
          warning: null,
        },
      }), { headers: { "Content-Type": "application/json" } });
    };

    providerAuth.setCachedCatalog(null);
    assert.equal(providerAuth.getCachedCatalog(), null);

    const first = await providerAuth.catalog();
    assert.equal(fetchCount, 1);
    assert.equal(first.providers[0].id, "mock-provider");
    assert.deepEqual(providerAuth.getCachedCatalog(), first);

    // Second call without refresh should use the cache synchronously
    const second = await providerAuth.catalog(false);
    assert.equal(fetchCount, 1, "did not trigger another fetch");
    assert.equal(second, first);

    // Refresh should bypass the cache
    const third = await providerAuth.catalog(true);
    assert.equal(fetchCount, 2, "refresh bypassed the cache");
    assert.equal(third.providers[0].id, "mock-provider");
  } finally {
    globalThis.fetch = originalFetch;
    providerAuth.setCachedCatalog(null);
  }
});

for (const operation of ["logout", "poll", "respond"] as const) {
  test(`provider ${operation} fences catalog reads started before the credential change`, async () => {
    const originalFetch = globalThis.fetch;
    const originalCatalog = providerAuth.getCachedCatalog();
    const pending: Array<(value: Response) => void> = [];
    const fresh = { ...catalog, models: catalog.models.map(model => ({ ...model, available: operation !== "logout" })) };
    const reply = (result: unknown) => new Response(JSON.stringify({ result }));
    try {
      providerAuth.setCachedCatalog(null);
      globalThis.fetch = fixtureBackend(async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        if (body.operation === "catalog") return new Promise<Response>(resolve => { pending.push(resolve); });
        assert.equal(body.operation, operation);
        return reply(operation === "logout" ? { loggedOut: true } : { status: "complete" });
      });
      const old = providerAuth.catalog(true);
      if (operation === "logout") await providerAuth.logout("example");
      else if (operation === "poll") await providerAuth.poll("login");
      else await providerAuth.respond("login", "prompt", "key");
      const current = providerAuth.catalog(true);
      // Release all reads even on the broken implementation, so failure leaves
      // no stalled timeout or cross-test request behind.
      const reads = pending.length;
      pending[0](reply(catalog));
      pending[1]?.(reply(fresh));
      const results = await Promise.all([old, current]);
      assert.equal(reads, 2, "a post-auth reader must not join a pre-auth request");
      assert.deepEqual(results, [fresh, fresh], "even an old caller receives current model availability");
      assert.deepEqual(providerAuth.getCachedCatalog(), fresh);
    } finally {
      for (const resolve of pending) resolve(reply(fresh));
      providerAuth.setCachedCatalog(originalCatalog);
      globalThis.fetch = originalFetch;
    }
  });
}

test("a failed obsolete provider read adopts the catalog after authentication", async () => {
  const originalFetch = globalThis.fetch;
  const originalCatalog = providerAuth.getCachedCatalog();
  let reject!: (error: Error) => void;
  const fresh = { ...catalog, models: [] };
  let reads = 0;
  try {
    providerAuth.setCachedCatalog(null);
    globalThis.fetch = fixtureBackend(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.operation === "catalog" && ++reads === 1) return new Promise<Response>((_resolve, fail) => { reject = fail; });
      return new Response(JSON.stringify({ result: body.operation === "catalog" ? fresh : { loggedOut: true } }));
    });
    const old = providerAuth.catalog(true);
    await providerAuth.logout("example");
    assert.deepEqual(await providerAuth.catalog(true), fresh);
    reject(new Error("obsolete authentication state"));
    assert.deepEqual(await old, fresh);
    assert.equal(reads, 2);
  } finally {
    providerAuth.setCachedCatalog(originalCatalog);
    globalThis.fetch = originalFetch;
  }
});

test("backend retry separates visibility reads and ignores obsolete hidden models", async t => {
  const old = Promise.withResolvers<Response>();
  const fresh = Promise.withResolvers<Response>();
  let reads = 0;
  t.mock.method(globalThis, "fetch", fixtureBackend(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.operation === "catalog") return Response.json({ result: { ...catalog, hiddenModels: [] } });
    assert.equal(body.operation, "model_visibility");
    return ++reads === 1 ? old.promise : fresh.promise;
  }));
  providerAuth.setCachedCatalog({ ...catalog, hiddenModels: [] });
  try {
    const stale = providerAuth.catalog();
    providerAuth.resetForBackend();
    await providerAuth.catalog();
    const current = providerAuth.catalog();
    old.resolve(Response.json({ result: { hiddenModels: ["example/default"] } }));
    await stale;
    assert.deepEqual(providerAuth.getCachedCatalog()?.hiddenModels, []);
    const joined = providerAuth.catalog();
    fresh.resolve(Response.json({ result: { hiddenModels: ["example/plain"] } }));
    for (const result of await Promise.all([current, joined])) {
      assert.deepEqual(result.hiddenModels, ["example/plain"]);
    }
    assert.equal(reads, 2, "retiring the old read cannot clear the replacement's pending read");
  } finally {
    old.resolve(Response.json({ result: { hiddenModels: [] } }));
    fresh.resolve(Response.json({ result: { hiddenModels: [] } }));
    providerAuth.resetForBackend();
  }
});

test("model visibility changes overlay an in-flight provider catalog without invalidating its credentials", async () => {
  const originalFetch = globalThis.fetch;
  const originalCatalog = providerAuth.getCachedCatalog();
  let release!: (response: Response) => void;
  let reads = 0;
  try {
    providerAuth.setCachedCatalog(null);
    globalThis.fetch = fixtureBackend(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.operation === "catalog") {
        reads++;
        return new Promise<Response>(resolve => { release = resolve; });
      }
      assert.equal(body.operation, "set_model_visibility");
      return new Response(JSON.stringify({ result: { hiddenModels: ["example/default"] } }));
    });
    const pending = providerAuth.catalog(true);
    await providerAuth.setModelVisibility([{ model: "example/default", hidden: true }]);
    release(new Response(JSON.stringify({ result: { ...catalog, hiddenModels: [] } })));
    const result = await pending;
    assert.deepEqual(result.hiddenModels, ["example/default"]);
    assert.equal(result.models.find(model => model.id === "default")?.hidden, true);
    assert.equal(reads, 1, "visibility-only changes do not restart provider/auth work");
  } finally {
    providerAuth.setCachedCatalog(originalCatalog);
    globalThis.fetch = originalFetch;
  }
});

test("ProviderSettings does not include 'configured API key' cards under bound credentials", async () => {
  const { createServer } = await import('vite');
  const vite = await createServer({
    configFile: false, appType: 'custom', optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, watch: null, hmr: false, ws: false },
  });
  try {
    const { providerAuth: ssrAuth } = await vite.ssrLoadModule('/src/services/providerAuth.ts');
    const { ProviderSettings } = await vite.ssrLoadModule('/src/components/ProviderSettings.tsx');
    const catalogWithConfiguredKey: ProviderCatalog = {
      providers: [
        { id: "stored-prov", name: "Stored Provider", methods: [], configured: true, authSource: "stored", authType: "api_key" },
        { id: "env-key-prov", name: "Configured Key Provider", methods: [], configured: true, authSource: "env", authType: "api_key", authEnvVar: "configured API key" },
      ],
      models: [],
      warning: null,
    };
    ssrAuth.setCachedCatalog(catalogWithConfiguredKey);
    try {
      const markup = renderToStaticMarkup(React.createElement(ProviderSettings, {
        onCatalogChange: () => {},
        onBusyChange: () => {},
      }));
      assert.ok(markup.includes(`${t("已绑定的 Provider 凭据 (")}1)`));
      assert.ok(!markup.includes(`${t("已绑定的 Provider 凭据 (")}2)`));
      assert.ok(!markup.includes("configured API key"));
      assert.ok(markup.includes(t("点击任意 Provider 快速登录或配置 API Key。")));
      assert.ok(!markup.includes("/login"));
    } finally {
      ssrAuth.setCachedCatalog(null);
    }
  } finally {
    await vite.close();
  }
});

