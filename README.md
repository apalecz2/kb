# Study knowledge base

A personal study system that runs on your machine. Add material (book PDFs, documentation,
Wikipedia articles, video transcripts, your own notes) and Claude turns it into cited notes and
concepts. From those it writes quiz questions. You quiz yourself; Claude grades
your written answers in the background, and FSRS spaced repetition decides what comes up next.
A Progress page shows readiness, streaks, accuracy, calibration and a concept graph.

Everything is plain files in this folder. The server reads and writes them; it holds no other
state, so you can read, back up or version the folder like any other.

- [Requirements](#requirements)
- [Quick start](#quick-start)
- [The study loop](#the-study-loop)
- [Adding material](#adding-material)
- [Questions](#questions)
- [Taking a quiz](#taking-a-quiz)
- [Long answers without the treadmill](#long-answers-without-the-treadmill)
- [Priority and archiving](#priority-and-archiving)
- [Grading](#grading)
- [Progress](#progress)
- [Activity and settings](#activity-and-settings)
- [Using it from your phone](#using-it-from-your-phone)
- [Home server](#home-server)
- [Command line](#command-line)
- [Working in a Claude Code session](#working-in-a-claude-code-session)
- [How it fits together](#how-it-fits-together)
- [Starting over](#starting-over)
- [Troubleshooting](#troubleshooting)

## Requirements

- **Node.js 18.17 or later.** There are no npm dependencies to install.
- **Claude Code**, installed and logged in (`claude` on your PATH; run `claude` once to log in).
  All Claude work goes through `claude -p`, so it uses your Claude Code login and plan. No API
  key is needed. On a server, [claude-runner](#home-server) can run Claude instead.
- Any modern browser.
- Optional, for some source types:
  - `pdftotext` (poppler, `brew install poppler`): faster, cheaper PDF ingests. Without it,
    Claude reads PDFs directly.
  - `yt-dlp` (`brew install yt-dlp`): downloads YouTube captions. Without it, paste the transcript.
  - `git`: GitHub documentation sources.
  - `man`: man page sources.

The Library page shows which of these it found.

## Quick start

```sh
cd kb
npm start            # starts the server and opens http://localhost:8765/
```

`npm run serve` starts it without opening a browser. Stop it with Ctrl+C.

The knowledge base starts empty. Attach something on the Study page, or add a source
in the **Library**, to get your first notes and questions.

## The study loop

1. **Attach what you want to learn** on the Study page: a file, a link or pasted text. Claude reads
   it, adds notes on the most important ideas and writes the first questions, usually within a few
   minutes. Meanwhile, study something you already have.
2. **Or ask for a quiz** on what's already there, in your own words, or use a shortcut.
3. **Check the card**: what the quiz covers, which sources it's based on. Change anything, then Start.
4. **Quiz.** Answer, rate your confidence, see the answer, self-grade written answers.
5. **Fix what you missed**, one short card at a time. Claude grades written answers while you
   carry on, and anything it finds joins the cards at the end.
6. **Repeat daily.** Due concepts come back on an FSRS schedule. Topics running low on fresh
   questions are topped up automatically, and flagged questions are rewritten.

The top bar shows background work as it happens (for example, "Grading 3 answers"). You get a
notification when a job finishes, with a link to its result.

## Adding material

### Attaching on the Study page

Press **Attach**, drop files on the box, or paste a link or a long text, and say what you want from
it ("check I understood this"). Up to 5 at once are read together.

- Claude covers the 6 most important concepts first, with questions, so you can start soon. It then
  reads the rest in the background (up to 12 more). For a whole book, use the Library instead and
  plan it into parts.
- Nothing asks for your approval, unless validation finds an error or a warning. Then the notes wait,
  with the reason and a **Use them anyway** button.
- **Undo** (shown for a day) stops the new concepts and questions from coming up. The notes stay.
- **Just this once** keeps the material out of daily review. You can still quiz it by asking for it.

You haven't read these notes when you're quizzed on them, so flag a question that looks wrong and use
**See the notes** to check the citations.

### In the Library

Open **Library** for more control: parts, topics, combining sources, and reading every draft first. Every source is saved under `sources/<id>/` exactly as retrieved, along with
the text extracted from it. It is registered in `sources.json` with where it came from, its
version and when it was retrieved, so notes can cite it precisely and you can check them later.

### Source types

| Tab | Input | What is saved |
| --- | --- | --- |
| **File** | PDF, Markdown, text, saved HTML, or a VTT/SRT transcript (drag and drop) | The original file. For PDFs, also `text.md` with `<!-- page N -->` markers, so notes can cite pages |
| **Paste text** | Any text, optionally with the URL it came from | The text as-is. Markdown headings are kept |
| **Web page** | One or more URLs, one per line. `llms.txt` and `.md` URLs work too | Each page's HTML plus a Markdown conversion of its main content (menus and footers dropped) |
| **Wikipedia** | An article URL or title | The article text via the Wikipedia API, pinned to its **revision id**. Reference sections are dropped |
| **YouTube** | A video URL, or a URL plus a pasted transcript | Captions (manual preferred, otherwise auto-generated) as text with `[mm:ss]` markers |
| **GitHub docs** | `owner/repo`, a folder and optionally a branch or tag | Only the documentation files (`.md`, `.mdx`, `.rst`, `.txt`, `.adoc`) in that folder, pinned to the **commit**, plus an index |
| **Man page** | A page name and optional section | The page as rendered on this machine, so it matches your installed version |

For documentation, the project's own repository is usually the cleanest source:

| Docs | Repository | Folder |
| --- | --- | --- |
| React | `reactjs/react.dev` | `src/content/learn` or `src/content/reference` |
| Git | `git/git` | `Documentation` |
| Linux kernel | `torvalds/linux` | `Documentation/<area>` |
| MDN | `mdn/content` | `files/en-us/web/<area>` |

For command-line tools, man pages are often best.

Common fields:

- **Title**: taken from the source when left empty.
- **Trust**: *primary* (the authority: official docs, the book you're studying), *reference*
  (trustworthy summaries such as Wikipedia), *secondary* (transcripts, blogs, your own notes).
  It defaults by kind. Notes prefer higher-trust sources when they disagree.
- **Topic**: where the notes go, e.g. `tools/git` or `databases/replication`. Optional: leave it
  empty and Claude chooses when it ingests (see [Topics](#topics)).
- **Then**: *Just add it*, *Plan parts* (books, doc sets) or *Ingest it now*.

### Planning big sources

On a source's page, **Plan parts** has Claude read the table of contents (or the file index of a
doc set) and split the source into parts small enough for one careful ingest each. That is
usually one chapter or doc section, roughly 3 to 15 concepts. You can give it a goal
("interview prep", "just the replication chapters"). Each part gets an **Ingest** button and is
marked *ingested* once you approve its draft.

### Ingesting

On the source's page, choose a topic and optionally describe what to cover ("Chapter 5, pages
151 to 197", "files/branching.md and files/merging.md"), then click **Draft notes**. Claude:

- reads the source (read-only; it can't write anything);
- writes notes organised by concept, each claim cited like `[@ddia p. 354]` or
  `[@time-to-live-wikipedia §IP packets]`;
- proposes concepts and links them to related concepts, including existing ones in other topics;
- reports what it covered and anything it didn't get to.

The server merges this into a copy of the knowledge base and checks the whole result: IDs,
anchors, citations, references, and that no existing heading was lost. If anything is wrong, it
sends the problems back to Claude once to fix.

### Topics

Every topic field (adding a source, a source's Ingest form, the "ingest selected together" bar)
is optional. **Leave it empty and Claude chooses**, following the "Choosing topics" rules in
`CLAUDE.md`:

- **Shape:** `<area>/<subject>`, such as `networking/dns`, `cloud/gcp` or `tools/linux`. A third
  segment is used only for a large subject's major part.
- **Reuse first:** an existing topic when the material is the same subject, an existing area when
  it is the same field. A narrower aspect becomes a note inside the topic, not a new topic.
- **Areas** come from a fixed list (networking, security, databases, cloud, devops, tools,
  project-management, …) or the ones you already use. Products are subjects, not areas:
  `devops/docker`, not `docker/…`.
- **Subjects name the subject**, not the source or an aspect: never `…/pro-git`, `…/setup` or
  `…/questions`.
- **Few topics:** one ingest may write to several topics when its sources cover different
  subjects, but a side subject with a concept or two goes in the nearest broader topic.

The server enforces the mechanical rules (shape, depth, allowed areas, no aspect or document
words). When Claude breaks one, the problems go back to it to fix before you see the draft. It
also warns when a new topic looks like an existing one ("new topic devops/gits looks like existing
tools/git"). The draft lists each topic it writes to, marked **new topic** where it creates one;
to move something, ask Claude to revise ("put the Linux material under operating-systems/linux").
A topic you type yourself is used as given. Existing topics are never renamed, even ones older
than these rules.

"Plan parts" also suggests a topic by the same rules. The Ingest form shows it pre-filled, and you
can clear it to let Claude decide at ingest time.

### Ingesting related sources together

When several sources cover the same ground (two articles on one subject, a book chapter plus its
Wikipedia page, a video plus its slides), ingest them in **one pass**:

- In **Library → Sources**, tick them, choose a topic and click **Draft notes from N sources**.
- Or, on a source's page, open **Together with** and tick the others.

One Claude call reads them all and writes a single set of notes:

- Material the sources share becomes one concept, citing every source that supports it
  (`[@a §Caching] [@b p. 12]`).
- What only one source covers is kept and cited to that source.
- Disagreements are kept as `> Conflict:` blocks.

Each new concept records only the sources its own section cites, so *Quiz this source* stays
accurate. The draft shows a **From** column for this, and every source's history notes the
others it was ingested with.

Every ingest, combined or not, gives Claude the topic's existing notes and tells it to add only
what they don't already say. A second, similar source therefore adds its new material (as new
concepts, or new lines and citations in existing sections) without restating what's there. You
can also re-include an already-ingested source as context.

### Reviewing a draft

A link to the draft appears when it's ready (also listed under **Drafts to review**). It shows:

- **New concepts**, with their related links (↔ marks a link to another topic). Untick any you
  don't want.
- **Links added to existing concepts**, e.g. when a Wikipedia article enriches a concept from a
  book.
- **Each note**, rendered, marked as a new note or an update to an existing one.
- Any **problems** (approval is blocked until they're fixed) and **warnings**.

Then do one of:

- **Approve and add**: writes the notes and concepts. You can also generate N questions straight
  away (default `ingest.generate_after`).
- **Ask Claude to revise**: describe what to change. A new draft replaces this one.
- **Discard**.

### Mixing sources

Concepts and questions remember their sources:

- A concept lists the sources that introduced or enriched it.
- A question gets `sources` from the citations in the note section it was written from.

So you can study a book's concepts with Wikipedia filling in the detail and still **quiz just the
book**: use the source's **Quiz this source** button, or the *One source* scope. That only asks
questions grounded in that source. The source page can also generate questions only from that
source's material.

A source can be removed only while nothing refers to it.

## Questions

### Generating

- **Library → Topics** lists each topic's concepts, active questions, questions *ready* (not seen
  in the last `unseen_days`) and flagged questions, with a **Generate** button.
- The quiz card on Study offers **Write N more first** when a quiz would come up short.
- After approving a draft, if you asked for it.

Claude reads the topic's notes (read-only) and writes questions in the configured type mix,
favouring concepts with the fewest questions and avoiding duplicates. Every question is checked
against the schema, its concepts and its note anchor before it's added. The Activity page lists
anything rejected, with reasons.

### What questions ask

Questions aim at what an interviewer, or a senior colleague, would care that you understand:
why things work as they do, when to use what, trade-offs, what goes wrong, and short realistic
scenarios. Trivia is excluded: exact numbers, dates, versions, counts, names, list order, default
values and source wording, unless the notes stress them as practically important. The rules are
under "What to ask" in `CLAUDE.md`, and generate checks every question against them before
returning it. Questions written before this rule may still be trivia; flag them, and the next
generate run for the topic rewrites them.

A quiz can also ask for **learning** questions (Options → Style). Those check that you took in the
main ideas of something you read, rather than preparing you to discuss it. They carry
`"style": "learn"` and are left out of interview-style quizzes.

### What Claude knows about you

After every change the server rewrites `derived/learner/`: `INDEX.md` (every topic, how ready you
are, your sources, where to look) and one file per topic (for each concept: readiness, predicted
recall, what you've missed, every question already asked and how it went). They are worked out from
the log, without Claude. Claude reads them when it plans a quiz, writes questions or ingests a
source, and `CLAUDE.md` points every other session at them. To check what they say, click a topic on
the Progress page.

### Automatic top-up and rewrites

After each session, for every topic you studied:

- if fewer than `automation.topup.min_ready` questions are ready, the server generates
  `automation.topup.n` more;
- if questions in it were flagged, the same run rewrites them, and the originals are retired.

Each topic is topped up at most once per `automation.topup.cooldown_hours`. Both can be turned
off in **Settings**.

### Question types

| Type | You do | Graded by |
| --- | --- | --- |
| Multiple choice | Pick one of four | The server, instantly. Final |
| Fill in the blank | Type the missing term | The server, instantly, ignoring case, punctuation and a leading "a/an/the". If you think a mismatch is right (a synonym, say), send it to Claude |
| Short answer | A few sentences | You tick the key points you covered (provisional), then Claude grades it |
| Explain | A longer explanation | Same, plus an overall comment from Claude |

## Taking a quiz

### Start screen

Type what you want to study, or use a shortcut:

- **The box**: "git interview prep, 10 questions" or "check I understood the Scrum guide". Claude
  picks the concepts and settings and shows them as a card. Nothing starts until you press Start.
- **Daily review**: everything that is due, some new material and your open gaps. This is what the
  page shows first. The shortcuts (**Fix gaps**, **New material**, your recent topics) never wait
  for Claude.

The card shows what the quiz is made of:

- **What you'll get**, in one sentence ("2 fixes, 5 due, 3 new"). **Why these?** opens the full
  breakdown: how many of each were available, what limited the choice, and every concept with the
  reason it was picked.
- **Based on**: the sources behind the questions. Untick one and its questions are left out.
- **Options**: what it covers (everything, a topic, a source, one concept with its neighbours,
  recently added), number of questions, style, mix, level and question types.
- **Write N more first** appears when there are too few questions. Claude writes them for exactly
  this quiz, using what you keep missing.

Concepts you asked for by request are asked even when they aren't due, and the daily limit on new
concepts doesn't apply to them.

- **Claude graded N answers since last time**: open it to read them. Misses come back as fix cards
  anyway, so you don't have to.
- After a week or more away you get a "Welcome back" and one normal session, not a backlog count.

Each question shows the same reason above the prompt, e.g. "Why this question: Due yesterday ·
predicted recall 87%" or "New concept · added 5 days ago from Bash and Cron Notes".

Study accepts a scope and mix in the URL, e.g. `quiz.html?scope=topic:networking/dns`,
`?scope=concept:dns.ttl`, `?scope=source:ddia&mix=new` or `?scope=recent:7`. Progress and Library
link this way.

### How a session is chosen

Every concept in scope that has a question ready falls into one of four groups:

| Group | What it is | Order |
| --- | --- | --- |
| **Follow-up** | Has an open follow-up question on a point you missed in a long answer ([Long answers](#long-answers-without-the-treadmill)) | Lowest recall first |
| **Due** | FSRS predicts your recall has fallen to the target (`fsrs.request_retention`) | Lowest predicted recall first |
| **New** | You've never answered a question on it | `session.new_order`: newest material first by default |
| **Review ahead** | Answered before and not due yet | Lowest recall first |

The **mix** decides how they're combined:

- **Balanced** keeps `session.new_share` of the session (40%, so 4 of 10) for new concepts and
  gives follow-ups and due reviews the rest. Either side fills space the other doesn't use.
  At most `session.new_per_day` new concepts (20) are started per day in balanced sessions.
  Every new concept comes back for several reviews over the next weeks, so starting too many at
  once becomes a review backlog later.
- **New material first** puts every new concept in scope first, then reviews. The daily limit
  doesn't apply: you asked for it.
- **Reviews only** asks follow-ups and due reviews, and no new concepts.

**Warm-up.** Up to 4 quick questions on new or rusty concepts come first. Get one right and move on;
miss it and the fix card opens with the short lesson from your notes.

**Readiness.** Every concept has a label, and the kind of question follows it:

| Label | Meaning | Asked first as |
| --- | --- | --- |
| New | Never asked | Multiple choice, fill in |
| Gap | Missed and not fixed yet | Not asked: offered as a fix |
| Rusty | Missed last time, or predicted recall under 70% | Multiple choice, fill in |
| Solid | Remembered | Short answer |
| Interview-ready | A written answer at 75% or more in the last 30 days | Long answer |

Long answers take minutes each, so they fill at most a fifth of a session.

**Review ahead** only fills space nothing else can, and not at all when `session.review_ahead` is
off. Reviewing a concept before it's due adds little to memory, so it should never push out new
material. (It used to: any concept you'd seen before came ahead of every new one.)

New concepts are ordered by the day they were ingested. Within a day's material, topics take turns,
and each topic follows the order of its notes, so a subject is learnt the way it's written up.
A concept's date comes from the ingest that added it (recorded in `sources.json`).

Each concept gets a question you haven't seen in `unseen_days`, unless you missed it last time.
If the session still isn't full, concepts already in it get a second question (*extra*).
[Priority](#priority-and-archiving) orders concepts within each group, and archived topics and
concepts are left out. In *All topics*, topics take turns.

### Answering

1. **Answer first**: nothing is revealed until you do.
2. **Rate your confidence**: *Guessing*, *Fairly sure* or *Certain*. This feeds scheduling and
   calibration.
3. **See the answer** with an explanation of why. For written answers, tick the key points you
   covered, then **Save self-grade**.
4. **Next**.

Each answer is saved as soon as it's graded, so closing the tab mid-session loses nothing.
Written answers are graded `automation.review.idle_seconds` after you save them.

**⚑ Flag** reports a wrong, ambiguous or badly written question. It isn't asked again until it's
rewritten. **End session** goes to the summary.

| Key | Action |
| --- | --- |
| `A`–`F` | Choose a multiple choice option |
| `1` `2` `3` | Confidence |
| `Enter` in a fill-in box | Move to confidence |
| `⌘/Ctrl + Enter` in a written answer | Move to confidence |
| `Enter` | Next question, once saved |

### Fixing a miss

A miss opens a **fix card** instead of a page of feedback: the idea in a few lines, then a box to
say it in your own words. The answer hides while you write. **Check** shows both side by side.

- **Stuck?** *Explain it differently*, *Show an example* or *Ask something* gets a short reply from a
  Claude tutor that hints before it tells (at most 6 messages per miss).
- **Later** keeps it for the end of the session, then for your next one.
- Three questions after a fix, the point comes back once as a **quick recall**.

What this changes about what you're asked (`gapOf` in `core/replay.js`, `buildSession` in `core/select.js`):

- A concept whose latest answer scored under 50% has an **open gap**. It's offered as a fix and never
  asked as a quiz question until you've fixed it.
- Once fixed it rests for 2 days.
- Concepts missed in the last 7 days fill at most a fifth of a session, and at most 2 questions are
  follow-ups (none on the day they were written).
- After 3 misses in the last 5 tries, the tutor opens straight away, and the next question is an easier type.
- A fix counts as an answer for your **streak**, once per miss. It never changes accuracy or the
  spaced-repetition schedule. It's stored as a `lesson` event in `log/attempts.jsonl`.

### Summary

One line on how it went, then up to 3 remaining fixes, one at a time. Every question with Claude's
feedback, the full rubric and **Dispute this grade** is under **Details**.

## Long answers without the treadmill

A long answer has 4 to 6 key points. Re-writing the whole answer until you hit every point is
slow and mostly re-practises what you already know, so long answers work differently:

- **Bullet points are fine.** Grading judges ideas, not prose.
- **Mostly right counts.** Hitting `long_answer.full_at` of the points (default 75%, e.g. 3 of 4)
  schedules the concept as a success. Below that it comes back sooner, as usual.
- **Missed points become follow-ups.** In the same grading call, Claude writes a short
  standalone question for each point you missed (skipping trivia). They come up from
  the next day, at most 2 per session, ahead of other questions on that concept.
- **The long question rests.** It isn't asked again until its follow-ups are answered fully
  right, and then not for `long_answer.repeat_days` (default 30). When it returns, it checks that
  you can put the pieces together again.

You practise the gap, not the essay.

## Priority and archiving

**Library → Topics** has a **Priority** for each topic, plus **Archive**:

- **Priority** (high, normal, low) sets each concept's share of an *All topics* session,
  about 3 : 2 : 1, within each group (due, new…). It applies to subtopics unless they set their own.
- **Archive** a topic you know well to stop seeing it. Archived topics are left out of *All
  topics* sessions, due counts and automatic top-ups, and listed under "archived topics".
  Their history is kept, you can still quiz one by choosing it directly, and **Unarchive** brings
  it back. A topic whose concepts are all mastered gets a **mastered** tag as a hint.
- **✓ I know this** on a question (or in the concept panel on Progress) archives just that
  concept, with an Undo. Unarchive it from that panel.

These settings live in `focus.json`.

## Grading

A few seconds after you save a written answer, everything pending is sent to Claude in **one call**
(batches of `review.chunk_size`). Grading has its own queue, so question writing never holds it up.
To use fewer, larger calls, raise `automation.review.idle_seconds`. Claude gets no tools. **It never sets the score**: the server computes it
from the points. Invalid replies are retried once; anything still invalid stays pending for the
next run.

**Grading is for understanding, not rubric matching.** For each key point Claude asks "does this
answer show the learner knows this idea?":

- **✓ Hit**: the idea is there in any wording, or follows clearly from what you wrote. A "why it
  matters" point is hit by any correct reason. When a question allows several answers ("one
  caveat", "an example"), any valid one counts.
- **◐ Partly**: the idea is there but incomplete. It counts half.
- **✗ Missed**: absent, or stated with a factual error. Only missed points of long answers get
  follow-up questions.

Your score is (hit + half of partly) ÷ points. The feedback shows your answer, each point's mark
with a one-line note where it falls short, and where you and Claude disagree.

**Dispute this grade** (under any feedback below 100%) sends the answer back for one more look,
with an optional note such as "my caveat is also valid". Claude re-grades it under the same rules:
it changes the grade if the answer deserves it and explains if not. The newest grade counts.

**Unfair rubrics get fixed.** When Claude finds a rubric that wants one specific answer where
several are valid, restates a point, tests trivia, or asks for something the question didn't, it
flags the question. A flagged question is out of rotation until the next generate run for its
topic rewrites it, which happens after your next session in that topic.

**Re-grade last 7 days** (Activity) grades your recent written answers again under the current
rules, if the old grades were harsher.

**A missed written answer doesn't come straight back.** It waits `written_retry_days` (3), so
other questions and follow-ups on the concept come first.

To grade right away, use **Grade now** (Study or Progress) or **Activity → Grade
pending answers**.

### Scheduling

Each concept has an FSRS card, rebuilt by replaying the whole log on load. For each concept a
question tests, its share of the key points gives a result:

| Result for the concept | Guessing | Fairly sure | Certain |
| --- | --- | --- | --- |
| Missed (below 50%) | Again | Again | Again |
| Partial | Hard | Hard | Hard |
| Full | Hard | Good | Easy |

So a correct guess still comes back soon. A concept counts as *mastered* once its stability
reaches `mastered_stability_days`.

## Progress

| Panel | Shows |
| --- | --- |
| Header | Current and best streak with banked freezes, today's answers against the streak threshold (or the repair target), due today and due now, new concepts started today against the daily limit and how many aren't started, pending reviews (with **Grade now**) |
| Topics | How much of each topic is interview-ready, solid, rusty, a gap or new, what is due, and how many questions can be asked. Click a topic to see what Claude knows about you there |
| Recently added | Concepts from sources ingested in the last 30 days, and how many you've started |
| Activity | Heatmap of answers per day for the last 12 months |
| Accuracy | Weekly average score per topic (final grades only), with a table view |
| Topic mastery | Per topic: how many concepts you've started, how many are new, learning and mastered, and average recall of the started ones (a topic you've barely started can still show high recall) |
| Calibration | How often your self-grade matched Claude's, and your accuracy at each confidence level |
| Struggling concepts | Lowest average over your last 3 answers, then most lapses (times you forgot it after learning it), each with **Quiz**. Recall isn't used here: it mostly reflects how long ago you studied something |
| Concept graph | Concepts grouped by topic and linked by `related`. Colour is recall, size is attempts, grey is untested. Click a concept for its history and to quiz it with its neighbours |

A day counts toward the streak once you've answered `streak_threshold` questions (local time).
The page updates itself when grading finishes.

Notes open in a built-in viewer at the right heading. Citations link to their source, and chips
let you quiz each concept.

### Streak repair and freezes

Missing a day doesn't have to end a streak:

- **Repair:** if a day falls short, answer more than the threshold on the next 2 days
  (`streak.repair_window_days`). The extra answers fill in the missed day's shortfall. Say the
  threshold is 10 and you did 3 yesterday: answer 17 today (10 for today, plus the 7 missing) and
  yesterday counts again. A banner on Study and Progress says how many more you need,
  and the Today tile shows the repair target.
- **Freezes:** every 7 streak days (`streak.freeze_every`) earns a freeze, up to 2 banked
  (`streak.max_freezes`). A missed day you don't repair in time uses one automatically. The streak
  continues, though the frozen day doesn't add to it. The Streak tile shows how many you have.
- Until a missed day's repair window closes, the streak isn't broken, just at risk.

The heatmap outlines repaired days in green, frozen days with a dashed border, and days you can
still repair in amber. Everything is worked out from your answer log, so nothing has to be
claimed or spent by hand. Set the repair window or the freeze interval to 0 in Settings to turn
either off.

## Activity and settings

**Activity** lists every background job (adding sources, planning, ingesting, generating,
grading) with its status, duration, Claude usage as reported by the CLI, and a log that includes
which files Claude read. Queued or running jobs can be cancelled. Ingesting and generating run
one at a time; grading, tutoring, attachments and downloads run alongside, so they don't wait. The page also shows **validation** results.

### Claude usage and limits

Every Claude call reports where you stand against your plan's limits: for each window (5-hour,
weekly), whether you are within it, near it, or over it, and when it resets. The app uses this
in three ways:

- **When a limit is reached**, the job that hit it is not failed. It goes back in the queue, the
  queue pauses, and everything resumes on its own when the limit resets. The top bar shows
  "⏸ Claude limit reached · resumes 3:40 PM" meanwhile. Quizzing still works: answers are
  saved and graded after the reset.
- **When you are near a limit**, automatic question top-ups are skipped so what remains goes to
  grading (`automation.save_quota`). Grading, and anything you start yourself, still runs.
- **Activity → Claude usage** shows each window's status and reset time. It also shows this app's
  own usage over the last 5 hours, today, 7 days and 30 days: jobs, tokens, and the API-equivalent
  cost (hover a row for the split between grading, generating, ingesting and planning).

Claude Code doesn't report the percentage of your plan used to other programs, so the app can't
show it. Run `/usage` in Claude Code for that. The status shown is as of the last Claude call.

**Settings** edits `config.json`:

| Setting | Default | Meaning |
| --- | --- | --- |
| `session_size` | 10 | Questions per session |
| `streak_threshold` | 10 | Answers per day for a streak day |
| `streak.repair_window_days` / `freeze_every` / `max_freezes` | 2 / 7 / 2 | Streak repair and freezes |
| `session.new_share` | 0.4 | Share of a balanced session kept for new concepts |
| `session.new_per_day` | 20 | New concepts started per day in balanced sessions (0: no limit) |
| `session.new_order` | recent | Which new concepts first: `recent`, `oldest` or `random` |
| `session.review_ahead` | true | Fill leftover space with concepts not due yet |
| `unseen_days` | 14 | Don't repeat a question within this many days (unless missed) |
| `mastered_stability_days` | 21 | Stability for "mastered" |
| `fsrs.request_retention` | 0.9 | Target recall |
| `fsrs.maximum_interval` | 365 | Longest interval in days |
| `automation.review.enabled` | true | Grade written answers automatically |
| `automation.review.idle_seconds` | 5 | Grade pending answers after this long without new ones |
| `automation.topup.enabled` | true | Top up topics after sessions |
| `automation.topup.min_ready` / `n` / `cooldown_hours` | 5 / 10 / 12 | When, how many, how often |
| `automation.rewrite_flagged` | true | Rewrite flagged questions after sessions |
| `automation.save_quota` | true | Skip automatic top-ups while near or over a usage limit |
| `long_answer.full_at` | 0.75 | Share of a long answer's points that counts as a success |
| `long_answer.drills` | true | Write follow-up questions for missed points when grading |
| `long_answer.repeat_days` | 30 | Days before a long question is asked again (once its follow-ups are done) |
| `written_retry_days` | 3 | Days before a missed short or long answer is asked again |
| `generate.default_n` | 20 | Questions per manual generate |
| `generate.type_mix` | 35/20/30/15 | Relative weights of mc/cloze/short/long |
| `ingest.generate_after` | 15 | Default questions to generate after approving a draft |
| `review.chunk_size` | 40 | Answers per grading call |
| `review.model`, `generate.model`, `ingest.model` | null | Model for each task; `null` uses your Claude Code default |
| `serve.port`, `serve.host` | 8765, 127.0.0.1 | Where the server listens (restart to apply) |

A cheaper model is usually fine for grading. Ingesting benefits most from the strongest one.

## Using it from your phone

Pages work at phone width. To reach them from another device:

- **Same network**: `node app/cli.js serve --host 0.0.0.0`. Anything not on localhost requires an
  **access token**. One is generated into `.kb-token` (or set `KB_TOKEN`), and the server prints
  a sign-in link such as `http://192.168.1.20:8765/login?token=…`. Open it once on the phone; a
  cookie keeps you signed in.
- **Anywhere**: run the server on an always-on machine with Claude Code logged in, and expose it
  with a tunnel, e.g. `cloudflared tunnel --url http://localhost:8765`. Set `KB_TOKEN` so the
  token is required even though the server listens on localhost.

The server also refuses write requests from other websites (Origin check), and every file path
it accepts is confined to this folder.

## Home server

The app runs in one container that holds your data and has no Claude login. Claude runs in
[claude-runner](https://github.com/apalecz2/claude-runner), which gets the rules, the prompt and only the
files a task needs, in a temporary folder it deletes afterwards. It never has access to your data folder.

```
you ─Tailscale─▶ kb (owns /data) ──prompt + files──▶ claude-runner ──▶ claude -p
```

Setup, with this repository and an up-to-date claude-runner on the server:

```sh
# 1. The network that only kb and claude-runner share. Create it before (re)starting claude-runner.
docker network create claude-kb

# 2. In claude-runner: rebuild, then create a key for kb
docker compose up -d --build
python3 scripts/add_client.py kb --profiles kb-grade,kb-read

# 3. In kb/deploy: the key, the time zone and your data
mkdir -p secrets data
printf '%s' '<key from step 2>' > secrets/claude_runner_key
echo 'TZ=America/Toronto' > .env
#    Stop the app on your computer first, then copy from there:
#    rsync -a config.json concepts.json sources.json focus.json notes sources questions log drafts <server>:<kb>/deploy/data/
sudo chown -R 1000 data secrets/claude_runner_key && sudo chmod 400 secrets/claude_runner_key

# 4. Start it, and put it on your tailnet with HTTPS
docker compose up -d --build
tailscale serve --bg --https=8443 http://127.0.0.1:8765
```

Open `https://<server>.<tailnet>.ts.net:8443` and sign in with the token in `data/.kb-token`.

- **One live copy.** The server's data is now the real one. Archive the old folder and stop using it; two
  copies would drift apart.
- **Back up `deploy/data` every night**, to another disk or machine. Git does not cover it. Copying it while
  the app runs is safe: files are replaced whole or appended to.
- **Update**: `git pull && docker compose up -d --build`. Or let
  [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) do it: each push to `main` runs the tests,
  then joins the tailnet, SSHes in as `deploy` and does the same. Its comment lists the secrets to set.
  It runs `git pull --ff-only`, so put server-only changes in `deploy/compose.override.yml`, never in tracked files.
- **Check the data**: `docker compose exec kb node app/cli.js validate --root /data`.
- **Models**: where a model setting is `null`, the runner profile's model is used (`kb-read` in its
  `profiles.yaml` for planning, ingesting and generating).
- Jobs show as running without the "Reading file…" lines, and `man` page sources aren't available. Files sent
  for one task may total 50 MB, which only a large scanned PDF should reach.

| Variable | Meaning |
| --- | --- |
| `CLAUDE_RUNNER_URL` | Send Claude work to this claude-runner instead of a local `claude` (needs Node 20.3+) |
| `CLAUDE_RUNNER_KEY` or `CLAUDE_RUNNER_KEY_FILE` | This app's key for it, or a file holding the key |
| `KB_DATA` | Compose only: the data folder, `deploy/data` by default |
| `TZ` | Time zone for streak days and schedules |

## Command line

```sh
npm start                                   # serve and open the browser
npm run serve                               # serve only
npm run validate                            # check every file; exits 1 on errors
npm test                                    # core fixtures + server tests (no Claude calls)

node app/cli.js serve [--port N] [--host H] [--open]
node app/cli.js review [--dry-run]          # grade pending answers now
node app/cli.js generate <topic> [n] [--source ID] [--dry-run]
node app/cli.js validate
```

Every command takes `--root DIR` (or `KB_ROOT`) to use a knowledge base folder other than the one
containing `app/`. That way you can keep the code and your data apart. `review` and `generate`
run the same code as the server's jobs, which is handy for scripting. `--dry-run` prints the
prompt without calling Claude.

## Working in a Claude Code session

You can still work on the knowledge base in an interactive Claude Code session, for example
hand-written questions or reorganising notes. `CLAUDE.md` holds the rules every Claude run
follows: formats, citations, boundaries, question and grading rules. After any change, run
`npm run validate` and fix what it reports. The server picks up changed files on its next
request.

## How it fits together

```
kb/
  CLAUDE.md            rules for every Claude run
  config.json          settings
  sources.json         source registry
  focus.json           topic priorities and archived topics and concepts
  sources/<id>/        originals and extracted text, never edited
  notes/               markdown notes, by topic
  concepts.json        concept registry (the graph)
  questions/pool.jsonl questions, append only
  log/attempts.jsonl   attempts, reviews, flags, retirements, append only
  log/jobs.jsonl       finished background jobs
  drafts/              ingest drafts, waiting or already added
  derived/             learner/ (what Claude reads about you), state.json and stats.json,
                       rebuilt from the log; safe to delete
  app/
    cli.js             entry point
    core/              pure logic shared by server and browser: grading, FSRS scheduling,
                       log replay, session building, validation, markdown
    server/            HTTP API, jobs, automation, Claude runner, source fetchers, tasks
    web/               one page: shell.js swaps between quiz, dashboard, library, activity,
                       settings and note modules without a reload
    schemas/           JSON Schemas for every file format
    prompts/           prompt templates for each Claude task
    test/              fixtures, server tests, a fake claude CLI
```

Principles:

- **The folder is the source of truth.** Every file is plain JSON, JSONL or Markdown with a
  schema in `app/schemas/`. The log is append-only, and everything computed (schedules, stats,
  streaks) is replayed from it, so changing a rule never loses history.
- **Claude writes content, code writes state.** Claude runs are read-only and return structured
  output. The server validates everything before writing it, computes scores itself, and assigns
  IDs.
- **One implementation of the rules.** `app/core/` holds grading, scheduling, replay, selection
  and validation as pure functions. The server uses them, and the browser imports the same files
  (for instant cloze feedback and note rendering). The fixtures in `app/test/fixtures/` pin their
  behaviour, so a port to another language can use them as its test suite.
- **One module touches the folder** (`app/server/repo.js`): path checks, atomic writes, one write
  lock.

To add a source type, add a handler in `app/server/sources/acquire.js` and a tab in
`app/web/library.js`. To add a question type, add it to `question.schema.json`, a renderer in
`quiz.js`, and its rule in `core/grade.js`.

## Starting over

To wipe your study data, stop the server, then:

1. Delete everything under `notes/`, `sources/` and `drafts/`.
2. Set `concepts.json` to `{ "v": 1, "concepts": [] }` and `sources.json` to `{ "v": 1, "sources": [] }`.
3. Empty `questions/pool.jsonl`, `log/attempts.jsonl` and `log/jobs.jsonl`, and delete `derived/`.
4. Run `npm run validate`.

This erases your answer history, which is otherwise never edited. The tests use their own small
DNS/TLS knowledge base in `app/test/sample-kb/`, so they are unaffected.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| "The `claude` CLI is not on PATH" | Install Claude Code, run `claude` once to log in, restart the server |
| A job failed | Activity shows the error and log. Claude errors (timeouts, network) are safe to retry; nothing was written |
| "Claude limit reached" in the top bar | Your plan's usage limit is used up. Queued work continues automatically at the reset time shown; nothing needs doing |
| "Lost contact with claude-runner" | Check that its container is up (`docker compose ps`, `/healthz`) and on the `claude-kb` network, then run the job again |
| Port in use | Another server is running, or use `--port` |
| "N problems in the knowledge base" banner | Activity → Validation lists them. Invalid questions and events are skipped until fixed |
| A draft has problems | Ask Claude to revise it (you can describe the fix), or discard it |
| PDF ingest is slow or misses pages | Install `pdftotext` and re-add the PDF. Scanned PDFs without a text layer need OCR first |
| YouTube "no English captions" | Paste the transcript into the YouTube tab instead |
| Web page text is messy | Prefer the docs' repository (GitHub docs), an `llms.txt` URL, or paste the text |
| Signed out on the phone | Open the sign-in link again; the token is in `.kb-token` |
