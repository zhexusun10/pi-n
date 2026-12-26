import assert from "node:assert/strict";
import test from "node:test";
import {
  LANDING_BACKGROUND_KEY,
  CUSTOM_LANDING_BACKGROUND_KEY,
  ACCENT_COLOR_KEY,
  CUSTOM_ACCENT_HEX_KEY,
  CUSTOM_ACCENT_SECONDARY_HEX_KEY,
  DEFAULT_CUSTOM_ACCENT_HEX,
  deriveSecondaryAccentHex,
  EXECUTION_OVERVIEW_KEY,
  COLLAPSE_CARDS_KEY,
  COMPLETION_NOTIFICATIONS_KEY,
  COMPLETION_NOTIFICATION_SOUND_KEY,
  executionOverviewEnabled,
  readExecutionOverview,
  setExecutionOverview,
  currentLandingBackground,
  currentCustomLandingBackground,
  readLandingBackground,
  readCustomLandingBackground,
  setLandingBackground,
  setCustomLandingBackground,
  currentAccentColor,
  currentCustomAccentHex,
  currentCustomAccentSecondaryHex,
  readAccentColor,
  readCustomAccentHex,
  readCustomAccentSecondaryHex,
  setAccentColor,
  setCustomAccentHex,
  setCustomAccentSecondaryHex,
  normalizeHexColor,
  hexToRgbTriplet,
  darkAccentRgbTriplet,
  accentInverseTextColor,
  collapseCardsEnabled,
  readCollapseCards,
  setCollapseCards,
  completionNotificationsEnabled,
  readCompletionNotifications,
  setCompletionNotifications,
  completionNotificationSoundEnabled,
  readCompletionNotificationSound,
  setCompletionNotificationSound,
} from "../src/services/displayPreferences.ts";
import {
  backgroundSandbox,
  buildCustomCodeBackgroundDocument,
  buildGlslFragmentSource,
  classifyCustomBackgroundFile,
  detectCustomCodeLanguage,
} from "../src/services/customBackground.ts";

test("Execution graph overview defaults on unless explicitly disabled", () => {
  for (const value of ["0", "false"]) {
    assert.equal(readExecutionOverview({ getItem: key => key === EXECUTION_OVERVIEW_KEY ? value : null }), false);
  }
  for (const value of [null, "1", "true", "unknown", ""]) {
    assert.equal(readExecutionOverview({ getItem: key => key === EXECUTION_OVERVIEW_KEY ? value : null }), true);
  }
  assert.equal(readExecutionOverview(), true, "unavailable storage uses the default");
  assert.equal(readExecutionOverview({ getItem: () => { throw new Error("blocked"); } }), true);
});

test("Execution graph overview persists locally and remains usable when storage writes fail", () => {
  const original = executionOverviewEnabled();
  const writes: string[][] = [];
  const storage = { setItem: (key: string, value: string) => { writes.push([key, value]); }, removeItem: () => {} };
  try {
    setExecutionOverview(true, storage);
    assert.equal(executionOverviewEnabled(), true);
    setExecutionOverview(false, storage);
    assert.equal(executionOverviewEnabled(), false);
    assert.deepEqual(writes, [[EXECUTION_OVERVIEW_KEY, "1"], [EXECUTION_OVERVIEW_KEY, "0"]]);
    setExecutionOverview(true, { setItem: () => { throw new Error("blocked"); }, removeItem: () => {} });
    assert.equal(executionOverviewEnabled(), true);
  } finally {
    setExecutionOverview(original, storage);
  }
});

