import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { contractSchemas } from '../../scripts/contract-schemas';
import {
  heldOf,
  Lease,
  LeaseRequest,
  Manifest,
  MAX_HELD_IMAGES,
  MAX_HELD_TREES,
  Report,
  type Resources,
  type StepReport,
} from '@/lib/contract';
import { plan } from '@/lib/contract/expand';
import { decide, nextGroups, problem, rejection, type KeptReport } from '@/lib/contract/verdict';

const sha = 'a'.repeat(64);
const image = `ghcr.io/x/y@sha256:${sha}`;
const limits = { pids: 100 } as { pids: number; seconds?: number };
const small: Resources = { cpus: 1, memoryMb: 64, diskMb: 1 };
const raw = () => ({
  version: 1,
  name: 'lean',
  groups: { a: { min: small, default: small }, b: { min: small, default: small } } as Record<
    string,
    { min: Resources; default: Resources }
  >,
  entrypoints: {
    verify: {
      inputs: ['submission'],
      steps: [
        {
          name: 'build',
          group: 'a',
          image,
          command: ['build'],
          inputs: ['job.submission'],
          outputs: [{ name: 'export', maxBytes: 100 }],
          limits,
          rejectOnFailure: 'build_failed',
        },
        { name: 'kernel', group: 'b', image, command: ['k'], inputs: ['build.export'], limits, check: true },
        { name: 'nanoda', group: 'b', image, command: ['n'], inputs: ['build.export'], limits, check: true },
      ],
    },
  },
});
type Raw = ReturnType<typeof raw>;
const entry = plan(Manifest.parse(raw()).entrypoints.verify, []);
const broken = (change: (steps: Raw['entrypoints']['verify']['steps'], m: Raw) => void) => {
  const m = raw();
  change(m.entrypoints.verify.steps, m);
  return Manifest.safeParse(m).success;
};

const exited = (code: number) => ({ kind: 'exited' as const, code });
const build = (over: Partial<StepReport> = {}): StepReport => ({
  step: 'build',
  end: exited(0),
  outputs: [{ name: 'export', sha256: sha, bytes: 5 }],
  ...over,
});
const check = (step: string, status: 'accept' | 'reject' | 'decline' | 'fault', over: Partial<StepReport> = {}) => ({
  step,
  end: exited(0),
  outputs: [],
  verdict: { status, reason: `${step}_${status}`, message: '' },
  ...over,
});
const good = [build(), check('kernel', 'accept'), check('nanoda', 'accept')];
const groupOf = (step: string) => entry.steps.find((s) => s.name === step)?.group;
/** As the queue does it: group by group, each one's reports checked when they arrive. */
const run = (...steps: StepReport[]) => {
  const earlier: StepReport[] = [];
  const over: string[] = [];
  for (;;) {
    const next = nextGroups(entry, earlier, over, over);
    if (next.length === 0) break;
    for (const g of next) {
      const mine = steps.filter((s) => groupOf(s.step) === g || (groupOf(s.step) === undefined && g === 'a'));
      const why = problem(entry, g, earlier, mine);
      if (why) return { verdict: 'infrastructure', reason: why, message: '' };
      earlier.push(...mine);
      over.push(g);
    }
  }
  // A report of a group that never ran can't be handed in at all.
  if (earlier.length !== steps.length) return { verdict: 'infrastructure', reason: 'never ran', message: '' };
  return decide(entry, earlier);
};

