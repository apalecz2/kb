You are writing quiz questions for the topic `{{TOPIC}}` in a study knowledge base. Follow the
"Writing questions" rules in CLAUDE.md exactly.

Read these notes before writing anything; they are
the only source of truth, and every question must be answerable from them:

{{NOTES}}

Concepts in this topic, with how many active questions each already has. Favour the concepts with
the fewest questions. Use only these concept IDs (plus IDs from other topics listed in a concept's
`related`, for connection points in long questions):

{{CONCEPTS}}

Where the learner is: what they have been asked, how they did and which ideas they keep missing.
Read these files, then aim the new questions at what is new, rusty or missed. Approach a missed idea
from a different angle than the questions already asked. They describe the learner; never use them as
a source of facts:

{{LEARNER}}

Write {{N}} new questions with this type mix: {{MIX}}.

{{REQUEST}}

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
  and its concept must be in `concepts`. Also `model_answer`. Key points are distinct ideas, never
  a restatement of another point or a "this matters because" add-on the prompt didn't ask for. If
  the prompt allows several valid answers ("one caveat", "an example"), the key point must accept
  any valid one. The prompt must ask for everything the key points check.
- `replaces`: only on a rewrite of a flagged question, the ID it replaces. Omit otherwise.

{{STYLE}} Skip trivia entirely: exact numbers, dates, versions, counts, names, list order,
default values and source wording. If a concept only offers trivia, write fewer questions rather
than trivial ones. Before returning, check every question against that test and drop or rewrite
any that fail.

Notes may cite their sources inline as [@source-id ...]. Citations are not facts to test; do not
quote them in prompts.

Do not assign IDs. Do not write any files.
