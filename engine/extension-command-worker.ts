// A short-lived command context with model metadata but no inference or saved session.
import { configureAgentDir } from './agent-dir.mjs';
import { root, verifyRuntimeBaseline } from '../scripts/pi-baseline.mjs';

const directory = configureAgentDir();
verifyRuntimeBaseline({ installationRoot: root });
const [{ executionResourcePlan }, { runPiCommandCli }] = await Promise.all([
  import('./global-extensions.ts'),
  import('./pi-cli-services.ts'),
]);
const args = ['--mode', 'rpc', '--no-session', '--no-context-files', '--no-skills', '--offline'];
const model = process.argv[2];
if (model) args.push('--model', model);
// Match the live Planner's trust boundary even when the composer has a project.
const planner = process.env.PI_N_MODE === 'planner';
args.push(!planner && process.env.PI_N_COMMAND_PROJECT === '1' ? '--approve' : '--no-approve');
await runPiCommandCli(args, executionResourcePlan(args, directory, planner ? 'planner' : 'node'));
