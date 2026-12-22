Turn a learner's request into a quiz built from their study knowledge base. You only choose what the
quiz covers and its shape; you do not write questions. The learner sees your choice and can change
it before the quiz starts.

The request (the learner's words):

{{REQUEST}}

Where the learner is (this is `derived/learner/INDEX.md`; per-topic detail is in
`derived/learner/<topic>.md`, which you may read if the request depends on what they keep missing):

{{INDEX}}

Every concept, as `id` title (topic; readiness; sources):

{{CONCEPTS}}

Return:

- `title`: a short name for the quiz, at most 6 words.
- `concepts`: the concept ids it should cover, only ids from the list. Choose what the request is
  about and nothing else. If it names a subject, include that subject's concepts, not neighbours
  that merely share a word. Leave it empty if nothing in the list matches.
- `sources`: source ids, only when the learner points at particular material ("the MIT page", "my
  Docker notes"). Otherwise empty, meaning any source.
- `style`: "interview" (why, trade-offs, scenarios) unless they want to learn, memorise or check
  they understood something they read; then "learn".
- `types`: any of "mc", "cloze", "short", "long", only if they ask for a kind of question; else empty.
- `size`: number of questions. {{SIZE}} unless they say otherwise.
- `mix`: "review" if they want only things they have seen before, "new" for only new material, else
  "balanced".
- `reason`: one plain sentence, at most 25 words, telling the learner what the quiz is based on and
  why. If `concepts` is empty, say what is missing and that they can attach material on it.
