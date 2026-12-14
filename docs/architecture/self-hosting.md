# Self-hosting KP — run it in your own environment

_Run KP on your own infrastructure (Docker / VPC / on-prem / your laptop), keep all
candidate PII on your host and in your region, and route every AI call to models you
control._

> **You already have the right to do this.** KP is **AGPL-3.0**
> (`LICENSE`) — self-hosting is the default posture of the product, not a licensed
> concession, and an earlier revision of this page that deferred to an open "license
> decision" is superseded (see `docs/product/enterprise-readiness.md` §5, E-SH-1).
> Two consequences worth stating up front:
>
> - **A self-hosted install is not metered.** No plan, no quotas, no 402s: with no
>   billing provider configured and no billing history, every meter resolves
>   unlimited (`app/_lib/billing/mode.ts`). The Billing tab says so rather than
>   showing you plans you cannot buy.
> - **If you modify KP and offer it to others over a network**, AGPL §13 requires
>   you to offer those users your modified source. Point
>   `NEXT_PUBLIC_SOURCE_REPO_URL` at your fork and the app's own footer links there.
>
> **Still open on the roadmap:** a Postgres backend for large multi-user installs
> (E-SH-3, `docs/architecture/postgres-backend.md`). Container packaging,
> configuration, the external-egress inventory, the production checklist and the
> hard offline flag (§7) are all shipped.

---

## 1. What you get

One container runs both halves of KP:

- the **Next.js 16 app** (`next start`), and
- its **Python "jobfit" pipeline**, which the app spawns per request (CV parsing,
  analysis, matching) — so the image ships Node 24 **and** Python together.

State is a **single SQLite file** on a mounted volume. There is no external
database, cache, or message broker to operate — back up one file and you have
everything. (For large multi-user installs, a Postgres backend is on the roadmap,
E-SH-3 — see `docs/architecture/postgres-backend.md`.)

The image is a **slim standalone build** (~465 MB): Next `output:"standalone"` traces
only the server files + the minimal `node_modules` it actually needs, rather than
shipping the whole source tree and full dependency set.

## 1a. Roles and responsibilities under the EU AI Act

**Read this before §2 if you will run KP on real candidates in the EU.** KP is a
**high-risk AI system** under Annex III point 4 (employment — recruitment and
selection): it analyses, filters, scores and ranks job applicants. That
classification is not a posture KP adopts to be cautious; it is the one the Act
assigns, and the article-by-article map is
[`docs/features/compliance/ai-act-conformity.md`](../features/compliance/ai-act-conformity.md).
The rest of this page tells you how to run KP. This section tells you **which
duties land on you when you do**, because until 2026-09-08 this guide answered
that question nowhere.

*This is an engineering artifact, not legal advice. Where a point below is KP's
own judgement rather than the Act's text, it says so.*

**Timing.** The Annex III obligations apply from **2 December 2027** — Reg. (EU)
2026/1744 (the AI Omnibus, in force 27 July 2026) moved them from 2 August 2026.
Three things were **not** deferred and bind you today: the **Art. 5**
prohibitions, **Art. 50** transparency (candidates must be told they are
interacting with AI), and **Art. 4** AI literacy. All of GDPR is untouched by any
of these dates.

### Being open source and free does not change any of this

Art. 2(12) exempts free and open-source AI systems from the Regulation — **but
that exemption expressly does not reach high-risk systems, Art. 5, or Art. 50**,
which is all of KP's exposure. And Art. 3(3) defines placing on the market as
supplying for distribution or use *"whether for payment or free of charge"*, so
AGPL distribution is placing on the market. The KP vendor is therefore the
**provider** in every configuration — SaaS, your Docker Compose, your air-gapped
cluster. Being AGPL and free buys nothing here, and you should not accept a
claim from any vendor that it does.

### Which role you hold

| You are | When | What binds you |
|---|---|---|
| **Deployer** | You run an **unmodified** KP build, under KP's name, for its intended purpose | **Art. 26 only** — see the checklist below |
| **Provider** | Any one of the three Art. 25(1) triggers below fires | **The whole Art. 16 chain**: Art. 9 risk management, Art. 10 data governance, Art. 11 + Annex IV technical documentation, Art. 12 logging, Art. 13 instructions for use, Art. 14 human oversight, Art. 15 accuracy/robustness/security, Art. 17 QMS, Art. 43 conformity assessment, Art. 47 declaration of conformity, CE marking, Art. 49 registration, Art. 72/73 post-market monitoring |

**Art. 25(1) turns a deployer into a provider on three triggers:**

1. **You put your own name or trademark on it.** Note that **§8b of this very
   guide** — custom domain and white-label branding — is a documented path to
   doing exactly that. Setting a display name and logo in Settings → Branding so
   your recruiters and candidates see *your* product, on *your* domain, is the
   textbook Art. 25(1)(a) case. That does not make white-labelling wrong; it
   makes it a decision with a consequence, and this guide previously described
   the feature without naming the consequence.
2. **You make a substantial modification.** Art. 3(23) defines this as a change
   *not foreseen or planned in the provider's initial conformity assessment*.
3. **You change the intended purpose** — using KP to score existing employees for
   promotion or termination, for example, rather than candidates for selection.

### KP's foreseen-configuration envelope

Art. 3(23)'s test is drafted so that **the provider's own conformity assessment
sets the boundary**, and the Commission's Art. 25 value-chain guidelines are
announced but not published. So KP has to say where the line is, and this is KP's
statement of it. **It is a judgement call, not a citation** — and KP is bound by
whatever it declares here, so it is written to be honoured rather than to be
convenient.

**Foreseen — ordinary configuration. Use these freely; you remain a deployer:**

- **Per-stage automation gates** (`app/_lib/decision-config-schema.ts`) —
  including setting a stage to `auto`. The shipped default is `human` on every
  stage, and every unattended step is logged with the plan that allowed it. The
  behaviour of a delegated gate is designed-in and assessed. *(One caveat that
  is a truthfulness problem rather than a conformity one: with an `auto` gate,
  the candidate-facing AI disclosure's claim that a human makes every advance
  and offer decision becomes false. That is KP's bug — tracked as G16 in the
  conformity pack — not yours, but you should know it while it is open.)*
- **Screening thresholds and per-family floors**
  (`app/_lib/screen-wave.ts` — `rejectBottomPercent`, `maxMatchToReject`,
  `familyFloors`, the calibration holdout rate). These are parameters the system
  was built and calibrated to carry; they ride the sealed `policyVersion` on
  every record, so a changed threshold is evidenced rather than hidden.
- **Choosing among the shipped model adapters** (`app/_lib/llm-config.ts`:
  `anthropic`, `openai`, `azure_openai`, `gemini`, `openrouter`, `qwen`,
  `ollama`, `claude_cli`) — including Azure OpenAI in your own tenant. Each is an
  integration KP wrote, tested and disclosed.
- **Locale and JD/comms template choices**, branding colours, retention window
  (`KP_CONSENT_TTL_DAYS`), `KP_OFFLINE`, and the deployment shape (Compose, Helm,
  air-gapped).

**Arguably NOT foreseen — KP's judgement is that these can cross into Art. 3(23),
and you should assume they do:**

- **Editing the scoring or evaluation prompts.** The prompts are the assessed
  artifact. A rewritten scoring prompt is a different scorer with a different
  accuracy profile, and KP's calibration, name-neutrality and bilingual-parity
  evidence no longer describes what you are running.
- **Pointing the scorer at an arbitrary self-hosted model.** §5 documents
  `OPENAI_BASE_URL` against vLLM / Ollama / LiteLLM, and that path is genuinely
  supported for privacy — but a model KP never benchmarked, reached through the
  `*` wildcard so that *everything* including scoring runs on it, is not a
  configuration KP assessed. Using a private endpoint for JD drafting or summary
  text is a much weaker case than using it for the score that rejects people. KP
  does not claim to have drawn this sub-line precisely; it claims the score is
  where it matters.
