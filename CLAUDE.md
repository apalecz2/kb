# Study knowledge base

This folder is a personal study knowledge base. It is read by Claude Code sessions (ingesting
material, writing questions by hand) and by the `claude -p` runs the server starts (`ingest`,
`plan`, `generate`, `review`). Those runs are read-only and return structured output; the server
validates it and writes the files. The prompt templates in `app/prompts/` hold per-task detail;
these rules apply everywhere.

## Layout

| Path | Contents | Who writes it |
| --- | --- | --- |
| `sources/<id>/` | Originals as retrieved (PDF, page HTML, transcript...) plus extracted text | The server (Library page). Never edit. |
| `sources.json` | Source registry: id, kind, title, origin, version, trust, files, plan, ingests | The server |
| `notes/<topic>/<subtopic>.md` | Markdown notes, frontmatter lists concept IDs and sources | Approved ingest drafts, Claude Code |
| `concepts.json` | Concept registry: id, title, topic, related[], note, sources[] | Approved ingest drafts, Claude Code |
| `questions/pool.jsonl` | One question per line | The server (`generate`), Claude Code (append only) |
| `log/attempts.jsonl` | Append-only event log | The server only |
| `log/jobs.jsonl` | Record of finished background jobs | The server only |
| `drafts/` | Ingest drafts awaiting approval | The server only |
| `derived/` | Rebuilt from the log; safe to delete | The server only |
| `config.json` | Settings | The Settings page, or by hand |
| `app/` | The application: `core/` logic, `server/`, `web/` pages, `schemas/`, `prompts/`, `test/` | Change only when asked |

## Boundaries

- Never edit `log/`, `derived/`, `drafts/` or `sources/`. Never edit existing lines in
  `questions/pool.jsonl`; only append.
- Never rename a concept ID. To rename, change the `title`, or create the new ID and put the old
  one in the new concept's `aliases` list, so old log lines still resolve.
- Never delete a concept that any question or log line refers to.
- Never remove or rename a heading that a concept or question points to.
- Run `npm run validate` (or `node app/cli.js validate`) after any change to notes, concepts or
  questions, and fix everything it reports.

## Formats

- Concept IDs are `<area>.<slug>`, lowercase, hyphens inside a slug: `dns.ttl`, `tls.cert-chain`.
  The area is short and names the subject (`git`, `react`, `dns`).
- Source IDs are lowercase slugs: `ddia`, `time-to-live-wikipedia`.
- A topic is a lowercase path: `networking/dns`. Its notes live at `notes/networking/dns.md`
  (or `notes/networking/dns/<name>.md` when a topic has several notes). A concept's `topic` is
  the topic of the note it points to. See "Choosing topics".
- Note anchors are the heading slug: lowercase the heading, drop everything except letters,
  digits, spaces and hyphens, then turn spaces into hyphens. `## Record TTL` -> `#record-ttl`.
  `validate` checks that every anchor resolves.
- Every note starts with frontmatter:

  ```
  ---
  topic: networking/dns
  concepts: [dns.ttl, dns.caching]
  sources: [dns-training, time-to-live-wikipedia]
  ---
  ```

- Every record (concepts file, question, event, source registry) carries `"v": 1`.
- Question IDs are assigned by the server. When adding questions by hand in a Claude Code
  session, use the next free `q-NNNN` number and `"generator": "claude-code"`.

## Choosing topics

Topics decide where notes live, how quizzes are scoped and how the dashboard groups progress, so
they must stay few, stable and predictable. When the learner gives a topic, use it. Otherwise
choose one with these rules, which the server partly enforces:

1. **Shape: `<area>/<subject>`**, lowercase words of letters and digits joined by hyphens:
   `networking/dns`, `tools/git`, `frontend/react`, `project-management/scrum`,
   `it/remote-desktop`. A third segment (`databases/postgres/indexing`) only for a part of a large
   subject that deserves its own quizzes. Never more than three segments.
2. **Reuse before creating.** If an existing topic is about the same subject, use it, even when
   the new source comes from another angle or is about a narrower aspect. A narrower aspect is
   a new note file inside the topic (`notes/networking/dns/dnssec.md`), not a new topic.
3. **Areas are broad fields and rarely new.** Use an existing area whenever the subject belongs
   to it. Otherwise use one of: `networking`, `security`, `databases`, `distributed-systems`,
   `operating-systems`, `programming`, `frontend`, `backend`, `cloud`, `devops`, `tools`, `it`,
   `data`, `machine-learning`, `project-management`, `mathematics`, `science`, `business`,
   `design`, `languages`, `history`. Products and tools are subjects, never areas:
   `devops/docker`, `cloud/gcp`, `operating-systems/linux`, `tools/git`. The server rejects a new
   topic in any other area (this list is `AREAS` in `app/core/topics.js`).
