// Runs in a clean checkout before npm install. Never trust a green workflow
// alone: a documentation-only push skips all native jobs.
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export async function releaseScope({ sha, api, requireMain = false, wait = sleep }) {
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Invalid release commit');
  const query = `workflows/planner-source.yml/runs?branch=main&event=push&head_sha=${sha}&per_page=1`;
  let [run] = api(query).workflow_runs;
  if (!run) {
    if (requireMain) throw new Error('No Planner Source Contract push on main for ' + sha);
    return 'full'; // A standalone tag can still produce a verified draft.
  }
  const id = run.id;
  for (let poll = 0; ; poll++) {
    if (run.id !== id || run.head_sha !== sha || run.head_branch !== 'main' || run.event !== 'push') {
      throw new Error('Unexpected Planner Source Contract run');
    }
    if (run.status === 'completed') break;
    if (requireMain || poll >= 140) throw new Error(`Main CI ${id} has not completed`);
    if (poll === 0) console.error(`Waiting for main CI ${id} at ${sha}`);
    await wait(30_000);
    run = api('runs/' + id);
  }
  if (run.conclusion !== 'success') throw new Error(`Main CI ${id} concluded ${run.conclusion}`);
  if (requireMain) return; // Release has already verified the source, possibly via fallback.
  const { jobs } = api(`runs/${id}/attempts/${run.run_attempt}/jobs?per_page=100`);
  return jobs.some(job => job.name === 'Native release checks' && job.conclusion === 'success')
    ? 'reuse' : 'full';
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const api = path => JSON.parse(execFileSync('gh',
    ['api', `repos/${process.env.GITHUB_REPOSITORY}/actions/${path}`], { encoding: 'utf8' }));
  const scope = await releaseScope({ sha, api, requireMain: process.argv.includes('--require-main') });
  if (scope) {
    console.error(`Release checks at ${sha}: ${scope}`);
    console.log('scope=' + scope);
  }
}
