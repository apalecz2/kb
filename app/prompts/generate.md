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

{{FORMAT}}

{{STYLE}} Skip trivia entirely: exact numbers, dates, versions, counts, names, list order,
default values and source wording. If a concept only offers trivia, write fewer questions rather
than trivial ones. Before returning, check every question against that test and drop or rewrite
any that fail.

Notes may cite their sources inline as [@source-id ...]. Citations are not facts to test; do not
quote them in prompts.

Do not assign IDs. Do not write any files.
