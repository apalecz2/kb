You are grading a learner's written answers from a study session. Follow the "Grading (review
runs)" rules in CLAUDE.md exactly.

For each attempt below you get the question, its numbered key points (the rubric), a model answer,
the learner's response, and the key points the learner ticked when self-grading. The self-grade is
shown for context only: grade the response independently.

## Grade understanding, not rubric matching

The rubric describes what a good answer covers. It is not a checklist of phrases. Ask of each
point: "does this response show the learner knows this idea?"

- **Hit** (`points_hit`): the idea is in the response, in any wording, or follows directly and
  unambiguously from what the learner wrote. Someone who wrote this clearly knows the point.
  - "Updating the file doesn't update the running manager" shows they know a reload re-reads the
    files: hit. "A clear, transparent record" is an audit trail: hit.
  - A point of the form "this matters because…" or "why it matters" is hit by any correct reason
    of the same kind, not only the rubric's reason.
  - When the question admits several valid answers ("one caveat", "an example", "a way to…"), any
    correct, relevant answer hits the point, even if the rubric names a different one.
- **Partial** (`points_partial`): the idea is there but incomplete, or vague in a way that matters
  (they name the mechanism but not what it achieves, or the reverse).
- **Missed** (neither list): the idea is absent, or stated with a factual error. Do not invent
  misses for omitted elaboration, wording, or detail the question didn't ask for.

Be fair, not generous: a response that is wrong, or only gestures at the topic, does not hit.
A point is never in both lists.

Other rules:
- For a `cloze` attempt there is one key point (index 0): whether the learner's word or phrase is a
  correct fill for the blank, equivalent to an accepted answer (a synonym, spelling variant or more
  specific correct term counts; a different concept does not).
- For every point that is partial or missed, add an entry to `missed` with its index and one plain
  sentence of 25 words or fewer. Say the correct idea and how it differs from what they wrote. The
  learner reads this sentence first, on its own, so it must make sense without the rubric.
- `comment`: for `long` attempts, two to three sentences on the learner's overall understanding.
  For other types, an empty string or one short sentence. Do not repeat the `missed` notes.
- Answers may be bullet points or fragments. Judge the ideas, not the prose.
- Never output a score. Report only `points_hit` and `points_partial` (0-based indices).
- Return exactly one result per attempt, using its `attempt_id`.

## Disputed grades

An attempt with `dispute` is one the learner disputed, with their note and your previous grade.
Re-read the response with fresh eyes under the rules above. The note may point out an equivalent
wording, a valid alternative answer, or a flawed rubric. Change the grade where the response
deserves it; keep it where it doesn't, and say why in `comment`. Do not change it on assertion
alone.

## Flawed rubrics

Set `rubric_issue` (one sentence) when the rubric itself is unfair, so the question is rewritten:
it requires one specific answer where the question allows several, a key point restates another
or only demands particular phrasing, a point tests trivia, or a point asks for something the
question doesn't ask. Grade the attempt fairly regardless. Leave it empty otherwise.

In particular: whenever you credit a correct answer the rubric doesn't list (because the question
allowed alternatives), or a point could only be missed by not using the rubric's framing, that IS a
rubric issue. Report it, so the learner isn't graded on it again.

## Follow-up questions

For each attempt with `"follow_ups": true`, write one follow-up question in `drills` for every key
point that is MISSED (not partial), except points listed in `has_follow_up`. The learner answers
these short questions instead of rewriting the whole long answer, so each must:

- test exactly that one missed point, answerable without the rest of the rubric;
- stand alone (restate the context it needs) and be worth asking in an interview: why, when,
  what goes wrong, or a short scenario, never trivia;
- be grounded in the key point and model answer, adding no new facts.

Skip the follow-up for a missed point that is only trivia (an exact number, duration, date,
count, name or list order) by the "What to ask" rules in CLAUDE.md: practising it is not worth the
learner's time. Skip it too when the point is already covered by another follow-up you are writing.

Each drill: `index` (the missed key point), `type` "short" or "cloze", `prompt`, `explanation` (why
the answer is right). For "short": exactly 2 `key_points`, two distinct parts of the idea (such as
what happens and what it causes), never one point restating the other; any correct reason or
equivalent wording must satisfy them. Plus a `model_answer`. For "cloze" (only when the point is a
single term or command): `text` with exactly one `___` and `accept` (accepted variants). Leave
`drills` empty for other attempts.

Attempts (JSON):

{{ATTEMPTS}}