describe('manifest', () => {
  it('accepts a good one', () => expect(broken(() => {})).toBe(true));
  it.each<[string, (s: Raw['entrypoints']['verify']['steps'], m: Raw) => void]>([
    ['an image by tag', (s) => (s[0].image = 'ghcr.io/x/y:latest')],
    ['a step reading a later step', (s) => (s[0].inputs = ['kernel.out'])],
    ['a step reading itself', (s) => (s[0].inputs = ['build.export'])],
    ['an unknown job input', (s) => (s[0].inputs = ['job.other'])],
    ['two steps of one name', (s) => (s[2].name = 'kernel')],
    ['a step called job', (s) => (s[0].name = 'job')],
    ['no check', (s) => s.splice(1)],
    ['no steps', (s) => s.splice(0)],
    ['a path as a name', (s) => (s[0].outputs![0].name = '../x')],
    ['a doubled input', (s) => (s[1].inputs = ['build.export', 'build.export'])],
    ['an unknown field', (s) => Object.assign(s[0], { network: true })],
    ['a check that rejects by failing', (s) => Object.assign(s[1], { rejectOnFailure: 'x' })],
    ['only untrusted checks', (s) => s.forEach((x) => Object.assign(x, { untrusted: true }))],
    ['no command', (s) => (s[0].command = [])],
    ['no processes', (s) => (s[0].limits = { pids: 0 })],
    ['an unknown group', (s) => (s[0].group = 'zz')],
    ['a group named like a property', (s) => (s[0].group = 'constructor')],
    ['a default below the minimum', (_, m) => (m.groups.a.min = { ...small, cpus: 2 })],
    ['no verify', (_, m) => Object.assign(m, { entrypoints: { other: m.entrypoints.verify } })],
    [
      'groups that wait for each other',
      (s) => {
        s[1].group = 'a';
        s[1].inputs = ['mid.o'];
        s.splice(1, 0, {
          ...s[0],
          name: 'mid',
          group: 'b',
          inputs: ['build.export'],
          outputs: [{ name: 'o', maxBytes: 1 }],
        } as never);
      },
    ],
  ])('refuses %s', (_, change) => expect(broken(change)).toBe(false));
});

describe('lease', () => {
  const lease = (url: string) =>
    Lease.safeParse({
      jobId: '7434476e-e70d-4d74-82e0-d2fce96099f0',
      leaseNo: 1,
      token: 't'.repeat(40),
      paidForMs: 120_000,
      resources: small,
      steps: [{ ...raw().entrypoints.verify.steps[0], inputs: [{ from: 'job.submission', as: 'job.submission' }] }],
      params: {},
      inputs: { 'job.submission': { url, sha256: sha, tree: false }, 'sources.lock': { value: [1] } },
      keep: [],
    }).success;
  it('takes https inputs only', () => {
    expect(lease('https://r2.example/x')).toBe(true);
    expect(lease('http://r2.example/x')).toBe(false);
    expect(lease('file:///etc/passwd')).toBe(false);
  });
});

