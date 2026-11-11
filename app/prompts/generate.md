You are writing quiz questions for the topic `{{TOPIC}}` in a study knowledge base. Follow the
"Writing questions" rules in CLAUDE.md exactly.

Your working directory is the `notes/` folder. Read these notes before writing anything; they are
the only source of truth, and every question must be answerable from them:

{{NOTES}}

Concepts in this topic, with how many active questions each already has. Favour the concepts with
the fewest questions. Use only these concept IDs (plus IDs from other topics listed in a concept's
`related`, for connection points in long questions):

{{CONCEPTS}}

Write {{N}} new questions with this type mix: {{MIX}}.

Existing question prompts in this topic. Do not duplicate or closely paraphrase them:

{{EXISTING}}

{{SOURCE}}

{{FLAGGED}}

Output format, per question:
- `type`: "mc" | "cloze" | "short" | "long"
- `concepts`: concept IDs tested (canonical IDs from the list above)
- `difficulty`: 1 recall, 2 application, 3 synthesis
- `prompt`: the question. For cloze use "Fill in the blank." unless more context is needed.
- `explanation`: why the answer is right, not just what it is
- `source`: the note anchor it is grounded in, e.g. "notes/networking/dns.md#ttl" (path starts with
  `notes/`; the anchor is the heading slug). Pick the most specific heading that holds the answer.
- mc: `options` (4 strings) and `answer` (0-based index). Vary the position of the right answer.
- cloze: `text` with exactly one `___`, and `accept` (accepted variants)
- short: 2 to 4 `key_points`; long: 4 to 6 `key_points`. Each is {"point": "...", "concept": "<id>"}
  and its concept must be in `concepts`. Also `model_answer`.
- `replaces`: only on a rewrite of a flagged question, the ID it replaces. Omit otherwise.

Notes may cite their sources inline as [@source-id ...]. Citations are not facts to test; do not
quote them in prompts. Prefer questions about ideas a learner should understand and be able to
use over trivia (exact option names, version numbers, dates) unless the notes stress them.

Do not assign IDs. Do not write any files.