- **Anything that changes what the score means** — replacing the taxonomy,
  post-processing scores before they reach the wave, or scripting around the
  approval token.

If you are inside the first list, you are a deployer. If you are in the second,
plan on the Art. 16 chain, and note that you cannot inherit KP's conformity
assessment for a system it does not describe.

### Your duties as a deployer (Art. 26), briefly

Enough to act on. The full quick-sheet is §5 of the conformity pack.

- **Art. 26(2) — assign human oversight to competent people with authority.**
  Named natural persons, with the standing to actually stop or override a
  decision. In KP that means giving every reviewer a signed-in account carrying
  a name, or setting `KP_OPERATOR_NAME` (§3). KP enforces the sharp end of this:
  a bulk rejection whose approver cannot be named is **refused**, not sealed.
- **Art. 26(6) — keep the automatically generated logs for at least 6 months.**
  KP never prunes the decision chain, so the practical duty is on your backups
  and your SQLite file (§10): do not restore a truncated database over a live
  one, and keep at least 6 months of decision history.
- **Art. 26(7) — inform workers' representatives before putting the system into
  use.** Before, not after, and it applies to workplace deployment generally.
  In Germany this is much sharper than the Act: BetrVG § 95(2a) makes
  AI-generated selection criteria **co-determined**, so your works council has a
  statutory role and will ask you to enumerate the thresholds and family floors
  above.
- **Art. 4 — AI literacy for the recruiters who use it.** Softened by the
  Omnibus to an effort obligation, but enforceable since 2 August 2026. Your
  recruiters need to understand what the score is and is not.
- **Art. 50 — candidates must be told.** KP renders this for you on every public
  candidate surface (`AiDisclosure`); the duty on you is **not to fork it out**.

**Art. 27 (fundamental-rights impact assessment) most likely does not apply to
you.** It binds deployers that are **public bodies**, or private entities
**providing public services** — plus a narrow set of creditworthiness and
insurance-pricing cases. An ordinary private employer hiring for itself is not
in scope, and this guide will not pretend otherwise to be safe. A **DPIA** under
GDPR Art. 35, by contrast, **is** required for AI-assisted CV screening, and
France, Germany and Czechia each name this processing on their Art. 35(4) lists.
That one you owe regardless of any AI Act date.

## 1b. If NIS2 binds you, KP is one of your suppliers

Skip this if you are not an essential or important entity. If you are — hospital,
bank, energy or water utility, digital infrastructure, public administration, or
whatever your member state's transposition caught (in Czechia, the Cybersecurity
Act in force since 1 November 2025) — two things follow from running KP. Neither
of them is a claim that KP makes you compliant.

**Your Art. 21(2) measures have to reach your suppliers, and this is one you can
evidence.** NIS2 (Directive (EU) 2022/2555) Art. 21(2)(d) requires supply-chain
security covering the relationship with each direct supplier, and Art. 21(2)(e)
requires *"vulnerability handling and disclosure"* as part of acquisition,
development and maintenance. When an auditor asks what happens if your recruiting
system turns out to have a vulnerability, the artifact to hand them is
[`SECURITY.md`](../../SECURITY.md): a private reporting channel with a stated
acknowledgement target, and — the half that matters on your side — a **published
outbound channel** (a GitHub Security Advisory per fixed vulnerability) with a
stated publication latency. Read that latency and decide whether you can live
with it: it is a target set by a small team, not a contractual SLA, and pretending
otherwise here would be the kind of claim this guide refuses to make.

**Your Art. 23 clock starts when *you* become aware — not when KP publishes.**
Early warning within 24 hours, incident notification within 72, final report
within one month. A KP advisory is a *notification source* feeding that clock, not
a substitute for it, and it only feeds anything if somebody on your side is
actually subscribed. So assign that to a person. The mechanics are in
`SECURITY.md`; the short version is Watch → Custom → **Releases** on the
repository, or its `releases.atom` feed. Note also that **nothing in KP pushes a
security notice into the product UI** today — there is no in-app banner to wait
for, which is exactly why the subscription is the control.

*Same caveat as §1a: engineering artifact, not legal advice.*

## 2. Quick start (Docker Compose)

*One person on one computer, no Docker:* `npm run up` (`scripts/up.mjs`) checks Node 24
and Python 3.11+, installs what is missing, and starts the app on an unseeded, persistent
workspace (`data/kp-owner.sqlite`, `KP_EMPTY=1`) so the first-run wizard runs; `-- --demo`
starts the seeded demo instead. It runs `next dev`, so it is a desk install, not a server.

### 2a. `npm run up -- --public` — candidate pages on the internet from a desk install

Candidate links (offer, scheduling, interview, apply, status) must open on the
candidate's machine, and on a desk install they point at `localhost`. `--public`
fixes that for the length of one run:

1. **Open mode and a weak password are refused.** `up` reads `KP_OPERATOR_PASSWORD` the
   way `next dev` will: from the shell, or else from the first of `.env.development.local`,
   `.env.local`, `.env.development` and `.env` that assigns it. If it is missing or
   shorter than 12 characters, `up` asks for one in a terminal (hidden, 12+ characters,
   typed twice). In a session with no terminal it exits non-zero with a one-line fix and
   never prints the password. A typed password is
   handed to the app's environment for that run only and is **not written to disk**
   (the auth layer compares a plaintext env value, so there is no hash to store); put
   it in `.env.local` to stop being asked.
2. **A Cloudflare quick tunnel** (`cloudflared tunnel --url http://localhost:<port>`)
   gives a `https://….trycloudflare.com` address; `up` passes it to the app as
   `APP_BASE_URL` (and `NEXT_PUBLIC_APP_BASE_URL`, effective because `next dev`
   inlines it at compile time), so `publicBaseUrl()` builds every candidate link on it.
3. **Only the candidate surface is exposed.** `up` gives the tunnel's hostname to the
   app as `KP_PUBLIC_HOST`. On that hostname `proxy.ts` serves only the candidate
   surface (`app/_lib/auth/public-host.ts`), which covers:
   - every path the public allow-list (`app/_lib/auth/public-routes.ts`) admits: the
     token doors (`/interview/<token>` and
     `/api/interview/{connect,complete,director,recording,turn,speak}`, `/schedule`,
     `/offer`, `/apply`, `/status`, `/data`, `/stop`, `/skill`, `/devcase/apply`,
     `/invite`, `/jds`), the legal and trust pages, the machine webhooks,
     `/api/health` and `/api/brand/logo`;
   - framework assets under `/_next/`.

   The studio's own doors are **not** served there, even though the allow-list admits
   them on other hosts: `/`, `/login`, `/signup`, `/api/auth/*` and `/api/demo`.
   Everything else, including the workspace and every recruiter API, answers **404,
   exactly what an unknown route answers**. It is not a 401 and not a /login redirect,
   because a login form would advertise that a studio sits behind the address. This
   holds in open mode too. You use the studio at `http://localhost:<port>`, behind the
   operator password as before. Traffic passes through Cloudflare.
4. **`cloudflared` is a third-party binary you install** (`winget install --id
   Cloudflare.cloudflared`, `brew install cloudflared`, or the Linux package). KP
   never downloads it; without it `--public` prints these instructions and exits non-zero.
5. **A quick tunnel's address changes on every start.** Links already mailed to
   candidates from an earlier run stop working. For an address that lasts, use a named
   tunnel (§2b). Ctrl+C stops the tunnel with the app.
6. **Quick tunnels do not carry Server-Sent Events** (a documented Cloudflare
   quick-tunnel limitation). Candidate pages do not depend on SSE. A studio surface that
   streams would, but the studio is not served on the tunnel anyway. Quick tunnels are
   also rate-limited and come with no uptime guarantee. Use them to try this out, not to
   run a hiring round.