describe('verdict', () => {
  it('passes when every step ended well and every check accepts', () =>
    expect(run(...good)).toEqual({ verdict: 'passed', reason: 'ok', message: '' }));

  it('rejects on one rejecting check, whatever the others say', () =>
    expect(run(build(), check('kernel', 'accept'), check('nanoda', 'reject'))).toMatchObject({
      verdict: 'rejected',
      reason: 'nanoda_reject',
    }));

  it('rejects a failed build, with the reason the manifest names', () =>
    expect(run(build({ end: exited(1), outputs: [] }))).toMatchObject({ verdict: 'rejected', reason: 'build_failed' }));

  it.each([126, 127, 128, 134, 137, 139, 255])('never rejects a build that ended with %s', (code) =>
    expect(run(build({ end: exited(code), outputs: [] }))).toMatchObject({
      verdict: 'couldnt_finish',
      reason: 'verifier_error',
    }),
  );

  it.each(['decline', 'fault'] as const)("couldn't finish when a check says %s", (status) =>
    expect(run(build(), check('kernel', status), check('nanoda', 'accept'))).toMatchObject({
      verdict: 'couldnt_finish',
      reason: `kernel_${status}`,
    }),
  );

  it.each([
    ['memory', 'out_of_memory'],
    ['disk', 'disk_limit'],
    ['pids', 'pids_limit'],
    ['time', 'timeout'],
    ['output', 'output_limit'],
  ] as const)('never rejects a build that reached its %s limit', (limit, reason) =>
    expect(run(build({ end: { kind: 'limit', limit }, outputs: [] }))).toMatchObject({
      verdict: 'couldnt_finish',
      reason,
    }),
  );

  it('ignores the verdict of a check that then crashed', () => {
    for (const status of ['accept', 'reject'] as const) {
      expect(run(build(), check('kernel', status, { end: exited(1) }), check('nanoda', 'accept'))).toMatchObject({
        verdict: 'couldnt_finish',
        reason: 'verifier_error',
      });
    }
  });

  it("couldn't finish when a check gives no verdict", () =>
    expect(run(build(), check('kernel', 'accept', { verdict: undefined }), check('nanoda', 'accept'))).toMatchObject({
      verdict: 'couldnt_finish',
      reason: 'verifier_error',
    }));

  it("couldn't finish when a build ends well without its output", () =>
    expect(run(build({ outputs: [] }))).toMatchObject({ verdict: 'couldnt_finish', reason: 'verifier_error' }));

  it.each<[string, StepReport[]]>([
    ['nothing', []],
    ['a missing check', good.slice(0, 2)],
    ['a step twice', [...good, good[1]]],
    ['an unknown step', [...good, { ...good[1], step: 'other' }]],
    ['a check without its input', [build({ end: exited(1), outputs: [] }), check('kernel', 'accept')]],
    [
      'an undeclared output',
      [build({ outputs: [...build().outputs, { name: 'x', sha256: sha, bytes: 1 }] }), ...good.slice(1)],
    ],
    [
      'an output that is too large',
      [build({ outputs: [{ name: 'export', sha256: sha, bytes: 101 }] }), ...good.slice(1)],
    ],
    ['a sandbox error', [build({ end: { kind: 'sandbox_error', message: 'no runsc' }, outputs: [] })]],
  ])('is our failure, and no verdict, on a report with %s', (_, steps) =>
    expect(run(...steps).verdict).toBe('infrastructure'),
  );

  it('passes no report but the fully accepting one', () => {
    const end = fc.constantFrom<StepReport['end']>(
      exited(0),
      exited(1),
      { kind: 'limit', limit: 'memory' },
      { kind: 'sandbox_error', message: '' },
    );
    const status = fc.constantFrom('accept', 'reject', 'decline', 'fault', 'none');
    fc.assert(
      fc.property(end, end, end, status, status, fc.boolean(), (e0, e1, e2, s1, s2, output) => {
        const of = (step: string, e: StepReport['end'], s: string) =>
          check(step, 'accept', {
            end: e,
            verdict: s === 'none' ? undefined : { status: s as 'accept', reason: 'r', message: '' },
          });
        const result = run(
          build({ end: e0, outputs: output ? build().outputs : [] }),
          of('kernel', e1, s1),
          of('nanoda', e2, s2),
        );
        const all =
          [e0, e1, e2].every((e) => e.kind === 'exited' && e.code === 0) && s1 === 'accept' && s2 === 'accept';
        expect(result.verdict === 'passed').toBe(all && output);
      }),
      { numRuns: 2000 },
    );
  });
});

describe('published schemas', () => {
  it('accept the examples the executor is tested with', () => {
    const example = (name: string) => JSON.parse(readFileSync(`../contract/examples/${name}.json`, 'utf8'));
    expect(() => Lease.parse(example('lease'))).not.toThrow();
    expect(() => Report.parse(example('report'))).not.toThrow();
    expect(heldOf(LeaseRequest.parse(example('lease-request')))).toEqual(example('lease-request'));
  });

  it.each(Object.entries(contractSchemas()))('%s is up to date', (name, text) =>
    expect(readFileSync(`../contract/${name}`, 'utf8')).toBe(text),
  );

  it('accept what the code accepts', () => {
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    const schema = (name: string) => ajv.compile(JSON.parse(contractSchemas()[name]));
    expect(schema('manifest.schema.json')(raw())).toBe(true);
    expect(schema('manifest.schema.json')({ ...raw(), extra: 1 })).toBe(false);
    const report = { steps: good };
    expect(Report.safeParse(report).success && schema('report.schema.json')(report)).toBe(true);
  });
});

