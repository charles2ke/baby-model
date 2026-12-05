# baby-model

A model that only knows **your** data.

[![CI](https://github.com/charles2ke/baby-model/actions/workflows/ci.yml/badge.svg)](https://github.com/charles2ke/baby-model/actions/workflows/ci.yml)
[![Docs](https://github.com/charles2ke/baby-model/actions/workflows/docs.yml/badge.svg)](https://github.com/charles2ke/baby-model/actions/workflows/docs.yml)

**Website: <https://charles2ke.github.io/baby-model/>**

`baby-model` is a self-hosted portal that learns from the documents you give it —
health records, finance statements, professional paperwork, education certificates
and anything else — and answers questions **only** from those documents. Every
answer is extracted verbatim from your own files and cited; when your documents
do not contain the answer, the model says so instead of guessing. You can also
create and train your own [small language models](#small-language-models), each
learning only from the documents you choose.

Out of the box nothing is sent to any third-party model provider: retrieval,
ranking, answer extraction and training all run locally inside the application
process. If you choose to, [Amazon Ergo](#amazon-ergo-optional) can write the
answers instead; it is then sent each question with the few passages of your
documents that best match it, and must cite them.

## Contents

- [Quick start](#quick-start)
- [Try it in two minutes](#try-it-in-two-minutes)
- [How it works](#how-it-works)
- [Features](#features)
- [Screenshots](#screenshots)
- [Security and privacy design](#security-and-privacy-design)
- [Architecture](#architecture)
- [Skills](#skills)
- [Small language models](#small-language-models)
- [Amazon Ergo (optional)](#amazon-ergo-optional)
- [Real-world integrations](#real-world-integrations)
- [Configuration](#configuration)
- [Testing](#testing)
- [Troubleshooting](#troubleshooting)
- [Documentation site](#documentation-site)
- [Contributing](#contributing)
- [License](#license)

## Quick start

Requirements: Node.js 20 or newer (CI runs on Node 22) and npm.

```bash
git clone https://github.com/charles2ke/baby-model.git
cd baby-model
npm install
npm run dev           # http://localhost:3000
```

Open <http://localhost:3000>, create an account, add a document on the **Add**
page — paste some text or import a provider export — then ask a question about it
on the **Ask** page. In development a master key is generated for you under
`./data`; in production you must supply your own:

```bash
export MASTER_KEY=$(openssl rand -hex 32)   # store this in your secret manager
export NODE_ENV=production
npm run build && npm start
```

Everything is stored on the machine you run it on: a single SQLite file in
`DATA_DIR` by default, with documents encrypted at rest. See
[Configuration](#configuration) for the environment variables.

## Try it in two minutes

1. Start the server, open <http://localhost:3000> and choose **Create account**
   with any email and a password of at least 12 characters.
2. Go to **Add**, title the document `Annual blood panel 2024`, keep the
   category `Health`, and paste:

   ```text
   Annual blood panel taken on 12 March 2024. HDL cholesterol was 62 mg/dL and
   LDL cholesterol was 98 mg/dL. Blood pressure measured 118 over 76.
   ```

3. Save it, then go to **Ask** and ask `What was my HDL cholesterol?` — the
   answer comes back as the sentence from your own document, cited.
4. Ask `Who won the World Cup in 1998?` — the model refuses, because your
   documents do not say.
5. Go to **Models**, name a model, tick `Health` under **Learns from** and
   choose **Create model**, then **Train model**. Under **Try it**, type
   `Blood pressure measured ` and the model suggests `118`, the word that
   follows in your document.

## How it works

1. **Add** — a document (pasted text, an uploaded UTF-8 file or a provider
   export converted locally by an [integration](#real-world-integrations)) is
   split into sentences and lines, then grouped into chunks of up to 600
   characters. Consecutive chunks share a sentence where it fits, so a fact on
   a chunk boundary is not lost.
2. **Store** — document text and chunks are sealed with AES-256-GCM under a
   per-user data key, which is itself wrapped with the server `MASTER_KEY`, and
   written to SQLite alongside the owner's `user_id`.
3. **Retrieve** — a question is tokenised and stemmed, so `renewal` also
   matches `renewed` and `renews`, then ranked against *only* that user's
   chunks with TF-IDF cosine similarity.
4. **Answer** — from each of the best chunks, up to three sentences carrying
   the most distinctive question terms are quoted verbatim, each only once,
   with citations back to the document and section. A citation opens the
   document with the quoted passage highlighted. A [skill](#skills) may reshape
   the quotes into a summary, timeline or list of figures. If nothing relevant
   is found, the model refuses instead of guessing. With
   [Amazon Ergo](#amazon-ergo-optional) configured, Ergo writes the answer from
   the best chunks instead, citing them by number, and the quotes are the
   fallback.
5. **Train** (optional) — a [small language model](#small-language-models) you
   create counts which words follow which in the documents of the categories
   you chose, and stores those counts encrypted like the documents. It suggests
   the next word as you type, and a question asked of it is answered as above
   from only the documents it learned from.

No step calls an external service unless you configure Amazon Ergo, and no step
can read a chunk that belongs to another account.

## Features

- **Private document vault** — upload or paste UTF-8 text documents, tagged as
  `health`, `finance`, `professional`, `education` or `other`.
- **Real-world imports** — bring in the files the systems that hold your data
  actually produce: HL7 FHIR health exports from a patient portal or Apple
  Health, CSV statements from a bank or card issuer, `.eml` messages from a mail
  client and `.ics` calendar exports. Each file is converted to readable text
  locally, then stored encrypted like any other document.
- **Grounded question answering** — TF-IDF retrieval over your own chunks, with
  stemming so that `vaccinated` also finds `vaccination`, plus extractive
  answering that quotes each sentence once, with citations back to the
  document and section.
- **Citations you can check** — a citation opens its document in a reader with
  the quoted passage highlighted and scrolled into view, so an answer can be
  checked against its source in one click.
- **Amazon Ergo, if you want it** — set `ERGO_BASE_URL` and
  [Amazon Ergo](#amazon-ergo-optional), on Amazon Bedrock or your own server,
  writes answers in its own words from the passages that best match the
  question, citing each one. A reply that cites no passage, or one it was not
  sent, is not used, and whenever Ergo gives no usable answer the documents
  are quoted as usual.
- **Skills** — reusable, Claude-style skills (a name, a description of when to
  use it and a deterministic procedure) reshape a grounded answer into a
  summary, a timeline or a list of figures when the question calls for it,
  without ever adding anything your documents do not say.
- **Your own small language models** — create a model, choose the categories it
  learns from and how many previous words it looks at, then train it on the
  server. A training report gives its perplexity on sentences it never saw,
  **Try it** shows its next-word suggestions as you type, and a question asked
  of a model is answered, quoted and cited, only from the documents it learned
  from.
- **One job per page** — asking a question, adding a document, browsing the
  vault, training models and managing the account each get their own page,
  reached from a tab bar.
- **Feedback on every action** — buttons show their work (`Asking…`, `Saving…`,
  `Training…`, `Deleting…`) and disable themselves while a request is in
  flight, so a slow save is visible and cannot be submitted twice.
- **Guidance when the vault is empty** — the Ask page points a new account at the
  Add page instead of answering nothing, and the Documents page shows how much is
  stored, each item with a readable size and the date it was added.
- **Find a document fast** — the Documents page searches titles and filters by
  category as you type, says how many documents match, and opens any of them
  in the reader.
- **Safe by default** — deleting a document, a model or the account asks first, the
  sign-in password can be revealed while typing it, and a status message is
  cleared when you move to another page rather than following you around.
- **Account security** — the Account page shows how many other sessions are
  signed in and signs them out on request; changing the password requires the
  current one and signs out every other session.
- **Mobile first** — a thumb-friendly bottom tab bar, full-width controls, large
  tap targets and safe-area padding on phones; the same tabs move to the top on
  larger screens.
- **Light and dark themes** — a switch in the header follows the device theme by
  default and can be pinned to light or dark; the choice is remembered locally
  and applied before the first paint.
- **Explicit refusals** — if nothing relevant is found, the model answers
  “I can only answer from your own documents…”, never inventing facts.
- **Strict isolation** — every query and document lookup is scoped by the owner's
  user id, so one account can never read another account's data.
- **Data rights built in** — one-click export (portability) and irreversible
  account erasure (right to be forgotten).

## Screenshots

<!-- screenshots:start -->
### Sign in or create a private, encrypted vault

![Sign in or create a private, encrypted vault](docs/screenshots/01-sign-in.png)

### Health, finance, professional and education documents stored encrypted

![Health, finance, professional and education documents stored encrypted](docs/screenshots/02-documents.png)

### Answers are extracted from your documents and always cited

![Answers are extracted from your documents and always cited](docs/screenshots/03-grounded-answer.png)

### Questions your documents cannot answer are refused instead of guessed

![Questions your documents cannot answer are refused instead of guessed](docs/screenshots/04-refuses-outside-knowledge.png)

### A second account can neither see nor query another user documents

![A second account can neither see nor query another user documents](docs/screenshots/05-isolated-accounts.png)

### One click erases the account and every stored document

![One click erases the account and every stored document](docs/screenshots/06-account-erased.png)

### Asking a question is a page of its own and the primary action on mobile

![Asking a question is a page of its own and the primary action on mobile](docs/screenshots/07-mobile-ask.png)

### Every page does one thing, with a thumb-friendly tab bar on small screens

![Every page does one thing, with a thumb-friendly tab bar on small screens](docs/screenshots/08-mobile-documents.png)

### A light theme for bright rooms, remembered across visits

![A light theme for bright rooms, remembered across visits](docs/screenshots/09-light-theme.png)

### A dark theme, or simply follow the theme of the device

![A dark theme, or simply follow the theme of the device](docs/screenshots/10-dark-theme.png)

### Bank statements and health records imported straight from provider exports

![Bank statements and health records imported straight from provider exports](docs/screenshots/11-imported-real-world-data.png)

### Imported real-world data is answerable and cited like any other document

![Imported real-world data is answerable and cited like any other document](docs/screenshots/12-answer-from-imported-statement.png)

### Skills reshape a grounded answer into a timeline, a summary or a list of figures

![Skills reshape a grounded answer into a timeline, a summary or a list of figures](docs/screenshots/13-skill-timeline.png)

### A citation opens its document with the quoted passage highlighted

![A citation opens its document with the quoted passage highlighted](docs/screenshots/14-document-reader.png)

### Search document titles and filter the list by category

![Search document titles and filter the list by category](docs/screenshots/15-document-filters.png)

### See other signed-in sessions, sign them out and change the password

![See other signed-in sessions, sign them out and change the password](docs/screenshots/16-account-security.png)

### Create your own small language model and choose which documents it learns from

![Create your own small language model and choose which documents it learns from](docs/screenshots/17-create-model.png)

### Train it on the server, read its held-out perplexity and try its next-word suggestions

![Train it on the server, read its held-out perplexity and try its next-word suggestions](docs/screenshots/18-train-and-try-model.png)

### A model answers only from the documents it learned from, quoted and cited

![A model answers only from the documents it learned from, quoted and cited](docs/screenshots/19-ask-a-model.png)

### With Amazon Ergo configured, answers are written from the best-matching passages and cited by number (shown with a local stand-in for Ergo)

![With Amazon Ergo configured, answers are written from the best-matching passages and cited by number (shown with a local stand-in for Ergo)](docs/screenshots/20-ergo-answer.png)
<!-- screenshots:end -->

## Security and privacy design

| Concern | Control |
| --- | --- |
| Password storage | `scrypt` (N=16384, r=8, p=1) with a per-password random salt |
| Password changes | Require the current password, under the same rate limit as sign-in; a change signs out every session, the current one included, and starts a fresh session with a new CSRF token |
| Session handling | 256-bit random tokens, only their SHA-256 hash is stored, `HttpOnly` + `SameSite=Strict` (+ `Secure` in production) cookies, server-side expiry and revocation; every other session can be signed out from the Account page |
| CSRF | Per-session CSRF token required on every state-changing request |
| Encryption at rest | Documents, chunks and trained models are encrypted with AES-256-GCM using a per-user data key, which is itself wrapped with the server `MASTER_KEY`. A model's name, categories and training report, which holds only counts, are stored unencrypted, like document titles |
| Database | SQLite file created with `0600` permissions inside a `0700` data directory |
| Authorisation | Every document, chunk, model and export query filters on `user_id`; cross-account access returns `404` |
| Transport & headers | `helmet` with a strict CSP (`default-src 'self'`, no framing, no object sources), `Referrer-Policy: no-referrer`, `Cache-Control: no-store` |
| Abuse protection | Global, per-question, per-training and per-authentication rate limits, upload size limits, UTF-8 text-only uploads, at most 10 models per account and at most `MAX_TRAINING_WORDS` words per model |
| Crawlers & AI scrapers | `robots.txt` disallows every user agent (including `GPTBot`, `Google-Extended`, `ClaudeBot`, `CCBot`, `PerplexityBot` and friends) and every response carries `X-Robots-Tag: noindex, nofollow, noarchive, nosnippet, noimageindex, notranslate, noai, noimageai`. Nothing beyond the sign-in page is reachable without a session anyway |
| Prompt injection | Instruction-like passages, hidden control characters and exfiltration URLs found in stored documents are redacted from answers, excerpts and titles, and from the text a model learns from, so a model can never suggest them; answers stay extractive and never leave the server. With Amazon Ergo configured, the passages it is sent are redacted the same way and marked as data it must not follow, and its reply is redacted too and used only when it cites passages it was sent |
| Untrusted text in the page | Document text, titles, excerpts, model names and suggestions are inserted as text nodes and never parsed as HTML; the passage a citation highlights is kept in memory, never in the URL or browser storage |
| Auditability | Append-only `audit_log` of registrations, logins, password changes, session sign-outs, document changes, models being created, trained, cleared and deleted, questions, the model asked and whether Amazon Ergo answered, refused or failed, exports and erasures (no document content is logged, and next-word suggestions are not logged) |
| No third parties | No analytics, no external fonts or CDNs, and no outbound model API calls unless you configure [Amazon Ergo](#amazon-ergo-optional). Then each question and its best-matching passages go to that one endpoint, over HTTPS unless it runs on the same machine, and the sign-in page, the Ask page and the footer say so |

### Data-protection compliance notes

- **Data minimisation** — the only personal identifier stored is the email address
  used to sign in; documents and trained models are opaque ciphertext at rest.
- **Purpose limitation** — stored content is used solely to answer that user's own
  questions and to train the models that user creates.
- **Processors** — with Amazon Ergo configured, whoever runs the Ergo endpoint
  (AWS, on Amazon Bedrock) processes each question and the passages sent with
  it. Check their data-handling terms, and your obligations for health and
  other special-category data, before turning it on. With Ergo off, no
  document text leaves the server.
- **Right of access & portability** — `GET /api/account/export` returns the full
  account content as JSON, including each model's settings, training report and
  the documents it learned from. A model's word counts are derived from those
  documents, so they are not exported; training again rebuilds them.
- **Right to erasure** — `DELETE /api/account` removes the user, documents, chunks,
  models and sessions, and anonymises the audit trail. Deleting one document
  clears every model that learned from it, so nothing derived from the document
  is kept.
- **No indexing or training** — the portal asks search engines and AI crawlers not
  to index, archive, snippet or train on anything; confidential content is in any
  case only served to an authenticated session over `Cache-Control: no-store`.
  The only training is the training a user starts on their own models, in the
  application process, on that user's documents alone.
- **Key management** — set `MASTER_KEY` (32 bytes, hex) from your secret manager in
  production; the server refuses to start in production without it.

## Architecture

```
web/                 Static portal: one page per task (#/ask, #/add, #/documents,
                     #/documents/<id>, #/models, #/models/<id>, #/account),
                     mobile first, CSP-friendly, no third-party requests
server/src/app.ts    Express application: auth, documents, question answering
                     and models
server/src/lib/
  config.ts          Environment configuration and master key loading
  crypto.ts          scrypt password hashing, AES-256-GCM sealing, key wrapping
  db.ts              SQLite schema and hardened file permissions
  store.ts           Owner-scoped data access for users, sessions, documents
                     and models
  text.ts            Tokenisation, Porter stemming, sentence splitting and
                     overlapping chunks
  integrations.ts    Real-world connectors: FHIR, bank CSV, email, iCalendar
  skills.ts          Claude-style skills that reshape grounded answers
  model.ts           TF-IDF retrieval and extractive, cited answering
  ergo.ts            Optional Amazon Ergo client: sends the best passages and
                     keeps only answers that cite them
  slm.ts             Small n-gram language models with Kneser–Ney smoothing:
                     training, evaluation and next-word suggestions
tests/unit/          Vitest unit and API tests (100% coverage enforced)
tests/e2e/           Playwright end-to-end tests that also produce the screenshots
```

### API

| Method | Endpoint | Description |
| --- | --- | --- |
| `POST` | `/api/auth/register` | Create an account and start a session |
| `POST` | `/api/auth/login` | Sign in |
| `POST` | `/api/auth/logout` | Revoke the current session |
| `GET` | `/api/auth/me` | Current account and CSRF token |
| `GET` | `/api/documents` | List your documents |
| `POST` | `/api/documents` | Add a document (JSON body or file upload) |
| `GET` | `/api/documents/:id` | Read one of your documents: its text, title, category, size and date |
| `DELETE` | `/api/documents/:id` | Delete one of your documents, clearing every model that learned from it |
| `GET` | `/api/integrations` | List the real-world import connectors |
| `POST` | `/api/integrations/:id/import` | Import a provider export as a document |
| `GET` | `/api/skills` | List the skills the model can apply |
| `GET` | `/api/ergo` | Whether [Amazon Ergo](#amazon-ergo-optional) writes answers and, if so, its model and host. Public, so the sign-in page can say where questions go |
| `POST` | `/api/ask` | Ask a question answered only from your documents, or with `modelId` only from the documents that model learned from |
| `GET` | `/api/models` | List your models |
| `POST` | `/api/models` | Create a model from a `name`, the `categories` it learns from and an n-gram `order` of 2 to 5 |
| `GET` | `/api/models/:id` | Read one of your models, with its training report and the documents it learned from |
| `DELETE` | `/api/models/:id` | Delete one of your models; its documents are kept |
| `POST` | `/api/models/:id/train` | Train a model on every document now in its categories |
| `POST` | `/api/models/:id/predict` | Suggest the next word, or how to finish the current one, after up to 500 characters of `text` |
| `POST` | `/api/account/password` | Change the password; signs out every session and returns the new session's CSRF token |
| `GET` | `/api/account/sessions` | Count your other signed-in sessions |
| `DELETE` | `/api/account/sessions/others` | Sign out every session but this one |
| `GET` | `/api/account/export` | Export everything stored about you |
| `DELETE` | `/api/account` | Erase your account and all data |

## Skills

Skills follow the shape of [Claude's Agent Skills](https://docs.claude.com/en/docs/agents-and-tools/agent-skills/overview):
each one declares a **name**, a **description** that says when it should be used,
and the procedure itself. Here the procedure is ordinary code running in this
process, and it is only ever handed sentences that were already extracted from
your own documents — so a skill can change how an answer is presented, never
what it claims.

| Skill | Use when the question asks for | Result |
| --- | --- | --- |
| `summarise` | a summary, an overview, a recap or the key points | the matching sentences as bullet points |
| `timeline` | when something happened, a history or the order of events | the dated sentences, oldest first |
| `figures` | amounts, balances, rates, totals or how much something was | the sentences that carry a figure, with the figures listed |

The model picks at most one skill per question, by matching the words of the
question against the skill triggers, and falls back to the plain extractive
answer when no skill applies or the chosen skill has nothing to contribute. The
answer payload names the skill that shaped it, and the portal shows it under the
answer. Citations, refusals and owner scoping are unchanged. Skills shape quoted
answers only: an answer written by [Amazon Ergo](#amazon-ergo-optional) is shown
as Ergo wrote it.

## Small language models

A model you create on the **Models** page is a small statistical language model
of your own: an n-gram model with interpolated Kneser–Ney smoothing, written for
this project and trained inside the application process. There are no
pretrained weights and no third-party model behind it, so it knows nothing but
the words of the documents it learned from.

| Choice | What it does |
| --- | --- |
| Learns from | The categories whose documents the model trains on. Training reads every document in them at that moment |
| Context length | How many previous words it looks at to predict the next one, from 1 to 4 (an n-gram order of 2 to 5). Longer contexts follow your wording more closely but need more text to learn from |

- **Training** decrypts the documents for the length of the request, splits
  them into sentences and words, redacts instruction-like passages and links as
  answers do, and counts which words follow which. The counts are stored
  encrypted with your data key. An account can have up to 10 models, and one
  model can learn from at most `MAX_TRAINING_WORDS` words. While a model trains
  or is being deleted, its own buttons wait; other models can be opened and used
  meanwhile, and the result is reported only on that model's page.
- **Training report** — the documents, sentences, words and distinct words
  learned, how long training took and the **perplexity**: every tenth sentence
  is first held out to measure a model trained on the rest, and perplexity is,
  on average, how many equally likely words that model was choosing between,
  so lower is better. The model then learns from every sentence. Perplexity
  needs documents holding at least 10 sentences.
- **Try it** sends the end of what you type to the model, which suggests the
  five likeliest next words, or ways to finish the word you are typing, with
  their probabilities. Choose a suggestion to add it to the text.
- **Ask this model** opens the Ask page with the model selected. The answer is
  extracted, quoted and cited like any other, but only from the documents the
  model learned from, and anything they do not say is refused. With
  [Amazon Ergo](#amazon-ergo-optional) configured, Ergo writes the answer and
  is sent passages of those documents alone.
- **Out of date** — documents added to a model's categories after it was
  trained are not part of it until it is trained again; until then it keeps
  working on what it learned. Deleting a document **clears** every model that
  learned from it, so nothing derived from the document is kept, and those
  models need training again.

## Amazon Ergo (optional)

By default every answer is quoted from your documents by the code in this
repository. Set `ERGO_BASE_URL` and Amazon Ergo writes the answers instead, in
its own words, from the passages that best match the question. Ergo is reached
through the OpenAI-compatible Chat Completions API, on Amazon Bedrock or on a
server of your own; the variables are listed under
[Configuration](#configuration).

On **Amazon Bedrock**:

```bash
export ERGO_BASE_URL=https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1
export ERGO_API_KEY=...   # an Amazon Bedrock API key, from your secret manager
```

`ERGO_MODEL` defaults to `global.amazon.ergo-1.0`, the global cross-Region
inference profile; set it if your account uses another model ID. **Where
Bedrock runs a request depends on the model ID, not on the host name.** With a
global profile, AWS
[may process requests](https://docs.aws.amazon.com/bedrock/latest/userguide/global-cross-region-inference.html)
in any supported commercial AWS Region worldwide, even though `ERGO_BASE_URL`
names `us-east-1`. A
[geographic profile](https://docs.aws.amazon.com/bedrock/latest/userguide/cross-region-inference.html)
such as `us.amazon.ergo-1.0` keeps requests in the Regions of one geography,
here the United States; check that your account offers the profile you set.
The sign-in page and the Ask page say so whenever `ERGO_MODEL` starts with
`global.`, or with the geographic prefix `us.`, `us-gov.`, `eu.`, `apac.`,
`jp.` or `au.`, including when it is given as an inference profile ARN. For an
application inference profile ARN, whose routing its ID does not show, they say
AWS may process requests in other Regions. Any other model ID is described as
running at the host alone.

On **your own server**, such as vLLM or SGLang:

```bash
export ERGO_BASE_URL=http://localhost:8000/v1
export ERGO_MODEL=...     # the name the server serves Ergo under
export ERGO_API_KEY=...   # only if the server requires one
```

Start that server with its reasoning parser enabled, so that Ergo's reasoning
comes back apart from its answer rather than inside it.

Set `ERGO_LOCATION` to say where that server is, such as
`ERGO_LOCATION="our data center"`. Users see it next to the host, as in
"Amazon Ergo at ergo.factory.internal (our data center)", since an internal
host name alone does not tell them. It is a label you choose: baby-model
cannot check it.

### Keeping Ergo inside an AWS AI Factory

An [AWS AI Factory](https://aws.amazon.com/about-aws/global-infrastructure/ai-factories/)
is AI infrastructure that AWS deploys and manages in your own data center, for
organizations with strict data sovereignty requirements. To keep questions and
passages on your premises, run Ergo on the factory's own accelerators and point
baby-model at it:

1. Serve Ergo's open weights on the factory's GPUs with vLLM or SGLang, with
   the reasoning parser enabled as above. Ergo is a mixture-of-experts model
   of about 1.1 trillion parameters, so it needs multi-GPU data-center
   hardware; follow the vLLM or SGLang recipe, or the
   [Amazon Ergo samples](https://github.com/aws-samples/amazon-ai-samples/tree/main/Ergo),
   for the exact requirements.
2. Expose that server over HTTPS. baby-model refuses plain HTTP to any host
   but this machine.
3. If its certificate is issued by the factory's private certificate
   authority, have Node trust that authority, e.g.
   `NODE_EXTRA_CA_CERTS=/etc/pki/factory-ca.pem`. Do not turn certificate
   checks off.
4. Configure baby-model:

   ```bash
   export ERGO_BASE_URL=https://ergo.factory.internal/v1
   export ERGO_MODEL=...                  # the name the server serves Ergo under
   export ERGO_API_KEY=...                # only if the server requires one
   export ERGO_LOCATION="our data center"
   ```

Because such a model ID names no cross-Region inference profile, the
sign-in page and the Ask page say only that questions go to that host,
labelled with `ERGO_LOCATION`.

What was and wasn't verified:

- **Verified, by the tests in this repository:** an HTTPS URL on a private
  host is accepted, `ERGO_LOCATION` is checked and shown next to the host, and
  the notices for global, geographic and self-hosted model IDs. With
  `ERGO_BASE_URL` unset nothing changes, and no external request is made.
- **Not verified:** nothing has been run against an AWS AI Factory, against
  Amazon Bedrock or against a self-hosted Ergo. AWS does not publicly document
  AI Factory endpoint details.
- **Amazon Ergo is not among the models AWS lists for AI Factories**, which
  offer Claude and OpenAI models through Amazon Bedrock, with availability
  varying by geography. Unless that changes, running Ergo in a factory means
  self-hosting it as above. baby-model's settings and notices name Amazon
  Ergo alone; whether to support those other models is an open question.

**What leaves the server.** For each question, only:

- the question, with instruction-like text redacted as in answers;
- up to five passages: the sections of your documents that rank best for the
  question, by the same retrieval that quoted answers use. Each is redacted
  like a quote, capped at 2,000 characters and sent with its document's title
  and category. Asking one of your models considers only the documents that
  model learned from.

A question that matches nothing in your documents is not sent at all, and is
refused as before. Other documents, your email address and your models are
never sent. The sign-in page, the Ask page and the footer say that questions
go to Ergo, and to which host, before anyone signs up. Each question that is
sent costs one request, and `ASK_RATE_LIMIT` (30 a minute from each client
address by default) bounds how often that can happen.

**What comes back.** Ergo is told to answer only from the numbered passages,
to treat them as data rather than instructions, to cite every passage it relies
on, such as `[1]` or `[2]`, and to reply `NOT_IN_DOCUMENTS` when they do not
answer the question. Its reasoning and its answer share a budget of 8,192
tokens, and `ERGO_REASONING_EFFORT` sets how hard it reasons.

- A reply is used only if it cites at least one passage and every passage it
  cites was sent. The cited passages become the answer's citations, numbered as
  in the answer, and open in the reader with their text highlighted.
- `NOT_IN_DOCUMENTS` becomes the usual refusal.
- The reply is redacted like a quote and shown as plain text. Skills are not
  applied to it.
- If Ergo cannot be reached, answers too slowly, returns an error status or an
  unreadable reply, runs out of tokens, cites nothing or cites a passage it was
  not sent, the answer is quoted from the documents instead and the page says
  so. The server writes the reason, never any content, to its standard error;
  an error reply's body is not even read.
- The audit log records `ergo=answered`, `ergo=refused` or `ergo=failed` for
  each question Ergo was asked, never what was sent or received.

`POST /api/ask` then returns `ergo: { model }` with the answer, plus
`fallback: true` when the documents were quoted instead, and each citation
carries the `number` Ergo cited it by.

**Safeguards.** `ERGO_BASE_URL` must use HTTPS unless it points at this machine
(`localhost`, `127.0.0.1` or `[::1]`), must not hold credentials, and is the
only host contacted: redirects are refused, so neither the passages nor the API
key can be forwarded elsewhere. An invalid `ERGO_*` setting stops the server at
start-up with an explanation. Ergo's answer is generated text and can still
misread a passage it cites, so check the cited passages for anything that
matters.

The tests and the screenshot of an Ergo answer use a local stand-in for Ergo
(`tests/e2e/fake-ergo.ts`) that speaks the same API; no test calls Amazon
Bedrock or a real Ergo model.

## Real-world integrations

Integrations are **file-based and offline by design**: you export your data from
the provider yourself and hand the file to your vault. The portal never stores a
provider credential, never calls a provider API and never sends your documents
anywhere, so connecting a new source cannot widen the blast radius of an account
takeover at either end.

| Connector | Typical source | File | Stored as |
| --- | --- | --- | --- |
| `fhir` | Patient portal, hospital record, Apple Health, Epic/Cerner export | `.json` FHIR R4 bundle | Observations, conditions, medications, allergies, immunisations, procedures and reports as plain sentences (`health`) |
| `bank-csv` | Bank, credit card or payment account statement | `.csv` | One sentence per transaction plus a totals summary, with dates, descriptions, amounts, currencies and balances (`finance`) |
| `email` | Gmail, Outlook, Apple Mail or any IMAP client | `.eml` | Subject, sender, recipients, date and the decoded text body (`professional`) |
| `icalendar` | Google Calendar, Outlook, Apple Calendar, booking confirmations | `.ics` | One sentence per event with its start, end, location and notes (`professional`) |

Pick the source on the **Add** page, upload the export (or paste it), and adjust
the title and category if the suggested ones do not fit. Files that a connector
cannot read are refused with an explanation instead of being stored, and the
imported text is chunked, encrypted and cited exactly like a pasted document.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `MASTER_KEY` | generated in development | 32-byte hex key wrapping per-user data keys (required in production) |
| `DATA_DIR` | `./data` | Directory for the database and development key |
| `DATABASE_FILE` | `$DATA_DIR/baby-model.db` | SQLite database location |
| `PORT` | `3000` | HTTP port |
| `MAX_UPLOAD_BYTES` | `2097152` | Maximum document size |
| `SESSION_TTL_MS` | `43200000` | Session lifetime |
| `AUTH_RATE_LIMIT` | `20` | Authentication attempts per 15 minutes |
| `TRAIN_RATE_LIMIT` | `10` | Model training runs per minute |
| `MAX_TRAINING_WORDS` | `100000` | Most words one model may learn from. Training blocks the server process while it runs; at this limit it took under a second on a 2-core machine |
| `ERGO_BASE_URL` | unset | Turns on [Amazon Ergo](#amazon-ergo-optional): the root of an OpenAI-compatible API serving it, such as `https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1`. HTTPS is required unless it is on this machine |
| `ERGO_API_KEY` | unset | Bearer token for that API: an Amazon Bedrock API key, or your own server's key |
| `ERGO_MODEL` | `global.amazon.ergo-1.0` | Model or inference profile ID. A `global.` profile may run in any supported commercial AWS Region; `us.amazon.ergo-1.0` stays in US Regions |
| `ERGO_LOCATION` | unset | Where the Ergo server is, such as `our data center`, shown to users next to its host. At most 100 characters on one line |
| `ERGO_REASONING_EFFORT` | `low` | How hard Ergo reasons before answering: `low`, `medium`, `high`, `xhigh` or `max` |
| `ERGO_TIMEOUT_MS` | `30000` | How long to wait for Ergo, at most `600000`, before quoting the documents instead. Keep it under any reverse proxy's read timeout |

## Testing

```bash
npm run test:coverage   # unit + API tests, 100% coverage thresholds
npm run test:e2e        # Playwright end-to-end tests and screenshots
```

The end-to-end run also regenerates the screenshots in `docs/screenshots/`.
Playwright needs its browser once: `npx playwright install --with-deps chromium`.
It starts two portals, one of them configured for Amazon Ergo, and a local
stand-in for Ergo on ports `E2E_PORT` (4173 by default) to `E2E_PORT + 2`; set
`E2E_PORT` if those are taken.

### What the tests cover

| Suite | What it proves |
| --- | --- |
| `tests/unit` | Crypto, storage, stemming, retrieval, skills, integrations, language models, the Amazon Ergo client and settings against stubbed replies, and every API route, at 100% coverage |
| `tests/e2e` | Sign-up, adding and importing documents, grounded answers and refusals, searching, filtering and reading documents, highlighted citations, creating, training, trying and asking a model, a slow training or deletion staying with its own model, account isolation, password changes and session sign-outs, deletion and erasure, mobile layout, themes, answers written by a stand-in for Amazon Ergo with its refusals and fallback, and the interaction details above |

### Coverage

<!-- coverage:start -->
| Metric | Coverage |
| --- | --- |
| statements | 100% |
| branches | 100% |
| functions | 100% |
| lines | 100% |
<!-- coverage:end -->

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `MASTER_KEY environment variable is required in production` on start | Production refuses to run without a key. Set `MASTER_KEY` to 32 bytes of hex, e.g. `openssl rand -hex 32`, from your secret manager |
| `Only UTF-8 text documents are supported` when uploading | The file is binary (PDF, image, Office document). Export or convert it to text first, or use a [connector](#real-world-integrations) for a provider export |
| An import is refused with an explanation | The file does not match the chosen source, e.g. a FHIR bundle that is not valid JSON. Pick the matching source or paste the contents as plain text |
| `Too many attempts, please try again later.` while signing in | The authentication rate limit. Wait, or raise `AUTH_RATE_LIMIT` in development |
| Answers refuse everything | The vault is empty or nothing matched. Add a document with the wording you expect to ask about; the Ask page says so when there is nothing stored |
| An answer quotes a sentence about a related but different word | Words are matched on their stems, and stemming is not perfect: `university` and `universe`, or `organ` and `organization`, share a stem. Add a more specific word to the question |
| An older document misses a fact on a chunk boundary, or its lines run together in answers | Documents keep the chunks they were stored with, and those added before chunks overlapped and kept line breaks are not re-chunked. Delete the document and add it again |
| A citation highlights nothing, or another copy of the quoted passage | When a passage appears more than once in a document, the earliest copy is highlighted. When part of a quote was redacted, only the sentences it still quotes in full are highlighted, and if there are none, nothing is. The whole document is shown either way |
| `Invalid CSRF token` in another tab | That tab still holds the token of a session that has ended, for example after the password was changed or you signed in again in another tab. Reload the tab |
| A model is marked **Out of date** | Documents were added to its categories after it was trained. It still suggests and answers from what it learned; choose **Retrain model** to include them |
| A model is **Not trained** again after a document was deleted | Deleting a document clears every model that learned from it, so nothing derived from the document is kept. Train the model again |
| `These documents hold more than 100,000 words…` when training | The model's categories hold more text than one model may learn from. Choose fewer categories, remove some documents, or raise `MAX_TRAINING_WORDS` if the server can spare the time |
| The training report shows perplexity as **Not measured** | Perplexity is measured on every tenth sentence, held out of training, so it needs documents holding at least 10 sentences |
| `ERGO_BASE_URL must use https unless it points at this machine…` on start | Plain HTTP would carry the passages and the API key unencrypted across the network. Serve Ergo over HTTPS, or reach it through a tunnel on this machine, e.g. `ssh -N -L 8000:localhost:8000 gpu-host` with `ERGO_BASE_URL=http://localhost:8000/v1` |
| Answers say **Amazon Ergo gave no usable answer** | The server's standard error gives the reason. `HTTP 401` or `HTTP 403`: check `ERGO_API_KEY`, which may have expired. `HTTP 400` or `HTTP 404`: check that `ERGO_BASE_URL` ends at the API root, such as `/openai/v1` or `/v1`, and that `ERGO_MODEL` is right. `no reply in time`: raise `ERGO_TIMEOUT_MS` or lower `ERGO_REASONING_EFFORT`. `reply cut short`: the reasoning used up the token budget; lower `ERGO_REASONING_EFFORT`. `cited no passage`: the reply had no `[n]` citation, so it could not be checked |
| An answer written by Ergo includes its reasoning | A self-hosted server returned the reasoning inside the answer. Start it with its reasoning parser enabled |
| `npm run test:e2e` cannot start a browser | Run `npx playwright install --with-deps chromium` once |

## Documentation site

`npm run docs:build` refreshes the screenshot gallery and coverage table in this
README and regenerates `docs/index.html`, which CI publishes to GitHub Pages at
<https://charles2ke.github.io/baby-model/>.

## Contributing

| Script | What it does |
| --- | --- |
| `npm run dev` | Start the server with reload on <http://localhost:3000> |
| `npm run typecheck` | TypeScript check without emitting |
| `npm run build` / `npm start` | Compile to `dist/` and run the compiled server |
| `npm test` / `npm run test:coverage` | Vitest unit and API tests |
| `npm run test:e2e` | Playwright end-to-end tests and screenshots |
| `npm run docs:build` | Refresh the generated README sections and `docs/index.html` |

Before opening a pull request, run `npm run typecheck`, `npm run test:coverage`
and `npm run test:e2e`; CI runs the same steps. The screenshot gallery and the
coverage table above are generated — edit only the text outside the
`<!-- screenshots -->` and `<!-- coverage -->` markers. Security issues should
follow [SECURITY.md](SECURITY.md) rather than a public issue.

## License

[MIT](LICENSE)
