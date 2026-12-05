import { AGAIN, upstream, type Step, type StepReport } from './index';
import type { Plan, PlannedStep } from './expand';

export type Verdict = { verdict: 'passed' | 'rejected' | 'couldnt_finish'; reason: string; message: string };

/**
 * A report as the platform keeps it. `tail`: the end of the step's log, added by the platform (never sent by a
 * node) when a step that runs submitted code failed in a submission's run (#313, `server/compute/log-tail.ts`).
 */
export type KeptReport = StepReport & { tail?: string };

/** Why a step ended as it did, in words, with the end of its log when there is one: plain text, on lines after the first. */
function told(message: string, r: KeptReport | undefined): string {
  return r?.tail ? `${message} The end of its log:\n${r.tail}` : message;
}

/**
 * The verdict of a run, from what nodes report. Pure and the only place that
 * decides: a node never sends a verdict.
 *
 * - Passed needs every step to have ended well and every check to accept. A manifest
 *   always has one that runs no submitted code (`untrusted`).
 * - Rejected needs positive evidence (`rejection`).
 * - Everything else couldn't finish. A run may end early, but never pass then.
 *
 * The reports must make sense (`problem`); each group's are checked when they arrive.
 */
export function decide(entry: Plan, reports: KeptReport[]): Verdict {
  const couldnt = (reason: string, message: string): Verdict => ({ verdict: 'couldnt_finish', reason, message });
  const rejected = rejection(entry, reports);
  if (rejected) return rejected;
  if (entry.error) return couldnt(entry.error.reason, entry.error.message);
  const by = byStep(reports);
  const messages: string[] = [];
  for (const step of entry.steps) {
    const r = by.get(step.name);
    if (!r) return couldnt('verifier_error', `Step "${step.name}" had no input to run on.`);
    if (r.end.kind === 'limit') {
      const reason = { memory: 'out_of_memory', time: 'timeout' }[r.end.limit as string] ?? `${r.end.limit}_limit`;
      return couldnt(reason, told(`Step "${step.name}" reached its ${r.end.limit} limit.`, r));
    }
    if (step.fetch && r.verdict) return couldnt(r.verdict.reason, r.verdict.message);
    if (!endedWell(r)) return couldnt('verifier_error', told(`Step "${step.name}" failed.`, r));
    if (!step.check) continue;
    if (!r.verdict) return couldnt('verifier_error', `The check "${step.name}" gave no verdict.`);
    if (r.verdict.status !== 'accept') return couldnt(r.verdict.reason, r.verdict.message);
    if (r.verdict.message) messages.push(r.verdict.message);
  }
  return { verdict: 'passed', reason: 'ok', message: messages.join('\n').slice(0, 20_000) };
}

/**
 * Positive evidence against a submission: a check that rejects, or a failing
 * step that the manifest says proves it wrong. Its exit code must be its own:
 * 126 and up also mean it couldn't start or was killed. It decides a run, so
 * the rest of it needn't go on.
 */
export function rejection(entry: Plan, reports: KeptReport[]): Verdict | null {
  const by = byStep(reports);
  for (const step of entry.steps) {
    const r = by.get(step.name);
    if (step.check && r && endedWell(r) && r.verdict?.status === 'reject') {
      return { verdict: 'rejected', reason: r.verdict.reason, message: r.verdict.message };
    }
    const failed = r?.end.kind === 'exited' && r.end.code >= 1 && r.end.code <= 125;
    // To go on later isn't to fail.
    const again = r?.end.kind === 'exited' && r.end.code === AGAIN && step.outputs.some((o) => o.grows);
    if (step.rejectOnFailure && failed && !again) {
      return { verdict: 'rejected', reason: step.rejectOnFailure, message: told(`Step "${step.name}" failed.`, r) };
    }
  }
  return null;
}

/**
 * Why a group's reports can't be used, given those of the groups before it.
 * That is our failure, or a hostile node's, so the group is run again.
 */
export function problem(entry: Plan, group: string, earlier: StepReport[], reports: StepReport[]): string | null {
  const steps = entry.steps.filter((s) => s.group === group);
  const seen = new Set<string>();
  for (const r of reports) {
    if (seen.has(r.step)) return `step "${r.step}" was reported twice`;
    seen.add(r.step);
    if (!steps.some((s) => s.name === r.step)) return 'an unknown step was reported';
    if (r.end.kind === 'sandbox_error') return `step "${r.step}": ${r.end.message}`;
  }
  const by = byStep([...earlier, ...reports]);
  // A report with a hole in it isn't one we can judge; an early end has a reason in it.
  for (const step of steps) {
    const r = by.get(step.name);
    const ready = canRun(step, by);
    if (r && !ready) return `step "${step.name}" ran without its inputs`;
    if (!r && ready) return `step "${step.name}" could have run but wasn't reported`;
    if (r && !withinLimits(step.outputs, r)) return `step "${step.name}" has outputs it may not have`;
  }
  return null;
}

/** The groups that can start now. A group none of whose steps has its inputs counts as finished. */
export function nextGroups(
  entry: Plan,
  reports: StepReport[],
  finished: Iterable<string>,
  started: Iterable<string>,
): string[] {
  const over = new Set(finished);
  const begun = new Set(started);
  const by = byStep(reports);
  const ready = new Set<string>();
  for (let before = -1; before !== over.size;) {
    before = over.size;
    for (const group of new Set(entry.steps.map((s) => s.group))) {
      if (over.has(group) || begun.has(group) || ready.has(group)) continue;
      if ([...upstream(entry, group)].some((u) => !over.has(u))) continue;
      const own = new Set(entry.steps.filter((s) => s.group === group).map((s) => s.name));
      const some = entry.steps.some(
        (s) => s.group === group && s.inputs.every((ref) => !own.has(ref.split('.')[0])) && canRun(s, by),
      );
      if (some) ready.add(group);
      else over.add(group);
    }
  }
  return [...ready];
}

function byStep<R extends StepReport>(reports: R[]): Map<string, R> {
  return new Map(reports.map((r) => [r.step, r]));
}

/** A fan-out that isn't expanded yet can't run. */
function canRun(step: PlannedStep, by: Map<string, StepReport>): boolean {
  return !step.forEach && fed(step.inputs, by);
}

/** Whether each of these references is there: the job's own, or an output of a step that ended well. */
function fed(inputs: string[], by: Map<string, StepReport>): boolean {
  return inputs.every((ref) => {
    const [step, output] = ref.split('.');
    const r = by.get(step);
    return step === 'job' || (r !== undefined && endedWell(r) && r.outputs.some((o) => o.name === output));
  });
}

function endedWell(r: StepReport): boolean {
  return r.end.kind === 'exited' && r.end.code === 0;
}

function withinLimits(allowed: Step['outputs'], r: StepReport): boolean {
  const names = new Set(r.outputs.map((o) => o.name));
  return (
    names.size === r.outputs.length &&
    r.outputs.every((o) =>
      allowed.some(
        (a) =>
          a.name === o.name &&
          o.bytes <= a.maxBytes &&
          a.json === (o.value !== undefined) &&
          a.grows === (o.has !== undefined),
      ),
    )
  );
}
