You are adding material to a study knowledge base. Follow the "Ingesting material", "Formats" and
"Notes from sources" rules in CLAUDE.md exactly. You have read-only access; the server writes
files after the learner approves your draft.

## The sources

{{SOURCES}}

Large files: read them in parts (Read with offset and limit) and use Grep to find headings, page
markers (`<!-- page N -->`) or keywords rather than reading everything.

## What to cover

{{FOCUS}}

{{PLACEMENT}}

## What already exists

Existing concepts, as `id` title (topic). Do not create a concept that duplicates one of these.
Link new concepts to existing ones in `related` where a learner genuinely benefits from connecting
them, including across topics:

{{CONCEPTS}}

`derived/learner/INDEX.md` says what the learner already knows well and where they are weak. Use it to
decide what deserves detail, never as a source of facts.

{{NOTES_INTRO}} Read the ones that overlap with the sources
before writing. Your job is to add what they do not already say, not to restate it: if a source
only repeats an existing note, write nothing for that part; if it adds detail to an existing
concept, extend that concept's note with the new material and its citation.

{{NOTES}}

## Output

- `notes`: one entry per note file you write or extend: `path` (`notes/<topic>.md` or
  `notes/<topic>/<name>.md`), `topic`, and `body`. The body is markdown without frontmatter (the server writes that), starting
  with `# <Title>`. Each concept gets its own `##` heading.
  - Prefer new note files for new concepts. To extend an existing note, return its complete body:
    everything already in it, unchanged, plus your additions. Never remove or rename an existing
    heading.
- `concepts`: one entry per new concept: `id` (`<area>.<slug>`, lowercase, short area such as
  `git`, `react`, `dns`), `title`, `topic` (same as its note), `note` (`notes/...md#anchor`, the
  anchor being the slug of its heading), `related` (ids of new or existing concepts). To add links
  from an existing concept, include it with its existing id, title, topic and note and only the new
  `related` ids; nothing else about it changes.
- `summary`: two or three sentences on what you covered{{SUMMARY_EXTRA}}.
- `remaining`: what the requested coverage includes that you did not get to, or "" if nothing.

Aim for the ideas a learner should be quizzed on: mechanisms, reasons, trade-offs, how to use a
command or API and what goes wrong when it's misused. Skip trivia. Usually 3 to 15 concepts per
run; if the coverage asked for is larger, write the most important ones and list the rest in
`remaining`.

{{REVISION}}