**`KP_PUBLIC_HOST` on its own.** The variable takes comma-separated hostnames that
serve **only** the candidate surface and answer 404 for the studio and every
non-public API. `up -- --public` sets it automatically. A request is matched on its
`Host`, on every `x-forwarded-host` entry and on the URL host. Any match restricts the
request, so a client-sent header can only add the restriction. Port, scheme and case
are ignored. Unset, nothing changes. It also works on a server: point a candidate-only
hostname at the same app and list it here. Known limits:
- `proxy.ts`'s matcher skips every path with a dot in it (and `/_next/static`,
  `/_next/image`, `/favicon.ico`, `/apple-icon` and `/opengraph-image`). So static files
  in `public/`, `robots.txt` and `sitemap.xml` are served on the public host as on any
  other host.
- `/invite/<token>` (a teammate invite) stays reachable, because invites minted while
  `--public` runs carry the tunnel's base URL. Accepting one works, but the studio it
  leads to is at localhost, not on the tunnel.
- The marketing pages the allow-list admits (`/about`, `/market`, `/trust` and
  `/landing/*`) stay reachable. Their "Sign in" and "Watch the demo" buttons 404 on the
  public host.

### 2b. Named tunnel — a stable public address

You need a free Cloudflare account and a domain whose DNS is on Cloudflare. One-time
setup:

```bash
cloudflared tunnel login                                   # browser auth, writes cert.pem
cloudflared tunnel create kp-interviews                    # writes the tunnel's credentials JSON
cloudflared tunnel route dns kp-interviews interviews.example.com
```

Every start after that:

```bash
npm run up -- --public --tunnel-name kp-interviews --public-hostname interviews.example.com
```

`up` runs `cloudflared tunnel --no-autoupdate run --url http://localhost:<port> kp-interviews`
(`scripts/tunnel.mjs`) and waits for cloudflared's first "Registered tunnel
connection". It then starts the app with `APP_BASE_URL=https://interviews.example.com`
and `KP_PUBLIC_HOST=interviews.example.com`. The two flags must be given together, and
only with `--public`. Both values are validated (no spaces or shell characters) because
they reach a command line. `up` cannot tell whether the DNS route exists: a missing
route shows up as a Cloudflare error page, not as a launcher error. The same password
rule as the quick tunnel applies.

### 2c. A free interview link (the `relay` provider)