4. **Subjects name what is studied, not where it came from or which part of it.** `tools/git`,
   not `tools/pro-git`, `tools/git-docs` or `tools/git-2-39`. No source titles, authors, versions
   or years. Aspects such as setup, installation, configuration, administration, provisioning or
   basics are note names inside the subject's topic (`notes/devops/docker/setup.md`), not topics;
   the server rejects them, and document words like guide, notes, intro, overview or questions.
5. **The usual name, as a noun**, singular unless the plural is the standard name:
   `networking/dns`, `programming/rust`, `security/certificates`. Name the whole subject: React
   hooks are part of `frontend/react` (a note `notes/frontend/react/hooks.md`), not a topic
   `frontend/react-hooks`.
6. **Few topics, each worth quizzing on its own.** One subject, one topic: do not spread a subject
   over sibling topics. Material on clearly different subjects goes in different topics, even in
   one ingest, but a topic should be a subject someone would study and quiz on by itself, likely
   to grow. One or two concepts on a side subject usually belong in the nearest broader topic.
7. **Never rename or move an existing topic.** Concepts, notes and history refer to it.

## Notes from sources

- Faithful to the source, organised by concept, each concept under its own `##` heading. Do not
  add facts the source does not support. If something needs clarifying, put it in a `> Note:`
  block, without a citation, so it is clearly not from the source.
- Cite the source after each claim or paragraph as `[@<source-id> <locator>]`. The locator is
  `p. N` for PDFs (the page markers `<!-- page N -->` in the extracted text), `§Section` for
  articles and docs, `[mm:ss]` for transcripts, or the file path for a documentation set:
  `[@ddia p. 354]`, `[@time-to-live-wikipedia §IP packets]`, `[@react-learn files/state.md]`.
  `validate` checks that every cited ID is in `sources.json`.
- When a later source adds to a concept that already exists, add to its section, citing the new
  source, rather than rewriting the old text, so each claim keeps its citation. Do not restate
  what the notes already say. When several sources are ingested together, merge what they share
  into one concept and cite every source that supports it. If two sources
  disagree, keep both claims and add a `> Conflict:` block naming them.
- Trust: `primary` sources (official docs, the book being studied) win over `reference`
  (Wikipedia, good tutorials), which win over `secondary` (transcripts, blog posts, personal notes).
- Quote commands, code and API signatures exactly, in fenced blocks.
- For documentation, prefer what a learner must understand and be able to use (mechanisms,
  when to use what, what goes wrong) over exhaustive option lists.

## Ingesting material

Normally done from the Library page: add the source, optionally plan it into parts, ingest, then
review and approve the draft. In a Claude Code session, follow the same steps by hand:

1. Add the original to `sources/<id>/` and register it in `sources.json` (or add it from the
   Library page, which does both).
2. Write notes to `notes/<topic>/<subtopic>.md` following "Notes from sources".
3. Add each concept to `concepts.json` with an ID, title, topic, note anchor and `sources`.
4. Fill `related` for each new concept, including links to existing concepts in other topics.
   These edges are the concept graph, so only link concepts a learner would genuinely benefit from
   connecting. Edges are read as undirected; list each edge on at least one side.
5. Run `validate`, then list the new concepts and proposed edges for the user to check before
   finishing.

## Writing questions

- Test one idea per question. Every question lists the concept IDs it tests in `concepts`.
- Ground every question in the notes; cite the note anchor in `source`. The server sets
  `sources` from the citations in that section, which is what "quiz this source" uses.
- Multiple choice (`mc`): 4 options, `answer` is the 0-based index. Distractors are plausible
  misconceptions, not obviously wrong. No "all of the above" or "none of the above".
- Cloze: `text` contains exactly one `___`. Blank a term that matters, and list accepted variants
  in `accept` (abbreviations, spellings, singular/plural). Matching ignores case, punctuation and
  a leading "a/an/the". For commands and APIs, blank the part a user must remember
  (`git rebase ___ main` -> `-i`, `--interactive`).
- Short answer: phrase prompts so they can be graded against 2 to 4 specific key points, such as
  "why does X matter" or "what goes wrong if Y". "Explain X" is not allowed.
- Long explanation: 4 to 6 key points covering the concept's core, its reasoning, and one
  connection to a related concept.
- Each key point is `{"point": "...", "concept": "<id>"}` and names exactly one concept, which
  must also be in the question's `concepts`.
- `model_answer` is a complete answer that hits every key point.
- The explanation says why the answer is right, not just what it is.
- `difficulty`: 1 recall, 2 application, 3 synthesis across concepts.

## Grading (review runs)

- Mark a key point hit if the answer states the idea correctly in any wording. Do not require the
  rubric's terms.
- A point stated with a factual error is not hit.
- Do not credit points that are only implied.
- For each missed point, give one sentence on what was missing or wrong.
- For long answers, add a two to three sentence comment on overall understanding.
- Report only which points were hit. Never output a score; the server computes it.
