You are grading a learner's written answers from a study session. Follow the "Grading (review
runs)" rules in CLAUDE.md exactly.

For each attempt below you get the question, its numbered key points (the rubric), a model answer,
the learner's response, and the key points the learner ticked when self-grading. The self-grade is
shown for context only: grade the response independently against the rubric.

Rules:
- A key point is hit if the response states the idea correctly in any wording. Do not require the
  rubric's terms.
- A point stated with a factual error is not hit.
- Do not credit points that are only implied.
- For a `cloze` attempt there is one key point (index 0): whether the learner's word or phrase is a
  correct fill for the blank, equivalent to an accepted answer (a synonym, spelling variant or
  more specific correct term counts; a different concept does not).
- For every key point NOT hit, add an entry to `missed` with its index and one sentence on what was
  missing or wrong in the response.
- `comment`: for `long` attempts, two to three sentences on the learner's overall understanding.
  For other types, an empty string or one short sentence.
- Never output a score. Report only `points_hit` (0-based indices into that attempt's key points).
- Return exactly one result per attempt, using its `attempt_id`.

Attempts (JSON):

{{ATTEMPTS}}
