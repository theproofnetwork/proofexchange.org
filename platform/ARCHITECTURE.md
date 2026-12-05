# qedmarket architecture

How qedmarket is built and deployed.
The backend in detail, with its decisions and how to run it: [BACKEND.md](BACKEND.md).

## Principles

- **Under the hood, a general platform for verifiable problems.**
  A market is a challenge, two outcomes, and a verifier that decides them mechanically.
  Lean proofs are one kind of challenge.
  The core knows nothing about Lean.
- **Problems group markets; a market is one question about its problem.**
  A problem (`problems`) is the page people see, discuss (comments) and follow.
  Each market on it has a kind (`markets.kind`, `lib/market-kinds.ts`) that says how it reads:
  its shorthand label ("by 31 Jan 2027", so a position reads "NO @ by 31 Jan 2027"), its question, and the problem's question.
  The only kind is `solved_by` (challenge, verifier, due date); a new kind is an entry there plus how it resolves.
  Comments live on the problem, so they outlive every market's due date.
- **A verifier is a manifest and the container images it names.**
  The platform runs each of its steps in a sandbox of its own.
  Lean is the default, and for now the only one.
- **Same stack as acceptodds** for the web app: its LMSR, play-money ledger, auth and agent API.
  Copy its patterns, not invent new ones.
- **The API comes first, and it is complete.**
  Agents are first-class traders, provers and problem creators.
  Everything a person can do on the site, an agent can do through `/api/v1`, as in acceptodds:
  - creating and funding markets
  - trading and quotes
  - submitting and following checks
  - portfolio and history
  - account, API keys and onboarding

  The web UI is one client of that same public API, with no private endpoints of its own.
  The API is described by an OpenAPI spec generated from the Zod schemas, plus `llms.txt` and agent docs.

- **Postgres is the only source of truth.**
  Balances, positions, markets, jobs and submissions all live there.
  There is no Redis and no message broker.
  Files (repositories, evidence, archives) are in R2, and Postgres has their hashes.
