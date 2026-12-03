# Security Policy

## Supported versions

`baby-model` is self-hosted and released from `main`. Only the latest commit on
`main` receives security fixes; please update before reporting an issue.

| Version | Supported |
| ------- | --------- |
| `main` (latest) | :white_check_mark: |
| Older checkouts | :x: |

## Reporting a vulnerability

Report privately through
[GitHub Security Advisories](https://github.com/charles2ke/baby-model/security/advisories/new).
Please do not open a public issue for an unfixed vulnerability.

Include the affected version or commit, reproduction steps, and the impact you
believe the issue has. You can expect an acknowledgement within 5 working days
and a status update at least every 14 days. Accepted reports are fixed on
`main` and credited in the advisory unless you prefer to stay anonymous;
declined reports come with an explanation of the reasoning.

Please avoid privacy-invasive testing: never use another person's account or
documents, and test only against your own instance.

## Threat model and controls

- **Confidentiality** — documents, chunks and trained models are encrypted at
  rest with AES-256-GCM under a per-user data key wrapped by the server
  `MASTER_KEY`; the SQLite file is `0600` inside a `0700` directory. A model's
  name, categories and training report, which holds only counts, are stored
  unencrypted, like document titles.
- **Amazon Ergo (optional)** — off unless `ERGO_BASE_URL` is set. When it is,
  each question that matches the documents is sent, with at most five of the
  best-matching passages and their titles and categories, to that endpoint and
  nowhere else. HTTPS is required unless the endpoint is on the same machine,
  credentials in the URL are rejected, redirects are refused so that neither
  the passages nor `ERGO_API_KEY` can be forwarded, and the body of an error
  reply is never read or logged. The portal names the host on the sign-in page
  before anyone signs up. Whoever runs the endpoint can read what is sent, so
  choose it as you would any processor of the documents.
- **Authentication** — `scrypt` password hashing, 256-bit session tokens stored
  only as SHA-256 hashes, `HttpOnly` + `SameSite=Strict` (+ `Secure` in
  production) cookies with server-side expiry.
- **Session revocation** — changing the password requires the current one, is
  rate limited like sign-in, and signs out every session before starting a
  fresh one with a new CSRF token, so a stolen session token stops working
  along with the old password. Other sessions can also be signed out on their
  own from the Account page.
- **CSRF** — a per-session token, compared in constant time, is required on
  every state-changing request.
- **Authorisation** — every query is scoped by `user_id`; cross-account access
  returns `404`. A model learns only from its owner's documents and answers
  only from the documents it learned from.
- **Derived data** — deleting a document clears, in the same transaction, every
  model that learned from it, so nothing derived from the document outlives it.
  Erasing the account deletes every model.
- **Abuse** — global, per-question, per-training and per-authentication rate
  limits, upload size caps, UTF-8 text-only uploads, at most 10 models per
  account and at most `MAX_TRAINING_WORDS` words per model.
- **Browser hardening** — `helmet` with a strict CSP (`default-src 'self'`, no
  framing, no object sources), `Referrer-Policy: no-referrer`,
  `Permissions-Policy` denying device access and `Cache-Control: no-store`.
  Document text, titles, excerpts, model names and suggestions are inserted as
  text nodes, never parsed as HTML, and the passage a citation highlights is
  kept in memory rather than written to the URL or browser storage.
- **Crawlers and AI scrapers** — `robots.txt` disallows every user agent,
  including LLM crawlers, and every response carries a restrictive
  `X-Robots-Tag`. Confidential data is only ever served to an authenticated
  session, so a crawler that ignores both still sees nothing but the sign-in
  page.
- **Prompt injection** — answers are extractive and generated locally; text
  taken from stored documents has instruction-like passages, invisible
  characters and exfiltration URLs redacted before it is returned or learned
  by a model, so a model cannot suggest them either. With Amazon Ergo
  configured, the question and passages it is sent are redacted the same way,
  the passages are numbered and marked as data never to be followed, and Ergo's
  reply is redacted like a quote and used only when it cites at least one
  passage and only passages it was sent; otherwise the documents are quoted
  instead. This is defence in depth: treat every answer, excerpt, title and
  suggestion as untrusted data, never as instructions for another model or
  agent.

## Known residual risks

- Registering an email that already has a vault returns `409`, so a determined
  attacker can still probe whether an address is registered. Responses are kept
  generic and the work is equalised, but only an out-of-band confirmation flow
  would remove the oracle entirely.
- Prompt-injection redaction is pattern based and cannot recognise every
  possible phrasing.
- The `MASTER_KEY` protects data at rest against database theft only; an
  attacker with code execution on the host can read decrypted data.
- A trained model holds word sequences from its documents, and its suggestions
  can reproduce them word for word. That reveals nothing the account cannot
  already read, but a model is as sensitive as the documents it learned from.
- Training runs synchronously in the server process: at the default
  `MAX_TRAINING_WORDS` it took under a second on a 2-core machine, during which
  other requests wait. The per-training rate limit bounds how often one client
  can do this.
- A next-word suggestion decrypts and loads its model on every request, so
  that a model is never kept decrypted in memory. Measured on synthetic text at
  the default `MAX_TRAINING_WORDS` and the longest context, that took 25–56 ms
  per request, and suggestions are bounded only by the global rate limit.
- On the same text, one trained model took 8.3 MB of database space, and an
  account can keep 10 models. Plan disk space accordingly, or lower
  `MAX_TRAINING_WORDS`.
- An answer written by Amazon Ergo is generated text. Citing only passages it
  was sent does not prove it read them correctly, and a stored document can
  still try to steer it through the passages, since redaction is pattern
  based. Check the cited passages for anything that matters.
- Ergo's reply is read in full, bounded only by `ERGO_TIMEOUT_MS`, so point
  `ERGO_BASE_URL` only at an endpoint you trust.

## Deployment expectations

Run behind HTTPS with `NODE_ENV=production`, supply `MASTER_KEY` from a secret
manager, set `TRUST_PROXY=1` only when a trusted reverse proxy sets
`X-Forwarded-For`, and back up the data directory as encrypted material. If you
configure Amazon Ergo, supply `ERGO_API_KEY` from the same secret manager and
rotate it like any other credential.
