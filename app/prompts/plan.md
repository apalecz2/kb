You are planning how to bring a large source into a study knowledge base in parts. Each part becomes
one ingest run that writes notes and concepts, so it should be small enough for one careful pass:
roughly 3 to 15 concepts, such as one book chapter, one documentation section, or a few related pages.
Follow CLAUDE.md. You have read-only access.

## The source

- ID: `{{SOURCE_ID}}`
- Title: {{TITLE}}
- Kind: {{KIND}}
- Notes about it: {{DESCRIPTION}}

Its files, relative to your working directory:

{{FILES}}

Start with `{{TEXT}}`. Find the structure (table of contents, headings, page markers like
`<!-- page N -->`, an index of files) with Grep and targeted reads. Do not read the whole source.

{{GOAL}}

## Output

- `summary`: two or three sentences on what the source covers and how it is organised.
- `topic`: the topic for its notes, chosen by the "Choosing topics" rules in CLAUDE.md
  (`<area>/<subject>`, reuse an existing topic or area where the source fits, name the subject
  rather than the source). Existing topics: {{TOPICS}}
- `parts`: in reading order. Each has `label` (short, e.g. "Ch. 5 Replication" or "Branching") and
  `focus` (exactly what to cover, precise enough to find it again: chapter and page range, section
  names, or file paths). Leave out front matter, prefaces, indexes, changelogs, licences and other
  material with nothing to learn.