The AI interview can run with **no paid voice vendor**. The candidate's browser
records, KP transcribes on this machine with whisper.cpp, KP's own interviewer engine
(the Claude CLI) writes each reply, and the browser speaks it, falling back to Piper for
Czech and English. Why, and what it costs in latency:
[ADR 0033](decisions/0033-free-relay-interview-provider.md). Flow, wire contract and
gaps: [interviews README, "Relay provider (free)"](../features/interviews/README.md#relay-provider-free).

1. **Expose it:** `npm run up -- --public`, or better a named tunnel (§2b), so the link
   you send still works tomorrow. Your computer has to stay on for the length of the
   interview.
2. **Turn it on** in `.env.local`:
   ```bash
   KP_VOICE_INTERVIEW=1     # the voice interview at all
   KP_VOICE_RELAY=1         # the free relay provider
   KP_VOICE_PROVIDER=relay  # make it the default for new links (it is last otherwise)
   ```
3. **The interviewer engine** is the `claude` CLI on your PATH, signed in to your own
   Claude account. `up` runs `next dev`, so the production veto does not apply there.
   On a production build (`next start`, Docker, Helm) the engine is **refused** unless
   you also set `KP_ALLOW_CLI_ENGINE=1`. **That switch is your decision, and you own
   the consequence:** a consumer Claude seat is used for business, no DPA covers the
   candidate's words (no GDPR Art. 28 processing contract), and inputs may be used for
   training under that plan's settings
   ([llm-provider-layer.md](llm-provider-layer.md), "The CLI engine is refused in
   production"). `KP_OFFLINE` seals the engine in every case.
4. **whisper.cpp** (recommended): install `whisper-cli` and a `ggml-*.bin` model into
   `data/whisper`. See `packages/voice-stt/README.md` ("Providers") and
   [voice-stt-package.md](voice-stt-package.md). Without it, every turn stores the
   browser's own caption, flagged `fidelity: "browser"`.
5. **Piper** (optional): install `piper` and a Czech and/or English voice into
   `data/piper` (`packages/voice-tts/README.md`,
   [voice-tts-package.md](voice-tts-package.md)). This covers browsers that have no
   speech voice in the interview's language.

The call is free: no `interview_minutes` are debited and the per-minute price is 0.
Each clip is discarded once it has been transcribed.

Without `--public` and without `APP_BASE_URL`, the server logs one `[link-base]`
warning (`app/_lib/link-base-warning.ts`) the first time a sender resolves a loopback
or placeholder link base, naming both fixes.

```bash
cp .env.example .env
# edit .env — at minimum set KP_OPERATOR_PASSWORD and KP_SECRET (see §3)
docker compose up -d --build
# → http://localhost:3000   (put TLS in front for anything public — §6)
```

`docker compose logs -f kp` to watch boot; the DB schema migrates automatically on
first start. Data persists in the named volume `kp-data` (`/data/kp.sqlite`).

## 3. Required configuration

Two variables are **mandatory for any real deployment**:

| Var | Why it's required |
|---|---|
| `KP_OPERATOR_PASSWORD` | **Unset ⇒ the app runs fully OPEN** — every operator route is reachable with no login (open dev mode, `app/_lib/auth/require-operator.ts`). Set a strong value; the fail-closed edge proxy then gates every non-public route. |
| `KP_SECRET` | Master key that encrypts UI-entered provider API keys at rest (AES-256-GCM), and keys the session HMAC. Use a long random string; rotate it with `KP_SECRET_PREVIOUS` + `npm run secrets:rotate` (below), never by editing it alone. |

Everything else is optional. Provider keys (§5) are **opt-in** — set only the ones
you use; omit the rest to minimise external egress.

**The job-seeker module is off unless you turn it on.** `/me` (a personal job-search
tool: your own CV, job boards, a scan clock) is not part of a recruiting install, so with
`KP_JOBSEEKER` unset its pages and `/api/jobseeker/*` answer exactly what an unknown route
answers, nothing in the app links to it, and the `jobseeker_scan` clock job is neither
registered nor run. Set `KP_JOBSEEKER=1` (exactly `1`) only to run it for yourself — the
switch is read in one place, `app/_lib/jobseeker/enabled.ts`.

**The AI voice interview is off unless you turn it on.** It is out of the 1.0 cut (human
interviews remain the path), so with `KP_VOICE_INTERVIEW` unset `/interview/<token>` and the
doors that start or serve a live voice session (`/api/interview/connect|create|director|simulate`,
`/api/intake/<id>/voice-*`, the interview-kit rehearse route, and the `POST` probe
`/api/voice/readiness`; its `GET` stays open) answer exactly what an unknown
route answers, including for percent-encoded or re-cased spellings of those paths, and no candidate is sent a voice-interview link. Records of sessions already
held stay readable and erasable. Set `KP_VOICE_INTERVIEW=1` (exactly `1`) to run it — the
switch is read in one place, `app/_lib/voice/enabled.ts`.

### 3b. Sizing the Python engine

The jobfit pipeline is **spawned per request** ([ADR: spawn-per-request](decisions/))
— one CPython interpreter per analyze / match / devcase / JD-build call, ~120–200 MB
resident while it runs. That is cheap per call and unbounded in aggregate, so
`app/_lib/python-runner.ts` admits a fixed number at a time and refuses the overflow
rather than letting a burst starve the Node server every route shares.

| Var | Default | What it does |
|---|---|---|
| `KP_PYTHON_MAX_CONCURRENT` | `4` | Interpreters allowed to run at once, process-wide. Sized for the 2-vCPU floor the Helm chart requests: enough that a recruiter's parallel board actions genuinely overlap, low enough to leave a core for Next and keep worst-case engine memory under ~1 GB. Raise it on a bigger host; `1` makes the engine strictly serial. |
| `KP_PYTHON_QUEUE_WAIT_MS` | `20000` | How long a call waits for a slot before the route answers **503 `ENGINE_BUSY`**. Well inside a normal client deadline; an unbounded queue would only convert an overload into sockets held open past the point their users gave up. |
| `KP_PYTHON_BACKGROUND_WAIT_MS` | `600000` | How long BACKGROUND work (a task-runner handler, the automation clock's pass) waits for a slot before it is refused `ENGINE_BUSY`. Long because nobody is holding a socket open and the task has a 15-minute budget; bounded so a wedged engine still answers the task. See the lane rule below. |
| `PYTHON_MAX_BUFFER_MB` | `64` | Combined stdout+stderr a child may buffer before it is killed. |
| `PYTHON_CMD` / `KP_PYTHON` | probed: `python3`, `python` (Windows: `python`, `python3`, `py -3`) | The interpreter. A named one (`PYTHON_CMD` first) is used as-is; otherwise the first candidate answering `--version` at 3.11+ is cached for the process, so the Windows Store `python` stub is skipped. None found: `ops-warn.log` says so in one sentence, the client still gets `ENGINE_FAILED`. |

Two operational properties to know:

- **Single process, like the rate limiter.** The ceiling counts spawns in *this*
  Node process. A horizontally-scaled deployment multiplies it by the replica
  count; the same swap the rate limiter would need (a shared store behind the same
  function shape) applies here.
- **Two admission lanes, one ceiling.** A spawn made inside the background-task
  runner or the automation clock's tick is in the *background* lane; everything
  else (a route with a person waiting) is *interactive*. When a slot frees, an
  interactive waiter always goes first; background may hold at most
  `KP_PYTHON_MAX_CONCURRENT - 1` slots (never fewer than 1, so `1` still makes
  progress), so a recruiter's click always has a slot to take; and background
  waits `KP_PYTHON_BACKGROUND_WAIT_MS` instead of the 20 s interactive bound, so
  a group evaluation's six concurrent reasoning spawns against the default ceiling
  of 4 queue instead of being refused by the engine's own gate. A forced "Run now"
  of the automation pass has an operator waiting and stays interactive.
  `pythonSpawnLoad().lanes` reports in-flight and queued per lane.
- **A killed spawn takes its children with it.** A timeout, an abort, or a
  buffer overrun ends the whole process *tree* — the interpreter plus every
  `claude` / `git` it shelled out to (POSIX: the child leads its own process
  group and the group is signalled; Windows: `taskkill /T /F`). Before this, a
  wedged grandchild survived the kill and held CPU and a provider connection
  until the box was restarted.
- **Every spawn pays its imports, so the hot CLIs import little.** Interpreter
  start is ~50 ms; what a CLI imports at module top comes on top of that on every
  request. Two rules hold it down, and `pipeline/jobfit/tests/test_cli_import_weight.py`
  fails when either regresses: a heavy SDK (google-genai, aiohttp, httpx, the
  OpenAI/Anthropic SDKs, numpy, a PDF library) is imported inside the function that
  needs it, never at module top (`gemini._genai()` is the pattern; the Gemini SDK
  alone was ~600 ms on every CV analysis); and `pipeline/jobfit/__init__.py` sets
  `PYDANTIC_DISABLE_PLUGINS=__all__` (unless you set it yourself) so pydantic does
  not scan every installed distribution's entry points for plugins on the first
  model it builds (~50 ms with a few hundred packages installed; kp ships no pydantic
  plugin). What remains on a pydantic CLI is mostly pydantic itself (~80 ms).
  `node scripts/perf/python-import-time.mjs` measures every entry point the app
  spawns (median import ms, wall ms, top self-time modules; `--baseline <dir>` puts
  another tree beside it, interleaved). Bytecode caching is on: the runner sets no
  `PYTHONDONTWRITEBYTECODE` and the image's `pipeline/` is owned by the runtime
  user, so each module compiles once per container. Without a cache a spawn costs
  roughly twice as much.

### Rotating `KP_SECRET` without an outage

`KP_SECRET` encrypts every credential KP stores: UI-entered provider keys
(`provider_keys`), and — unless you set a dedicated `KP_ATS_SECRET_KEY` — the ATS
webhook secret, ATS/Personas API tokens, calendar tokens, the comms relay secret
and the edge sealing private key. Changing it therefore used to make all of them
undecryptable at once, with re-entering each credential by hand as the only
recovery. The rotation path:

```bash
# 1. Keep the retired secret readable, set the new one, restart.
KP_SECRET_PREVIOUS=<old secret>   # decryption falls back to this
KP_SECRET=<new secret>            # everything NEW is written under this
KP_SKILL_PROFILE_LEGACY_KEY=<old secret>  # skill profiles signed under the old one

# 2. Re-encrypt every stored row under the new secret.
npm run secrets:rotate            # add -- --dry-run first to see the counts

# 3. Unset KP_SECRET_PREVIOUS and restart. Rotation done.
```

- `KP_SECRET_PREVIOUS` is **decrypt-only** — no ciphertext is ever written under
  the old key, so the window in step 2 is the only time two secrets are live.
  Treat it as transitional and remove it: it is a second valid key to your
  credential store.
- The script **never rewrites a row it could not read first** (a value we cannot
  decrypt is the only copy of that credential), reports any such row and exits
  non-zero. It skips rows already under the current secret, so an interrupted run
  is simply re-run.
- It runs **beside the live server**, so each column is read and rewritten inside
  one write transaction: a credential an operator saves mid-rotation waits a moment
  and lands, instead of being silently reverted to the value the script read.
- **Skill profiles are signed, not encrypted**, so the script cannot rewrite them.
  Without `KP_SKILL_PROFILE_KEY`, every profile is signed under `KP_SECRET`, and a
  rotation without the `KP_SKILL_PROFILE_LEGACY_KEY` pin shows each genuine one as
  TAMPERED. The script counts them and exits non-zero until the pin is set.
- With `KP_ATS_SECRET_KEY` set, ATS / calendar / edge secrets are keyed on *it*
  and a `KP_SECRET` rotation neither breaks nor touches them — the script says so
  and leaves them alone. Rotating `KP_ATS_SECRET_KEY` itself has no equivalent
  fallback yet; decouple the two keys **before** you need to rotate either.
- **Sessions are not covered.** `KP_SECRET` also keys the session HMAC, so every
  operator is signed out by the rotation and logs in again. That is the intended
  outcome of rotating a secret — but tell your operators before you do it, not
  after.

## 4. Data layer & residency

- **Location.** All data lives in the SQLite file at `KP_DB_PATH`
  (`/data/kp.sqlite` in the image), on the `kp-data` volume. Mount that volume on
  storage in **your region** and KP holds no candidate PII anywhere else — the
  simplest possible answer to an EU data-residency requirement.
- **Always set `KP_DB_PATH` to an absolute path** in a deploy. The default is
  derived from the launch directory, so a service/cron launched from elsewhere
  silently opens a *different, empty* database (`app/_lib/db-path.ts`). The image
  pins it for you.
- **WAL mode.** The DB runs in WAL; a boot checkpoint bounds the `-wal` file. Keep
  `kp.sqlite`, `kp.sqlite-wal` and `kp.sqlite-shm` together.
- **Opt-in interview audio** (off unless a workspace turns it on) is stored as files in
  `<dirname(KP_DB_PATH)>/recordings/<workspace>/`, i.e. `/data/recordings` on the image —
  the same volume as the database, so one backup covers both, and a daily retention job
  deletes each recording 30 days after the hiring decision (180 days after the call at
  the latest).
- **Backups.** Snapshot the single file. Either stop the container briefly and copy
  `/data`, or take a consistent online copy with `sqlite3 /data/kp.sqlite ".backup
  /data/backup.sqlite"` (or `npm run db:dump`). Schedule it; test a restore.

## 5. Model layer — keep it under your control

KP is **BYOM (bring your own model)**: every AI call routes to *your* keys and
*your* providers (`docs/architecture/llm-provider-layer.md`). Nothing is
hard-wired to a vendor you can't swap, and there is no KP-hosted inference in the
path.

- Set only the provider keys you intend to use (§6 table below).
- With **no** provider keys set, AI features **degrade to deterministic fallbacks**
  (the same paths that run when a provider is down) — the app stays fully usable,
  just without model-generated text. This is by design: *degrade, not block*.

### Fully private inference (self-hosted endpoints)

You can keep **model-generated** AI while nothing leaves your network by pointing
the OpenAI adapter at an **OpenAI-compatible endpoint in your own infrastructure** —
Azure OpenAI in your tenant, **vLLM**, **Ollama**, **LiteLLM**, or an in-VPC proxy:

1. Run your endpoint (e.g. Ollama exposes an OpenAI-compatible API at
   `http://ollama:11434/v1`; vLLM at `http://vllm:8000/v1`).
2. Point KP at it with **`OPENAI_BASE_URL`** (and `OPENAI_API_KEY` only if your
   endpoint requires one — vLLM/Ollama usually don't; KP runs keyless against them):

   ```bash
   OPENAI_BASE_URL=http://ollama:11434/v1
   # OPENAI_API_KEY=...   # only if your gateway enforces a key
   ```

3. Route use cases to the `openai` provider in **Settings → Models** (set a specific
   use case, or the `*` wildcard to send *everything* to your endpoint), with the
   model name your endpoint serves (e.g. `llama3.1`, `qwen2.5`).

The base URL can also travel per-provider in `KP_LLM_CONFIG` (`keys.openai.baseUrl`)
if you configure routing by env instead of the DB. Azure OpenAI keeps its own
`endpoint`/`api-version` path (unaffected by `OPENAI_BASE_URL`).

## 6. External egress — the complete inventory (air-gap reference)

Every host KP may contact at runtime, what enables it, and how to switch it off.
**Set none of these and KP makes no outbound calls** (deterministic AI, billing
off). This is the list to hand your security team.

| Destination | Host | Enabled by | Default | Purpose / how to disable |
|---|---|---|---|---|
| Google Gemini | `generativelanguage.googleapis.com` | `GEMINI_API_KEY` / `GOOGLE_API_KEY` | off | Flagship CV analysis, salary, match reasoning. Unset ⇒ deterministic fallback. |
| OpenAI | `api.openai.com` **or your `OPENAI_BASE_URL`** | `OPENAI_API_KEY` / `OPENAI_BASE_URL` | off | LLM routing + voice. Point `OPENAI_BASE_URL` at a self-hosted OpenAI-compatible endpoint (§5) to keep inference in-network. Unset ⇒ off. |
| Anthropic | `api.anthropic.com` | BYOM (`KP_LLM_CONFIG`) | off | Optional LLM routing. Unset ⇒ off. |
| Anthropic, via the Claude CLI | `claude` (the operator's own sign-in) | the `relay` interview provider (`KP_VOICE_RELAY=1`; in production also `KP_ALLOW_CLI_ENGINE=1`) | off | The relay's interviewer engine (§2c, ADR 0033) sends the candidate's transcribed words to the operator's consumer Claude seat. Unset ⇒ off. Sealed by `KP_OFFLINE`. |
| ElevenLabs | `api.elevenlabs.io` | `ELEVENLABS_API_KEY` | off | Voice interviews. Unset ⇒ voice off. Self-hostable via `ELEVENLABS_BASE_URL` (see `.env.example` and `app/_lib/voice/self-hosted.ts`). |
| GitHub | `api.github.com` | GitHub repo-analysis feature | anon | Candidate repo signal. `GITHUB_TOKEN` only raises rate limits; skip the feature to avoid entirely. |
| Polar | `api.polar.sh`, `sandbox-api.polar.sh` | `POLAR_ACCESS_TOKEN` | off | Billing (Merchant of Record). Unset ⇒ billing routes 503; self-host typically leaves this off. See `docs/features/billing/README.md`. |
| LightTrack | your `LIGHTTRACK_URL` | `LIGHTTRACK_URL` | off | LLM observability (self-hosted sibling). Unset ⇒ off. |
| Sentry | your DSN's ingest host (`*.sentry.io`, or self-hosted) | `SENTRY_DSN` (server) / `NEXT_PUBLIC_SENTRY_DSN` (browser, baked at build) | off | Error reporting (`instrumentation.ts`, error boundaries). Unset ⇒ no init, no SDK load. `KP_OFFLINE=1` skips it even with a DSN set. **Candidate capability tokens are redacted before egress**: both roots install a `beforeSend`/`beforeBreadcrumb` pair that rewrites the segment after a token-bearing prefix (`/schedule/`, `/interview/`, `/status/`, `/offer/`, `/data/`, `/invite/`, `/skill(-profile)/`, `/stop/`, `/devcase/apply|session/`, `/agents/report/`, `/channels/inbound/`, and their `/api/` twins) to `[token]`, plus any `?token=`/`?t=` value. Without it a single error on a candidate page shipped a WORKING capability link to a third party — the `/data/<erasureToken>` page most of all. Route shape and non-token query context (`?tab=hiring`, `/jds/<slug>`) are deliberately preserved so traces stay debuggable. Keep the two lists in `instrumentation.ts` and `instrumentation-client.ts` in sync when adding a token surface. |
| Next.js telemetry | `telemetry.nextjs.org` | — | **off** | Disabled by `NEXT_TELEMETRY_DISABLED=1` (set in the image). |
| Your pull sources | whatever `pullUrl` you configured on a receiver | a receiver's `pullUrl` (`PATCH /api/channels/webhooks`) | off | The clock GETs each source per tick to collect leads that arrived while KP was down (§7b). `https` + public host enforced. Clear `pullUrl` ⇒ off. |
| Your edge | your `KP_EDGE_URL` (a Worker in **your** Cloudflare account) | `KP_EDGE_URL` + `KP_EDGE_SECRET` | off | Draining held inbound events + the presence heartbeat (§7b). Unset ⇒ off. |
| Your nudge endpoint | your `KP_NUDGE_TARGET` | `KP_NUDGE_TARGET` | off | Contacted by the **edge**, not by KP — KP only re-publishes the target on each heartbeat. Unset ⇒ never nudged. |

KP does **not** fetch fonts, scripts, or styles from a CDN at runtime — assets are
served from the image — so it renders correctly with no internet access.

## 7. Air-gap / offline operation

For a disconnected or egress-restricted install:

1. Set `KP_OPERATOR_PASSWORD` + `KP_SECRET`; leave **all** cloud provider keys and
   `POLAR_ACCESS_TOKEN` / `LIGHTTRACK_URL` unset.
2. KP runs fully offline: pipeline, matching, scheduling, decisions and the whole
   workspace work with no outbound calls.
3. **Keep model-generated AI in the air gap** by pointing `OPENAI_BASE_URL` at a
   self-hosted OpenAI-compatible endpoint on your network (vLLM / Ollama / LiteLLM —
   §5) and routing use cases to `openai` in Settings → Models. The only "egress" is
   then to your own in-network endpoint. Without it, AI-generated text falls back to
   deterministic output.

### `KP_OFFLINE` — hard no-egress enforcement

Belt-and-suspenders over "just don't set cloud keys": set **`KP_OFFLINE=1`** and KP
*refuses* every outbound call except loopback and the private endpoints you
explicitly configured. Concretely:

- **App (Node):** a `fetch` guard installed at server startup (`app/_lib/offline.ts`)
  rejects any request whose host isn't allow-listed — so GitHub repo analysis, Polar
  billing, the JS Gemini/OpenAI SDKs, and voice token exchanges are blocked *before
  the socket opens*, even if a key is set by mistake.
- **Pipeline (Python):** cloud LLM engines (Gemini, Anthropic, the Claude CLI, and
  OpenAI **without** a `base_url`) report unavailable → the call falls back to
  deterministic output (`pipeline/jobfit/llm/offline.py`). A self-hosted OpenAI
  endpoint (`OPENAI_BASE_URL`) keeps working **if it names a private host**; so does
  an Azure endpoint, on the same condition, which means a *hosted*
  `*.openai.azure.com` deployment is sealed off and only a loopback / in-VPC one
  stays usable. This line used to say Azure keeps working unconditionally, which is
  not what `adapters/azure_openai.py` does.
  This covers the two Gemini call sites that bypass the `llm/base` adapters as well:
  `gemini.get_client()` (the flagship multimodal CV analysis + profile extractor —
  the one call that ships the candidate's whole file) and
  `embedding_bridge.GeminiEmbeddingProvider`. Both are enforced **in Python**, not by
  the Node `fetch` guard, which cannot see a spawned subprocess — and they must be,
  because `get_gemini_api_key()` re-reads `.env.local`/`.env`, so clearing the
  variable in the service unit does not clear the key.
- **Billing:** Polar is disabled (billing routes report unconfigured).

The **allowlist** = loopback + your own app origin (`NEXT_PUBLIC_APP_BASE_URL` /
`APP_BASE_URL`, always, since reaching yourself is not egress) + the hosts of
`OPENAI_BASE_URL`, `AZURE_OPENAI_ENDPOINT`, `LIGHTTRACK_URL` and
`COMMS_WEBHOOK_URL` **when those name a private host** — loopback, an RFC1918
address, a bare container/service name, or a `.local` / `.internal` / `.lan` /
`.home.arpa` name — plus any extra hosts in **`KP_OFFLINE_ALLOW_HOSTS`**
(comma-separated) for a same-network gateway.

> **Changed 2026-09-08.** Those four outbound endpoints used to be allow-listed
> unconditionally, so configuring one admitted its host whatever it was, and a
> public endpoint therefore stayed reachable under `KP_OFFLINE`. That contradicted
> the Python half, which has always sealed off a configured `base_url` resolving to
> a public host on the stated reasoning that an endpoint is not trusted merely
> because it was configured. The two halves now agree. **This is a behaviour change
> for one configuration**: a *hosted* Azure OpenAI endpoint (`*.openai.azure.com`)
> is public, so under `KP_OFFLINE` it is now sealed off rather than silently
> allowed. If your private service genuinely answers to a public-looking name, list
> it in `KP_OFFLINE_ALLOW_HOSTS` — a deliberate act, rather than a side effect of
> naming an inference endpoint. The observability collector is the case that
> prompted this: pointed at a hosted endpoint it would have kept telemetry leaving
> a deployment whose whole premise is that nothing does.

> This is an **application-level** backstop. For a hard guarantee, still enforce a
> **network egress policy** at the deployment layer (Kubernetes NetworkPolicy /
> firewall / no-egress subnet) — `KP_OFFLINE` complements it, it doesn't replace it.

## 7b. The always-on edge (optional companion)

_Full design: `docs/concepts/local-first-edge.md`. Operator guide: `edge/README.md`.
Behaviour and contracts: `docs/features/comms/README.md` §11._

A self-hosted install that runs on a **laptop** loses inbound webhooks, candidate
mail and bounce receipts for every hour it is switched off. Two optional
mechanisms close that without moving any decision off your infrastructure:

1. **Pull sources** — a receiver can carry a `pullUrl`; the clock asks it what
   arrived since the last cursor and files it. No third party involved at all.
2. **The edge** — a ~250-line Cloudflare Worker you deploy to **your own**
   account, which accepts those events on your behalf and hands them over on the
   next tick.

What leaves your host when the edge is paired: HMAC-signed `GET /drain`,
`POST /ack` and `POST /heartbeat` calls to the endpoint you configured. Nothing
else — no candidate data is uploaded by KP; the edge only hands data *down*.

What the edge holds: an append-only log that is **deleted as it drains**, one
shared HMAC secret, and (optionally) your public sealing key. It holds no provider
keys, no calendar tokens, no session secret and no database. Publish the sealing
key and stored bodies are AES-256-GCM sealed under a key wrapped to your RSA
public key, whose private half never leaves the host (encrypted at rest under
`KP_SECRET`, like every stored credential).

**State this honestly to your security team**: the Worker still *sees* an event in
memory as it seals it, and always sees routing metadata (which receiver token,
what size, when). Inbound mail is stored as headers only (sender + subject) — the
body and attachments are never written. If that residual is unacceptable, do not
pair an edge: pull sources alone need no third party, and running the same image
on an always-on host inside your network removes the problem entirely.

**Which option, in one table.** Your machine is off most of the day, and three
things cannot wait for it: an inbound webhook (the sender retries a few times, then
gives up), a candidate email, and a delivery receipt for a bounce. You do not need a
SaaS for that — you need an answering machine.

| You want | What to do | Cost |
| --- | --- | --- |
| **Nothing online** | Nothing. Inbound events reach kp only while it runs, and every surface says so rather than implying otherwise. Outbound messages queue honestly. | free |
| **A source you can poll** (a board API, a mail-to-JSON bridge) | Point a receiver at it: `PATCH /api/channels/webhooks {token, pullUrl}`. The clock asks it what arrived while you were away, on every tick. No cloud, no account. | free |
| **Webhooks + email + "you have mail"** | Deploy the ~250-line Worker in [`edge/`](../../edge/README.md) to **your own** Cloudflare account (`wrangler deploy`), put `KP_EDGE_URL` + `KP_EDGE_SECRET` in `.env.local`, point your sources at it. Candidate mail arrives through Cloudflare Email Routing; a cron nudges you (ntfy, web push, mail) when events are waiting and kp has been quiet. | free on Cloudflare's free plan — Workers, D1, cron and Email Routing all included |
| **Candidate pages up 24/7** | Not yet. See [the concept doc](../concepts/local-first-edge.md) — the edge serving a signed projection is designed and unbuilt. | — |

One shared HMAC secret whose whole power is "may talk to this queue", and an
append-only log that is *deleted* as your install drains it. Publish a sealing key
(Channels → Edge → Enable sealing) and it cannot read what it holds either. It runs
in your Cloudflare account; KP neither hosts it, sees it, nor bills it. Every
decision — eligibility, scoring, replies — still happens on your machine, on your
models.

**Air-gap interaction:** `KP_OFFLINE=1` disables the edge client outright, ahead
of any stored or env configuration (`resolveEdge`). An air-gapped install is
therefore unaffected by anything in this section.

**Region:** Workers run at the edge; D1 takes a location hint. Do not promise
strict data residency for events *in transit* through the edge. Events at rest on
your host remain wherever `KP_DB_PATH` lives (§4).

## 8. Production checklist (closes backlog #27)

- [ ] `KP_OPERATOR_PASSWORD` set to a strong value — **else the app is open**.
- [ ] `KP_SECRET` set to a long random string.
- [ ] `KP_DB_PATH` on a persistent, backed-up volume (absolute path); restore tested.
- [ ] TLS terminated by a reverse proxy (Caddy / nginx / Traefik) in front — KP
      speaks plain HTTP on `:3000`.
- [ ] `KP_TRUSTED_PROXY` set to the number of proxy hops in front of KP (**`1`**
      for a single Caddy / nginx / Traefik) so the public-route rate limits
      (apply, quick-apply, offer, schedule, login) key on the **real** client IP.
      **Unset ⇒ KP ignores `X-Forwarded-For` entirely** (it is client-forgeable,
      so trusting it would let a script mint a fresh throttle bucket per request)
      and every request shares **one** bucket — spoof-proof, but coarse: a burst
      of legitimate applicants behind different IPs can collide on the shared cap.
      Residual: never set it **larger** than the real hop count, or an attacker
      can inject extra `X-Forwarded-For` entries and forge the trusted position.
- [ ] `NEXT_PUBLIC_APP_BASE_URL` (+ `NEXT_PUBLIC_SITE_URL`) set to your public
      origin so candidate-facing links and OG metadata resolve correctly.
- [ ] Only the provider keys you actually use are set (§6).
- [ ] Container memory limit set (the pipeline spawns python subprocesses).
- [ ] Runs as non-root (built in, uid 10001); writes only to `/data` and `/tmp`.
- [ ] Health check green (`docker compose ps`).
- [ ] Backups scheduled; upgrade path rehearsed (§10).

## 8b. Custom domain & white-label branding (E-BRD-3/4)

KP is white-label. Two layers make it *your* product to your recruiters and their
candidates:

> **Before you brand it, read §1a.** Putting your own name or trademark on a
> high-risk AI system is an **Art. 25(1)(a)** trigger: it makes you the
> **provider**, with the full Art. 16 chain, instead of a deployer with Art. 26.
> That is a real trade, not a formality — and it is the one consequence this
> section described for months without naming.

1. **Brand identity (in-app).** Settings → **Branding** sets the display name, a
   primary accent color, and a logo. The accent re-skins the whole workspace **and
   the candidate-facing offer/apply/scheduling pages** (they share the app layout);
   the name + logo replace the KandiDate mark in the sidebars. Stored server-side
   (`brand_settings`), no rebuild needed.

   What is storable is decided in one place, `app/_lib/brand-config.ts`, and is
   enforced on **write and read** — `getBrand()` re-validates the row it loads, so a
   value written by an older build can't keep being served past a rule it predates:
   - *Accent* — `#rgb`/`#rrggbb` only (it is injected into a `<style>`, so anything
     else would be CSS injection), and it must clear **3:1 WCAG contrast** against
     both white button labels and the paper canvas. An illegible accent is refused,
     with the reason shown in the editor, rather than shipped app-wide.
   - *Logo* — at most 500 characters, **rejected** (not truncated) when longer, so
     a signed CDN URL can't be stored as a half-signature that renders as a broken
     image. Storable shapes: an `https://` URL, a path-absolute `/brand/logo.png`
     (the browser resolves it against the install origin), or `http://` only when
     the host is loopback (`127.0.0.1`, `localhost`, `::1`). `javascript:` /
     `data:` / `ftp:` / remote `http://` are refused. It is browser-loaded with
     `referrerPolicy="no-referrer"`; air-gapped installs self-host the file and
     store the path, not a public CDN.
   - *Display name* — whitespace-collapsed and clamped to 60 characters.
2. **Custom domain.** Point your domain at the reverse proxy in front of KP
   (§8: Caddy / nginx / Traefik terminates TLS and proxies to `:3000`):
   - DNS: a `CNAME` (or `A`/`AAAA`) for `hiring.yourcompany.com` → your proxy host.
   - TLS: let the proxy issue a certificate (Caddy/Traefik do this automatically via
     ACME; with nginx use certbot).
   - Set **`NEXT_PUBLIC_APP_BASE_URL`** and **`NEXT_PUBLIC_SITE_URL`** to
     `https://hiring.yourcompany.com` so candidate links (offer / apply / schedule)
     and OG metadata resolve to your domain, not localhost.
   - The operator's `/api/ops` status reports a named degraded reason when neither
     `APP_BASE_URL` nor `NEXT_PUBLIC_APP_BASE_URL` supplies a usable public origin,
     or when the two configured origins disagree. This includes candidate links
     sent by background work without a request origin.

> Per-tenant subdomains (`acme.kp.example.com` resolving to a specific team's brand)
> are a **multi-tenant** feature that depends on the tenancy foundation (shipped —
> see `docs/features/organization/README.md`) — host-based tenant resolution +
> wildcard TLS. The single-deployment custom domain above needs neither.

## 8c. Kubernetes (Helm)

A Helm chart lives at **`deploy/helm/kp`**. Push the image (§9) to your registry, then:

```bash
helm install kp deploy/helm/kp \
  --namespace kp --create-namespace \
  --set image.repository=registry.example.com/kp --set image.tag=0.1.0 \
  --set auth.operatorPassword='change-me' --set auth.secret='a-long-random-string' \
  --set persistence.size=10Gi \
  --set ingress.enabled=true --set ingress.hosts[0].host=hiring.yourcompany.com
```

For production, keep secrets out of Helm values — pre-create a Secret with
`KP_OPERATOR_PASSWORD` / `KP_SECRET` (+ any provider keys) and pass
`--set existingSecret=my-kp-secret`. Provider keys and non-secret config
(`NEXT_PUBLIC_APP_BASE_URL`, `KP_OFFLINE`, `OPENAI_BASE_URL`, …) are `providerKeys` /
`env` values; see `deploy/helm/kp/values.yaml`.

**Single replica by design.** State is one SQLite file on a ReadWriteOnce volume, so
the chart pins `replicas: 1` with the `Recreate` strategy (a rolling update would
briefly run two pods contending for the DB). The `install` **fails** if the operator
password/secret are unset — no accidental open deployment. Multi-replica HA needs the
Postgres backend (`docs/architecture/postgres-backend.md`). Validate a values set
before applying with `helm lint` / `helm template`.

### Deployment policy — what the chart may never grant

Everything in this section was true by review and enforced by nothing. `helm
template` renders a privileged pod as happily as an unprivileged one and `helm
lint` has no opinion about replica counts, so a chart edit could regress any of
it silently. **`npm run deploy:check`** (`scripts/deploy/check-chart.mjs`) is the
policy: dependency-free, no helm binary and no cluster, running in the
`node-quality` job of `.github/workflows/ci.yml` on every push and pull request.
`npm run test:deploy` is its fixture suite, and each fixture breaks one policy to
prove it fires — the last case runs the shipped chart, so the chart that ships is
the test.

| Policy | What it refuses |
| --- | --- |
| `replicas-not-pinned` | a Deployment that does not pin `replicas: 1` as a **literal** |
| `strategy-not-recreate` | a rolling update, which overlaps two writers for the length of a deploy |
| `security-context-not-applied` | a Deployment that stopped applying `.Values.podSecurityContext` / `.Values.securityContext` |
| `runs-as-root` | `runAsNonRoot` off, or uid 0 |
| `privilege-escalation-allowed` | `allowPrivilegeEscalation` other than `false` |
| `capabilities-not-dropped` | a capability set that does not drop `ALL` |
| `privileged-pod` | `privileged` / `hostNetwork` / `hostPID` / `hostIPC` set true in any template |
| `service-exposed-by-default` | a default `service.type` other than `ClusterIP` |
| `secret-literal-in-values` | a value in `auth.*` or `providerKeys`, or any credential-shaped literal in `values.yaml` |
| `no-memory-limit` | a pod with no memory limit — the Python pipeline spawns subprocesses per request |
| `no-probes` | liveness/readiness declared but not applied, missing, or **both reading one endpoint** |
| `unreviewed-template` | a file in `templates/` that `REVIEWED_TEMPLATES` does not name — or an entry whose file is gone |
| `service-account-token-mounted` | a pod with no `serviceAccountName`, or with a Kubernetes API token projected into it |
| `no-disruption-budget` | no `PodDisruptionBudget`, so `kubectl drain` takes the only replica silently |
| `secret-not-in-rollout-checksum` | pod annotations that hash the ConfigMap but not the Secret |
| `volume-access-mode-shared` | `persistence.accessMode` other than `ReadWriteOnce` |
| `env-contract-drift` | an env key the chart **sets** that `.env.example` does not document |
| `env-contract-dropped` | an env key in `ENV_CONTRACT_REQUIRED` the chart **stopped** setting |
| `secret-renders-empty-instead-of-failing` | a `required` removed from `KP_OPERATOR_PASSWORD` / `KP_SECRET` in the Secret template |
| `open-mode-shipped-on` | a chart that sets `KP_ALLOW_OPEN` truthy, or an `.env.example` that never documents it |
| `ingress-public-origin` | `ingress.enabled` with `env.NEXT_PUBLIC_APP_BASE_URL` empty or not an absolute http(s) origin — candidate links would resolve to `siteUrl()` while the cluster is reached at the ingress host |

`ingress-public-origin` is the same shape as `secret-renders-empty-instead-of-failing`: `NOTES.txt` already warned when the origin was empty, and an operator who ignored it got a green `deploy:check` and a cluster whose offer/schedule emails used `siteUrl()`. The policy fails that install; ingress off with an empty URL stays clean.

The gate reads **every file in `deploy/helm/kp/templates/`**, not a list of five.
The five named in `CHART_FILES` stay required — a policy that must read the
Deployment cannot be handed "some template", and a missing one is exit 2 — but
the whole-tree rules (`privileged-pod`, `unreviewed-template`) read the
directory, because a template nobody named used to pass every policy silently.

### Probes: two questions, two answers

`readinessProbe` reads **`/api/health`**, which opens the database, verifies the
seeds and judges the scheduler clock by age, returning 503 with the failing
sub-check named. `livenessProbe` is a **TCP connect on the port** and observes
nothing outside the process, and a `startupProbe` suppresses liveness during the
first boot. This asymmetry is deliberate: the router's red means *stop sending
traffic*, the supervisor's red means *restart*, and `/api/health` 503s on
conditions (a stalled automation clock, a degraded DB) where a restart fixes
nothing and, at one replica with `Recreate`, is the outage. `no-probes` enforces
only that the two read **different** endpoints — naming `/api/health` in the
policy would break the day the route moves.

If you run with `KP_EMPTY=1` (a deliberately blank tenant) the health route counts
the empty job catalogue as degraded, so the pod stays `NotReady`. A default
install seeds the catalogue at boot.

### Pod identity, drains, and rotating a secret

The chart ships a **ServiceAccount with no Role, no RoleBinding and no token**:
kp calls no Kubernetes API, so the correct permission set is empty and a projected
API credential in a pod holding candidate PII buys nothing. Both the account and
the pod spec set `automountServiceAccountToken: false`.

A **PodDisruptionBudget** (`podDisruptionBudget.enabled`, default true) with
`minAvailable: 1` over one replica blocks voluntary eviction entirely, so
`kubectl drain` on the node is refused with the budget named instead of quietly
taking the service down. Set it to `false` if you would rather permit drains —
that is a decision to accept the downtime, not a tuning knob.

The pod annotations hash the **Secret** as well as the ConfigMap, so
`helm upgrade --set auth.secret=<new>` rolls the pod. Without it the Secret object
changed, the container kept the old value (`envFrom.secretRef` is read once at
start) and `helm` reported success — a rotation that appears to have happened.
**With `existingSecret` the chart renders no Secret and has nothing to hash**: if
you rotate a pre-created Secret, roll the pod yourself
(`kubectl rollout restart deploy/<release>`) or carry your own value in
`podAnnotations`.

The first two and `env-contract-drift` are the ones to understand before editing the chart.
The replica rules are **data integrity, not a scaling preference**: a change that
helpfully wires `replicas: {{ .Values.replicaCount }}` back up reads as a tidy-up
and gives you two writers on one SQLite file. `env-contract-drift` exists because
a release is defined partly by its environment contract
(`docs/architecture/releases.md` §versioning); a key renamed on one side of it is
an upgrade break that shows up on a running install as a setting that quietly
stopped applying, never as a failed deploy.

The env contract runs in BOTH directions, and the reverse half is the expensive
one. A key ADDED to the chart and not to `.env.example` is undocumented
configuration; a key **dropped** from the chart is a setting that silently
stopped applying. `ENV_CONTRACT_REQUIRED` names the three the chart must go on
setting — `KP_DB_PATH`, `KP_OPERATOR_PASSWORD`, `KP_SECRET` — each with what
actually breaks without it. Dropping `KP_DB_PATH` from the ConfigMap fails no
deploy: `app/_lib/db-path.ts` derives a path from the launch directory, so the
pod opens a different, empty database inside its own container layer and loses
every write on the next restart.

`secret-renders-empty-instead-of-failing` guards the guard. `templates/secret.yaml`
wraps both auth values in Helm's `required`, so `helm install` fails with a
message rather than rendering an empty `KP_OPERATOR_PASSWORD` and starting an app
with no login. Deleting one `required` is a two-word edit that leaves the key set,
documented and in the Secret — no other policy here notices it.

`open-mode-shipped-on` covers the flag one layer below that. A production build
refuses to boot with no operator password unless **`KP_ALLOW_OPEN=1`** says the
operator meant it, which makes it the only thing that can undo the `required`
above for a whole release. It is off by default, it is now documented in
`.env.example` and commented out in `values.yaml` with its consequence, and the
policy fails if the chart ever ships it on. Set it only where something else does
the gating — an authenticating proxy, a CI e2e run, an air-gapped box.

Changing a policy is a deliberate edit to `POLICIES` in
`scripts/deploy/check-chart.mjs` with the reason — a line a reviewer can disagree
with. Loosening a value in `values.yaml` until the check goes quiet is the
failure mode it exists to prevent. `ENV_CONTRACT_EXEMPT` is the same shape: an
env key exempt from the contract carries the sentence saying why (today only
`NODE_ENV`, a Node convention the app never reads as configuration).

## 9. Build & run without Compose

```bash
docker build -t kp:local .
docker run -d --name kp -p 3000:3000 \
  -v kp-data:/data \
  -e KP_OPERATOR_PASSWORD='change-me' \
  -e KP_SECRET='a-long-random-string' \
  # optional, add only what you use:
  # -e GEMINI_API_KEY=... -e OPENAI_API_KEY=... -e ELEVENLABS_API_KEY=... \
  kp:local
```

Pin an exact Python minor by overriding the base image:
`docker build --build-arg NODE_IMAGE=node:24-bookworm-slim -t kp:local .`
(The image uses Debian's `python3`, 3.11; CI validates 3.12 — the pipeline
supports 3.11+. `schemas:gen` refuses any interpreter older than 3.11 and
prints the same install hint as a missing interpreter.)

> **Prefer a published image to a local build.** Tagged releases publish
> `ghcr.io/xkazm04/kp:<version>` (plus an immutable `sha-<commit>` tag) with a
> build-provenance attestation. What to pin, what a version number promises, and
> the rollback runbook are in **[releases.md](releases.md)**.

## 10. Upgrades & backups

1. Back up `/data` first (§4).
2. `docker compose pull` (or `--build` for a local rebuild) then
   `docker compose up -d`.
3. The schema migrates on boot (`app/_lib/db/core.ts`). Watch the logs; if a
   migration fails, restore the backup and report.

## 11. Licensing (pending — E-SH-1)

This guide covers *how* to self-host. The **license** under which self-hosting is
granted — a source-available / BSL model that gives you source access and the right
to self-host and audit, vs. a commercial license — is a deliberate decision still
open (`docs/product/enterprise-readiness.md` §5, E-SH-1; founder + counsel). Confirm
your license terms before deploying in production.

## 12. See also

- `docs/architecture/candidate-data-flow.md` — the same egress question asked from the
  candidate's side: one CV upload hop by hop, what comes to rest in SQLite, and which
  adapters transmit candidate text. §6 above is indexed by destination; that page is
  indexed by the data.
- `docs/product/enterprise-readiness.md` — the full enterprise roadmap; E4 is §5.
- `docs/architecture/llm-provider-layer.md` — the BYOM model-routing layer.
- `docs/features/billing/README.md` — Polar billing (leave off for a self-host without billing).
- `.env.example` — every configuration variable, annotated.
- `docs/features/compliance/ai-act-conformity.md` — the article-by-article AI Act
  conformity map and gap register behind §1a, including what KP has **not** built.
- `docs/features/compliance/README.md` — what the compliance surface actually is
  (consent, erasure, the sealed decision chain, human-oversight gates) and where.
- `docs/features/compliance/regulatory-backlog.md` — the wider regulatory work
  list: Art. 5/50 exposure, GDPR gaps, LLM-provider data terms, and the German /
  French / Czech employment layer that binds regardless of any AI Act date.
