/**
 * Repeat a failed step of a process chain run (bw_run action "restart_step"), like "Repeat" in
 * the process chain monitor: the step runs again as a new instance inside the same run, and the
 * chain carries on along its links from there. Steps that finished, still run or never ran are
 * refused.
 *
 * BW answers the restart the same whether it started something or not, so the result is read
 * from the run afterwards: a new instance of the step, or the plain statement that none is
 * visible yet.
 */
import type { BwClient } from '../bw/client.js';
import { ToolError } from '../format/errors.js';

const SERVICE = '/sap/opu/odata/sap/BW4_PCM_SRV';

/** Step states of a run that can be repeated: ended with errors, job error, cancelled. */
const FAILED = new Set(['R', 'J', 'X']);
const STATE_WORD: Record<string, string> = {
  R: 'ended with errors', J: 'ended with a job error', X: 'cancelled', G: 'successful', F: 'completed',
  A: 'active', Y: 'ready', Q: 'released', P: 'planned', S: 'skipped',
};

export interface ChainStep {
  processId: string;
  processType: string;
  processVariant: string;
  instance: string;
  jobCount: string;
  status: string;
  text: string;
}

function stepOf(r: Record<string, unknown>): ChainStep {
  const s = (k: string) => String(r[k] ?? '').trim();
  return {
    processId: s('processId'),
    processType: s('processType'),
    processVariant: s('processVariant'),
    instance: s('instance'),
    jobCount: s('jobCount'),
    status: s('status').toUpperCase(),
    text: s('variantText') || s('processVariant'),
  };
}

async function readSteps(client: BwClient, chain: string, logId: string): Promise<ChainStep[]> {
  const filter = encodeURIComponent(`chainId eq '${chain}' and logId eq '${logId}'`);
  const body = (await client.rawGet(`${SERVICE}/ChainProcessSet?$format=json&$filter=${filter}`, { Accept: 'application/json' })).body;
  const rows = (JSON.parse(body) as { d?: { results?: Record<string, unknown>[] } }).d?.results ?? [];
  return rows.map(stepOf);
}

const stepLine = (s: ChainStep) => `${s.processId} ${s.processType} ${s.text} (${STATE_WORD[s.status] ?? s.status})`;

/** The step to repeat: the given one, or the only failed one. Throws with the reason otherwise. */
export function pickStep(steps: ChainStep[], chain: string, logId: string, step?: string): ChainStep {
  if (steps.length === 0) {
    throw new ToolError('not_found', `Run ${logId} of chain ${chain} has no steps.`, `bw_monitor(what="chain_runs", name="${chain}") lists the runs with their log id.`);
  }
  if (step !== undefined) {
    // The id is "<step>-<run of the step>" (3-1, after a repeat 3-2); "3" means the latest.
    const same = steps.filter((s) => s.processId === step || s.processId.split('-')[0] === step);
    const found = same[same.length - 1];
    if (!found) throw new ToolError('validation', `Run ${logId} has no step ${step}.`, `Steps: ${steps.map(stepLine).join('; ')}.`);
    if (!FAILED.has(found.status)) {
      throw new ToolError('validation', `Step ${step} of run ${logId} is ${STATE_WORD[found.status] ?? found.status}; only a failed or cancelled step can be repeated.`);
    }
    return found;
  }
  const failed = steps.filter((s) => FAILED.has(s.status));
  if (failed.length === 1) return failed[0]!;
  if (failed.length === 0) throw new ToolError('validation', `Run ${logId} of chain ${chain} has no failed or cancelled step to repeat.`);
  throw new ToolError('validation', `Run ${logId} has ${failed.length} failed steps; say which one with step.`, `Failed: ${failed.map(stepLine).join('; ')}.`);
}

const q = (v: string) => encodeURIComponent(`'${v.replace(/'/g, "''")}'`);

export async function restartChainStep(client: BwClient, chain: string, logId: string, step?: string): Promise<string> {
  const before = await readSteps(client, chain, logId);
  const target = pickStep(before, chain, logId, step);
  const params = [
    `processType=${q(target.processType)}`,
    `processVariant=${q(target.processVariant)}`,
    `instance=${q(target.instance)}`,
    `chainId=${q(chain)}`,
    `logId=${q(logId)}`,
    `jobCount=${q(target.jobCount)}`,
  ].join('&');
  client.clearCsrfToken();
  const csrf = await client.getCsrfToken();
  await client.rawPost(`${SERVICE}/ChainProcessRestart?${params}`, Buffer.alloc(0), {
    Accept: 'application/json',
    'x-csrf-token': csrf,
  });
  client.clearCsrfToken();

  // The new instance appears in the run once BW has scheduled it.
  const known = new Set(before.map((s) => `${s.processType}|${s.processVariant}|${s.instance}`));
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const now = await readSteps(client, chain, logId);
    // A row without instance is the repeat being scheduled; it counts once it has one.
    const fresh = now.filter((s) => s.instance && s.processType === target.processType && s.processVariant === target.processVariant && !known.has(`${s.processType}|${s.processVariant}|${s.instance}`));
    if (fresh.length) {
      const n = fresh[fresh.length - 1]!;
      return [
        `Step ${target.processId} (${target.processType} ${target.text}) of run ${logId} repeated as ${n.processId}: new instance ${n.instance}, ${STATE_WORD[n.status] ?? n.status}.`,
        `Follow it with bw_monitor(what="chain_run", name="${chain}", id="${logId}").`,
      ].join('\n');
    }
  }
  return [
    `Repeat of step ${target.processId} (${target.processType} ${target.text}) of run ${logId} sent; no new instance is visible in the run yet.`,
    `BW answers the same whether it started the step or not: check bw_monitor(what="chain_run", name="${chain}", id="${logId}").`,
  ].join('\n');
}
