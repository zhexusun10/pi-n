// Pi^n-owned launcher. No global Pi fallback and no changes to upstream code.
import { root, verifyRuntimeBaseline } from "../scripts/pi-baseline.mjs";
import { applyDisabledProviders, configureAgentDir } from "./agent-dir.mjs";

if (process.argv[2] === "--mode" && process.argv[3] === "acp") process.argv.splice(2, 1);
const acp = ["acp", "--acp"].includes(process.argv[2]);
const a2a = process.argv[2] === "a2a";
if (acp) {
  const { readAcpSettings, saveAcpSettings, t3Config } = await import("./acp/settings.mjs");
  const args = process.argv.slice(3);
  if (args.length === 1 && ["--enable", "--disable"].includes(args[0])) {
    const settings = saveAcpSettings({ enabled: args[0] === "--enable" });
    console.log(`Piⁿ ACP ${settings.enabled ? "enabled" : "disabled"}.`);
    process.exit(0);
  }
  if (args.includes("--t3-config") && args.every(arg => ["--t3-config", "--trust-project"].includes(arg))) {
    console.log(JSON.stringify(t3Config(args.includes("--trust-project")), null, 2));
    process.exit(0);
  }
  if (args.length === 1 && args[0] === "--add-to-t3") {
    const { addToT3 } = await import("./acp/t3.mjs");
    const result = addToT3();
    console.log(JSON.stringify(result));
    process.exit(["added", "exists"].includes(result.status) ? 0 : 1);
  }
  if (!readAcpSettings().enabled) {
    console.error("Piⁿ ACP is disabled. Enable it in Settings → Integrations or run with acp --enable.");
    process.exit(1);
  }
}

const trace = process.env.PI_N_RUNTIME_TRACE === '1';
if (trace) performance.mark('pi-n:entry');
let verified = false;
try {
  // Windows source spares load thousands of small modules. Writing a
  // per-module V8 cache can take longer than loading the SDK itself.
  verifyRuntimeBaseline({
    installationRoot: root,
    cacheSourceModules: process.platform !== 'win32' || process.argv[2] !== '--pi-n-prewarm',
  });
  if (trace) performance.mark('pi-n:verified');
  // Pi removes --agent-dir before parsing any other flags. Do it before
  // initializing models, filtering providers or discovering extensions too.
  // Host control messages and result-program arguments are not Pi CLI flags.
  if (!acp && !a2a && !process.argv[2]?.startsWith("--pi-n-") && process.argv.includes("--agent-dir", 2)) {
    const { resolvePiCliInput } = await import("./pi-cli-compat.ts");
    const { args, agentDir } = resolvePiCliInput(process.argv.slice(2));
    if (agentDir) {
      process.env.PI_CODING_AGENT_DIR = agentDir;
      process.argv = [...process.argv.slice(0, 2), ...args];
    }
  }
  configureAgentDir();
  applyDisabledProviders(process.env);
  verified = true;
} catch (error) {
  console.error(`Execution Instance Engine unavailable: ${error.message}`);
  process.exitCode = 1;
}

if (verified) {
  // T3 appends terminal auth arguments after the configured command flags.
  const loginIndex = process.argv[3] === "--trust-project" ? 4 : 3;
  if (process.argv[2] === "--pi-n-export-session") {
    // A read-only export must not bootstrap the execution CLI or session hooks.
    if (process.argv.length !== 6) throw new Error("Invalid Pi session export arguments");
    const { exportPiSessionBranch } = await import("./pi-transcript-compat.ts");
    const [path, id, runId] = process.argv.slice(3);
    if (process.env.PI_N_ACTIVE_RUN_ID && process.env.PI_N_ACTIVE_RUN_ID !== runId) {
      throw new Error("Pi session belongs to another Pi^n Run");
    }
    const jsonl = exportPiSessionBranch(path, id, runId);
    await new Promise((resolve, reject) => process.stdout.write(jsonl, error => error ? reject(error) : resolve()));
  } else if (a2a) {
    const { main } = await import("./a2a/cli.mjs");
    try {
      await main(process.argv.slice(3));
    } catch (error) {
      console.error(`Piⁿ A2A: ${error.message}`);
      process.exitCode = 1;
    }
  } else if (acp && process.argv[loginIndex] !== "login") {
    await import("./acp/agent.mjs");
  } else {
    if (acp) process.argv.splice(2, loginIndex - 2, "auth");
    if (trace) performance.mark('pi-n:import');
    await import("./execution-cli.ts");
  }
}