describe('fan-out', () => {
  type Steps = Raw['entrypoints']['verify']['steps'];
  const fan = (change: (s: Steps, m: Raw) => void = () => {}) => {
    const m = raw();
    m.groups.c = { min: small, default: small };
    const [b] = m.entrypoints.verify.steps;
    const list = { ...b, name: 'list', group: 'a', outputs: [{ name: 'items', maxBytes: 1000, json: true }] };
    const dep = {
      ...b,
      name: 'dep',
      group: 'c',
      outputs: [{ name: 'out', maxBytes: 100 }],
      forEach: { list: 'list.items', max: 3 },
    };
    const last = { ...m.entrypoints.verify.steps[1], inputs: ['dep.out'] };
    m.entrypoints.verify.steps = [list, dep, last].map((s) => ({ ...s, rejectOnFailure: undefined })) as never;
    change(m.entrypoints.verify.steps, m);
    return Manifest.safeParse(m);
  };
  const entryPoint = fan().data!.entrypoints.verify;
  const listed = (value: unknown): StepReport => ({
    step: 'list',
    end: exited(0),
    outputs: [{ name: 'items', sha256: sha, bytes: 9, value: value as never }],
  });
  const made = (i: number, over: Partial<StepReport> = {}): StepReport => ({
    step: `dep-${i}`,
    end: exited(0),
    outputs: [{ name: 'out', sha256: sha, bytes: 1 }],
    ...over,
  });
  const items = [{ value: 'x' }, { needs: [0], value: 'y' }, { needs: [0, 1] }];
  const after = (...reports: StepReport[]) => plan(entryPoint, reports);
  const next = (over: string[], ...reports: StepReport[]) => nextGroups(after(...reports), reports, over, over);

  it.each<[string, (s: Steps, m: Raw) => void]>([
    ['over an output that isn’t JSON', (s) => Object.assign(s[0].outputs![0], { json: false })],
    ['over an unknown output', (s) => Object.assign(s[1], { forEach: { list: 'list.other', max: 1 } })],
    ['over a list of the job', (s) => Object.assign(s[1], { forEach: { list: 'job.submission', max: 1 } })],
    ['over itself', (s) => Object.assign(s[1], { forEach: { list: 'dep.out', max: 1 } })],
    ['in a group with others', (s) => (s[2].group = 'c')],
    ['in the group of its list', (s) => (s[1].group = 'a')],
    ['without a maximum', (s) => Object.assign(s[1], { forEach: { list: 'list.items', max: 0 } })],
    ['with a list too large to report', (s) => (s[0].outputs![0].maxBytes = 1_000_001)],
  ])('refuses one %s', (_, change) => {
    expect(fan().success).toBe(true);
    expect(fan(change).success).toBe(false);
  });

  it('waits for its list, then runs each item once those it needs are done', () => {
    expect(next([])).toEqual(['a']);
    expect(next(['a'], listed(items))).toEqual(['c-0']);
    expect(next(['a', 'c-0'], listed(items), made(0))).toEqual(['c-1']);
    expect(next(['a', 'c-0', 'c-1'], listed(items), made(0), made(1))).toEqual(['c-2']);
    const all = [listed(items), made(0), made(1), made(2)];
    expect(next(['a', 'c-0', 'c-1', 'c-2'], ...all)).toEqual(['b']);
    expect(after(...all).steps.at(-1)?.inputs).toEqual(['dep-0.out', 'dep-1.out', 'dep-2.out']);
  });

  it('runs items that don’t need each other at once', () =>
    expect(next(['a'], listed([{}, {}, {}]))).toEqual(['c-0', 'c-1', 'c-2']));

  it('gives an item its value and the outputs of what it needs, and nothing else', () => {
    const [, first, second] = after(listed(items)).steps;
    expect(first.item).toEqual({ index: 0, value: 'x', key: null, wants: [] });
    expect(second.names).toEqual(['job.submission', 'need-0.out']);
    expect(second.inputs).toEqual(['job.submission', 'dep-0.out']);
    expect(first.image).toBe(second.image);
  });

  it('goes on without items when the list is empty', () => {
    expect(next(['a'], listed([]))).toEqual(['b']);
    expect(decide(after(listed([])), [listed([]), check('kernel', 'accept')]).verdict).toBe('passed');
  });

  it.each([
    ['no list', 'x', 'invalid_list'],
    ['an item that picks an image', [{ image: 'evil' }], 'invalid_list'],
    ['an item that needs itself', [{ needs: [0] }], 'invalid_list'],
    ['an item that needs a later one', [{ needs: [1] }, {}], 'invalid_list'],
    ['an item that needs one twice', [{}, { needs: [0, 0] }], 'invalid_list'],
    ['too many items', [{}, {}, {}, {}], 'too_many_items'],
  ])('never rejects and never passes %s', (_, value, reason) => {
    const reports = [listed(value), check('kernel', 'accept')];
    expect(next(['a'], listed(value))).toEqual([]);
    expect(decide(after(...reports), reports)).toMatchObject({ verdict: 'couldnt_finish', reason });
  });

  it('couldn’t finish when an item fails, and runs nothing that needs it', () => {
    const failedItem = made(0, { end: exited(1), outputs: [] });
    expect(next(['a', 'c-0'], listed(items), failedItem)).toEqual([]);
    expect(decide(after(listed(items)), [listed(items), failedItem]).verdict).toBe('couldnt_finish');
  });

  it('refuses a list without its value, and a value where none belongs', () => {
    const bare = { ...listed(items), outputs: [{ name: 'items', sha256: sha, bytes: 9 }] };
    expect(problem(after(), 'a', [], [bare])).toContain('outputs it may not have');
    const extra = made(0, { outputs: [{ name: 'out', sha256: sha, bytes: 1, value: 1 }] });
    expect(problem(after(listed(items)), 'c-0', [listed(items)], [extra])).toContain('outputs it may not have');
    expect(problem(after(listed(items)), 'c-0', [listed(items)], [made(1)])).toContain('unknown step');
  });

  it('never gets stuck: whatever is reported, something can run or the run can be decided', () => {
    const anyList = fc.oneof(
      fc.constant('x'),
      fc.array(fc.record({ needs: fc.uniqueArray(fc.integer({ min: 0, max: 2 }), { maxLength: 2 }) }), {
        maxLength: 4,
      }),
    );
    fc.assert(
      fc.property(anyList, fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }), (value, ok) => {
        const reports: StepReport[] = [];
        const over: string[] = [];
        for (let round = 0; round < 20; round++) {
          const groups = nextGroups(plan(entryPoint, reports), reports, over, over);
          if (groups.length === 0) {
            const { verdict } = decide(plan(entryPoint, reports), reports);
            const full =
              reports.length === plan(entryPoint, reports).steps.length && ok.slice(0, reports.length).every(Boolean);
            expect(verdict === 'passed').toBe(full && Array.isArray(value) && !plan(entryPoint, reports).error);
            return;
          }
          for (const g of groups) {
            over.push(g);
            for (const s of plan(entryPoint, reports).steps.filter((x) => x.group === g)) {
              const good = ok[reports.length % ok.length];
              if (s.name === 'list')
                reports.push(good ? listed(value) : { ...listed(value), end: exited(1), outputs: [] });
              else if (s.check) reports.push(check(s.name, good ? 'accept' : 'decline'));
              else reports.push(made(s.item!.index, good ? {} : { end: exited(1), outputs: [] }));
            }
          }
        }
        throw new Error('never ended');
      }),
      { numRuns: 500 },
    );
  });
});

