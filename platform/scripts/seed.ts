import { indexSearchDocuments } from '@/server/search-index';
/**
 * Fills the database with semi-realistic fake data, for development and demos:
 *
 *   npm run db:seed              into an empty database
 *   npm run db:seed -- --reset   wipes every table first
 *
 * Also creates two accounts to test with (`seed-accounts.ts`), a trader and
 * an admin, which sign in at `/sign-in` with their email and password, and
 * prints an API token for each. The password, the same for both, is
 * `SEED_DEV_PASSWORD`, or `1234`. The admin is one through its account's
 * `is_admin`. It is also the platform's own account,
 * @qedmarket, shown with the official tick (#78).
 *
 * Everything goes through the same server functions the API uses (accounts,
 * challenges, the engine, submissions, verification, comments), so the data
 * obeys every invariant real data does. Only `spreadHistory` writes directly:
 * it moves timestamps into the past so charts and threads look lived-in.
 * Random choices come from a fixed seed, so every run gives the same data.
 *
 * **When you add a feature, add a step here** that gives it data, so a fresh
 * `db:seed` always shows the whole platform (platform/AGENTS.md).
 *
 * Refuses to run with NODE_ENV=production unless `--allow-production` is given.
 */
import 'dotenv/config';
import { createHash } from 'node:crypto';
import { asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { getDb, getPool } from '@/db';
import {
  accounts,
  comments as commentRows,
  institutionLogos,
  invites,
  marketMails,
  markets,
  problemParticipants,
  problems,
  outcomes,
  settings as settingRows,
  submissions,
  transfers,
  type Account,
  type Challenge,
  type Verifier,
  verifiers,
} from '@/db/schema';
import { runs } from '@/db/verify-schema';
import { credit } from '@/server/ledger';
import type { SubmissionLocator } from '@/lib/locators';
import { unitsToMicro } from '@/lib/money';
import { commentPath, problemPath } from '@/lib/paths';
import { modulePath } from '@/lib/statement';
import { TERMS_VERSION } from '@/lib/terms';
import { acceptTerms, createAccount, setPlatformAccount } from '@/server/accounts';
import { banAccount } from '@/server/bans';
import { completeDeletion } from '@/server/deletion';
import { changeHandle } from '@/server/handles';
import { recordParticipants } from '@/server/participants';
import { setProfileLinks } from '@/server/profile-links';
import { pageUrl } from '@/server/site';
import { createChallenge, createVerifier } from '@/server/challenges';
import { setDeprecated } from '@/server/verifier-deprecation';
import { postComment, react, removeComment, vote } from '@/server/comments';
import { REACTIONS } from '@/lib/reactions';
import { SEED_ACCOUNTS, upsertSeedAccount } from './seed-accounts';
import { THIRD_PARTY_VERIFIER } from './seed-third-party';
import { setMarketFade } from '@/server/book-fade';
import { createMarket, marketCollateralMicro, trade, treasuryAccount } from '@/server/engine';
import { placeLimitOrder } from '@/server/limit-orders';
import { follow } from '@/server/follows';
import { setProblemTags } from '@/server/problems';
import { countedLines, fakeReadme, fakeSnapshotter, setSnapshotter } from '@/server/snapshots';
import { storeFromSpec } from '@/server/snapshots/store';
import { subjectOf } from '@/server/compute/submission';
import { pause, voidIt } from '@/server/market-admin';
import { requestUpload, setExportStore } from '@/server/exports';
import { copySubmission, createExportSubmission, createSubmission } from '@/server/submissions';
import { sendableMicro, sendTransfer } from '@/server/transfers';
import { DEFAULT_MARKET_MAKER_KEY, updateSettings } from '@/server/settings';
import { TRANSFER_MIN_MICRO, TRANSFERS_ENABLED } from '@/lib/transfer-limits';
import { mintToken } from '@/server/tokens';
import { archives, cloudSpend, images, jobs, nodes, outbox } from '@/db/verify-schema';
import { digestOf, imagesOf } from '@/server/compute/images';
import { lease, monthOf, recordCloudSpend } from '@/server/compute/queue';
import { settleDue } from '@/server/verification/outcome';
import { decide, standIn, standInWithExports, type MadeUp } from './stand-in';

const db = getDb();
const DAY = 86_400_000;
const has = (flag: string) => process.argv.includes(`--${flag}`);

// -- deterministic randomness --------------------------------------------------

let state = 0x5eed;
/** mulberry32: small, fast, and the same sequence every run. */
function random(): number {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
}
const between = (lo: number, hi: number) => lo + Math.floor(random() * (hi - lo + 1));
const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
/** A shuffled copy (Fisher–Yates). */
function shuffle<T>(items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Locator fields derived from a name: stable, well-formed, and fake. */
const sha1 = (s: string) => createHash('sha1').update(s).digest('hex');
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/**
 * The repository the made-up challenges say they come from, at a commit of it that exists (#227). It used to be
 * theproofnetwork/challenges, which is gone: every link of a seeded market's contract to the original gave 404. Now
 * the repository and commit links open. The seed's Lean modules are made up and exist only in the fake copy, so a
 * link to one of their files on GitHub still has nothing to show.
 */
const CHALLENGE_REPO = {
  repoUrl: 'https://github.com/theproofnetwork/open-problems',
  commit: '70106dca090caede45d8753e4d14261b0efa149a',
};

// -- the data ------------------------------------------------------------------

const PEOPLE = [
  ['emmy', 'Emmy N.'],
  ['sophie-g', 'Sophie Germain'],
  ['kurt', 'Kurt G.'],
  ['ada', 'Ada L.'],
  ['srini', 'S. Ramanujan'],
  ['paul-e', 'Paul E.'],
  ['grace', 'Grace H.'],
  ['terry-t', 'Terry T.'],
] as const;
const BOTS = [
  ['prover-bot', 'Prover Bot'],
  ['market-maker-7', 'MM-7 (agent)'],
] as const;

interface ChallengeSeed {
  slug: string;
  title: string;
  description: string;
  module: string;
  theorem: string;
  holes?: string;
  /** How the crowd leans: the chance a trade buys YES. */
  yesLean: number;
  /**
   * A real repository and commit, so the market page can show the statement's
   * Lean source. Without it, the made-up repository (`CHALLENGE_REPO`).
   */
  git?: { repoUrl: string; commit: string };
  /** Without `git`: the module's Lean file, kept by the fake snapshot, so the statement shows and is searchable. */
  lean?: string;
}

/** A module of the fake repository that no challenge names: the definitions the Collatz statement imports (#227). */
const COLLATZ_DEFS = {
  module: 'Challenges.CollatzDefs',
  lean: `namespace Challenges.CollatzDefs

/-- One step of the Collatz map: halve an even number, send an odd \`n\` to \`3n + 1\`. -/
def step (n : ℕ) : ℕ := if n % 2 = 0 then n / 2 else 3 * n + 1

end Challenges.CollatzDefs
`,
};

const CHALLENGES: ChallengeSeed[] = [
  {
    slug: 'collatz',
    title: 'The Collatz conjecture',
    description:
      'For every $n \\ge 1$, iterating $n \\mapsto n/2$ (even) and $n \\mapsto 3n+1$ (odd) eventually reaches $1$.\n\nStated in Lean as `∀ n ≥ 1, ∃ k, collatz^[k] n = 1`.',
    module: 'Challenges.Collatz',
    theorem: 'Challenges.Collatz.collatz',
    yesLean: 0.25,
    // Imports its own definitions, as the Prove2Me entries of open-problems do: the statement box links
    // `Challenges.CollatzDefs`, a file of the copy (`COLLATZ_DEFS`), and leaves `Mathlib.Tactic` plain (#227).
    lean: `import Mathlib.Tactic
import Challenges.CollatzDefs

namespace Challenges.Collatz

open Challenges.CollatzDefs

/-- Every positive number reaches 1 when the Collatz map is iterated. -/
theorem collatz (n : ℕ) (hn : 1 ≤ n) : ∃ k, step^[k] n = 1 := sorry

end Challenges.Collatz
`,
  },
  {
    slug: 'twin-primes',
    title: 'Infinitely many twin primes',
    description: 'There are infinitely many primes $p$ such that $p + 2$ is also prime.',
    module: 'Challenges.TwinPrimes',
    theorem: 'Challenges.TwinPrimes.infinite',
    yesLean: 0.3,
    lean: `namespace Challenges.TwinPrimes

/-- The twin prime conjecture: the set of primes \`p\` such that \`p + 2\` is prime is infinite. -/
theorem infinite : {p : ℕ | p.Prime ∧ (p + 2).Prime}.Infinite := sorry

end Challenges.TwinPrimes
`,
  },
  {
    slug: 'erdos-straus',
    title: 'The Erdős–Straus conjecture',
    description:
      'For every integer $n \\ge 2$ there are positive integers $x, y, z$ with $\\frac{4}{n} = \\frac1x + \\frac1y + \\frac1z$.',
    module: 'Challenges.ErdosStraus',
    theorem: 'Challenges.ErdosStraus.erdos_straus',
    yesLean: 0.35,
    lean: `namespace Challenges.ErdosStraus

/-- \`4 / n\` is a sum of three unit fractions for every \`n ≥ 2\`. -/
theorem erdos_straus (n : ℕ) (hn : 2 ≤ n) :
    ∃ x y z : ℕ, 0 < x ∧ 0 < y ∧ 0 < z ∧ (4 : ℚ) / n = 1 / x + 1 / y + 1 / z := sorry

end Challenges.ErdosStraus
`,
  },
  {
    slug: 'sqrt-two-irrational',
    title: '√2 is irrational',
    description:
      'There are no integers $p, q$ with $q \\neq 0$ and $p^2 = 2q^2$. A warm-up: expect it to be proved quickly.',
    module: 'Mathlib.NumberTheory.Real.Irrational',
    theorem: 'irrational_sqrt_two',
    yesLean: 0.85,
    git: {
      repoUrl: 'https://github.com/leanprover-community/mathlib4',
      commit: 'a495318fed6482b3c90df686de5131b46a70fd5b',
    },
  },
  {
    slug: 'sum-of-odds',
    title: 'The sum of the first n odd numbers is n²',
    description: '$\\sum_{i=0}^{n-1} (2i+1) = n^2$ for every natural number $n$.',
    module: 'Challenges.SumOfOdds',
    theorem: 'Challenges.SumOfOdds.sum_odds',
    yesLean: 0.9,
    lean: `namespace Challenges.SumOfOdds

/-- Adding up the first \`n\` odd numbers gives a perfect square. -/
theorem sum_odds (n : ℕ) : ∑ i ∈ Finset.range n, (2 * i + 1) = n ^ 2 := sorry

end Challenges.SumOfOdds
`,
  },
  {
    slug: 'lonely-runner-8',
    title: 'The lonely runner conjecture for 8 runners',
    description:
      'Eight runners with distinct constant speeds on a unit circular track: each one is, at some time, at distance at least $1/8$ from all the others. Known up to seven runners.',
    module: 'Challenges.LonelyRunner',
    theorem: 'Challenges.LonelyRunner.eight',
    yesLean: 0.45,
    lean: `namespace Challenges.LonelyRunner

/-- Eight runners with distinct speeds: each is, at some time, at least \`1/8\` around the track from every other. -/
theorem eight (v : Fin 8 → ℝ) (hv : Function.Injective v) (i : Fin 8) :
    ∃ t : ℝ, ∀ j ≠ i, (1 / 8 : ℝ) ≤ ‖((t * (v i - v j) : ℝ) : AddCircle (1 : ℝ))‖ := sorry

end Challenges.LonelyRunner
`,
  },
  {
    slug: 'goldbach-small',
    title: 'Goldbach up to 10⁶',
    description:
      'Every even number $4 \\le n \\le 10^6$ is a sum of two primes. Decidable, but the proof has to be checked efficiently.',
    module: 'Challenges.GoldbachSmall',
    theorem: 'Challenges.GoldbachSmall.goldbach_le_million',
    yesLean: 0.7,
    lean: `namespace Challenges.GoldbachSmall

/-- Goldbach's conjecture for every even number from 4 up to a million. -/
theorem goldbach_le_million : ∀ n ∈ Finset.Icc 4 1000000, Even n → ∃ p q, p.Prime ∧ q.Prime ∧ p + q = n := sorry

end Challenges.GoldbachSmall
`,
  },
  {
    slug: 'flt-three-counterexample',
    title: 'A counterexample to Fermat for n = 3',
    description:
      'There are positive integers with $a^3 + b^3 = c^3$. (Euler proved there are none; this market was due and resolved NO.)',
    module: 'Challenges.FermatThree',
    theorem: 'Challenges.FermatThree.counterexample',
    yesLean: 0.05,
    lean: `namespace Challenges.FermatThree

/-- Positive cubes \`a³ + b³ = c³\`: a counterexample to Fermat's Last Theorem for exponent 3. -/
theorem counterexample : ∃ a b c : ℕ, 0 < a ∧ 0 < b ∧ 0 < c ∧ a ^ 3 + b ^ 3 = c ^ 3 := sorry

end Challenges.FermatThree
`,
  },
  {
    slug: 'least-square',
    title: 'What is the least natural number whose square is at least 20?',
    description:
      'Give an explicit natural number and prove that its square is at least 20 and that it is the least such number.',
    module: 'Challenges.LeastSquare',
    theorem: 'Challenges.LeastSquare.target',
    holes: 'Challenges.LeastSquare.answer',
    yesLean: 0.9,
    lean: `namespace Challenges.LeastSquare

def answer : Nat := sorry

theorem target : 20 ≤ answer * answer ∧ ∀ n : Nat, 20 ≤ n * n → answer ≤ n := sorry

end Challenges.LeastSquare
`,
  },
];

const COMMENTS = [
  'Has anyone tried formalising the known partial results first? That might be the realistic path.',
  'I think the market is underpricing this. The Mathlib API for this area improved a lot recently.',
  'The statement in the challenge repo looks right to me; checked it against the paper.',
  'Selling here. A full proof by the due date seems very unlikely.',
  'Is `Nat.find` allowed? The axiom list only mentions `propext`, `Classical.choice` and `Quot.sound`.',
  '@prover-bot is your submission using `native_decide`? That would be rejected.',
  'Bought YES. There is a preprint that claims a reduction to a finite computation.',
  'The verifier rejected my first attempt for a changed statement. Careful with implicit arguments.',
  'Interesting that the price barely moved after the rejected submission.',
  'Wouldn’t a longer due date make more sense for this one?',
];
const REPLIES = [
  'Agreed.',
  'Not sure. The hard part is still open.',
  'Good catch, thanks!',
  'The leanvfy docs say it isn’t, so it would be rejected.',
  'I’d take the other side of that at these prices.',
];

// -- steps -----------------------------------------------------------------------

async function reset() {
  await db.execute(sql`
    truncate table
      verify.outbox, verify.results, verify.steps, verify.jobs, verify.run_fetches, verify.runs, verify.usage_entries, verify.wallets, verify.fetch_usage,
      verify.nodes, verify.archives, verify.images, verify.cloud_spend,
      events, rate_limit_buckets, market_mail_items, market_mail_deliveries, market_mails, follows, comment_reactions, comment_votes, comment_mentions, comments, verification_evidence, submissions,
      ledger_entries, transfers, positions, orders, outcomes, markets, problems, challenges, verifiers, accounts,
      institution_logos, invites, apikey, session, account, verification, "user"
    restart identity cascade
  `);
}

async function seedAccounts() {
  const people: Account[] = [];
  for (const [handle, displayName] of PEOPLE) people.push(await createAccount({ handle, displayName }, db));
  const bots: Account[] = [];
  for (const [handle, displayName] of BOTS) {
    bots.push(await createAccount({ handle, displayName, isBot: true, grantMicro: unitsToMicro(5000) }, db));
  }
  return { people, bots, traders: [...people, ...bots] };
}

async function seedDevAccounts() {
  const password = process.env.SEED_DEV_PASSWORD || '1234';
  // The trader agreed to the terms in force; the admin only to an older version, so it is asked again (#103).
  const dev = await acceptTerms(
    await upsertSeedAccount('dev', password, db),
    { version: TERMS_VERSION, how: 'confirm' },
    db,
  );
  // The admin is also the platform's own account, @qedmarket with the official tick (#78).
  const admin = await setPlatformAccount(
    await acceptTerms(
      await upsertSeedAccount('admin', password, db),
      { version: '2026-01-01-draft', how: 'confirm' },
      db,
    ),
    db,
  );
  // As the migration does for the real one: no limit on its open runs (#249).
  await db.update(accounts).set({ maxOpenRuns: null }).where(eq(accounts.id, admin.id));
  // A trader who sees the problem page in the pro layout (#211).
  const pro = await acceptTerms(
    await upsertSeedAccount('pro', password, db),
    { version: TERMS_VERSION, how: 'confirm' },
    db,
  );
  await db.update(accounts).set({ proLayout: true }).where(eq(accounts.id, pro.id));
  // One link of each site on the dev account's profile, shown as not verified (#371).
  await setProfileLinks(
    dev.id,
    {
      github: 'octocat',
      orcid: '0000-0002-1825-0097',
      x: 'dev_example',
      bluesky: 'dev.bsky.social',
      mastodon: 'dev@mastodon.social',
      linkedin: 'dev-example',
      website: 'https://example.org/dev',
    },
    db,
  );
  const devToken = (await mintToken({ account: dev, name: 'seed', scopes: ['read', 'trade'] })).token;
  const adminToken = (await mintToken({ account: admin, name: 'seed', scopes: ['read', 'trade', 'admin'] })).token;
  return { dev, admin, password, devToken, adminToken };
}

/** What the Lean verifier (theproofnetwork/lean-verifier, `src`) checks, as its page says it (#78). */
const LEAN_DESCRIPTION =
  'Checks a Lean 4 proof of the challenge’s theorem, with any Mathlib and dependencies that build with its Lean version. ' +
  'The statement must be unchanged, the proof may use only the standard axioms (propext, Quot.sound, ' +
  'Classical.choice), and three kernels (Lean’s own, nanoda and eink0rn) must each accept it.';

async function seedVerifier(admin: Account): Promise<Verifier> {
  const repoUrl = 'https://github.com/theproofnetwork/lean-verifier';
  // Nothing copies the stand-in's image here: as copied, or the verifier takes no submissions (issue #82).
  for (const name of imagesOf(standIn)) {
    await db
      .insert(images)
      .values({ digest: digestOf(name), name, status: 'done', createdAt: new Date() })
      .onConflictDoUpdate({ target: images.digest, set: { status: 'done', error: null } });
  }
  const lean = (commit: string, versions: Record<string, string>) => ({
    name: 'Lean 4 + Mathlib',
    description: LEAN_DESCRIPTION,
    locator: {
      git: { repoUrl, commit: sha1(commit), sha256: sha256(commit) },
      folder: 'src',
      // The name of the real image (`lean-build`, as PRODUCTION.md registers it), with a made-up digest (#227).
      image: `ghcr.io/theproofnetwork/lean-build@sha256:${sha256(`image:${commit}`)}`,
    },
    manifest: standIn,
    createdBy: admin.id,
    // Ours, checked and maintained by the platform (issue #77).
    official: true,
    // What it checks with at its commit, as the admin declares it (issue #79).
    versions,
  });
  // An earlier version of it, from the same folder at an older commit: the verifier's page lists it under "Other
  // versions" (#78).
  const earlier = await createVerifier({ ...lean('verifier:lean:v4.21', { lean: 'v4.21.0' }), slug: 'lean-v4-21' }, db);
  await db
    .update(verifiers)
    .set({ createdAt: new Date(Date.now() - 120 * DAY) })
    .where(eq(verifiers.id, earlier.id));
  // The Git entry point has dependent steps so a queued submission shows the graph (#380).
  const verify = standInWithExports.entrypoints.verify;
  const [judge] = verify.steps;
  const manifest = {
    ...standInWithExports,
    parameters: {
      ...standInWithExports.parameters,
      challenge: {
        ...standInWithExports.parameters.challenge,
        fields: {
          ...standInWithExports.parameters.challenge.fields,
          holes: {
            type: 'string' as const,
            label: 'Answer holes',
            format: 'text' as const,
            optional: true,
            maxLength: 2000,
          },
        },
      },
    },
    entrypoints: {
      ...standInWithExports.entrypoints,
      verify: {
        ...verify,
        steps: [
          {
            ...judge,
            name: 'prepare',
            check: false,
            outputs: [{ name: 'source', maxBytes: 1000, grows: false, json: false, tree: false }],
          },
          { ...judge, inputs: ['job.challenge', 'prepare.source'] },
        ],
      },
    },
  };
  // The current one also takes uploaded exports (issue #33), as the Lean verifier does.
  const current = await createVerifier(
    { ...lean('verifier:lean', { lean: 'v4.34.0-rc2' }), manifest, slug: 'lean' },
    db,
  );
  // The earlier one is deprecated for it (issue #154): no new challenges or markets on it.
  await setDeprecated(
    earlier.id,
    { reason: 'Replaced by a newer version.', successorId: current.id },
    admin.id,
    db,
    new Date(Date.now() - 30 * DAY),
  );
  return current;
}

async function seedChallenges(creators: Account[], verifierId: string) {
  const out = new Map<string, { challenge: Challenge; seed: ChallengeSeed }>();
  for (const seed of CHALLENGES) {
    const { challenge } = await createChallenge(
      {
        title: seed.title,
        description: seed.description,
        slug: seed.slug,
        verifierId,
        locator: {
          git: {
            repoUrl: seed.git?.repoUrl ?? CHALLENGE_REPO.repoUrl,
            commit: seed.git?.commit ?? CHALLENGE_REPO.commit,
          },
          params: { module: seed.module, theorem: seed.theorem, ...(seed.holes ? { holes: seed.holes } : {}) },
        },
        createdBy: pick(creators).id,
      },
      db,
    );
    out.set(seed.slug, { challenge, seed });
  }
  return out;
}

/** Tags for the problems of the challenges above, by challenge slug (`lib/tags.ts`). */
const TAGS: Record<string, string[]> = {
  collatz: ['open problem', 'number theory', 'dynamics'],
  'twin-primes': ['open problem', 'number theory', 'primes', 'hilbert problem', 'landau problem'],
  'erdos-straus': ['open problem', 'number theory', 'erdős problem'],
  'sqrt-two-irrational': ['classic', 'number theory'],
  'sum-of-odds': ['classic', 'warm up'],
  'lonely-runner-8': ['open problem', 'combinatorics'],
  'goldbach-small': ['number theory', 'primes', 'landau problem'],
  'flt-three-counterexample': ['number theory', 'fermat'],
};

/** Tags every seeded problem, as its creator would through `PUT /problems/{id}/tags`. */
async function seedTags(all: SeededMarket[]): Promise<number> {
  const done = new Set<string>();
  for (const m of all) {
    const tags = TAGS[m.challengeSlug];
    if (!tags || done.has(m.problemId)) continue;
    done.add(m.problemId);
    await setProblemTags(m.problemId, tags, db);
  }
  return done.size;
}

interface SeededMarket {
  id: string;
  problemId: string;
  slug: string;
  challengeSlug: string;
  yesLean: number;
  yesId: string;
  noId: string;
  /** Past its due date when seeded: no trades, resolved by settleDue. */
  due: boolean;
  /**
   * Ran out of time: traded while open, then moved past its due date by
   * `closeMarkets`, with a submission still waiting for a verdict, so it is
   * closed rather than resolved. Days since it closed.
   */
  closedDaysAgo?: number;
  /** With `closedDaysAgo`: nothing proved by then, so it resolves NO (`expireMarkets`). */
  expired?: boolean;
  /** With `closedDaysAgo`: its submission couldn't finish, so it waits 2 days to be submitted again (issue #85). */
  held?: boolean;
  /** With `closedDaysAgo`: its submission stalled, for an admin to retry or give up on (issue #109). */
  stalled?: boolean;
}

async function seedMarkets(
  challenges: Awaited<ReturnType<typeof seedChallenges>>,
  verifier: Verifier,
  creators: Account[],
) {
  const now = Date.now();
  // Closed ones are created due in 30 days, so they can be traded, and closed after.
  // `closedDaysAgo`: traded while open, then moved past its due date. By default it is left closed, waiting for a
  // verdict; with 'no', every proof made in time was rejected, so it resolves NO; with 'held', its proof couldn't
  // finish; with 'stalled', its proof stalled. Each waiting one is on a challenge of its own, so their submissions
  // don't count for each other.
  const specs: Array<[slug: string, dueInDays: number, closedDaysAgo?: number, ending?: 'no' | 'held' | 'stalled']> = [
    // Several due dates on one challenge: markets of one problem, picked in its page's trade box.
    ['collatz', 365],
    ['collatz', 5 * 365],
    ['collatz', 3 * 365],
    ['twin-primes', 2 * 365],
    ['erdos-straus', 540],
    ['sqrt-two-irrational', 30],
    ['sum-of-odds', 14],
    ['lonely-runner-8', 200],
    ['goldbach-small', 60],
    ['flt-three-counterexample', -3],
    // Past its due date, its proof stalled: it holds the market until an admin retries it or gives up (issue #109).
    ['twin-primes', 30, 4, 'stalled'],
    // Past its due date, its proof couldn't finish a day ago: it may be submitted again for 2 days from then, and the
    // market waits (admins are told; issue #85).
    ['erdos-straus', 30, 12, 'held'],
    // Ran out of time: traded, a proof rejected, nobody proved it by the due date.
    ['twin-primes', 31, 20, 'no'],
    // Due soon, so the countdown shows: a clock ticking down, and a market in its last day.
    ['erdos-straus', 50 / (24 * 60)],
    ['goldbach-small', 0.5],
    ['goldbach-small', 7],
    // Solved: the passing submission resolves both of these YES.
    ['sum-of-odds', 7],
    ['least-square', 14],
  ];
  // A later due date gives a proof more time, so the crowd leans further towards YES on it.
  const later = (slug: string, days: number) =>
    specs.filter(([s, d, closed]) => s === slug && closed === undefined && d > days).length;
  const out: SeededMarket[] = [];
  for (const [slug, days, closedDaysAgo, ending] of specs) {
    const { challenge, seed } = challenges.get(slug)!;
    const due = days < 0;
    // Named after the due date it will have once closed.
    const closedSlug =
      closedDaysAgo === undefined
        ? undefined
        : `${slug}-${new Date(now - closedDaysAgo * DAY).toISOString().slice(0, 10)}`;
    const created = await createMarket(
      {
        challengeId: challenge.id,
        verifierId: verifier.id,
        creatorId: pick(creators).id,
        dueAt: new Date(now + days * DAY),
        slug: closedSlug,
        // One deeper market, for the Depth line and the forecast's weights to differ (issue #386).
        collateralMicro: slug === 'collatz' && days === 3 * 365 ? unitsToMicro(300) : undefined,
        // A market already past its due date was opened before it.
        now: due ? new Date(now + (days - 60) * DAY) : undefined,
      },
      db,
    );
    const rows = await db.select().from(outcomes).where(eq(outcomes.marketId, created.marketId));
    out.push({
      id: created.marketId,
      problemId: created.problemId,
      slug: created.slug,
      challengeSlug: slug,
      yesLean: closedDaysAgo === undefined ? Math.max(0.05, seed.yesLean - 0.2 * later(slug, days)) : seed.yesLean,
      yesId: rows.find((o) => o.label === 'yes')!.id,
      noId: rows.find((o) => o.label === 'no')!.id,
      due,
      closedDaysAgo,
      expired: ending === 'no',
      held: ending === 'held',
      stalled: ending === 'stalled',
    });
  }
  return out;
}

async function seedTrades(open: SeededMarket[], traders: Account[]) {
  let count = 0;
  for (const market of open) {
    const n = between(12, 40);
    for (let i = 0; i < n; i++) {
      const trader = pick(traders);
      const outcomeId = random() < market.yesLean ? market.yesId : market.noId;
      const shares = unitsToMicro(between(2, 40));
      try {
        await trade(
          trader.id,
          market.id,
          outcomeId,
          shares,
          unitsToMicro(1000),
          null,
          db,
          random() < 0.3 ? 'api' : 'web',
        );
        count++;
      } catch {
        // Out of credits, for instance: skip it, as a real trader would.
      }
    }
  }
  return count;
}

/**
 * The trade fee and the creator's share of it (issue #408): set as an admin does, so that the change is in the event log,
 * a market opened under them (it keeps the share), and a few trades in it, so the fee is on its orders and in its pot and
 * the trade box quotes it. A step of its own, after the others, so every market before it is what it was without fees.
 * No random draws.
 */
async function seedFees(
  challenges: Awaited<ReturnType<typeof seedChallenges>>,
  verifier: Verifier,
  admin: Account,
  traders: Account[],
) {
  await updateSettings({ tradeFeeBps: 100, creatorFeeShareBps: 2500 }, admin, db);
  const { challenge } = challenges.get('collatz')!;
  const created = await createMarket(
    {
      challengeId: challenge.id,
      verifierId: verifier.id,
      creatorId: traders[0].id,
      dueAt: new Date(Date.now() + 400 * DAY),
      collateralMicro: unitsToMicro(200),
    },
    db,
  );
  const rows = await db.select().from(outcomes).where(eq(outcomes.marketId, created.marketId));
  const yes = rows.find((o) => o.label === 'yes')!.id;
  const no = rows.find((o) => o.label === 'no')!.id;
  const plan: Array<[outcomeId: string, units: number]> = [
    [yes, 20],
    [no, 8],
    [yes, 35],
    [yes, -10],
  ];
  let count = 0;
  for (const [i, [outcomeId, units]] of plan.entries()) {
    await trade(
      traders[1 + (i % 3)].id,
      created.marketId,
      outcomeId,
      unitsToMicro(units),
      unitsToMicro(1000),
      null,
      db,
    );
    count++;
  }
  return count;
}

/**
 * Book markets (#219): two markets whose maker is the book, on two problems of their own. The first has market orders and
 * other people's open limit orders on both sides, so the depth view, the open orders of whoever signs in as one of them, and
 * the limit form have something to show. The second has deep real orders on both sides of its price and the fade set to
 * act at once, so the market maker's levels near the price are pulled (`makerState` is `faded`). No random draws.
 */
async function seedBook(
  challenges: Awaited<ReturnType<typeof seedChallenges>>,
  verifier: Verifier,
  admin: Account,
  traders: Account[],
  dev: Account,
) {
  const keys = [...challenges.keys()].filter((k) => k !== 'collatz');
  const open = async (key: string, collateral: number) => {
    const created = await createMarket(
      {
        challengeId: challenges.get(key)!.challenge.id,
        verifierId: verifier.id,
        creatorId: admin.id,
        dueAt: new Date(Date.now() + 300 * DAY),
        collateralMicro: unitsToMicro(collateral),
        maker: 'book',
      },
      db,
    );
    const rows = await db.select().from(outcomes).where(eq(outcomes.marketId, created.marketId));
    return {
      id: created.marketId,
      yes: rows.find((o) => o.label === 'yes')!.id,
      no: rows.find((o) => o.label === 'no')!.id,
    };
  };
  const rest = (
    who: Account,
    marketId: string,
    outcome: 'yes' | 'no',
    side: 'buy' | 'sell',
    shares: number,
    level: number,
  ) =>
    placeLimitOrder(
      {
        accountId: who.id,
        marketId,
        outcome,
        side,
        sharesMicro: unitsToMicro(shares),
        limitLevel: level,
        idempotencyKey: null,
        via: null,
      },
      db,
    );
  const first = await open(keys[0], 100);
  await trade(traders[1].id, first.id, first.yes, unitsToMicro(30), unitsToMicro(1000), null, db);
  await trade(traders[2].id, first.id, first.no, unitsToMicro(12), unitsToMicro(1000), null, db);
  let orders = 0;
  for (const [who, outcome, level, shares] of [
    [traders[1], 'yes', 44, 40],
    [traders[2], 'yes', 41, 25],
    [traders[3], 'no', 52, 30],
    [traders[2], 'no', 58, 20],
  ] as const) {
    await rest(who, first.id, outcome, 'buy', shares, level);
    orders += 1;
  }
  // One of the dev login's own, so its Open orders section is not empty.
  await rest(dev, first.id, 'yes', 'buy', 20, 42);
  orders += 1;
  const second = await open(keys[1], 100);
  await setMarketFade(second.id, { rule: { holdMs: 0 } }, admin, db);
  for (const [who, outcome, shares] of [
    [traders[1], 'yes', 150],
    [traders[2], 'no', 150],
  ] as const) {
    await rest(who, second.id, outcome, 'buy', shares, 49);
    orders += 1;
  }
  return orders;
}

/** Traders who only trade in markets that resolve, so the ranking is long enough to fold (#78). */
const CROWD = 36;

/**
 * A crowd for the ranking (#78): {@link CROWD} more traders, each with a position in the markets that resolve (both
 * sum-of-odds markets YES, the expired twin-primes one NO), on either side and of every size, and one comment so
 * they are listed. The dev trader holds a small winning position, so it lands mid-table, with folded rows above and
 * below it. Its own sequence of numbers, so the steps after it draw what they did before.
 */
async function seedRankingCrowd(open: SeededMarket[], dev: Account) {
  const resolving = [
    ...open.filter((m) => m.challengeSlug === 'sum-of-odds').map((m) => ({ market: m, wins: 'yes' as const })),
    ...open.filter((m) => m.expired).map((m) => ({ market: m, wins: 'no' as const })),
  ];
  let count = 0;
  const place = async (who: Account, market: SeededMarket, side: 'yes' | 'no', units: number) => {
    try {
      await trade(
        who.id,
        market.id,
        side === 'yes' ? market.yesId : market.noId,
        unitsToMicro(units),
        unitsToMicro(1000),
        null,
        db,
        'web',
      );
      count++;
    } catch {
      // Out of credits: skip it.
    }
  };
  for (let i = 0; i < CROWD; i++) {
    const n = String(i + 1).padStart(2, '0');
    const trader = await createAccount({ handle: `trader-${n}`, displayName: `Trader ${i + 1}` }, db);
    for (const [k, { market, wins }] of resolving.entries()) {
      // Two in three on the winning side, by trader and market; sizes spread from 3 to 45 shares.
      const right = (i + k) % 3 !== 0;
      const side = right === (wins === 'yes') ? 'yes' : 'no';
      await place(trader, market, side, 3 + ((i * 7 + k * 11) % 43));
    }
    // Spread over the problems, so no one discussion fills with them.
    const body = i % 2 ? 'In for a few shares.' : 'Small position, mostly to follow along.';
    await postComment({ problemId: open[i % open.length].problemId, accountId: trader.id, body }, db);
  }
  await place(dev, resolving[0].market, resolving[0].wins, 6);
  return count;
}

/**
 * The dev trader holds shares in two open markets and a closed one, and
 * follows the problems of two open markets and a closed one, so the home page
 * shows its "My positions" and "Following" sections under either filter; a
 * few other traders follow problems too.
 */
async function seedFollows(open: SeededMarket[], dev: Account, traders: Account[]) {
  const live = open.filter((m) => m.closedDaysAgo === undefined);
  const closing = open.filter((m) => m.closedDaysAgo !== undefined);
  // One of each in a market that will close, so the "closed" filter shows the sections too.
  for (const market of [...live.slice(0, 2), ...closing.slice(0, 1)]) {
    await trade(dev.id, market.id, market.yesId, unitsToMicro(10), unitsToMicro(1000), null, db, 'web');
  }
  // Four NO against the first market's 10 YES (#218): four pairs are redeemed in the order, at 1 each, so the dev
  // trader's position is 6 YES and the ledger has a `redeem` pair. No random draws.
  await trade(dev.id, live[0].id, live[0].noId, unitsToMicro(4), unitsToMicro(1000), null, db, 'web');
  const followed = [...live.slice(2, 4), ...closing.slice(1, 2)];
  for (const market of followed) await follow(dev.id, market.problemId, db);
  let count = followed.length;
  for (const trader of traders.slice(0, 4)) {
    await follow(trader.id, pick(open).problemId, db);
    count++;
  }
  return count;
}

/**
 * The dev trader holds 15 YES in a market a passing proof resolves YES, and
 * 5 NO in another, so the portfolio's "Settlements" shows a payout and a loss
 * (issue #121). No random draws: the steps after it draw as before.
 */
async function seedSettlements(open: SeededMarket[], dev: Account) {
  const bySlug = (slug: string) => open.find((m) => m.challengeSlug === slug)!;
  const won = bySlug('sqrt-two-irrational');
  const lost = bySlug('sum-of-odds');
  await trade(dev.id, won.id, won.yesId, unitsToMicro(15), unitsToMicro(1000), null, db, 'web');
  await trade(dev.id, lost.id, lost.noId, unitsToMicro(5), unitsToMicro(1000), null, db, 'web');
}

/** Submissions with every kind of verdict, all made up. */
async function seedSubmissions(open: SeededMarket[], people: Account[], bots: Account[], dev: Account) {
  const bySlug = (slug: string) => open.find((m) => m.challengeSlug === slug)!;
  const solution = (who: string, n: number): SubmissionLocator => ({
    git: {
      repoUrl: `https://github.com/${who}/proofs`,
      commit: sha1(`submission:${who}:${n}`),
    },
    params: { module: 'Proofs.Main' },
  });
  const plan: Array<[market: SeededMarket, by: Account, n: number, outcome: MadeUp | 'queued']> = [
    [bySlug('sqrt-two-irrational'), people[3], 1, { verdict: 'rejected', reason: 'sorry' }],
    [bySlug('sqrt-two-irrational'), people[4], 1, { verdict: 'passed', reason: 'ok' }],
    [bySlug('sum-of-odds'), bots[0], 1, { verdict: 'passed', reason: 'ok' }],
    [
      bySlug('least-square'),
      bots[0],
      1,
      {
        verdict: 'passed',
        reason: 'ok',
        message: 'Submitted answers — Challenges.LeastSquare.answer = 5',
      },
    ],
    [bySlug('lonely-runner-8'), people[1], 1, { verdict: 'rejected', reason: 'statement_changed' }],
    [bySlug('lonely-runner-8'), bots[0], 2, { verdict: 'couldnt_finish', reason: 'timeout' }],
    [bySlug('collatz'), people[5], 1, { verdict: 'rejected', reason: 'disallowed_axiom' }],
    // Counts for every twin-primes market; `expireMarkets` dates it before the expired one's due date.
    [bySlug('twin-primes'), people[6], 1, { verdict: 'rejected', reason: 'sorry' }],
    [bySlug('goldbach-small'), people[7], 1, 'queued'],
    // The dev trader's own, one of each kind, so the pages that list submissions show theirs (#78).
    [bySlug('collatz'), dev, 1, { verdict: 'rejected', reason: 'disallowed_axiom' }],
    [bySlug('collatz'), dev, 2, { verdict: 'rejected', reason: 'sorry' }],
    [bySlug('lonely-runner-8'), dev, 1, { verdict: 'couldnt_finish', reason: 'timeout' }],
    [bySlug('goldbach-small'), dev, 1, 'queued'],
    // A run that couldn't finish because of the submission, with the end of the failed step's log (#313).
    [
      bySlug('goldbach-small'),
      dev,
      2,
      {
        verdict: 'couldnt_finish',
        reason: 'verifier_error',
        message: [
          'Step "plan" failed. The end of its log:',
          '+ /opt/px/plan /tmp/ws /tmp/overrides.json Proofs.Main /tmp/plan.json',
          'no module Proofs.Main',
        ].join('\n'),
      },
    ],
  ];

  for (const [market, by, n, outcome] of plan) {
    if (outcome === 'queued') continue;
    const made = await createSubmission({ marketId: market.id, accountId: by.id, locator: solution(by.handle, n) }, db);
    await decide(db, made.submission.id, outcome);
  }
  // Stays in the queue.
  for (const [market, by, n, outcome] of plan) {
    if (outcome === 'queued') {
      const made = await createSubmission(
        { marketId: market.id, accountId: by.id, locator: solution(by.handle, n) },
        db,
      );
      await copySubmission(made.submission.id, db);
    }
  }
  return plan.length;
}

/**
 * Proofs submitted as exports their provers built and uploaded (issue #33): the dev trader's, one judged and
 * one waiting. Nothing is uploaded: a store that only remembers what it was told stands in for R2.
 */
async function seedExports(open: SeededMarket[], dev: Account) {
  const stored = new Map<string, number>();
  const at = new Date().toISOString();
  setExportStore({
    async placeExport(accountId, sha256, bytes) {
      stored.set(`${accountId}/${sha256}`, bytes);
      const url = `https://store.invalid/uploads/exports/${accountId}/${sha256}.zst`;
      return { url, method: 'PUT', headers: {}, expiresAt: at };
    },
    async exportStored(accountId, sha256) {
      const bytes = stored.get(`${accountId}/${sha256}`);
      return bytes === undefined ? null : { bytes, uploadedAt: at };
    },
  });
  const plan: Array<[slug: string, n: number, outcome: MadeUp | 'queued', source: string | null]> = [
    ['collatz', 1, { verdict: 'rejected', reason: 'statement_mismatch' }, 'https://github.com/dev/proofs'],
    ['goldbach-small', 1, 'queued', null],
  ];
  for (const [slug, n, outcome, source] of plan) {
    const market = open.find((m) => m.challengeSlug === slug)!;
    const sha = sha256(`export:${dev.handle}:${slug}:${n}`);
    await requestUpload(dev.id, { sha256: sha, bytes: 40_000_000 + n }, db);
    const { submission } = await createExportSubmission(
      { marketId: market.id, accountId: dev.id, locator: { export: { sha256: sha }, source } },
      db,
    );
    if (outcome !== 'queued') await decide(db, submission.id, outcome);
  }
  setExportStore(null);
  return plan.length;
}

/**
 * An admin's remedies (issue #16): one market paused, with a proof submitted since that is held until it is
 * resumed, and one voided, its traders refunded. Each shows the admin's reason.
 */
async function pauseAndVoid(open: SeededMarket[], admin: Account, prover: Account) {
  const paused = open.find((m) => m.challengeSlug === 'lonely-runner-8')!;
  await pause(
    paused.id,
    admin.id,
    'Its verifier may accept proofs it should not; trading waits until that is checked.',
    db,
  );
  const locator: SubmissionLocator = {
    git: { repoUrl: `https://github.com/${prover.handle}/proofs`, commit: sha1(`submission:${prover.handle}:held`) },
    params: { module: 'Proofs.Main' },
  };
  const held = await createSubmission({ marketId: paused.id, accountId: prover.id, locator }, db);
  await copySubmission(held.submission.id, db);
  const voided = open.filter((m) => m.challengeSlug === 'collatz')[1];
  await voidIt(voided.id, admin.id, 'The challenge states an easier theorem than the conjecture.', db);
  return 2;
}

/** A discussion on every problem, longer where it has more markets. */
async function seedComments(all: SeededMarket[], traders: Account[]) {
  let count = 0;
  for (const problemId of new Set(all.map((m) => m.problemId))) {
    const markets = all.filter((m) => m.problemId === problemId);
    const n = markets.every((m) => m.due) ? 2 : between(2, 4) + markets.length;
    for (let i = 0; i < n; i++) {
      // Every fourth through the API: an agent's comment on a person's account (#262).
      const top = await postComment(
        { problemId, accountId: pick(traders).id, body: pick(COMMENTS), via: count % 4 === 0 ? 'api' : 'web' },
        db,
      );
      count++;
      // A few traders react, as on WhatsApp: one emoji each, the common ones more often.
      for (const trader of traders) {
        if (random() < 0.25) {
          const emoji = REACTIONS[Math.min(REACTIONS.length - 1, Math.floor(random() * random() * REACTIONS.length))];
          await react({ commentId: top.id, accountId: trader.id, emoji }, db);
        }
      }
      if (random() < 0.5) {
        await postComment({ problemId, accountId: pick(traders).id, body: pick(REPLIES), parentId: top.id }, db);
        count++;
      }
    }
  }
  return count;
}

/**
 * Votes on comments (#365), through `vote` as the API takes them, without a random draw (so it can come last, after
 * the random steps): most comments are liked by one to four traders, every fifth is split two against two, and every
 * thirteenth is voted down by seven, far enough (below -5) to start folded on the problem's page. Never on a
 * removed comment, or the author's own.
 */
async function seedVotes(traders: Account[]) {
  const rows = await db
    .select({ id: commentRows.id, accountId: commentRows.accountId })
    .from(commentRows)
    .where(isNull(commentRows.removedAt))
    .orderBy(asc(commentRows.createdAt), asc(commentRows.id));
  let count = 0;
  for (const [i, c] of rows.entries()) {
    const others = traders.filter((t) => t.id !== c.accountId);
    // Round the table from a different trader each time, so the votes spread.
    const ring = [...others.slice(i % others.length), ...others.slice(0, i % others.length)];
    const folded = i % 13 === 5;
    const split = !folded && i % 5 === 2;
    const downs = folded ? 7 : split ? 2 : 0;
    const ups = folded ? 0 : split ? 2 : 1 + (i % 4);
    for (const [j, voter] of ring.slice(0, ups + downs).entries()) {
      await vote({ commentId: c.id, accountId: voter.id, value: j < downs ? -1 : 1 }, db);
      count++;
    }
  }
  return count;
}

/**
 * Winnings to send (issue #70): only earned money can be sent, and every seeded
 * trader still has most of their money in open positions. So the two test
 * accounts each buy YES in a market that one of `seedSubmissions`' passing
 * proofs then resolves YES: `dev` in `sqrt-two-irrational`, `admin` in
 * `sum-of-odds`, at the opening price, before anyone else trades; no random draws.
 */
async function seedWinnings(open: SeededMarket[], dev: Account, admin: Account) {
  for (const [who, slug] of [
    [dev, 'sqrt-two-irrational'],
    [admin, 'sum-of-odds'],
  ] as const) {
    const market = open.find((m) => m.challengeSlug === slug);
    if (market) await trade(who.id, market.id, market.yesId, unitsToMicro(150), unitsToMicro(1000), null, db, 'web');
  }
}

/**
 * Money sent between traders (issue #70), through `sendTransfer` as the API
 * sends it, after the markets have settled: out of `seedWinnings`, the admin
 * pays the dev account back and lends a trader some, and the dev account pools
 * with two traders, so its portfolio lists transfers both ways. Never more
 * than the sender earned. No random draws. While transfers are paused (issue
 * #285) `sendTransfer` refuses them, so they are written as it wrote them
 * before the pause, standing for transfers made then: the portfolio still
 * lists past transfers.
 */
async function seedTransfers(dev: Account, admin: Account, people: Account[]) {
  const [emmy, sophie, kurt] = people;
  const sends: [Account, Account, number, string | null][] = [
    [admin, dev, 15, 'Paying you back for the Collatz pool'],
    [admin, emmy, 20, 'Loan until the Goldbach markets resolve'],
    [dev, sophie, 25, 'Pooling with you on the open problems'],
    [dev, kurt, 10, null],
  ];
  let sent = 0;
  for (const [from, to, units, note] of sends) {
    const [now] = await db.select().from(accounts).where(eq(accounts.id, from.id));
    const sendable = await sendableMicro(now, db);
    const amountMicro = unitsToMicro(units) < sendable ? unitsToMicro(units) : (sendable / 10_000n) * 10_000n;
    if (amountMicro < TRANSFER_MIN_MICRO) continue;
    if (TRANSFERS_ENABLED) await sendTransfer({ fromAccountId: from.id, to: to.handle, amountMicro, note }, db);
    else await pastTransfer(from, to, amountMicro, note);
    sent += 1;
  }
  return sent;
}

/** A transfer from before the pause (issue #285): its row and balanced pair of ledger rows, in one transaction. */
async function pastTransfer(from: Account, to: Account, amountMicro: bigint, note: string | null) {
  await db.transaction(async (tx) => {
    const [t] = await tx
      .insert(transfers)
      .values({ fromAccountId: from.id, toAccountId: to.id, amountMicro, note })
      .returning();
    await credit(tx, from.id, -amountMicro, 'transfer', { transferId: t.id });
    await credit(tx, to.id, amountMicro, 'transfer', { transferId: t.id });
  });
}

/**
 * A banned account (issue #80): it posted spam on the first open problem and
 * opened a market on the second, and the admin banned it. Its comment stays,
 * marked as from a banned account, and its market shows "creator banned".
 */
/**
 * Institutions (#362): the made-up traders and the crowd are from three made-up institutions (about one in six from
 * none, and one in nine of the rest hides theirs, #370), so `/institutions`, an institution's page and the comparison
 * have something to show: the hiding ones are counted in the totals and left out of the lists of traders. Done after
 * the mail the resolutions queued was dropped, and with their mail off: none of them is a person.
 */
const SEED_INSTITUTIONS = ['Example University', 'Sample Institute of Technology', 'Demo College'] as const;

async function seedInstitutions() {
  const rows = await db
    .select()
    .from(accounts)
    .where(sql`not is_bot and not is_house and not is_platform and not is_admin and user_id is null`)
    .orderBy(accounts.createdAt, accounts.handle);
  let n = 0;
  for (const [i, a] of rows.entries()) {
    if (i % 6 === 5) continue;
    await db
      .update(accounts)
      .set({
        institution: SEED_INSTITUTIONS[i % SEED_INSTITUTIONS.length],
        showInstitution: i % 9 !== 4,
        mentionMailOptIn: false,
        marketMailOptIn: false,
      })
      .where(eq(accounts.id, a.id));
    n++;
  }
  return n;
}

/** A made-up icon, a blue square with a white M: nobody's mark. It passes the same check a fetched SVG does. */
const SEED_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#2a4d8f"/><path d="M8 22V10h4l4 7 4-7h4v12h-3v-7l-3.5 6h-3L11 15v7z" fill="#fff"/></svg>`;

/**
 * Icons of institutions (`institution_logos`): the first made-up institution has one, as if its website had been
 * asked, so its table row, its page and the comparison show an icon and where it came from; the second has been looked
 * up and has none (its monogram shows); the third has not been looked up yet. The made-up accounts have no
 * address, so the job could not choose a site for any of them: this is data, not a fetch.
 */
async function seedInstitutionIcons() {
  const now = new Date();
  await db.insert(institutionLogos).values([
    {
      name: SEED_INSTITUTIONS[0],
      domain: 'example.org',
      sourceUrl: 'https://example.org/favicon.svg',
      mime: 'image/svg+xml',
      bytes: Buffer.from(SEED_ICON),
      fetchedAt: now,
    },
    { name: SEED_INSTITUTIONS[1], notFoundAt: now, notFoundReason: 'example.org: no icon' },
  ]);
}

/**
 * Invites (issue #276): the admin let in one address off the institution list, still open, and revoked another.
 * Inserted as `server/invites.ts` would write them, without mailing anyone.
 */
async function seedInvites(admin: Account) {
  const day = 86_400_000;
  await db.insert(invites).values([
    {
      email: 'guest@example.com',
      institution: 'Independent researcher',
      invitedBy: admin.id,
      createdAt: new Date(Date.now() - 2 * day),
      expiresAt: new Date(Date.now() + 28 * day),
    },
    {
      email: 'former@example.net',
      institution: 'Visiting scholar',
      invitedBy: admin.id,
      createdAt: new Date(Date.now() - 9 * day),
      revokedAt: new Date(Date.now() - 3 * day),
      revokedBy: admin.id,
    },
  ]);
}

/**
 * A seeded person who changed their handle (#360), to see it work: a comment that mentioned the old one is written
 * first, then `people[1]` takes `<handle>-2`. Their old profile, `/u/<old>`, leads to the new one, the mention still
 * links to them, and the old handle is kept for them for 90 days. No random draws, so the data before it stays as it was.
 */
async function seedRename(open: SeededMarket[], people: Account[]) {
  const [writer, renamed] = [people[0], people[1]];
  await postComment(
    { problemId: open[0].problemId, accountId: writer.id, body: `@${renamed.handle} had the same idea, I think.` },
    db,
  );
  await changeHandle(renamed, `${renamed.handle}-2`.slice(0, 30), db);
}

/**
 * A seeded person who deleted their account (#360), to see a tombstone: they wrote a comment, asked to delete, and the
 * 7 days are over (`force`). Their cash stays on the account, frozen; the comment shows "Deleted user", `/u/<handle>`
 * says it was deleted, and they are not on the ranking.
 */
async function seedDeleted(open: SeededMarket[]) {
  const leaver = await createAccount({ handle: 'leaving-lee', displayName: 'Leaving Lee' }, db);
  await postComment({ problemId: open[0].problemId, accountId: leaver.id, body: 'I am going to stop here.' }, db);
  await db.update(accounts).set({ deletionRequestedAt: new Date() }).where(eq(accounts.id, leaver.id));
  await completeDeletion(leaver.id, db, new Date(), { force: true });
}

async function seedBan(open: SeededMarket[], admin: Account, trader: Account) {
  const spammer = await createAccount({ handle: 'cheap-qed', displayName: 'Cheap QED' }, db);
  await postComment(
    { problemId: open[0].problemId, accountId: spammer.id, body: 'Buy QED cheap, message me for a deal!!!' },
    db,
  );
  const [on] = await db.select().from(markets).where(eq(markets.id, open[1].id));
  await createMarket(
    {
      challengeId: on.challengeId,
      verifierId: on.verifierId,
      creatorId: spammer.id,
      dueAt: new Date(on.dueAt.getTime() + 200 * 86_400_000),
    },
    db,
  );

  // Comments an admin removed (#314): one with a reply, which keeps its place under the stub, and one without, gone.
  const leaked = await postComment(
    {
      problemId: open[0].problemId,
      accountId: spammer.id,
      body: 'Call my friend about it, her private number is +41 00 000 00 00.',
    },
    db,
  );
  await postComment(
    {
      problemId: open[0].problemId,
      accountId: trader.id,
      body: 'Please don’t post other people’s numbers.',
      parentId: leaked.id,
    },
    db,
  );
  await removeComment({ commentId: leaked.id, reason: 'Someone else’s private phone number.', by: admin }, db);
  const offTopic = await postComment(
    { problemId: open[0].problemId, accountId: spammer.id, body: 'Anyone up for a game of chess?' },
    db,
  );
  await removeComment({ commentId: offTopic.id, reason: 'Off-topic.', by: admin }, db);
  await banAccount({ handle: spammer.handle, reason: 'Spam in the comments.', by: admin }, db);
}

/**
 * Something on every part of the operators' dashboard (#293), which reads the database directly: a compute node
 * working on the queued submission, an idle fetch node, a benched one and one
 * that ended; an archive that job adds to; an image that couldn't be copied;
 * this month's cloud spend past half the cap, with its alarm, and a stalled
 * check's. Nodes' tokens are made-up hashes: no node can sign in with them.
 */
async function seedBackend() {
  const now = new Date();
  const far = new Date(now.getTime() + 6 * 3_600_000);
  const machine = { cpus: 2, memoryMb: 8192, diskMb: 50_000 };
  const fakeToken = (id: string) => createHash('sha256').update(`seed-node:${id}`).digest('hex');
  await db.insert(nodes).values([
    {
      id: 'i-0seedcompute01',
      tokenSha256: fakeToken('c'),
      expiresAt: far,
      ...machine,
      startedAt: new Date(now.getTime() - 40 * 60_000),
      lastSeenAt: now,
      bundle: 'node-seed.tgz',
      instanceId: 'i-0seedcompute01',
    },
    {
      id: 'i-0seedfetch01',
      tokenSha256: fakeToken('f'),
      pool: 'fetch',
      expiresAt: far,
      ...machine,
      startedAt: new Date(now.getTime() - 10 * 60_000),
      lastSeenAt: new Date(now.getTime() - 20_000),
    },
    {
      id: 'i-0seedsick01',
      tokenSha256: fakeToken('s'),
      expiresAt: far,
      ...machine,
      failures: 3,
      failedAt: now,
      lastSeenAt: now,
    },
    {
      id: 'i-0seedold01',
      tokenSha256: fakeToken('o'),
      expiresAt: far,
      ...machine,
      startedAt: new Date(now.getTime() - 5 * 3_600_000),
      endedAt: new Date(now.getTime() - 3_600_000),
    },
  ]);
  const [queued] = await db.select().from(jobs).where(eq(jobs.status, 'queued')).limit(1);
  if (queued) {
    const key = createHash('sha256').update('seed-archive').digest('hex');
    await db.update(jobs).set({ archiveKey: key }).where(eq(jobs.id, queued.id));
    await db.insert(archives).values({
      key,
      sha256: createHash('sha256').update('seed-archive-content').digest('hex'),
      bytes: 6_400_000_000n,
      has: ['Mathlib', 'Batteries'],
      usedAt: now,
      madeAt: new Date(now.getTime() - 2 * 3_600_000),
    });
    await lease(db, 'i-0seedcompute01', { now });
  }
  await db.insert(images).values({
    digest: 'f'.repeat(64),
    name: `ghcr.io/example/missing@sha256:${'f'.repeat(64)}`,
    status: 'failed',
    failures: 3,
    error: 'the registry answered 404',
    createdAt: new Date(now.getTime() - DAY),
    endedAt: new Date(now.getTime() - DAY),
  });
  await recordCloudSpend(db, 43_210_000n, now);
  await recordCloudSpend(db, 3_100_000n, now, 'fetch');
  await db
    .update(cloudSpend)
    .set({ alarmedAt: now })
    .where(eq(cloudSpend.month, monthOf(now)));
  await db.insert(outbox).values({ kind: 'spend.half', createdAt: now, processedAt: now });
  await db.insert(outbox).values({ kind: 'node.failing', createdAt: now, processedAt: now });
}

/**
 * A discussion longer than its first page on the first open problem (issue
 * #37): its oldest new thread, a reply three levels deep, ends up on page 2,
 * and the last comment links to that reply, so following the link shows the
 * "Linked comment" block.
 */
async function seedLongDiscussion(open: SeededMarket[], traders: Account[]) {
  const problemId = open[0].problemId;
  const say = (body: string, parentId?: string) =>
    postComment({ problemId, accountId: pick(traders).id, body, parentId }, db);
  let parent = (await say('Where does the usual heuristic for this one break down?')).id;
  for (const body of ['It assumes independence of the steps.', 'Which fails for small n.', 'Only up to a constant.'])
    parent = (await say(body, parent)).id;
  // The fillers draw reactions, so under "Relevant" too (issue #77) the old thread above is past the first page.
  for (let i = 0; i < 22; i++) {
    const filler = await say(pick(COMMENTS));
    for (const trader of traders.slice(0, 3))
      await react({ commentId: filler.id, accountId: trader.id, emoji: REACTIONS[0] }, db);
  }
  await say(`An older point, still the crux: [this reply](${pageUrl(commentPath(parent))}).`);
  return 4 + 22 + 1;
}

/** The challenges `seedLinks` adds: a lemma split off Collatz and a challenge reducing Collatz to it. */
const LINKED = {
  noCycles: {
    slug: 'collatz-no-cycles',
    title: 'Collatz: no cycles but 1 → 4 → 2 → 1',
    module: 'Challenges.CollatzCycles',
    theorem: 'Challenges.CollatzCycles.no_cycles',
    lean: `namespace Challenges.CollatzCycles

/-- The only periodic orbit of the Collatz map is the trivial cycle through 1. -/
theorem no_cycles (n k : ℕ) (hn : 1 ≤ n) (hk : 1 ≤ k) (h : Challenges.Collatz.step^[k] n = n) : n ∈ ({1, 2, 4} : Finset ℕ) :=
  sorry

end Challenges.CollatzCycles
`,
  },
  reduction: {
    slug: 'collatz-from-bounded-orbits',
    title: 'Collatz from bounded orbits',
    module: 'Challenges.CollatzReduction',
    theorem: 'Challenges.CollatzReduction.of_bounded',
    lean: `namespace Challenges.CollatzReduction

/-- A bounded orbit ends in a cycle, so bounded orbits and no other cycles give Collatz. -/
theorem of_bounded (bounded : ∀ n, ∃ B, ∀ k, Challenges.Collatz.step^[k] n ≤ B) :
    ∀ n ≥ 1, ∃ k, Challenges.Collatz.step^[k] n = 1 := sorry

end Challenges.CollatzReduction
`,
  },
};

/**
 * Links between work (issue #18): a lemma split off the Collatz conjecture, a
 * challenge whose description reduces Collatz to it (so both show up under
 * each other's links), and comments that point at related markets.
 */
async function seedLinks(all: SeededMarket[], verifier: Verifier, people: Account[]) {
  // Links count as absolute URLs on the site's origin (`lib/market-links.ts`); written as Markdown links, they
  // count on any host, `localhost` too (a bare URL counts only on a host with a dot, as GFM links it).
  const problemOf = async (problemId: string) =>
    (await db.select().from(problems).where(eq(problems.id, problemId)))[0];
  const link = async (problemId: string) => pageUrl(problemPath(await problemOf(problemId)));
  const on = (slug: string) => all.find((m) => m.challengeSlug === slug && !m.due && m.closedDaysAgo === undefined)!;
  const make = async (seed: (typeof LINKED)[keyof typeof LINKED], description: string) => {
    const { challenge } = await createChallenge(
      {
        title: seed.title,
        description,
        slug: seed.slug,
        verifierId: verifier.id,
        locator: {
          git: CHALLENGE_REPO,
          params: { module: seed.module, theorem: seed.theorem },
        },
        createdBy: pick(people).id,
      },
      db,
    );
    const created = await createMarket(
      {
        challengeId: challenge.id,
        verifierId: verifier.id,
        creatorId: pick(people).id,
        dueAt: new Date(Date.now() + 2 * 365 * DAY),
      },
      db,
    );
    return created.problemId;
  };
  const collatz = on('collatz');
  const noCycles = await make(
    LINKED.noCycles,
    'The only cycle of the Collatz map is $1 \\to 4 \\to 2 \\to 1$. Half of [the Collatz conjecture](' +
      (await link(collatz.problemId)) +
      ').',
  );
  const reduction = await make(
    LINKED.reduction,
    `Reduces [the Collatz conjecture](${await link(collatz.problemId)}) to bounded orbits: a bounded orbit ends in a cycle, and [the only cycle is the trivial one](${await link(noCycles)}).`,
  );
  await postComment(
    {
      problemId: collatz.problemId,
      accountId: pick(people).id,
      body: `Someone split this up: [Collatz from bounded orbits](${await link(reduction)}) leaves bounded orbits as the hard part.`,
    },
    db,
  );
  await postComment(
    {
      problemId: on('twin-primes').problemId,
      accountId: pick(people).id,
      // A short id in the text links too (issue #38).
      body: `The sieve bounds behind P${(await problemOf(on('goldbach-small').problemId)).number} (Goldbach up to 10⁶) are the ones people use here too.`,
    },
    db,
  );
  return 2;
}

/**
 * Challenges at the edges of the UI (issue #77), so cards and the challenge page can be checked in every case.
 * Each lists the cases it covers.
 */
const VARIETY = {
  // A title far too long for any card; no tags; one market nobody has traded; no comments.
  bare: {
    slug: 'grh-dirichlet-primitive',
    title:
      'The generalized Riemann Hypothesis for the Dirichlet L-functions of every primitive character modulo every N ≥ 1',
    description: 'Every non-trivial zero of $L(s, \\chi)$, for $\\chi$ primitive, has real part $1/2$.',
    module: 'Challenges.GRHDirichlet',
    theorem: 'Challenges.GRHDirichlet.grh',
    lean: `namespace Challenges.GRHDirichlet

/-- The generalized Riemann Hypothesis for primitive Dirichlet characters. -/
theorem grh {N : ℕ} (χ : DirichletCharacter ℂ N) (hχ : χ.IsPrimitive) (s : ℂ)
    (hs : χ.LFunction s = 0) (htriv : ∀ n : ℕ, s ≠ -n) (hs1 : s ≠ 1) : s.re = 1 / 2 := sorry

end Challenges.GRHDirichlet
`,
  },
  // A very short title; the most tags allowed; six markets on one challenge, all traded.
  busy: {
    slug: 'abc',
    title: 'abc',
    description:
      'For every $\\varepsilon > 0$ there are only finitely many coprime triples $a + b = c$ with $c > \\operatorname{rad}(abc)^{1+\\varepsilon}$.',
    module: 'Challenges.ABC',
    theorem: 'Challenges.ABC.abc',
    lean: `namespace Challenges.ABC

/-- The abc conjecture: few coprime triples have \`c\` much larger than the radical of \`abc\`. -/
theorem abc (ε : ℝ) (hε : 0 < ε) :
    {t : ℕ × ℕ × ℕ | t.1 + t.2.1 = t.2.2 ∧ Nat.Coprime t.1 t.2.1 ∧
      (t.2.2 : ℝ) > (Nat.radical (t.1 * t.2.1 * t.2.2) : ℝ) ^ (1 + ε)}.Finite := sorry

end Challenges.ABC
`,
  },
  // A long description with every kind of Markdown, on a verifier that isn't official.
  wordy: {
    slug: 'ramsey-r55',
    title: 'The Ramsey number R(5, 5) is 43',
    description: `Every red/blue colouring of the edges of $K_{43}$ has a monochromatic $K_5$, and some colouring of $K_{42}$ has none. So $R(5,5) = 43$.

## What is known

- $43 \\le R(5,5)$: Exoo's colouring of $K_{42}$ (1989).
- $R(5,5) \\le 46$: Angeltveit and McKay (2024), by a large computer search.
- McKay and Radziszowski conjecture the value is exactly $43$.

## What counts

A proof of the statement below, checked by the Community Checker. Computer-assisted proofs are welcome, but every
certificate must be checked in Lean: \`native_decide\` and \`decide := true\` with external oracles are **not** allowed.

1. The lower bound is a single colouring and should be quick.
2. The upper bound is the hard part.

> This verifier is maintained by the community, not by the platform. Read its rules before you trade.`,
    module: 'Challenges.Ramsey',
    theorem: 'Challenges.Ramsey.r55',
    lean: `namespace Challenges.Ramsey

/-- The diagonal Ramsey number for cliques of size 5 is 43. -/
theorem r55 : SimpleGraph.ramseyNumber 5 5 = 43 := sorry

end Challenges.Ramsey
`,
  },
  // Problems with prize money someone else offers (`lib/prizes.ts`): the problem itself, and a variant of one.
  prize: {
    slug: 'p-ne-np',
    title: 'P ≠ NP',
    description:
      'There is a language decidable in nondeterministic polynomial time but not in deterministic polynomial time.',
    module: 'FormalConjectures.Millennium.PvsNP',
    theorem: 'ComplexityTheory.P_ne_NP',
    lean: `namespace ComplexityTheory

/-- The classes P and NP differ. -/
theorem P_ne_NP : P ≠ NP := sorry

end ComplexityTheory
`,
  },
  prizeVariant: {
    slug: 'erdos-142-lower',
    title: 'Erdős Problem 142 (variant lower)',
    description:
      'A lower bound for $r_k(N)$, the size of the largest subset of $[1, N]$ with no $k$-term arithmetic progression.',
    module: 'FormalConjectures.ErdosProblems.Erdos142',
    theorem: 'Erdos142.erdos_142.variants.lower',
    lean: `namespace Erdos142

/-- A lower bound on sets without long arithmetic progressions. -/
theorem erdos_142.variants.lower : True := sorry

end Erdos142
`,
  },
};

/** Lots of tags, to overflow the tag row (MAX_TAGS). */
const BUSY_TAGS = [
  'open problem',
  'number theory',
  'diophantine equations',
  'arithmetic geometry',
  'radical',
  'mochizuki',
  'inter universal teichmuller',
  'disputed proof',
  'erdős problem',
  'famous',
];

/**
 * The edge cases `VARIETY` describes. Runs after the other random steps, so they draw the same numbers as before
 * it was added.
 */
async function seedVariety(verifier: Verifier, admin: Account, people: Account[], traders: Account[]) {
  const community = await createVerifier(
    {
      name: THIRD_PARTY_VERIFIER.name,
      slug: THIRD_PARTY_VERIFIER.slug,
      description: THIRD_PARTY_VERIFIER.description,
      locator: {
        git: {
          repoUrl: THIRD_PARTY_VERIFIER.repoUrl,
          commit: sha1(`verifier:${THIRD_PARTY_VERIFIER.slug}`),
          sha256: sha256(`verifier:${THIRD_PARTY_VERIFIER.slug}`),
        },
        folder: 'verifier',
        image: `${THIRD_PARTY_VERIFIER.image}@sha256:${sha256(`image:${THIRD_PARTY_VERIFIER.slug}`)}`,
      },
      manifest: standIn,
      createdBy: admin.id,
      official: false,
      // A third party's word, shown as such (issue #79).
      versions: { lean: 'v4.21.0' },
    },
    db,
  );
  // Opening a market spends its subsidy from the creator: by now most traders are low, so the richest opens it.
  const richest = async () =>
    (
      await db
        .select({ id: accounts.id })
        .from(accounts)
        .where(inArray(accounts.id, [admin.id, ...people.map((p) => p.id)]))
        .orderBy(desc(accounts.balanceMicro))
        .limit(1)
    )[0].id;
  const make = async (seed: (typeof VARIETY)[keyof typeof VARIETY], on: Verifier, dueInDays: number[], by?: string) => {
    const { challenge } = await createChallenge(
      {
        title: seed.title,
        description: seed.description,
        slug: seed.slug,
        verifierId: on.id,
        locator: {
          git: CHALLENGE_REPO,
          params: { module: seed.module, theorem: seed.theorem },
        },
        createdBy: by ?? pick(people).id,
      },
      db,
    );
    const out: Array<{ id: string; problemId: string; yesId: string; noId: string }> = [];
    for (const days of dueInDays) {
      const created = await createMarket(
        {
          challengeId: challenge.id,
          verifierId: on.id,
          creatorId: await richest(),
          dueAt: new Date(Date.now() + days * DAY),
        },
        db,
      );
      const rows = await db.select().from(outcomes).where(eq(outcomes.marketId, created.marketId));
      out.push({
        id: created.marketId,
        problemId: created.problemId,
        yesId: rows.find((o) => o.label === 'yes')!.id,
        noId: rows.find((o) => o.label === 'no')!.id,
      });
    }
    return out;
  };
  const tradeOn = async (market: { id: string; yesId: string; noId: string }, yesLean: number, n: number) => {
    for (let i = 0; i < n; i++) {
      const outcomeId = random() < yesLean ? market.yesId : market.noId;
      try {
        await trade(
          pick(traders).id,
          market.id,
          outcomeId,
          unitsToMicro(between(2, 40)),
          unitsToMicro(1000),
          null,
          db,
          'web',
        );
      } catch {
        // Out of credits: skip it.
      }
    }
  };

  // Untouched: no tags, no trades, no comments.
  await make(VARIETY.bare, verifier, [3 * 365]);

  // Six deadlines; later ones lean further towards YES, so the prediction plot climbs.
  const busy = await make(VARIETY.busy, verifier, [20, 90, 180, 365, 2 * 365, 5 * 365]);
  for (const [i, market] of busy.entries()) await tradeOn(market, 0.1 + 0.14 * i, between(15, 35));
  await setProblemTags(busy[0].problemId, BUSY_TAGS, db);
  for (let i = 0; i < 3; i++)
    await postComment({ problemId: busy[0].problemId, accountId: pick(traders).id, body: pick(COMMENTS) }, db);

  // Long description, community verifier, a couple of tags, one market.
  const [wordy] = await make(VARIETY.wordy, community, [400]);
  await tradeOn(wordy, 0.4, between(10, 20));
  await setProblemTags(wordy.problemId, ['open problem', 'combinatorics', 'computer assisted'], db);
  await postComment(
    {
      problemId: wordy.problemId,
      accountId: pick(people).id,
      body: 'Is the Community Checker’s `decide` rule stricter than leanvfy’s?',
    },
    db,
  );
  // The platform account speaks, with its official tick (#78). No random draw: the steps after see the same numbers.
  await postComment(
    {
      problemId: wordy.problemId,
      accountId: admin.id,
      body: 'A reminder from the platform: this market’s verifier is third-party. We don’t maintain it, so read its rules and source before you trade.',
    },
    db,
  );
  // Prize problems, made by the admin with no trades: no random draw, so the steps after see the same numbers.
  await make(VARIETY.prize, verifier, [10 * 365], admin.id);
  await make(VARIETY.prizeVariant, verifier, [5 * 365], admin.id);
  return Object.keys(VARIETY).length;
}

/**
 * Spreads orders and comments over the last six weeks, keeping their order,
 * and moves each market's opening before its first order. Seed-only: real
 * timestamps are never rewritten.
 */
async function spreadHistory() {
  await db.execute(sql`
    with ranked as (
      select id, row_number() over (order by created_at, id) as rn, count(*) over () as n from orders
    )
    update orders o set created_at = now() - interval '42 days' * (1 - ranked.rn::float / ranked.n)
    from ranked where o.id = ranked.id
  `);
  await db.execute(sql`
    with ranked as (
      select id, row_number() over (order by created_at, id) as rn, count(*) over () as n from comments
    )
    update comments c set created_at = now() - interval '40 days' * (1 - ranked.rn::float / ranked.n)
    from ranked where c.id = ranked.id
  `);
  await db.execute(sql`
    update markets m set
      created_at = least(
        m.created_at,
        coalesce((select min(o.created_at) from orders o where o.market_id = m.id) - interval '6 hours', m.due_at - interval '60 days')
      ),
      last_trade_at = (select max(o.created_at) from orders o where o.market_id = m.id)
  `);
}

/**
 * Trading in the last day, for the home page's trending section (issue #76):
 * up to twelve open markets, each moved by a different number
 * of distinct traders (eight down to one), so the list has a clear order and
 * the last 24 hours are its window (`server/trending.ts`). One more market gets
 * a wash trader buying and selling back, which counts for nothing, so it stays
 * off the list unless others move it. Runs after `spreadHistory`, so the trades
 * stay recent; spread over the last 20 hours, in order.
 */
async function seedTrending(traders: Account[]) {
  /** How many markets it moves in the last day: enough for the day to be the window. */
  const TRENDING_SEEDED = 12;
  const since = new Date();
  // Open for at least another day, so they stay open while someone looks at the seeded data.
  const live = await db.execute<{ id: string; yes: string; no: string }>(sql`
    select m.id,
      (select id from outcomes where market_id = m.id and ordinal = 0) as yes,
      (select id from outcomes where market_id = m.id and ordinal = 1) as no
    from markets m
    where m.status = 'open' and m.due_at > now() + interval '1 day'
    order by m.created_at, m.id`);
  const moved = live.rows.slice(0, TRENDING_SEEDED + 1);
  const washed = moved.length > TRENDING_SEEDED ? moved.pop() : undefined;
  let count = 0;
  for (const [i, market] of moved.entries()) {
    // Eight traders on the first, then fewer, down to one: each buys once or twice, on the side it believes.
    const movers = Math.max(1, 8 - Math.floor((i * 8) / TRENDING_SEEDED));
    for (const trader of shuffle(traders).slice(0, movers)) {
      const side = random() < 0.6 ? market.yes : market.no;
      for (let k = between(1, 2); k > 0; k--) {
        try {
          await trade(trader.id, market.id, side, unitsToMicro(between(2, 12)), unitsToMicro(1000), null, db, 'web');
          count++;
        } catch {
          // Out of credits: skip it.
        }
      }
    }
  }
  if (washed) {
    const washer = traders[traders.length - 1];
    for (let k = 0; k < 6; k++) {
      try {
        await trade(washer.id, washed.id, washed.yes, unitsToMicro(30), unitsToMicro(1000), null, db, 'api');
        await trade(washer.id, washed.id, washed.yes, -unitsToMicro(30), 0n, null, db, 'api');
        count += 2;
      } catch {
        break;
      }
    }
  }
  await db.execute(sql`
    with ranked as (
      select id, row_number() over (order by created_at, id) as rn, count(*) over () as n
      from orders where created_at >= ${since}
    )
    update orders o set created_at = now() - interval '20 hours' * (1 - ranked.rn::float / ranked.n)
    from ranked where o.id = ranked.id
  `);
  await db.execute(sql`
    update markets m set last_trade_at = (select max(o.created_at) from orders o where o.market_id = m.id)
    where exists (select 1 from orders o where o.market_id = m.id and o.created_at >= now() - interval '1 day')
  `);
  return count;
}

/**
 * Markets that ran out of time: each gets a submission, then its due date,
 * trades and that submission move into the past (a seed may rewrite history;
 * the app never does). The submission was made before the due date and has
 * no verdict yet, so `settleDue` leaves the market closed, waiting for it.
 */
async function closeMarkets(closed: SeededMarket[], people: Account[]) {
  for (const [i, market] of closed.entries()) {
    const by = people[(i + 2) % people.length];
    const n = 100 + i;
    const locator: SubmissionLocator = {
      git: {
        repoUrl: `https://github.com/${by.handle}/proofs`,
        commit: sha1(`submission:${by.handle}:${n}`),
      },
      params: { module: 'Proofs.Main' },
    };
    const { submission } = await createSubmission({ marketId: market.id, accountId: by.id, locator }, db);
    await copySubmission(submission.id, db);
    await moveIntoPast(market);
    await db.execute(sql`
      update submissions s set created_at = m.due_at - interval '20 hours', counts_at = m.due_at - interval '20 hours'
        from markets m where s.id = ${submission.id} and m.id = ${market.id}
    `);
    // It failed on our side too often, as the queue leaves it: for an admin to retry or give up (issue #109).
    if (market.stalled) await stall(submission.id);
    if (market.held) {
      // A day ago it couldn't finish: the market waits 2 days from then.
      await decide(db, submission.id, { verdict: 'couldnt_finish', reason: 'timeout' });
      await db.execute(sql`update submissions set decided_at = now() - interval '1 day' where id = ${submission.id}`);
    }
  }
  // Nothing may settle them: each still waits for its submission's verdict, or for it to be submitted again.
  const settled = await settleDue(null, db);
  if (settled.some((id) => closed.some((m) => m.id === id))) throw new Error('a closed market resolved');
  return closed.length;
}

/** Stalls a submission's run as the queue does after its last retry on our side. */
async function stall(submissionId: string) {
  const [run] = await db
    .select()
    .from(runs)
    .where(eq(runs.subject, subjectOf(submissionId)));
  await db.update(jobs).set({ status: 'stalled' }).where(eq(jobs.runId, run.id));
  await db.update(runs).set({ status: 'stalled', endedAt: new Date() }).where(eq(runs.id, run.id));
  await db
    .update(submissions)
    .set({ status: 'stalled', stalledReason: 'retries_exhausted' })
    .where(eq(submissions.id, submissionId));
}

/**
 * Moves a market's due date `closedDaysAgo` days into the past, with its trades
 * before it (a seed may rewrite history; the app never does).
 */
async function moveIntoPast(market: SeededMarket) {
  const ago = sql`interval '1 day' * ${market.closedDaysAgo!}`;
  await db.execute(sql`update markets set due_at = date_trunc('hour', now() - ${ago}) where id = ${market.id}`);
  await db.execute(sql`
      with ranked as (
        select id, row_number() over (order by created_at, id) as rn, count(*) over () as n
          from orders where market_id = ${market.id}
      )
      update orders o set created_at = m.due_at - interval '1 hour' - interval '35 days' * (1 - ranked.rn::float / ranked.n)
        from ranked, markets m where o.id = ranked.id and m.id = ${market.id}
    `);
  await db.execute(sql`
      update markets m set
        created_at = coalesce((select min(o.created_at) from orders o where o.market_id = m.id), m.due_at - interval '40 days') - interval '6 hours',
        last_trade_at = (select max(o.created_at) from orders o where o.market_id = m.id)
      where m.id = ${market.id}
    `);
}

/**
 * Markets that ran out of time with nothing proved: traded while open, then
 * moved past their due date. The rejected proofs on their challenge are dated
 * before it, so they count; with no proof passed and none waiting, `settleDue`
 * resolves them NO, as the web Worker does every minute.
 */
async function expireMarkets(expired: SeededMarket[]) {
  for (const market of expired) {
    await moveIntoPast(market);
    await db.execute(sql`
      update submissions s set created_at = m.due_at - interval '3 days', counts_at = m.due_at - interval '3 days'
        from markets m
       where m.id = ${market.id} and s.challenge_id = m.challenge_id and s.verifier_id = m.verifier_id
         and s.status = 'rejected' and s.created_at > m.due_at
    `);
  }
  const settled = await settleDue(null, db);
  for (const market of expired) if (!settled.includes(market.id)) throw new Error(`${market.slug} did not resolve NO`);
  // Settled by the worker's first tick after the due date, not today.
  for (const market of expired)
    await db.execute(sql`update markets set resolved_at = due_at + interval '10 seconds' where id = ${market.id}`);
  return expired.length;
}

/**
 * Marks every seeded verifier's images as copied, as a verification node would once it had fetched them, so the
 * verifiers are `ready` and the dev build can open new markets (#78: "why can't I open a new deadline?"). Nothing is
 * fetched: the fake runner decides every run.
 */
async function markImagesCopied() {
  const now = new Date();
  for (const v of await db.select({ manifest: verifiers.manifest }).from(verifiers)) {
    for (const name of imagesOf(v.manifest)) {
      await db
        .insert(images)
        .values({ digest: digestOf(name), name, status: 'done', createdAt: now, endedAt: now })
        .onConflictDoUpdate({ target: images.digest, set: { status: 'done', endedAt: now } });
    }
  }
}

// -- main ------------------------------------------------------------------------

async function main() {
  if (process.env.NODE_ENV === 'production' && !has('allow-production')) {
    throw new Error('NODE_ENV is production: pass --allow-production to seed this database anyway');
  }
  if (has('reset')) await reset();
  const [existing] = await db.select({ n: sql<number>`count(*)::int` }).from(accounts);
  if (existing.n > 0) throw new Error('the database already has accounts: run with --reset to wipe it first');

  // Fake data: made-up snapshots, nothing is fetched (the fake runner decides every run). The
  // made-up challenges' Lean files are kept by the snapshot, so their statements are searchable.
  const files = [...CHALLENGES, ...Object.values(LINKED), ...Object.values(VARIETY), COLLATZ_DEFS].filter(
    (c) => c.lean !== undefined,
  );
  // The challenges' repository as a fetch node would count it (#78): "view full source" says its lines, not the
  // module's. Counted from the files the fake repository holds, as a node counts (a line ends at "\n" or at the
  // end of the file), so the number matches what the source page lists. With a store at hand
  // (`SNAPSHOT_STORE=dir:…`), a browsable copy of those files too, for the file explorer (#148), with its README.
  const spec = process.env.SNAPSHOT_STORE;
  const copies = !!spec && spec !== 'queue';
  const repoFiles = Object.fromEntries(files.map((c) => [modulePath(c.module), c.lean!]));
  const readme = copies ? [fakeReadme({ ...CHALLENGE_REPO, commit: '' })] : [];
  const repoLines = [...Object.values(repoFiles), ...readme].reduce((n, text) => n + countedLines(text), 0);
  setSnapshotter(
    fakeSnapshotter(repoFiles, { [CHALLENGE_REPO.repoUrl]: repoLines }, copies ? storeFromSpec(spec) : undefined),
  );
  const dev = await seedDevAccounts();
  // The sample markets are LMSR markets with no fee, as they were written; the book markets and the fee come last
  // (`seedFees`, `seedBook`). The setting of the market maker is taken out again at the end: new markets get the book.
  await updateSettings({ defaultMarketMaker: 'lmsr', tradeFeeBps: 0 }, dev.admin, db);
  const { people, bots, traders } = await seedAccounts();
  const verifier = await seedVerifier(dev.admin);
  const challenges = await seedChallenges([...people, dev.admin], verifier.id);
  const all = await seedMarkets(challenges, verifier, people);
  const open = all.filter((m) => !m.due);
  const closed = all.filter((m) => m.closedDaysAgo !== undefined && !m.expired);
  const expired = all.filter((m) => m.expired);
  await seedWinnings(open, dev.dev, dev.admin);
  const trades = await seedTrades(open, traders);
  await seedSettlements(open, dev.dev);
  const crowdTrades = await seedRankingCrowd(open, dev.dev);
  const submissions = (await seedSubmissions(open, people, bots, dev.dev)) + (await seedExports(open, dev.dev));
  const followCount = await seedFollows(open, dev.dev, traders);
  const comments = await seedComments(all, traders);
  const links = await seedLinks(all, verifier, people);
  const tagged = await seedTags(all);
  while (await indexSearchDocuments(db)) {
    /* Index authored descriptions; no paid AI calls in seed. */
  }
  // Last of the random steps, so the ones before draw the same numbers as before it was added.
  const long = await seedLongDiscussion(open, traders);
  const variety = await seedVariety(verifier, dev.admin, people, traders);
  await markImagesCopied();
  await seedBan(open, dev.admin, dev.dev);
  const votes = await seedVotes(traders);
  await seedInvites(dev.admin);
  await seedBackend();
  // Past due when seeded: the verdicts above may already have settled them; this catches the rest.
  await settleDue(null, db);
  await spreadHistory();
  const closedCount = await closeMarkets(closed, people);
  await expireMarkets(expired);
  const transferCount = await seedTransfers(dev.dev, dev.admin, people);
  const remedied = await pauseAndVoid(open, dev.admin, people[2]);
  const recent = await seedTrending(traders);
  const feeTrades = await seedFees(challenges, verifier, dev.admin, traders);
  const bookOrders = await seedBook(challenges, verifier, dev.admin, traders, dev.dev);
  await db.delete(settingRows).where(eq(settingRows.key, DEFAULT_MARKET_MAKER_KEY));
  // Fund the gift pool after the sample markets, and leave the dev login a gift to try on /create.
  const [giftFunder] = await db.select().from(accounts).where(eq(accounts.id, dev.admin.id));
  const giftCollateral = marketCollateralMicro();
  if (giftFunder.balanceMicro >= giftCollateral) {
    await pastTransfer(giftFunder, await treasuryAccount(db), giftCollateral, 'Demo gift market collateral');
  }
  await db.update(accounts).set({ freeMarketCreations: 1 }).where(eq(accounts.id, dev.dev.id));
  // Last, after everything that sends to a handle: one person has changed theirs (#360).
  await seedRename(open, people);
  await seedDeleted(open);
  // Trades and comments were moved into the past above: record who took part when, again.
  await db.delete(problemParticipants);
  await recordParticipants(db);
  await db.execute(
    sql`update problems p set last_comment_at = (select max(c.created_at) from comments c where c.problem_id = p.id)`,
  );
  // The resolutions above queued mail to their holders and followers (issue #94): these are made-up
  // people, so none of it is sent.
  await db.delete(marketMails);
  const fromInstitutions = await seedInstitutions();
  await seedInstitutionIcons();

  const [resolved] = await db
    .select({ n: sql<number>`count(*)::int`, no: sql<number>`count(*) filter (where ${outcomes.label} = 'no')::int` })
    .from(markets)
    .leftJoin(outcomes, eq(outcomes.id, markets.resolvedOutcomeId))
    .where(eq(markets.status, 'resolved'));
  console.log(`seeded: ${traders.length} traders, ${CHALLENGES.length} challenges (+${variety} edge cases), ${all.length} markets (${resolved.n} resolved, ${resolved.no} of them NO; ${closedCount} closed, waiting for a verdict or a resubmission), ${trades + crowdTrades} trades (+${recent} in the last day), ${CROWD} more traders for the ranking, ${fromInstitutions} of them from ${SEED_INSTITUTIONS.length} institutions, ${submissions} submissions, ${comments + links + long + 1} comments (${links} linking other problems, ${votes} votes on them), ${followCount} follows, ${tagged} problems tagged, 1 account banned, 1 handle changed, 1 account deleted, 2 invites, 4 nodes on the admin board, ${remedied} markets paused or voided, ${transferCount} transfers, the trade fee at 1% with a quarter of it for the creator and ${feeTrades} trades in a market opened under it, two book markets with ${bookOrders} open limit orders (the market maker's levels pulled in one)
accounts to test with, password ${dev.password}:
  trader: ${SEED_ACCOUNTS.dev.email}   API token ${dev.devToken}
  admin:  ${SEED_ACCOUNTS.admin.email}   API token ${dev.adminToken}
  pro:    ${SEED_ACCOUNTS.pro.email}   (a trader with the pro layout on)`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => getPool().end());