test("home background defaults to the tri-color grid and handles unavailable or invalid storage", () => {
  const validCustomImage = JSON.stringify({ kind: "image", name: "bg.png", dataUrl: "data:image/png;base64,AAAA" });
  const validCustomCode = JSON.stringify({ kind: "code", name: "bg.css", language: "css", code: "background: #fff;" });
  assert.equal(readLandingBackground({ getItem: () => null }), "grid");
  assert.equal(readLandingBackground({ getItem: () => "grid" }), "grid");
  assert.equal(readLandingBackground({ getItem: () => "paths" }), "paths");
  assert.equal(readLandingBackground({ getItem: () => "custom" }), "grid", "custom without stored payload falls back to default");
  assert.equal(
    readLandingBackground({
      getItem: key => key === LANDING_BACKGROUND_KEY ? "custom" : key === CUSTOM_LANDING_BACKGROUND_KEY ? validCustomImage : null,
    }),
    "custom",
  );
  assert.equal(
    readLandingBackground({
      getItem: key => key === LANDING_BACKGROUND_KEY ? "custom" : key === CUSTOM_LANDING_BACKGROUND_KEY ? validCustomCode : null,
    }),
    "custom",
  );
  assert.equal(readLandingBackground({ getItem: () => "unknown" }), "grid");
  assert.equal(readLandingBackground({ getItem: () => "dots" }), "grid", "the removed dot pattern falls back to the default");
  assert.equal(readLandingBackground({ getItem: () => "warp" }), "grid", "a removed background falls back to the default");
  assert.equal(readLandingBackground({ getItem: () => { throw new Error("blocked"); } }), "grid");

  assert.equal(readCustomLandingBackground({ getItem: () => null }), null);
  assert.equal(readCustomLandingBackground({ getItem: () => "{invalid" }), null);
  assert.equal(readCustomLandingBackground({ getItem: () => JSON.stringify({ kind: "image", name: "bad.png", dataUrl: "javascript:alert(1)" }) }), null);
  assert.equal(readCustomLandingBackground({ getItem: () => JSON.stringify({ kind: "code", name: "empty.css", language: "css", code: "   " }) }), null);
  assert.deepEqual(
    readCustomLandingBackground({ getItem: key => key === CUSTOM_LANDING_BACKGROUND_KEY ? validCustomCode : null }),
    { kind: "code", name: "bg.css", language: "css", code: "background: #fff;" },
  );
});

test("home background and custom background persist locally and handle storage failures", () => {
  const writes: string[][] = [];
  const removals: string[] = [];
  const storage = {
    setItem: (key: string, value: string) => { writes.push([key, value]); },
    removeItem: (key: string) => { removals.push(key); },
  };
  const customImage = { kind: "image" as const, name: "wall.png", dataUrl: "data:image/png;base64,AAAA" };
  try {
    setLandingBackground("custom", storage);
    assert.equal(currentLandingBackground(), "grid", "cannot activate custom before a custom background exists");
    setCustomLandingBackground(customImage, storage);
    assert.deepEqual(currentCustomLandingBackground(), customImage);
    setLandingBackground("custom", storage);
    assert.equal(currentLandingBackground(), "custom");
    setLandingBackground("grid", storage);
    assert.equal(currentLandingBackground(), "grid");
    setLandingBackground("paths", storage);
    assert.equal(currentLandingBackground(), "paths");
    setLandingBackground("custom", storage);
    setCustomLandingBackground(null, storage);
    assert.equal(currentCustomLandingBackground(), null);
    assert.equal(currentLandingBackground(), "grid", "removing the active custom background falls back to grid");
    assert.deepEqual(removals, [CUSTOM_LANDING_BACKGROUND_KEY]);
    setLandingBackground("paths", { setItem: () => { throw new Error("blocked"); }, removeItem: () => {} });
    assert.equal(currentLandingBackground(), "paths");
  } finally {
    setCustomLandingBackground(null);
    setLandingBackground("grid");
  }
});

