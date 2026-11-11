# Study Knowledge Base & Quiz System: Design v1

Nov 7, 2026 · @Aiden

## Overview

v1 is a folder of plain files plus static HTML viewers and one Python script. No server, no API key, no RAG. It runs on the dev machine where Claude Code is installed.

**Goals**

- Turn training material on many topics into a knowledge base I can quiz from, by topic or globally.
- Track every attempt, what I struggle with, and when each concept is next due.
- Support multiple choice, cloze, short answer and longer explanations, with immediate feedback and self-grading.
- Use Claude as the final grader for written answers, with as few `claude -p` calls as possible.
- Show progress visually: stats, streaks, and a concept graph.

**Principles**

1. **The folder is the source of truth.** Every component reads and writes plain files, so any part can be replaced later without migrating data.
2. **Claude writes content, code writes state.** Claude generates notes, concepts, questions and review verdicts. Only deterministic code computes stats, schedules and streaks.
3. **The attempt log is append-only.** All derived state can be rebuilt from it, so changing algorithms or rules never loses history.
4. **Concept IDs link everything.** Notes, questions, attempts and the graph all refer to the same stable IDs.
5. **Logic lives in modules, not pages.** Scheduling, stats and storage are separate JS modules, so a future server can reuse them unchanged.

**Out of scope for v1:** a server, background processing, mobile access, multi-user support.

## Architecture

&#91;embedded content: v1 architecture · 3 layers around one folder\]

The attempt log is the only state that matters; everything the dashboard shows is replayed from it. Claude touches the folder in three places: ingesting material in a Claude Code session, and the `generate` and `review` commands in `quiz.py`. The viewer reads questions, appends attempts, and recomputes `derived/` on every load, which the quiz page also uses to pick what's due.

## Folder layout

One root folder holds content, state and tools. The viewer opens this folder through the browser's File System Access API.

```
kb/
  CLAUDE.md                 # rules for Claude Code and claude -p
  config.json               # streak threshold, session size, schema version
  sources/                  # originals as provided (PDF, slides, etc.), never edited
  notes/
    <topic>/<subtopic>.md   # markdown notes with frontmatter listing concept IDs
  concepts.json             # concept registry: id, title, topic, related[], note
  questions/
    pool.jsonl              # all questions, one JSON object per line
  log/
    attempts.jsonl          # append-only event log (attempts, reviews, flags)
  derived/                  # rebuilt from the log, safe to delete
    state.json              # per-concept FSRS state and mastery
    stats.json              # daily counts, streak, accuracy, calibration
  viewer/
    quiz.html
    dashboard.html
    lib/                    # shared JS modules (see Viewer)
  scripts/
    quiz.py                 # serve, review, generate, validate
    prompts/                # prompt templates for claude -p
    schemas/                # JSON Schemas for every file format
```

**Who writes what**

| Path | Written by | Notes |
| --- | --- | --- |
| `sources/` | Me | Originals only |
| `notes/`, `concepts.json` | Claude Code (ingest) | Reviewed by me |
| `questions/pool.jsonl` | `quiz.py generate`, Claude Code | Appended, validated against schema |
| `log/attempts.jsonl` | Viewer, `quiz.py review` | Append only, never edited |
| `derived/` | `Viewer (replay.js)` | Computed from the log |

## Data model

Four formats: concepts, questions, log events and derived state. Every record carries a `v` schema version so later formats can migrate old lines.

### Concepts (`concepts.json`)

A concept is the smallest unit tracked for progress. Topic grouping and graph edges come from here.

```json
{
  "v": 1,
  "concepts": [
    {
      "id": "dns.ttl",
      "title": "DNS record TTL",
      "topic": "networking/dns",
      "related": ["dns.caching", "dns.migration"],
      "note": "notes/networking/dns.md#ttl"
    }
  ]
}
```

IDs are `<area>.<slug>`, lowercase, never renamed. A renamed concept gets an `aliases` entry instead, so old log lines still resolve.

### Questions (`questions/pool.jsonl`)

Shared fields on every question:

