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