test("custom background file classification, auto-detection, and code document builders cover HTML/CSS/SVG/JS/GLSL", () => {
  assert.deepEqual(classifyCustomBackgroundFile("hero.png", "image/png"), { kind: "image", mimeType: "image/png", compressible: true });
  assert.deepEqual(classifyCustomBackgroundFile("loop.gif", "image/gif"), { kind: "image", mimeType: "image/gif", compressible: false });
  assert.deepEqual(classifyCustomBackgroundFile("pattern.svg", ""), { kind: "image", mimeType: "image/svg+xml", compressible: false });
  assert.deepEqual(classifyCustomBackgroundFile("pattern.svg", "", { preferSvgAsCode: true }), { kind: "code", language: "svg" });
  assert.deepEqual(classifyCustomBackgroundFile("aurora.html", ""), { kind: "code", language: "html" });
  assert.deepEqual(classifyCustomBackgroundFile("mesh.css", ""), { kind: "code", language: "css" });
  assert.deepEqual(classifyCustomBackgroundFile("particles.js", ""), { kind: "code", language: "js" });
  assert.deepEqual(classifyCustomBackgroundFile("waves.glsl", ""), { kind: "code", language: "glsl" });
  assert.deepEqual(classifyCustomBackgroundFile("plasma.frag", ""), { kind: "code", language: "glsl" });
  assert.equal(classifyCustomBackgroundFile("notes.txt", "text/plain"), null);
  assert.equal(classifyCustomBackgroundFile("notes.constructor", "text/plain"), null);
  assert.equal(detectCustomCodeLanguage("body { background: var(--color); }"), "css");

  assert.equal(detectCustomCodeLanguage("background: linear-gradient(90deg, #fff, #eee);"), "css");
  assert.equal(detectCustomCodeLanguage(".pattern { background: radial-gradient(#ccc 1px, transparent 1px); }"), "css");
  assert.equal(detectCustomCodeLanguage('<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>'), "svg");
  assert.equal(detectCustomCodeLanguage("<div class='glow'></div><style>.glow{}</style>"), "html");
  assert.equal(detectCustomCodeLanguage("const ctx = document.getElementById('canvas').getContext('2d');"), "js");
  assert.equal(detectCustomCodeLanguage("void mainImage(out vec4 fragColor, in vec2 fragCoord) { fragColor = vec4(1.0); }"), "glsl");

  const cssDeclarationsDoc = buildCustomCodeBackgroundDocument({
    kind: "code", name: "grad.css", language: "css", code: "background: linear-gradient(90deg, #fff, #eee);",
  });
  assert.match(cssDeclarationsDoc, /html,body\{[^}]*background: linear-gradient/);

  const cssClassPatternDoc = buildCustomCodeBackgroundDocument({
    kind: "code", name: "pattern.css", language: "css", code: ".dot-grid { background-image: radial-gradient(#ccc 1px, transparent 1px); }",
  });
  assert.match(cssClassPatternDoc, /<div class="dot-grid"/, "CSS class snippets mount a matching full-viewport host element");

  const cssRulesDoc = buildCustomCodeBackgroundDocument({
    kind: "code", name: "rules.css", language: "css", code: "body { background: #111; }",
  });
  assert.match(cssRulesDoc, /body \{ background: #111; \}/);
  assert.doesNotMatch(cssRulesDoc, /<div/, "body-targeted CSS does not inject an extra wrapper div");

  const svgDoc = buildCustomCodeBackgroundDocument({
    kind: "code", name: "art.svg", language: "svg", code: '<svg viewBox="0 0 10 10"><rect width="10" height="10" fill="#eee"/></svg>',
  });
  assert.match(svgDoc, /body>svg\{display:block;width:100%;height:100%;\}/);

  const jsDoc = buildCustomCodeBackgroundDocument({
    kind: "code", name: "stars.js", language: "js", code: "const c = document.getElementById('canvas');",
  });
  assert.match(jsDoc, /<canvas id="canvas"><\/canvas>/);
  assert.match(jsDoc, /document\.getElementById\('canvas'\)/);

  const htmlFragDoc = buildCustomCodeBackgroundDocument({
    kind: "code", name: "frag.html", language: "html", code: "<div class='bg'></div>",
  });
  assert.match(htmlFragDoc, /<!doctype html>.*<body><div class='bg'><\/div><\/body>/);

  const shadertoyFrag = buildGlslFragmentSource("void mainImage(out vec4 fragColor, in vec2 fragCoord) { fragColor = vec4(1.0); }");
  assert.match(shadertoyFrag, /uniform vec3 iResolution;/);
  assert.match(shadertoyFrag, /void main\(\) \{[\s\S]*mainImage\(color, gl_FragCoord\.xy\);/);

  const versionedFrag = buildGlslFragmentSource("#version 100\nvoid main() { gl_FragColor = vec4(1.0); }");
  assert.ok(versionedFrag.startsWith("#version 100\n"), "#version directive must stay on line 1");
  const explicitPrecision = buildGlslFragmentSource("precision mediump float;\nvoid main(){ gl_FragColor = vec4(1.0); }");
  assert.match(explicitPrecision, /^precision mediump float;\nuniform vec3 iResolution;/);
});

test("custom background frames keep scripts out of static formats and desktop previews", () => {
  for (const language of ["css", "svg", "js", "html"] as const) {
    assert.equal(backgroundSandbox(language, true), "");
    assert.equal(backgroundSandbox(language, false), /^(js|html)$/.test(language) ? "allow-scripts" : "");
  }
  const html = buildCustomCodeBackgroundDocument({
    kind: "code", name: "art.html", language: "html", code: "<!doctype html><html><head><script></script></head></html>",
  });
  assert.match(html, /^<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none';/);
  assert.equal(html.match(/<!doctype html>/gi)?.length, 1);
});

test("accent color defaults to blue and preserves saved black or custom hex choices", () => {
  for (const value of [null, "unknown", "", "blue"]) {
    assert.equal(readAccentColor({ getItem: () => value }), "blue");
  }
  assert.equal(readAccentColor({ getItem: () => "black" }), "black");
  assert.equal(readAccentColor({ getItem: () => "custom" }), "custom");
  assert.equal(readAccentColor({ getItem: () => "#E11D48" }), "custom");
  assert.equal(readAccentColor(), "blue", "unavailable storage uses the default");
  assert.equal(readAccentColor({ getItem: () => { throw new Error("blocked"); } }), "blue");

  assert.equal(normalizeHexColor("#f0a"), "#FF00AA");
  assert.equal(normalizeHexColor("10b981"), "#10B981");
  assert.equal(normalizeHexColor("#zzzzzz"), null);
  assert.equal(hexToRgbTriplet("#10B981"), "16 185 129");
  assert.equal(accentInverseTextColor("#181818"), "#FFFFFF");
  assert.equal(accentInverseTextColor("#FDE047"), "#181818");

  assert.equal(readCustomAccentHex({ getItem: () => null }), DEFAULT_CUSTOM_ACCENT_HEX);
  assert.equal(readCustomAccentHex({ getItem: () => "#e11d48" }), "#E11D48");
  assert.equal(readCustomAccentHex({ getItem: () => "invalid" }), DEFAULT_CUSTOM_ACCENT_HEX);
  assert.equal(deriveSecondaryAccentHex("#E11D48"), "#FDEDF0");
  assert.equal(readCustomAccentSecondaryHex({ getItem: () => null }), null);
  assert.equal(readCustomAccentSecondaryHex({ getItem: () => "#f1f5f9" }), "#F1F5F9");
  assert.equal(readCustomAccentSecondaryHex({ getItem: () => "invalid" }), null);
});

test("dark accents keep readable colors and lift dim ones on lighter dark surfaces", () => {
  for (const hex of ["#F09082", "#10B981", "#FDE047", "#FFF"]) {
    assert.equal(darkAccentRgbTriplet(hex), hexToRgbTriplet(hex));
  }
  const luminance = (rgb: number[]) => rgb.reduce((sum, channel, i) => {
    const v = channel / 255;
    return sum + [0.2126, 0.7152, 0.0722][i] * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  }, 0);
  const background = luminance([54, 54, 59]);
  for (const hex of ["#000", "#0000FF", "#E11D48", "#2B66E5", "#CA8A04"]) {
    const adjusted = darkAccentRgbTriplet(hex).split(" ").map(Number);
    const ratio = (luminance(adjusted) + 0.05) / (background + 0.05);
    assert.ok(ratio >= 4.5 && ratio < 4.8, `${hex} should be legible without excess whitening: ${ratio}`);
  }
});

test("accent color and custom hex persist locally and remain usable when storage writes fail", () => {
  const original = currentAccentColor();
  const originalHex = currentCustomAccentHex();
  const originalSecondary = currentCustomAccentSecondaryHex();
  const writes: string[][] = [];
  const removals: string[] = [];
  const storage = {
    setItem: (key: string, value: string) => { writes.push([key, value]); },
    removeItem: (key: string) => { removals.push(key); },
  };
  try {
    setAccentColor("blue", storage);
    assert.equal(currentAccentColor(), "blue");
    setAccentColor("black", storage);
    assert.equal(currentAccentColor(), "black");
    setCustomAccentHex("#e11d48", storage);
    setCustomAccentSecondaryHex("#f1f5f9", storage);
    setAccentColor("custom", storage);
    assert.equal(currentCustomAccentHex(), "#E11D48");
    assert.equal(currentCustomAccentSecondaryHex(), "#F1F5F9");
    assert.equal(currentAccentColor(), "custom");
    setCustomAccentSecondaryHex(null, storage);
    assert.equal(currentCustomAccentSecondaryHex(), null);
    assert.deepEqual(writes, [
      [ACCENT_COLOR_KEY, "blue"],
      [ACCENT_COLOR_KEY, "black"],
      [CUSTOM_ACCENT_HEX_KEY, "#E11D48"],
      [CUSTOM_ACCENT_SECONDARY_HEX_KEY, "#F1F5F9"],
      [ACCENT_COLOR_KEY, "custom"],
    ]);
    assert.deepEqual(removals, [CUSTOM_ACCENT_SECONDARY_HEX_KEY]);
    setAccentColor("blue", { setItem: () => { throw new Error("blocked"); }, removeItem: () => {} });
    assert.equal(currentAccentColor(), "blue");
  } finally {
    setCustomAccentHex(originalHex, storage);
    setCustomAccentSecondaryHex(originalSecondary, storage);
    setAccentColor(original, storage);
  }
});

test("collapse cards defaults to expanded and remembers explicit choices", () => {
  for (const value of [null, "0", "false", "unknown", ""]) {
    assert.equal(readCollapseCards({ getItem: key => key === COLLAPSE_CARDS_KEY ? value : null }), false);
  }
  for (const value of ["1", "true"]) {
    assert.equal(readCollapseCards({ getItem: key => key === COLLAPSE_CARDS_KEY ? value : null }), true);
  }
  assert.equal(readCollapseCards(), false, "unavailable storage uses the default");
  assert.equal(readCollapseCards({ getItem: () => { throw new Error("blocked"); } }), false);
});

test("collapse cards persists locally and remains usable when storage writes fail", () => {
  const original = collapseCardsEnabled();
  const writes: string[][] = [];
  const storage = { setItem: (key: string, value: string) => { writes.push([key, value]); }, removeItem: () => {} };
  try {
    setCollapseCards(true, storage);
    assert.equal(collapseCardsEnabled(), true);
    setCollapseCards(false, storage);
    assert.equal(collapseCardsEnabled(), false);
    assert.deepEqual(writes, [[COLLAPSE_CARDS_KEY, "1"], [COLLAPSE_CARDS_KEY, "0"]]);
    setCollapseCards(true, { setItem: () => { throw new Error("blocked"); }, removeItem: () => {} });
    assert.equal(collapseCardsEnabled(), true);
  } finally {
    setCollapseCards(original, storage);
  }
});

test("completion notifications are enabled by default and explicit opt-outs disable them", () => {
  for (const value of [null, "1", "true", "unknown", ""]) {
    assert.equal(readCompletionNotifications({ getItem: key => key === COMPLETION_NOTIFICATIONS_KEY ? value : null }), true);
  }
  for (const value of ["0", "false"]) {
    assert.equal(readCompletionNotifications({ getItem: key => key === COMPLETION_NOTIFICATIONS_KEY ? value : null }), false);
  }
  assert.equal(readCompletionNotifications(), true, "unavailable storage uses the default");
  assert.equal(readCompletionNotifications({ getItem: () => { throw new Error("blocked"); } }), true);
});

test("completion notifications persist locally and remain usable when storage writes fail", () => {
  const original = completionNotificationsEnabled();
  const writes: string[][] = [];
  const storage = { setItem: (key: string, value: string) => { writes.push([key, value]); }, removeItem: () => {} };
  try {
    setCompletionNotifications(false, storage);
    assert.equal(completionNotificationsEnabled(), false);
    setCompletionNotifications(true, storage);
    assert.equal(completionNotificationsEnabled(), true);
    assert.deepEqual(writes, [[COMPLETION_NOTIFICATIONS_KEY, "0"], [COMPLETION_NOTIFICATIONS_KEY, "1"]]);
    setCompletionNotifications(false, { setItem: () => { throw new Error("blocked"); }, removeItem: () => {} });
    assert.equal(completionNotificationsEnabled(), false);
  } finally {
    setCompletionNotifications(original, storage);
  }
});

test("completion notification sound defaults to off unless explicitly enabled", () => {
  for (const value of ["1", "true"]) {
    assert.equal(readCompletionNotificationSound({ getItem: key => key === COMPLETION_NOTIFICATION_SOUND_KEY ? value : null }), true);
  }
  for (const value of [null, "0", "false", "unknown", ""]) {
    assert.equal(readCompletionNotificationSound({ getItem: key => key === COMPLETION_NOTIFICATION_SOUND_KEY ? value : null }), false);
  }
  assert.equal(readCompletionNotificationSound(), false, "unavailable storage uses the default");
  assert.equal(readCompletionNotificationSound({ getItem: () => { throw new Error("blocked"); } }), false);
});

test("completion notification sound persists locally and remains usable when storage writes fail", () => {
  const original = completionNotificationSoundEnabled();
  const writes: string[][] = [];
  const storage = { setItem: (key: string, value: string) => { writes.push([key, value]); }, removeItem: () => {} };
  try {
    setCompletionNotificationSound(false, storage);
    assert.equal(completionNotificationSoundEnabled(), false);
    setCompletionNotificationSound(true, storage);
    assert.equal(completionNotificationSoundEnabled(), true);
    assert.deepEqual(writes, [[COMPLETION_NOTIFICATION_SOUND_KEY, "0"], [COMPLETION_NOTIFICATION_SOUND_KEY, "1"]]);
    setCompletionNotificationSound(false, { setItem: () => { throw new Error("blocked"); }, removeItem: () => {} });
    assert.equal(completionNotificationSoundEnabled(), false);
  } finally {
    setCompletionNotificationSound(original, storage);
  }
});