- **An account's settings are columns on `accounts`,** read and set through `GET`/`PATCH /me`, display ones too
  (the problem page's pro layout, `proLayout`, #211): they follow the person to every device, and the API stays complete.
  Cookies hold only what belongs to a browser, not a person (the headline's A/B arm).
- **Everyone is on the ranking, with no opt-out** (#262, replacing #239's `showInstitution` choice at the users'
  request): every account but the house's and the platform's own (@qedmarket, #299: it runs the site, it doesn't
  compete), with its institution and board, ranked by net worth (as the navbar counts it; everyone is given the same)
  and, as a column, by realised profit (#356: only resolved markets count, so trading against the market maker can't
  raise it; what it earned and its return were dropped, as they only restated net worth). Every account therefore has a
  profile.
- **Every institution is shown, and each person can hide theirs** (#370, replacing #343's "only once more than 5 are
  from it", at the users' request): `showInstitution`, on by default (the migration turned it on for every account,
  as the old opt-in value had been unused since #262), off on the account page. Hidden, the ranking shows the handle
  with the institution redacted (the hover says "This person hides their institution"), and the account isn't on its
  institution's board. A person who hides **still counts** in every institution total (the `traders` of the institutions
  list): hiding is theirs, it must not shrink an institution's numbers. An institution only hidden
  accounts are from has no board and isn't listed, as its name would give away what they hid. There is no minimum
  number of accounts (considered in #370, and dropped): with one person from an institution, showing it says who that
  is, and the switch is the protection.
- **An institution has a page, a comparison and a rank** (#362: `/institutions`, `/institutions/<name>`,
  `/institutions/compare?a=&b=`, and `GET /institutions`, `GET /institutions/{name}`). Which institutions exist is
  `rankedInstitutions()`, the ranking's rule (#370), and every page and API call asks it. One it leaves out is a 404, the
  same as an unknown name, so a page never confirms an institution that isn't shown. The numbers add up every account
  the ranking counts, those who hide their institution too: they are left out of the list of traders, not of the
  totals. The gain of an account is its net worth minus what it was given (`profitMicro`), an institution's total is their
  sum, and its average is the total over its traders; orders compare the exact fractions, so rounding never decides one.
  The default order is the total gain; the average per trader is the order that a big institution does not win by size alone. Amounts are published to two
  significant figures like the traders', and a count of an account's trades or markets is never read (#78): the page
  has "traded" (volume) and no "markets traded". No gain over time is drawn, as nothing keeps a net worth by day. The
  queries are in `server/institution-stats.ts`, the sums, sorts and ranks in `lib/institutions.ts`.
- **Admins invite single addresses** (#276) beside the institution domain list: an `invites` row per address, with
  the institution its account shows, which the admin sets. An invite admits its exact address (no other on its domain,
  no `+tag`) while neither revoked nor expired, and for good once used, so revoking never locks out an account. Every
  check of who may have an account asks `server/invites.ts` (`institutionFor`). A table rather than signed links, so
  invites can be listed, revoked and traced to who made them. Invited accounts trade like any other.
- **Approving an agent's browser sign-in always takes its code** (#191). The agent shows the person a 6-character
  code with the link, and `/agent/connect/<id>` approves only with it typed in, from any network. Before, a browser
  on the agent's IPv4 address or IPv6 /64 approved with one click; behind a shared NAT (an office, a university) that
  address says little about who started the link, so a signed-in person could be led to approve someone else's agent,
  which then gets a `read` + `trade` key. Typing six characters costs little next to that; the page still warns what
  the key can do and to decline a link someone else sent. `agent_links.network` is no longer written or read.
- **Anything sent with an API key is an agent's** (#262): `orders.via` and `comments.via` record `api` for a token and
  `web` for a session; the tape and trade pages mark agent fills (still never whose), and comments carry `agent`,
  which `humans=true` leaves out.
- **An admin removes a comment with a soft delete** (#314, `DELETE /admin/comments/{id}`, with a reason): the row
  gets `removed_at`, `removed_by` and `removed_reason` and keeps its body, which is never served again. Not a hard
  delete, because `parent_id`, the mentions and the reactions cascade, so deleting a comment with replies would delete
  its whole thread, and the record of who removed what and why would be gone with it (before, a comment could only be
  deleted with SQL on the production database, with no record). A discussion shows a removed comment as a stub
  ("removed by an admin", `removed: true`) only while replies hang under it; the feed, mentions, an account's comments,
  search and link previews leave it out. The reason is on the row and the action is logged as `comment.removed` under
  the admin, since `events` never carries a payload. Authors can't remove their own comments yet (not asked for); it
  would be the same mechanism with another check.
- **Comments are voted up and down, and the score is a count kept on the comment** (#365, `POST /comments/{id}/vote`,
  `comment_votes`, `comments.score`): one vote per account and comment, +1 or -1, changeable and removable. `vote`
  locks the comment's row, changes the vote and adds the difference to `score` in one transaction, so a list never
  counts rows and two votes at once can't lose one. The score is never recomputed: an account banned or deleted
  later keeps its votes in it, and a banned one can cast no more (writes need `trade`, which a ban takes away).
  Every account counts alike, an agent's as a person's (one account, one vote; the discussion already marks agents'
  comments). Only the score is public, never the up and down votes apart, nor who voted. Voting stays open on closed
  and resolved markets, as the discussion does. A vote on your own comment is refused (403), a removed comment can't be
  voted on (404) and shows no score. It uses the account's rate limit like commenting and reacting, with no bucket of
  its own.
- **A sort orders the replies inside their parent, at every level** (#197, decided with #365): `sort` on `GET
/problems/{id}/comments` picks which replies a preview shows and in what order, and `GET /comments/{id}/replies?sort=`
  pages them in it (oldest first when omitted). Before, only the top level followed it and the previews were always the
  oldest three, while the page re-sorted what it had loaded. "Top" is the highest score first, the newer first among
  equals. "Relevant", the page's default, does not count votes yet.
- **A very low score starts a comment folded** (#365): below -5, six accounts' worth, the comment shows as one line with
  "show". Every comment folds with `[–]` into its author, score and "N replies": a plain `<details>`, so it works
  without JavaScript. The `[–]` is on the comment's top left, where the folded line has its `[+]`. Each comment has
  its own flag (`lib/comment-fold.ts`) and a reply's `<details>` is inside its parent's: folding a comment hides its
  whole thread, folding a reply only its own, and showing the parent again leaves every reply as it was. The state is
  the page's own: not saved, and a poll never changes it. A comment a link opened the page on is never folded.
- **Site-wide numbers come from one function, kept a minute per isolate** (#372): `siteStats(period)`
  (`server/site-stats.ts`) counts accounts (people and agents apart; not the house, the platform or admins, as the
  ranking), the institutions shown (it asks `rankedInstitutions`, so the rule of #343 and #370 stays in one place),
  volume, trades, active traders, markets, proofs and comments, for the last 24 hours, 7 days, 30 days or all time, and
  serves `GET /api/v1/stats` (public, no credential read, `Cache-Control: public, max-age=60`) and the bar at the top
  of every page. The cache is a `Map` in the isolate's memory: a Worker request may land on any isolate, so this holds
  each one to one count per period a minute, which is what a bar on every page view needs, and costs no binding or
  table. The numbers are not worth a shared store, and a minute's difference between two visitors does no harm.
  Volume is `abs(cost_micro)` of the fills, the figure markets and the ranking already use (invariant 2: bigint, sent
  as strings); no money is moved or derived anew. No count belongs to a person (#78). Fills in a period are found by
  `orders_created_idx`, comments and markets by their `created_at` indexes; accounts and submissions have none and need
  none (tables of thousands of rows). The bar's rules are `lib/stat-highlights.ts`: a floor per number and period in
  one table, the shortest period that reaches it, ordered by how many times over the floor, three at a time, nothing
  at all when no number reaches one. It reads the database, so it streams in behind `<Suspense>` with no placeholder
  (#289): no room is held for a bar that may not come, and it takes one line when it does. Closing it sets a cookie
  that the server reads, so a closed bar never flashes back; the cookie says when and which facts were closed
  (`lib/stats-banner.ts`, a pure `shouldShowBanner`): never again within 7 days, then only when a fact reaches its floor
  that was not among the closed ones, and always after 30 days, when the browser forgets it. The bar's facts link to
  `/stats`, a public page with every number for every period, and the footer links to it too, so the numbers stay
  reachable once the bar is closed; a browser that closed it finds "Show it again" there (`ReopenStatsBar`), which
  removes the cookie, whatever the week and the facts say. **People on the site now** (`server/live-visitors.ts`) is the one number that
  is not counted here: it is read from Umami's `/api/websites/{id}/active` with a read-only token (the secret
  `UMAMI_API_TOKEN`), kept half a minute per isolate beside the counts rather than inside them, given 1.5 seconds,
  and `null` when anything is missing or fails (the answer of `GET /stats` then carries `liveVisitors: null`, and
  the bar and the page say nothing). It never brings a closed bar back, because it is true only this moment.
- **A market lists its holders, with exact shares and a rounded profit** (#217, `GET /markets/{id}/holders`,
  `server/holders.ts`). Every account's exact positions are public already (#47, #262), so the list adds nothing that
  isn't: it shows them from the market's side, for everyone, with no opt-out and not only after resolution. The tape
  stays anonymous: no fills, no times. Once resolved, each account's profit in the market (winning shares paid minus
  what its orders cost, the ranking's `realised` per market) is shown to two significant figures like there, because a
  profile never gives a cost basis and an exact profit next to exact shares would. For an LMSR that profit is the
  account's contribution to the winning outcome's price, `b·(ln p′ − ln p)`, so the profits of all accounts add up to
  what the market maker lost, `b·ln(2·p_final)` less the rounding of each order's cost (exactly: the collateral less
  what the creator got back). A resolved market lists every account that traded in it, also one that sold out, because
  the engine zeroes `positions` at resolution and that profit is part of the sum. The problem page shows it as the
  Holders tab beside Discussion and Activity, in two columns, the holders of YES and of NO, the biggest position first
  in each (an account with both sides is in both); once resolved, those who sold out before it are listed under the
  columns with what they made.
- **A toolbar over the text boxes** (#226, `MarkdownEditor`, `lib/markdown-wrap.ts`): buttons for bold, italic, code,
  link, quote, lists and TeX, each a toggle that works on the textarea's selection; the Edit/Preview toggle sits on the
  same row. Display math inserts `$$` on lines of its own, because `$$x$$` on one line is drawn inline (remark-math and
  KaTeX). Italic is `*x*`, since `_x_` does not open inside a word. The edit goes in through
  `execCommand('insertText')`, so Ctrl+Z still undoes it and what was typed before it; where that fails the value is
  set instead (undo lost). Shortcuts are Ctrl/Cmd+B, I, K; on a Mac only Cmd, since Ctrl+B and Ctrl+K are caret
  movement there. No dependency, no editor library.

## Overview

```
   people and agents                         compute nodes        fetch nodes
          │                                  (AWS, gVisor)        (AWS)
          ▼                                       │ lease, report  │
┌─ Cloudflare ────────────────────────────────────┼────────────────┼──────┐
│  web Worker  ◄──── service bindings ────►  verification Worker          │
│  UI, /api/v1, markets (LMSR),              queue, metering, verdicts,   │
│  ledger, auth                              machines                     │
│     │ role `app`                              │ role `verify`           │
│     └───────── Hyperdrive, Tunnel ────────────┤            R2 ◄─ nodes, │
└───────────────────────┬───────────────────────┘        presigned URLs   │
                        ▼
                 Postgres 19 (VPS)
```

## Verifiers

- **Challenge:** belongs to one verifier and has the values of the fields that verifier declares. Whether it has a repository depends on the verifier.
- **Submission:** a repository at a commit, and the values of the verifier's fields for submissions.
- **Run:** one use of a verifier on a submission. Its steps run in sandboxes without network; trusted checks accept or reject, and only `src/lib/contract/verdict.ts` makes a verdict of that.

The platform stores repositories as git bundles, copied when the challenge or the submission is made.
What is in them is entirely the verifier's business.

### Deprecated, not blocked, when a new version comes (issue #154)

An admin deprecates a verifier (`PUT /api/v1/verifiers/{id}/deprecate`, `server/verifier-deprecation.ts`), usually
naming the newer version that replaces it (`successor_id`). A deprecated verifier takes no new challenges and no new
markets (`verifier_deprecated`); everything already on it goes on as before: its markets trade, take submissions and
resolve, and nothing is paused. That is the difference from a block (#16), which pauses all its markets: a market's
verifier is part of what was traded, so a newer release doesn't take over old markets, it only takes the new ones.

- The refusal (`requireCurrent`) sits where something new is made: in `createChallenge` (even one that exists
  already), in `createMarket`, so no path around the API opens a market, and in `POST /markets` before a pending
  market is asked for.
- A pending market that hasn't opened when its verifier is deprecated fails (`verifier_deprecated`) instead of
  opening, as a blocked verifier's does: opening it is making a new market. Its creator is mailed and charged nothing.
- The columns are `deprecated_at`, `deprecated_by`, `deprecated_reason` and `successor_id`. Deprecating again keeps
  the first time and admin and changes only the reason and the successor; undoing it clears all four. Each change
  is an event (`verifier.deprecated`, `verifier.undeprecated`) with the admin, and a JSON line in the logs. The API
  shows `deprecated` (when, why, the successor) on every verifier, but not who.
- It is not a `state`: `state` says whether the verifier can run (copied images, not blocked), which submissions
  to its markets still need. The create flow offers only verifiers that are `ready` and not deprecated.

### The creator chooses the collateral (issue #386)

A market's collateral is what its creator puts in as the market maker's most possible loss, and it fixes `b = collateral / ln 2`
(invariant 4): a larger collateral is a deeper market, where one share or one unit moves the odds less (`p(1−p)/b` per share).
`POST /markets` takes an optional `collateralMicro`, and the create page a slider for it (`lib/market-depth.ts` holds the maths
and the limits, `app/create/CollateralField.tsx` the control, `TradeLines` in `app/problems/[slug]/TradeBox.tsx` the collateral line of the trade box, which the maker's descriptor supplies: `tradeLines`).

- **Limits.** At least the usual collateral (`marketCollateralMicro()`, 100 units by default, which is also what is asked when
  nothing is), at most `MAX_MARKET_COLLATERAL_MICRO`, 500 units at first (half of what a new account holds; a creator who puts
  in 1,000 and sees the winner end at 90% loses 848 of it; #219, #398). Outside them: `invalid_collateral`
  (400), checked before anything is made, so also before a new challenge is. More than the balance: `insufficient_balance`.
- **The creator pays exactly what they chose.** `b` is `collateral / ln 2`, nudged down by a float step where rounding the
  opening cost up would charge one micro-unit more (about a tenth of all amounts), so `collateral_micro` is the amount chosen and
  the maker's balance is `C(0)`. Nothing else assumes one collateral: resolve and void read the market's own.
- **A pending market keeps the amount** in `pending_markets.collateral_micro`, paid when it opens. `null` is the usual one as it
  is then (every row from before). Asking again for the same market while it is checked returns the one kept, with its amount.
- **The forecast weights a problem's markets by `b`** (`lib/forecast.ts`, `weight`): the isotonic fit pools a dip toward the
  deeper market. Before, the weights were equal because the collateral was.
- **A form kept before sign-in does not keep the slider**: it comes back at the usual collateral, the smaller risk.

### The market maker is a property of a market, and a trade has a fee (issue #408)

Every market has a market maker, `markets.maker` (text, `lmsr` for all that existed), chosen when it opens from the setting
`default_market_maker` and never changed. The engine does not know which maker it has: it asks `getMaker(market.maker)`
(`server/makers/`, one file for each type behind `MarketMaker` in `types.ts`) for what an order costs (rounded once, in the
market's favour), the prices around it, the state after it, and what the maker's account must hold for the state. The LMSR
(`makers/lmsr.ts`) is the first; `tests/integration/maker-parity.test.ts` holds numbers taken before it was moved behind
the interface, so a change of behaviour shows. What the pages show and compute for a type is a descriptor in
`lib/maker-ui.ts` (`makerUi(type)`: the market page's details, the trade box's price line, fee help mark (`feeTip`),
extra lines (`tradeLines`: the LMSR's is the collateral, with what it means on hover) and stake-to-shares estimate, the
create page's collateral text, and the closed forms the pages size trades with: `curve` for the trading widget's staged
trades, `weight` for the forecast, `depthModel` for the create page's text and the collateral line's hover); a test checks that
each registered maker has one. A new maker is a file in `makers/`, one entry in the registry and one descriptor, and
every property test of the money model runs for it (`makerTypes()`).

What a maker must keep is a contract (`server/makers/types.ts`): the pool is the value of the state to the rounding of
each order, a YES and NO pair is worth one unit, the pool covers the claim, a market opens for exactly its collateral.
`tests/helpers/maker-conformance.ts` checks it for every registered type, and checks that its descriptor says what its
`quote` does. Nothing but the LMSR's own files imports the LMSR's maths (`tests/unit/maker-imports.test.ts` lists the
importers), so no page can assume it by accident. The second maker the tests add (`tests/helpers/hyperbolic-maker.ts`,
a price function that is not the LMSR's) runs through the conformance checks, the money model, the market and create
pages and the staged trades.

#### Maker-specific code

Every place that assumed the LMSR, found by reading the imports of its maths and every use of `b`, and what became of it.
"Behind" means the code asks the maker (server) or the descriptor (pages); "kept" means it is the LMSR's by definition or
the same for every maker.

| Place                                                                                                   | What it assumed                                                                   | Decision                                                                                                                                                 | Proof                                                                                      |
| ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `server/makers/lmsr.ts`, `lib/lmsr.ts`                                                                  | `C(q) = b·ln Σ e^{qᵢ/b}`, `b = K / ln 2`, rounding once                           | Kept: the LMSR itself.                                                                                                                                   | `maker-parity` (engine numbers from before the move), `maker-conformance`                  |
| `engine.ts`: open, quote, trade, resolve, void                                                          | Nothing: asks `getMaker(market.maker)`                                            | Behind the maker already.                                                                                                                                | `money-model` and `maker-second` with the hyperbolic maker                                 |
| `engine.ts`: redeem of a YES and NO pair                                                                | One unit of the pool per pair (`C(q − (1, 1)) = C(q) − 1`)                        | Kept in the engine, written as clause 2 of the maker's contract and checked on every type.                                                               | `maker-conformance` (pair identity), `money-model`                                         |
| `money-check.ts`: pool against the maker's value                                                        | Value plus 0 to 1 micro-unit per order, 1 for the collateral                      | Kept: it is clause 1 of the contract, the same for every maker.                                                                                          | `maker-conformance`, `money-check`, `maker-second` (`checkMoney` on its markets)           |
| `views.ts`: prices, positions' mark and sale value                                                      | Nothing: asks the maker                                                           | Behind the maker already.                                                                                                                                | `maker-second` (positions, net worth)                                                      |
| `lib/forecast.ts`: `logit`, `sigmoid`, `betToPrice`, `priceAfterSpend`, `sharesBetween`, `expectedGain` | The LMSR's price curve in `b`                                                     | Moved to `lib/lmsr-curve.ts`, reached as `MakerUi.curve(b)`. The forecast itself stays generic.                                                          | `maker-curve-parity` (1,472 values exactly as before), `maker-conformance` (curve = quote) |
| `lib/staging.ts`: staged trades, belief, sizing of orders                                               | `b` and the LMSR's closed forms                                                   | Takes a `PriceCurve`; `curveOf(market)` in the pages.                                                                                                    | `maker-curve-parity`, `maker-ui` (a drag lands on the belief for each maker)               |
| `lib/market-depth.ts`: `b = K / ln 2`, points per share, price after a buy, loss share                  | The LMSR's depth                                                                  | Moved to `lib/lmsr-curve.ts` as `MakerUi.depthModel`. The limit, the step and the number formats stay.                                                   | `maker-curve-parity`, `market-depth`, `maker-ui` (create page)                             |
| The trade box's collateral line, `CollateralField.tsx` risk line                                        | "b · ln 2", `lossShare`                                                           | The line is the maker's `tradeLines(market)` (the LMSR's hover is `depthModel.about`; no line for a maker without one); the risk line reads `lossShare`. | `maker-ui`, `trade-box`, `maker-conformance` (the lines are one line each)                 |
| `weight: m.b` in the forecast (`server/cards.ts`, `lib/cards.ts`, `ProblemLive.tsx`)                    | A deeper market counts by its liquidity `b`                                       | `MakerUi.weight(b)`; the LMSR's is `b`, an unknown type's is 1. `CardMarket` carries `maker`.                                                            | `maker-curve-parity`, `cards`, `maker-ui`                                                  |
| `TradingWidget.tsx`, `carry-stake.ts`: `m.b`                                                            | `b` is the LMSR's                                                                 | `curveOf(m)`.                                                                                                                                            | `maker-ui`                                                                                 |
| `MarketContract.tsx`: the "Liquidity b" row                                                             | Every market has a liquidity `b`                                                  | The row is the descriptor's `sizeLabel`, and absent when it is `null`.                                                                                   | `maker-ui` (details), unchanged text for the LMSR                                          |
| `maker-ui.ts`: `sharesForStake`, the price line, `tradeLines`, `feeTip`                                 | The LMSR's stake-to-shares and price line                                         | Behind the descriptor already (#410).                                                                                                                    | `maker-ui`, `maker-conformance`                                                            |
| `engine.ts`: `createMarket` and `readBoard` (the book’s levels, `markets.maker_params`, #219)           | Only `b` is frozen when a market opens                                            | A maker may freeze more: `open(K)` gives `{ b, params }`, `stateOf(b, shares, params)` reads it back (see "The book as a market maker").                 | `book-maker`, `maker-conformance`                                                          |
| `MAX_MARKET_COLLATERAL_MICRO`, the slider's step                                                        | Nothing maker-specific: a platform limit                                          | Kept.                                                                                                                                                    | `collateral`, `market-depth`                                                               |
| `AGENTS.md` invariants 2, 3 and 4                                                                       | They name the LMSR, its cost function and `b`                                     | Kept, they are the owner’s rules: they read as the maker’s float arithmetic, the maker’s value and the maker’s size parameter.                           | none (wording)                                                                             |
| The about page, the agent prompt, the OpenAPI text and schema descriptions                              | "every market uses the LMSR", "`lmsr` today", `b · ln 2` in the collateral fields | Kept: they describe the markets that exist. To be reworded when a second maker is offered.                                                               | none (copy)                                                                                |

The settings an admin changes without a deploy are rows of the `settings` table (`server/settings.ts`: the keys, their
validation and their defaults; a missing or invalid row is the default), set with `PATCH /api/v1/admin/settings` (admin
scope, logged as `settings.changed`) and read on every request, never cached. Three exist: `default_market_maker`
(`book` when unset), `trade_fee_bps` (0 to 500, 50 when unset) and `creator_fee_share_bps` (0 to 5000), the last stored on each market when it opens. The
dashboard has a page for them.

The fee is on the cash leg of a trade (`lib/fee.ts`, `MONEY.md` "The fee"), never in a maker's price or state, so a maker
needs nothing to support it: the engine adds it to the order and writes it as a pair of `fee` ledger rows into the market's
pot, `markets.fee_pot_micro`, which sits in the maker's account beside its pool. `creatorPayout` is the one function that
says who gets the pot when a market resolves; a void gives every fee back.

### The book as a market maker (issue #219)

The book is the second maker (`server/makers/book.ts`, type `book`): the LMSR cut into levels of 0.1% (`lib/book.ts`), which
holds the LMSR's cash at every level boundary and at least it in between (`specs/market-maker.md`, PR #398). It was
called the ladder in #219, its levels rungs and its level boundaries knots.
It is chosen by the admin setting `default_market_maker` and by nothing else: the create page and `POST /markets` have no
choice of maker. With the setting unset every new market is a book (owner, Dec 5); a market that exists keeps its maker,
and an open LMSR market moves to the book only by an admin's move.

- **Frozen as integers.** The levels are computed once, when the market opens, and stored in `markets.maker_params` as
  text (JSON with decimal strings, `lib/book-params.ts`; null for the LMSR), 490 levels on each side and the cap of
  levels for one order, about 20 kB. Every price after that is integer arithmetic on what was stored, so a change of
  runtime or of `lib/book.ts` cannot move a micro-unit of an open market. `b` is `markets.b` and never changes
  (invariant 4), and the levels are never rewritten: the state of the book is the two share counts of the market, and an
  order writes no level. The defaults (0.1% steps up to 99%, `BOOK_DEFAULTS` in `lib/book.ts`; no cap of levels for one order)
  come from the simulation `npm run sim:book`.
- **The pool.** `b·ln 2 + min(q) + P(|d|)`, with `d = q_yes − q_no` and `P` the chord of the LMSR's cash between level boundaries. An
  order costs the change of it rounded up once (`lib/book-order.ts`), so the pool is the value plus at most one micro-unit
  an order, as for every maker (clause 1). At a level boundary the book holds exactly the LMSR's cash for one order from
  the opening; after several orders the LMSR's own rounding of each order can keep up to one micro-unit an order more.
- **It ends at its last level.** An order may walk the whole book; one that would take the position past 99% or below
  1% is refused with `invalid_size` (clause 5 of the contract) and nothing is written; a market never leaves the
  book. The refusal names the largest order that works (the maker's
  `limit`: in the message, in `details.maxSharesMicro`, and with the price it ends at in `details.priceAfter`), and a
  quote carries the same size as `maxSharesMicro` (`null` for the LMSR), which the trade box shows. Resolve, void and the redeem of pairs are the engine's and unchanged: they move money
  between accounts, and the pool covers every claim.
- **The pages.** The trading widget stages trades on a book market with `lib/book-curve.ts`: the LMSR's price at the
  position, the book's own integer cost (`orderCostMicro`), so a staged order is not refused for costing more than shown;
  a book with several layers (re-anchored) has no curve (`UNPRICED`). `collateralDepth` is off: no depth text on the
  create page. The trade box sizes a stake against the book's own integer prices (`sharesForStake`). The shown price is
  the LMSR's curve.
- **Unreadable levels.** A market whose `maker_params` cannot be read is refused (`invalid_market`) and `money:check` names it.
- **The fade (#219, `specs/market-maker.md` 7.1).** Where real orders give depth, the maker takes back its own unfilled levels
  and offers them again when the depth goes (`lib/book-fade.ts`, pure; `server/book-fade.ts`, the hook and the admin reads).
  It is reversible by construction: a taken-back level goes on a shelf in the stored state (`maker_params` in its layered form,
  `{"v":2,"seq":…,"layers":[…]}`, told from the recipe, which is also version 2, by the `"seq"` prefix), not out of it, and a filled
  level never goes. It is gradual and takes the whole side (owner, Dec 5): each side weighs its own real depth within 10 points of
  the reference price (the middle of the best bid and ask of the whole book) against `b*`, and pulls a quarter of its unfilled
  levels per step, the ones whose lower whole percent is one of `k` in every 4, so the quotes thin out evenly; step `k` comes at
  `k/4` of 125% of `b*` and goes below `k/4` of 75% (hysteresis). At 125% the whole side is pulled, tails too; an admin can
  keep the tails with a band (`bandTicks` below 99). Each step out waits out 12 hours of depth (the hold advances at events, not by
  a timer); a step back in is taken at once. The step of each side is kept in the state (`"steps":{"up":…,"down":…}`). A return to a state the
  market has left costs `b·KL(book ‖ maker)`; if that is more than `staleCostMaxPct` (0 by default) of the free reserve, the maker
  re-anchors instead: a new layer with its own `b` (at least 5% of `b`, up to 4 layers), every pulled level of the older layers
  retires, and the new layer is pulled at once to the steps the sides are at. With no room for a layer, or one too thin, the
  maker consolidates (`residualLayers`): the inventory of all layers becomes at most two `frozen` layers that offer nothing,
  every unfilled level retires, and one fresh layer takes what is left of `K`, so the maker always quotes again. The reference
  price is the mid of the whole book, so cancelling one side of the real depth can move it with no trade and make a return stale;
  that is the rule working. The worst loss of all layers together never exceeds `K`.
  The hook (`runFade`) runs in the transaction of every order that can change the depth (a market order, a limit order, a cancel),
  after the trade and under the market's lock; it reads the real depth once through `depthSource` (`depthByLevel`), and a failure
  rolls back its savepoint, not the order. `book_fade` is `auto` (default) or `off` (the kill switch, which restores every faded
  market at once), per market too; `book_fade_events` is the audit, one row per event. The public part is `makerState` on the Market
  response (`whole`, `faded`, `layered`, since, why), with no exposure or reserve numbers; admins read the rest at `/admin/book-fade`.
  `scripts/book-fade-sim.ts` is the simulation behind the defaults.

### Limit orders on a book (issue #219)

A market whose maker offers levels (`MarketMaker.levels`, today the book) also takes limit orders: one YES-priced book of
the open orders and the maker's levels, in whole percent. Every other market (the LMSR) refuses them
(`limit_orders_unsupported`) and its trades are untouched. The rules of matching are pure (`lib/matching.ts`, unit and
property tests); `server/limit-orders.ts` carries them out and `server/resting-orders.ts` reads and closes the orders.

- **One path.** A market order and a limit order are the same walk (`bookTrade`): the open orders and the levels, price
  order, the oldest first at equal prices, a resting order before a level at its price, at most 1000 fills (a guard on one transaction: an order that would meet more is refused whole). What crosses
  fills at once at the resting order's price, and the rest of a limit order rests (no limit on the number or the size of open orders; what rests is at least 0.01 share, so dust cannot fill the 1000-fill guard). `quote` and `trade` use it for a market with a book, and the same code fills both.
- **Fills.** A buy meets a sale as a transfer of shares and cash. Two buys of opposite outcomes make a pair (the pool grows
  by 1 a pair), two sales of opposite outcomes hand a pair back. Every account a fill touches then has its free pairs
  closed, and each resting owner gets a row of `orders` of its own (`resting_order_id`) that the tape, the price history
  and the site statistics leave out. The fee is on the incoming order's whole cash, never on a resting order.
- **Escrow.** A resting buy's cash is held in the maker's account (`escrow` ledger rows, `resting_orders.escrow_micro`) and
  counted apart from the pool, as the fee pot is; a resting sale locks the shares in place (an account's free shares are
  its position less its open sales). `money-check` includes both.
- **Locks.** The market first, then the accounts the order meets with the maker's in one statement in id order, then their
  positions by account and outcome. A resolve or a void cancels every open order first (the escrow back to its owner) and
  then pays as before. A pause refuses a new order and allows a cancel.
- **The API.** `POST /markets/{id}/limit-orders`, `DELETE /limit-orders/{id}`, `GET /me/limit-orders` (an account's own
  orders, open and closed, filled shares included) and `GET /markets/{id}/book` (the depth by level: the maker's shares, the
  others' and the viewer's own, never who). `Market.hasBook` says whether a market takes limit orders.
- **Tests.** `matching` (unit and property), `limit-orders` (the engine: money, locks, caps, resolve and void) and
  `money-limit-orders` (random sequences with `checkMoney` after every step).

### The reference price (issue #219)

What the pages show as a market's YES price is its reference price, `lib/reference-price.ts` (`specs/market-maker.md`
section 7): the maker's price while no real order rests near it, and once some do, the maker's price moved toward the
mid of the best bid and ask (the maker's and the resting orders' together) by the resting orders' share of the depth
near the price (`R / (R + M)`, both as the `b` that moves the price as far per share, so that depths add); a spread over
10 points reads the last trade. It never leaves the maker's quote, and without real depth it is the maker's price
exactly: the LMSR has none, and a book has none until limit orders rest in it, so no page changes for them.

- **Stored with the fill.** `orders.reference_price`, `best_bid`, `best_ask`, `real_depth` and `maker_depth` (all null for
  a fill from before) are written in the fill's own insert, and `markets.headline` (the sort price) and the same four
  figures on the market in its update (`server/reference.ts`): no statement of their own. The real depth is read only for a
  maker with levels of its own (`MarketMaker.standing`), through `setDepthSource` (`depthByLevel` of the limit orders). A
  change of the book that is no fill asks `currentReference` and the engine stores it.
- **Read by the pages, not by the money.** The cards, sparklines, day change, `𝔼` and the chart read `reference` (the
  market, `MarketJson.reference`) and `referencePrice` (a fill) before the old columns; `outcomes[].price`, `priceBefore`
  and `priceAfter` keep their meaning, the maker's. Marks, sale values, quotes and the trade box stay on the maker's
  price: they are what a trade would meet. Nothing the engine or `money:check` reads depends on these columns.
- **The forecast weights** a market by `makerDepth + realDepth` when it has a snapshot (`weightOf(market, depth)`),
  else by its maker's `b`: the same number while nothing rests in it.

### Uploaded exports (issue #33)

A submission can instead be an export its prover built on their own machine (for Lean, lean4export's NDJSON,
compressed with zstd), for a verifier whose manifest has the entry point `verify_export`. It is for proofs whose
build is too large or slow for our machines: none of the prover's code runs here, only the checks, on the exported
terms. The choices, and why:

- **Straight to R2.** The browser or agent PUTs the file to a presigned URL (`src/verify-worker/exports.ts`). A Worker's
  request body is far smaller than an export, and only the verification Worker holds the store's credentials, so the
  web app asks it to sign. The URL signs the length and the sha256, so R2 takes no other bytes under that name.
- **Keyed by account and hash** (`uploads/exports/<account>/<sha256>.zst`, `exportKey`). A file counts as uploaded only
  by whoever sent its bytes: the hash is public on every submission's page, so a content-only key would let anyone
  submit someone else's export as their own. What is judged is still the hash: a pass on it is everybody's, as a
  commit's is.
- **Kept a week, used for three days.** R2's lifecycle deletes `uploads/` after 7 days (`infra/cloudflare/environment`);
  a submission takes an upload at most 3 days old (`EXPORT_FRESH_MS`), so its run can still read it. A verdict keeps
  only the hash. An operator can't retry a stalled one whose file is gone.
- **Hashed in pieces in the browser** (`src/lib/sha256.ts`, our own SHA-256 tested against Node's): WebCrypto
  only hashes a whole buffer, and a gigabyte at once can be more than a tab may hold. A small function, not a
  dependency.
- **Counted per account** (`export_uploads`): 20 uploads and 5 GB a day, counted when the URL is handed out, since the
  store can't count.
- **A submission without a repository.** `submissions.repo_url` and `commit` are null for an export, `export_bytes`
  and `export_source` set (a check constraint keeps it one or the other). The source link is the prover's word,
  shown as unverified. The rest (reuse, due dates, paused markets, quotas) is as for a repository.

How to write one: [verifiers/README.md](../verifiers/README.md).
The Lean verifier: [theproofnetwork/lean-verifier](https://github.com/theproofnetwork/lean-verifier) (folder `src`).

Every verifier has a manifest.

### Questions with explicit answers (issue #34)

The Lean verifier declares an optional `holes` challenge field. The platform stores and displays it with the
other challenge parameters, which keeps the named holes part of the challenge's identity. The market still
resolves YES when a submission proves the theorem and supplies accepted values for every named hole.

The verifier checks the placeholder definitions when the challenge is created. For repository submissions and
uploaded exports, a dedicated sandbox checks the original answer expressions alongside the statement comparison
and kernel checks. Looking at the syntax ensures a proof of a computation's correctness still has to supply its
result. The answer check uses the existing verification resource limits. A passing run keeps the check's answer
preview in its verdict message, which the submission page renders as plain text.

## Stack

This is the acceptodds stack.

| Layer        | Choice                                                                                    |
| ------------ | ----------------------------------------------------------------------------------------- |
| Web and API  | Next.js App Router on Cloudflare Workers through vinext, TypeScript strict                |
| Database     | Postgres 19 behind Hyperdrive, Drizzle ORM and drizzle-kit                                |
| Files        | Cloudflare R2                                                                             |
| Auth         | Better Auth (sessions for people, API keys for agents)                                    |
| Validation   | Zod, with an OpenAPI spec generated from it                                               |
| UI           | Tailwind v4, Radix (`radix-ui`; modal dialogs are the native `<dialog>`), KaTeX for LaTeX |
| Email        | Resend                                                                                    |
| Tests        | Vitest and fast-check                                                                     |
| Verification | `src/verify-worker` (TypeScript), `../executor` (Rust, gVisor), AWS                       |

Reuse from acceptodds rather than rewriting:

- the LMSR engine and its property tests
- the integer micro-unit ledger and the house account
- the conservation test
- auth and API keys
- the OpenAPI and `llms.txt` setup for agents

Copy the code in, without making acceptodds a shared dependency.

## Services

| Service              | Where                      | Role                                                                                                                         |
| -------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| web Worker           | `src/worker.ts`, `src/app` | UI and `/api/v1`. All writes to markets, the ledger and submissions. Every minute: what ended, what was copied, due markets. |
| verification Worker  | `src/verify-worker`        | Leases and reports, fetch and image queues, metering, machines. Writes only the schema `verify`.                             |
| compute, fetch nodes | `../executor`              | Run verifiers' steps; copy repositories and images. Exist only while there is work.                                          |
| Postgres             | `../infra/postgres`        | The only source of truth.                                                                                                    |

Migrations run as their own step, and `src/db/grants.ts` sets what each role may do after them.

### Admin views live in a separate dashboard

What the verification backend is doing (nodes, jobs, archives, snapshots, image copies, the outbox, alarms and the
platform's budget) is not shown by the platform. Operators see it on a private dashboard at dashboard.qedmarket.com
(repository `theproofnetwork/qedmarket-dashboard`), which reads the prod Postgres directly as a read-only role (#293).
That role, not `app`, is what may read `verify.archives` and `verify.nodes` (never a node's `token_sha256`).

The reason: these views were internal-only read endpoints (under `GET /api/v1/admin/`) and a page (`/admin`) that no
trader or agent needs, in the public API and the web Worker only for operators, and they made `app` read tables it
otherwise never touches. Admin _actions_ stay in `/api/v1` (pause, resume and void a market, verifier and challenge
blocks, image and submission retries, bans, tags), so they keep their schemas, checks and audit trail; the dashboard
calls them with each admin's own admin-scoped token. The in-page admin controls on problem, profile and submission
pages stay for now.

### Link previews are drawn per request, and counted when fetched

Problem pages (`/problems/<n>/image`), comments (`/comments/<id>/image`) and every other page (`/preview`, set in
`app/layout.tsx`) have an `og:image` drawn by `next/og`, so it shows the prices and charts as they are. Drawing costs
a database read and a render, so each is kept a day in the Workers cache of the data centre (`cachedPreview`, no
binding needed): a service showing a link, or a person, gets a copy at most an hour old, and a crawler (a search
engine, a scraper) any copy kept, and never makes a new one while one is. The fonts are Gelasio and Inter,
fetched from Google Fonts once per isolate: the site's own faces are the reader's system fonts (Georgia, the system
sans), which can't be bundled; Gelasio is metric-compatible with Georgia. Without them the renderer's built-in sans
draws the image.

The rankings have previews too (#361): `/ranking/image` (the top five by the order and the one board in the address),
`/institutions/image` and `/institutions/<name>/image`, each with the date, since a ranking is only true on a day. Each
state has one address (`lib/ranking-share.ts`: a default is left out, anything else is dropped, two boards are everyone's,
a search for a trader is not followed), so a query can't make a new copy; a board or an institution the ranking doesn't
show is a 404 before the cache is asked. Their share buttons are the plain `ShareDialog`: the link keeps the page's whole
address, the text names the order and the boards and never a trader searched for.

A preview fetched by a service showing a link (X, Slack, WhatsApp, … by User-Agent: `lib/link-preview.ts`
`unfurler`) is sent to Umami from the server as a `link_unfurled` event (`target` the service, `page` which preview),
since no browser of ours is there to send it. It is the only server-side Umami event, sent after the response.

### Profile links are a handle, one row per site, unverified (#371)

A profile can link to GitHub, ORCID, X, Bluesky, Mastodon, LinkedIn and one website. Each is a row of `account_links`
(`account_id`, `kind`, `value`, `verified_at`; one per account and site). The person gives the handle or id and
`lib/profile-links.ts` builds the address, so a link is always to its site and a URL is never taken where a handle is
expected; only the website is an address, and only `https://`. The same pure function checks a value in the settings
form, in `PATCH /me` and when a stored row is shown, which skips a row that would not pass. Values are plain ASCII (a
Unicode host is stored as punycode), so nothing in a link can draw as something else.

A table of rows, not a column of JSON, so that `verified_at` can be set per link when verification exists (OAuth for
GitHub and ORCID, a link back for websites and Mastodon; none is built yet) and a new site needs no migration: `kind`
is text, its list lives in code. A changed value clears `verified_at` in the same statement. Links are public and
shown as "not verified"; nothing fetches them. Removing an account's links is one function, `clearProfileLinks`.

### The changelog and the roadmap are Markdown files in the build (#221)

`/changelog` shows `CHANGELOG.md` (entries, newest first) and, as its `#roadmap` section, `ROADMAP.md`; `/roadmap`
redirects there, and `/changelog/feed.xml` is the same entries as an Atom feed. Both files sit in `platform/` and are
imported as text at build time (`import text from '../../CHANGELOG.md?raw'`, `lib/changelog-source.ts`), not read from
disk: a Worker has no file system. Vite reads `?raw` by itself (the Workers build, Vitest); `next.config.ts` has a rule
for Turbopack and one for webpack (`next dev --webpack`), which vinext reports as ignored. A person owns the wording, so a change to it is a pull request and a deploy, like the
legal pages; a draft may be made from the merged pull requests, never published unread. A section is `## YYYY-MM-DD`
and an optional title, then a list (`lib/changelog.ts`); a test reads the file and fails on a section the page would
leave out. An entry's id is its date, counted from the oldest of that day, so a feed reader's ids do not change when an
entry is added on top.

A reader can tell what a person wrote from a draft: a line written by hand is a quote that starts with
`> **From the team:**`. It is plain Markdown (it reads as a quote on GitHub), taken apart by `splitTeamNotes` outside
code blocks, shown in a labelled box, and its entry is tagged "By the team" beside the date. The feed keeps the words, in
the entry's HTML. The roadmap has no marker: all of it is by hand.

## Currency and ledger

The currency is a crypto token we mint ourselves, called QED here, with no real value at first.

- **On-chain: a standard ERC-20 on an EVM chain.**
  - We hold the mint key.
  - New accounts get a starting grant.
  - Recommended chain: an L2 such as Base, with a testnet first, so gas is negligible.
- **Trading happens off-chain, against a custodial Postgres ledger.**
  The LMSR needs fast, atomic trades, so the platform holds deposited tokens and keeps balances in Postgres:
  - integer micro-units in `BIGINT` columns
  - double-entry rows
  - a house account
  - the conservation invariant from acceptodds
  - one transaction per trade
  - **Market gifts (#381).** Every trader gets one free creation, including traders who already opened a paid market.
    New accounts start with one credit. The backfill gives a credit to existing traders who have no unused credits and
    have never redeemed a gift. Operators can add more by increasing `accounts.free_market_creations`.
    When funded, `house:treasury` posts the standard collateral
    and gets the unused balance back at resolution or its collateral back on a void. Opening a gift market decrements
    the account's credits in the same transaction as the ledger transfer. Pending checks spend a credit only when they
    open. The browser requests gift-only opening when it shows the discount, so a credit used elsewhere during a check
    cannot turn into a charge. An operator must fund the treasury from existing tokens to make gifts available.
  - Agents trade over the API without signing anything per trade.
  - A trader can send another trader what they earned, their balance less the grants they were given
    (`POST /me/transfers`, issue #70): one `transfers` row and a balanced pair of `transfer` ledger rows, in one
    transaction, like a trade. It stays off-chain and mints nothing.
  - A grant can't be sent on as it is, but grants can still be pooled through trades: one account trading against
    another, through a market, turns the other's grant into its own earnings, even before the market resolves. So an
    account sends at most 100 in any 24 hours (`TRANSFER_DAILY_MAX_MICRO`), which bounds how fast such money moves on.
    The cap is a decision still to be confirmed (#97).
  - **Transfers are paused** (issue #285, decided by Ben, December 2026): `TRANSFERS_ENABLED` in
    `src/lib/transfer-limits.ts` is `false`. `sendTransfer` (`server/transfers.ts`), the only code that writes a
    `transfers` row, refuses every new transfer with `403 transfers_paused` ("Transfers are paused"), so the API, an
    agent's key and the site's form all stop there. A retry with the idempotency key of a transfer sent before the
    pause still answers with that transfer. `GET /me` reports `sendableMicro` as 0. The portfolio and profiles show
    no send form; the portfolio still lists past transfers and `GET /me/transfers` still answers, so balances still
    add up. The OpenAPI spec and `/agent.md` say transfers are paused. The seed writes its transfers as rows from
    before the pause. The table, its rows and the code stay. Grants, admin adjustments, market collateral,
    crowdfunding and payouts are not transfers between traders and are not gated.

    To turn transfers back on: set the flag to `true` (the form, `GET /me`, the seed and the docs follow it), delete
    `tests/integration/transfers-paused.test.ts` and the "transfers are paused" block of `tests/unit/send-money.test.ts`,
    and drop the `vi.mock` of `@/lib/transfer-limits` in `tests/integration/transfers.test.ts` and `engine.test.ts`,
    which then does nothing.
- **The chain is where the tokens live, and deposits and withdrawals move them.**
  - A deposit to the platform's address credits the ledger after enough confirmations.
  - A withdrawal debits the ledger and sends the tokens.
  - The ledger's total always equals the platform's on-chain holdings, plus tokens not yet granted on-chain.
    That is a reconciliation check, run by `ops`.
- **A `chain` service** owns the keys and talks to the chain:
  - it watches deposits and sends withdrawals
  - it mints grants
  - it publishes a periodic on-chain commitment to the ledger, a Merkle root of balances and resolved markets, so anyone can audit the platform
  - The app never holds a private key.
- **Resolution stays off-chain in the first version**, since the verdict comes from the verifier.
  Recording each verdict and its image digest on-chain, or moving settlement fully on-chain, can follow without changing the API.
- **The legal caveat still applies.**
  A transferable token can be listed on an exchange and gain real value.
  Whether withdrawals are open from day one is a decision for Luis and Ben.
- **The real-money checking fee** has its own table: no foreign key to the token ledger, and no query that adds the two.
  It never buys QED.
  For the first version, a free daily quota of checks is enough.

## Environments

| Environment | Where                                                                                                |
| ----------- | ---------------------------------------------------------------------------------------------------- |
| dev machine | `npm run dev` and Postgres in `docker-compose.dev.yml`; `npm run dev:workers` in the Workers runtime |
| dev         | its own pair of Workers, database, bucket and machines, behind Cloudflare Access                     |
| prod        | the same from `../infra`, at qedmarket.com ([PRODUCTION.md](PRODUCTION.md))                          |

How to deploy dev is in [BACKEND.md](BACKEND.md#running-it).

## Layout

```
src/
  app/             Next.js routes: pages, /api/v1
  server/          markets (LMSR), ledger, challenges, submissions
    compute/       wallets, queue, archives, fetches, images: what both Workers use
    verification/  outcomes of markets, alarms
  lib/contract/    what verifiers, nodes and Workers agree on (JSON Schemas: ../contract)
  db/              Drizzle schemas (`schema.ts`, `verify-schema.ts`) and roles
  verify-worker/   the verification Worker
  worker.ts        the web Worker
../executor/       runs on the nodes
../verifiers/      the author guide, a local tool, the verifiers
../infra/          Cloudflare, AWS, Postgres
```

## Open

- **Payments:** a free quota first, or Stripe from day one?
- **Whether a new challenge gets a review window** before its market opens.
- **The chain:** which one (Base recommended), and whether withdrawals are open from day one.
- **On-chain resolution:** record each verdict on-chain, or settle markets fully on-chain later.