```json
{"v": 1, "id": "q-0142", "type": "short", "concepts": ["dns.ttl", "dns.caching", "dns.migration"],
 "difficulty": 2, "prompt": "...", "explanation": "...", "source": "notes/networking/dns.md#ttl",
 "created": "2026-11-07", "generator": "claude-p"}
```

Type-specific fields:

| Type | Extra fields | Graded by |
| --- | --- | --- |
| `mc` | `options[]`, `answer` (index) | Viewer, instantly. Final. |
| `cloze` | `text` with `___`, `accept[]` (answer variants) | Viewer, normalized match. A mismatch I mark as correct goes to Claude review. |
| `short` | `key_points[]` (2 to 4), `model_answer` | Self-grade, then Claude review |
| `long` | `key_points[]` (4 to 6), `model_answer` | Self-grade, then Claude review with a written comment |

Each key point is `{"point": "...", "concept": "dns.caching"}`, so a partial answer updates only the concepts that were missed.

### Event log (`log/attempts.jsonl`)

One JSON object per line, never edited or deleted. Every event has `v`, `id` (UUID), `ts` (ISO 8601 with offset) and `type`.

| Event | Written by | Key fields |
| --- | --- | --- |
| `attempt` | Viewer | `question_id`, `session_id`, `response`, `confidence` (1 to 3), `self_points[]` or `auto_correct`, `needs_review`, `duration_ms` |
| `review` | `quiz.py review` | `attempt_id`, `points_hit[]`, `score` (0 to 1), `comment`, `model` |
| `flag` | Viewer | `question_id`, `reason` |
| `retire` | `quiz.py generate` | `question_id`, `replaced_by` |

### Grade resolution

The final grade for an attempt is decided by one rule, applied the same way in the viewer and the script:

1. `mc`, and `cloze` with an exact match: the auto grade is final.
2. Anything with `needs_review`: the `review` event's score is final once it exists. Until then the self-grade is provisional and the attempt is marked pending.

Score and confidence map to an FSRS rating per concept:

| Result for the concept | Confidence 1 | Confidence 2 | Confidence 3 |
| --- | --- | --- | --- |
| Missed (score below 0.5) | Again | Again | Again |
| Partial | Hard | Hard | Hard |
| Full | Hard | Good | Easy |

### Derived state (`derived/`)

`state.json` holds per-concept FSRS card state (due, stability, difficulty, reps, lapses), attempt counts and current recall probability. `stats.json` holds per-day counts, current and best streak, accuracy by topic by week, self-grade agreement and the pending count. Both are produced by replaying the log from the start, so a provisional grade is simply replaced when its review arrives.

## Quiz flow and grading

Feedback is immediate per question; Claude's review happens once per session, in one batch, after the quiz.

### Building a session

I choose a scope (all topics, one topic, or one concept plus its related concepts) and a size (default from `config.json`). The selector then fills the session in this order:

1. Concepts that are due, most overdue first.
2. Concepts with the lowest recall probability.
3. New concepts never tested.

For each chosen concept it picks a question I haven't seen in the last 14 days, unless my last attempt on it was a miss. In global scope, topics are interleaved rather than grouped. If a topic has too few unseen questions, the viewer shows the `generate` command to run.

### Answering one question

1. The prompt appears. For `cloze`, `short` and `long` I type an answer before seeing anything else.
2. I rate confidence: 1 guessing, 2 fairly sure, 3 certain.
3. The answer is revealed:
   - `mc` and `cloze`: correct or not, plus the explanation.
   - `short` and `long`: the key points as a checklist and the model answer. I tick the points my answer covered. That is the self-grade.
4. The viewer appends the `attempt` event to the log right away, so quitting mid-session loses nothing.
5. A flag button is available on every question for wrong, ambiguous or badly written questions.

### After the session

The summary shows the score (provisional where pending), the concepts missed with links to their notes, and the review command to copy: `python scripts/quiz.py review`.

The script sends every pending attempt in one `claude -p` call and appends `review` events. Next time the viewer opens, a "Reviewed since last time" panel lists each review, highlighting where Claude's grade differs from mine, with its comment. Claude's grade is final; if I think the rubric itself is wrong, I flag the question rather than override the grade.