describe('what a node says it has (#23)', () => {
  const hash = (i: number) => i.toString(16).padStart(64, '0');

  it('is nothing when it says nothing, or nothing that can be read', () => {
    for (const body of [null, undefined, {}, 'x', [], { images: 'all', trees: { a: 1 } }]) {
      expect(heldOf(body)).toEqual({ images: [], trees: [] });
    }
  });

  it('keeps hashes only, each once, in its order, and at most so many', () => {
    const images = [hash(2), 'A'.repeat(64), hash(1), 3, hash(2), '../x'];
    expect(heldOf({ images }).images).toEqual([hash(2), hash(1)]);
    const many = Array.from({ length: 1000 }, (_, i) => hash(i));
    expect(heldOf({ images: many, trees: many })).toEqual({
      images: many.slice(0, MAX_HELD_IMAGES),
      trees: many.slice(0, MAX_HELD_TREES),
    });
  });

  it('looks at only the first so many entries, so a long list costs no more', () => {
    const junkFirst = [...Array.from({ length: MAX_HELD_IMAGES }, () => 'x'), hash(1)];
    expect(heldOf({ images: junkFirst }).images).toEqual([]);
    const flood = { images: Array.from({ length: 1_000_000 }, () => 'x'), trees: [hash(2)] };
    expect(heldOf(flood)).toEqual({ images: [], trees: [hash(2)] });
  });

  it('publishes the same limits the Worker keeps', () => {
    const many = Array.from({ length: MAX_HELD_IMAGES + 1 }, (_, i) => hash(i));
    expect(LeaseRequest.safeParse({ images: many }).success).toBe(false);
    expect(LeaseRequest.safeParse({ images: many.slice(1), trees: [] }).success).toBe(true);
  });
});