## Viewer

Two static pages in Chrome or Edge share one set of JS modules. All quiz logic lives in the modules; the pages only render.

### Opening the folder

The first visit calls `showDirectoryPicker()` on the `kb/` folder and stores the handle in IndexedDB. Later visits need one click to re-grant permission.

The pages are served by `python scripts/quiz.py serve`, which runs Python's built-in static server on `localhost`. This is needed because browsers block ES module imports from `file://` pages. It serves files only; all reading and writing still goes through the folder handle.

Third-party libraries are vendored into `viewer/lib/vendor/` so everything works offline: `ts-fsrs` for scheduling, Cytoscape.js for the graph, Chart.js for charts.

### Shared modules (`viewer/lib/`)

| Module | Responsibility |
| --- | --- |
| `store.js` | The only module that touches files: read JSON and JSONL, append events, write `derived/`. |
| `schema.js` | Validate concepts, questions and events before use or write. |
| `grade.js` | The grade resolution rule and the score-to-rating mapping. |
| `scheduler.js` | Wraps `ts-fsrs`; given a concept's rating history, returns its card state. |
| `replay.js` | Replays the whole log into `state.json` and `stats.json`. Runs on every page load. |
| `select.js` | Builds a quiz session from scope, size and state. |

The derived files are computed only here, never in Python, so there is one implementation of the rules. A fixtures folder (`viewer/lib/test/`) holds sample logs with expected outputs to pin that behaviour down.

### `quiz.html`

- Start screen: scope picker (all, topic, concept), size, due count per topic, and the "Reviewed since last time" panel.
- Question screen: one renderer per question type, the confidence buttons, the reveal and self-grade checklist, the flag button.
- Summary screen: provisional score, missed concepts linked to their notes, the review command.
- Accepts a URL parameter such as `?scope=concept:dns.ttl` so the dashboard can launch a targeted quiz.

### `dashboard.html`

| Panel | Shows |
| --- | --- |
| Header | Current and best streak, today's count against the streak threshold, due today, pending reviews |
| Activity | Calendar heatmap of questions answered per day, last 12 months |
| Accuracy | Weekly accuracy per topic, from final grades only |
| Topic mastery | Per topic: concepts new, learning and mastered, and average recall |
| Calibration | Self-grade vs Claude agreement by topic, and accuracy at each confidence level |
| Weakest concepts | Lowest recall first, each with a "quiz this" link |
| Concept graph | Nodes are concepts grouped by topic, edges from `related`. Colour is recall, size is attempts, grey is untested. Clicking a node shows its history and a button to quiz it with its neighbours. |

A day counts toward the streak once `streak_threshold` attempts are logged that day in local time (default 10). Pending attempts count toward the streak but not toward accuracy.

## Script and `claude -p`

`scripts/quiz.py` is the only code that calls Claude. It never computes stats; it only reads the files it needs and appends validated output.

| Command | What it does | `claude -p` calls |
| --- | --- | --- |
| `serve` | Static server for `viewer/` on localhost | 0 |
| `review` | Grades all pending attempts | 1 per session (chunked above 40 attempts) |
| `generate <topic> [n]` | Adds `n` questions (default 20) to the pool, and rewrites flagged ones | 1 per topic |
| `validate` | Checks every file against `scripts/schemas/`, and finds concept IDs that don't resolve | 0 |

Ingesting new material is not a script command. It happens in a Claude Code session, because turning a PDF into notes and concepts benefits from me steering it.

### `review`

1. Collect every `attempt` with `needs_review` and no matching `review` event.
2. Build one prompt from `scripts/prompts/review.md`: for each attempt, the question, its key points, model answer, my response and my self-grade.
3. Call `claude -p` with JSON output and no tools allowed, since grading needs nothing but the prompt.
4. Validate the reply: one result per attempt ID, `points_hit` indices in range, a comment present for `long`.
5. Compute `score` in Python as points hit over total points. The model reports which points were hit; it never sets the number.
6. Append one `review` event per valid result. On invalid output, retry once; anything still invalid stays pending for the next run.

`--dry-run` prints the prompt and the pending count without calling Claude.

### `generate`

1. Gather context for the topic: concept IDs from `concepts.json`, paths to its notes, the prompts of existing questions (to avoid duplicates), the question count per concept, and any flagged questions.
2. Call `claude -p` with read access to `notes/` only, using `scripts/prompts/generate.md`. It favours concepts with the fewest questions and mixes types per `config.json`.
3. Validate each returned question against its schema; check that all concept IDs exist and each key point's concept is in the question's `concepts`.
4. Assign IDs in Python and append valid questions to the pool. For each flagged question rewritten, append a `retire` event pointing to its replacement.
5. Print counts: accepted, rejected with reasons.

## CLAUDE.md rules

`CLAUDE.md` is read by both Claude Code sessions and `claude -p` runs. It holds the rules that keep Claude's output consistent; the prompt templates in `scripts/prompts/` handle the per-command detail.

**Boundaries**

- Never edit `log/` or `derived/`. Never edit existing lines in `questions/pool.jsonl`; only append.
- Never rename a concept ID. Add an alias instead.
- Run `python scripts/quiz.py validate` after any change to notes, concepts or questions.

**Ingesting material**

1. Copy the original into `sources/` unchanged.
2. Write notes to `notes/<topic>/<subtopic>.md`: faithful to the source, organised by concept, each concept under its own heading.
3. Add each concept to `concepts.json` with an ID, title, topic and note anchor.
4. Fill `related` for each new concept, including links to existing concepts in other topics. These edges are the concept graph, so only link concepts a learner would genuinely benefit from connecting.
5. List the new concepts and proposed edges for me to check before finishing.

**Writing questions**

- Test one idea per question. Every question lists the concept IDs it tests.
- Ground every question in the notes; cite the note anchor in `source`.
- Multiple choice: distractors are plausible misconceptions, not obviously wrong. No "all of the above".
- Cloze: blank a term that matters, and list accepted variants (abbreviations, spellings).
- Short answer: phrase prompts so they can be graded against 2 to 4 specific key points, such as "why does X matter" or "what goes wrong if Y". "Explain X" is not allowed.
- Long explanation: 4 to 6 key points covering the concept's core, its reasoning, and one connection to a related concept.
- Each key point names exactly one concept.
- The explanation says why the answer is right, not just what it is.

**Grading (review runs)**

- Mark a key point hit if the answer states the idea correctly in any wording. Do not require the rubric's terms.
- A point stated with a factual error is not hit.
- Do not credit points that are only implied.
- For each missed point, give one sentence on what was missing or wrong.
- For long answers, add a two to three sentence comment on overall understanding.

## Extension path

A server can be added later without migrating data, because the file formats are the contract and only `store.js` touches files.

| Future feature | What changes | What stays the same |
| --- | --- | --- |
| Server serving the frontend | `store.js` is replaced by a client that calls the server's API. Pages are served by the server instead of `quiz.py serve`. | Pages, logic modules, all file formats |
| Background review | The server runs `review` on a timer or when a session ends, so verdicts arrive without a manual step. | `review` event format, grading rules, final-grade rule |
| Automatic question top-up | The server runs `generate` when a topic's unseen questions drop below a threshold. | Question schema, validation, prompt templates |
| Logic on the server | A Node server imports the `lib/` modules as-is. A Go server ports them and uses the `lib/test/` fixtures as its test suite. | Behaviour, guaranteed by the fixtures |
| Phone access | The server runs on the home server behind Cloudflare Tunnel, with Claude Code logged in there. | Everything else |
| Larger history | Import the log into SQLite for faster queries. JSONL stays the export and backup format. | Event shapes |
| New question types | Add a schema, a renderer and a grade rule. | Log, scheduler, dashboard |

**Rules that keep this cheap**

- `store.js` is the only module that does I/O. Logic modules are pure functions of their inputs.
- Every record has a `v` field, and readers handle old versions.
- Anything computed is rebuilt from the log, never stored as the only copy.
- Every Claude output is validated before it is written.