it('keeps acceptance messages only when all checks pass', () => {
  const message = 'Submitted answers — answer = 6';
  const answers = check('kernel', 'accept', { verdict: { status: 'accept', reason: 'ok', message } });
  expect(run(build(), answers, check('nanoda', 'accept'))).toEqual({ verdict: 'passed', reason: 'ok', message });
  expect(run(build(), answers, check('nanoda', 'reject'))).toEqual({
    verdict: 'rejected',
    reason: 'nanoda_reject',
    message: '',
  });
});

describe('F-313-AC1: a failed step of submitted code says why, with the end of its log', () => {
  const tail = 'no module WindFireConfinement.Proof';
  // The build runs submitted code; the checks don't.
  const untrusted = plan(
    Manifest.parse({
      ...raw(),
      entrypoints: {
        verify: {
          ...raw().entrypoints.verify,
          steps: raw().entrypoints.verify.steps.map((s) => (s.name === 'build' ? { ...s, untrusted: true } : s)),
        },
      },
    }).entrypoints.verify,
    [],
  );
  const failed = (over: Partial<StepReport>): KeptReport[] => [{ ...build({ outputs: [], ...over }), tail }];

  it('rejects a failed build with the end of its log after the words, on lines of their own', () =>
    expect(decide(untrusted, failed({ end: exited(1) }))).toEqual({
      verdict: 'rejected',
      reason: 'build_failed',
      message: `Step "build" failed. The end of its log:\n${tail}`,
    }));

  it("couldn't finish, with the end of its log, when it didn't fail on its own or reached a limit", () => {
    expect(decide(untrusted, failed({ end: exited(137) }))).toEqual({
      verdict: 'couldnt_finish',
      reason: 'verifier_error',
      message: `Step "build" failed. The end of its log:\n${tail}`,
    });
    expect(decide(untrusted, failed({ end: { kind: 'limit', limit: 'time' } }))).toEqual({
      verdict: 'couldnt_finish',
      reason: 'timeout',
      message: `Step "build" reached its time limit. The end of its log:\n${tail}`,
    });
  });

  it('says what it said before without one', () => {
    expect(rejection(untrusted, [build({ end: exited(1), outputs: [] })])?.message).toBe('Step "build" failed.');
    expect(decide(untrusted, [build({ end: exited(137), outputs: [] })]).message).toBe('Step "build" failed.');
  });

  it('never takes one into a verdict that a step which ended well, or a check, decides', () => {
    const reports: KeptReport[] = [
      { ...build(), tail },
      check('kernel', 'decline', { end: exited(0) }),
      check('nanoda', 'accept'),
    ];
    expect(decide(untrusted, reports)).toEqual({ verdict: 'couldnt_finish', reason: 'kernel_decline', message: '' });
  });
});
