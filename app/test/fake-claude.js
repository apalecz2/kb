#!/usr/bin/env node
// Stand-in for `claude -p` in tests. Reads the prompt on stdin, looks at --json-schema to tell
// which task is calling, and prints stream-json like the real CLI: an init line, one tool call,
// and a result carrying structured_output. Answers are deterministic and valid.
// Like the real CLI it reports the usage limit status. If the file named by FAKE_CLAUDE_LIMIT
// exists, it is deleted and this call is refused by a usage limit that resets a second later.
const args = process.argv.slice(2);
const schema = JSON.parse(args[args.indexOf('--json-schema') + 1]);
let prompt = '';
process.stdin.on('data', d => { prompt += d; });
process.stdin.on('end', async () => {
  const emit = o => process.stdout.write(JSON.stringify(o) + '\n');
  const flag = process.env.FAKE_CLAUDE_LIMIT;
  const fs = await import('node:fs');
  if (flag && fs.existsSync(flag)) {
    fs.unlinkSync(flag);
    const resetsAt = Math.ceil(Date.now() / 1000) + 1;
    emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt, rateLimitType: 'five_hour', overageStatus: 'rejected', isUsingOverage: false } });
    emit({ type: 'result', subtype: 'success', is_error: true, result: `Claude AI usage limit reached|${resetsAt}` });
    return;
  }
  const props = schema.properties ?? {};
  let out;
  if (props.results) out = review();
  else if (props.mix) out = compose();
  else if (props.notes && props.questions) out = attach();
  else if (props.questions) out = generate();
  else if (props.parts) out = plan();
  else if (props.notes) out = ingest();
  else if (props.understood) out = { reply: 'Think of it another way.', question: 'So what happens next?', understood: false };
  else out = {};
  emit({ type: 'system', subtype: 'init', model: 'fake-model' });
  emit({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: Math.ceil(Date.now() / 1000) + 3600, rateLimitType: 'five_hour', overageStatus: 'rejected', isUsingOverage: false } });
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: `${process.cwd()}/something.md` } }] } });
  emit({ type: 'result', subtype: 'success', is_error: false, result: '', structured_output: out, total_cost_usd: 0.01, duration_ms: 5, usage: { input_tokens: 100, output_tokens: 50 }, modelUsage: { 'fake-model': {} } });
});

function review() {
  const items = JSON.parse(prompt.slice(prompt.indexOf('[', prompt.indexOf('Attempts (JSON):'))));
  // Hit the first key point only.
  // Hit the first key point only; for long answers, write a follow-up for each missed point.
  // A disputed answer is re-graded: every point hit but the last, which is partial, and the
  // rubric is reported as unfair.
  return { results: items.map(a => a.dispute ? ({
    attempt_id: a.attempt_id, points_hit: a.key_points.slice(0, -1).map(k => k.index), points_partial: [a.key_points.at(-1).index],
    missed: [{ index: a.key_points.at(-1).index, note: 'Only partly there.' }], comment: 'Fairer second look.',
    rubric_issue: 'The rubric demands one specific caveat where several are valid.', drills: [],
  }) : ({
    attempt_id: a.attempt_id, points_hit: [0], missed: a.key_points.slice(1).map(k => ({ index: k.index, note: 'Not mentioned.' })),
    comment: a.type === 'long' ? 'Partial understanding.' : '',
    drills: a.follow_ups ? a.key_points.slice(1).filter(k => !a.has_follow_up.includes(k.index)).map(k => ({
      index: k.index, type: 'short', prompt: `Follow-up on: ${k.point} (${Math.random()})`, explanation: 'Because.',
      key_points: [k.point, 'Why it matters'], model_answer: k.point,
    })) : [],
  })) };
}

function generate() {
  const lines = [...prompt.matchAll(/^- `([^`]+)`: .*?note (notes\/\S+?);/gm)];
  const flagged = [...prompt.matchAll(/^### (q-\d+) \(flagged/gm)].map(m => m[1]);
  const n = Number(prompt.match(/Write (\d+) new questions/)?.[1] ?? 1);
  const qs = [];
  for (let i = 0; i < n; i++) {
    const [, id, note] = lines[i % lines.length];
    qs.push({ type: 'mc', concepts: [id], difficulty: 1, prompt: `Fake question ${i} about ${id} ${Date.now()}-${Math.random()}?`, options: ['a', 'b', 'c', 'd'], answer: i % 4, explanation: 'Because.', source: note });
  }
  for (const f of flagged) {
    const [, id, note] = lines[0];
    qs.push({ type: 'cloze', concepts: [id], difficulty: 1, prompt: 'Fill in the blank.', text: `Rewrite of ${f}: the ___ ${Math.random()}.`, accept: ['thing'], explanation: 'Because.', source: note, replaces: f });
  }
  return { questions: qs };
}

/** Picks the concepts whose id or title contains a word of the request, plus one id that doesn't exist. */
function compose() {
  const request = prompt.match(/The request \(the learner's words\):\n\n(.*)/)[1].toLowerCase();
  const words = request.split(/\W+/).filter(w => w.length > 2);
  const concepts = [...prompt.matchAll(/^- `([^`]+)` (.*?) \(/gm)].filter(m => words.some(w => `${m[1]} ${m[2]}`.toLowerCase().includes(w))).map(m => m[1]);
  return { title: 'A quiz', concepts: concepts.length ? [...concepts, 'made.up'] : [], sources: ['made-up'], style: /learn/.test(request) ? 'learn' : 'interview', types: [], size: 4, mix: 'balanced', reason: concepts.length ? 'Because you asked.' : 'Nothing on that yet.' };
}

function plan() {
  return { summary: 'A short source.', topic: prompt.match(/`([a-z0-9/-]+)`, /)?.[1] ?? 'misc/fake', parts: [{ label: 'Part one', focus: 'The first half' }, { label: 'Part two', focus: 'The second half' }] };
}

/** An ingest with one question per concept, plus one that must be rejected. "messy" leaves the citations out. */
function attach() {
  const out = ingest();
  if (/> .*messy/.test(prompt)) for (const n of out.notes) n.body = n.body.replace(/ \[@[^\]]+\]/g, '');
  const q = c => ({ type: 'mc', concepts: [c.id], difficulty: 1, prompt: `What is ${c.id}?`, options: ['a', 'b', 'c', 'd'], answer: 0, explanation: 'Because.', source: c.note });
  const rest = /part is done already/.test(prompt);
  return { ...out, style: 'learn', remaining: rest ? '' : 'The second half', questions: [...out.concepts.map(q), { ...q(out.concepts[0]), prompt: 'Bad?', source: 'notes/none.md#x' }] };
}

function ingest() {
  // Every source in the prompt; the first idea cites the first source, the second cites the last.
  const ids = [...prompt.matchAll(/^### `([^`]+)`:/gm)].map(m => m[1]);
  const [source, other] = [ids[0], ids.at(-1)];
  // A given topic, or (when asked to choose) tools/<first word of the first source id>.
  const topic = prompt.match(/under the topic `([^`]+)`/)?.[1] ?? (/Choose the topic/.test(prompt) ? `tools/${source.split('-')[0]}` : null);
  const area = topic.split('/').at(-1);
  const path = `notes/${topic}.md`;
  return {
    summary: 'Covered the basics.', remaining: '',
    notes: [{ path, topic, body: `# ${area}\n\n## Core idea\n\nThe core idea is simple [@${source} §Intro].\n\n## Second idea\n\nAnother point [@${other}].\n` }],
    concepts: [
      { id: `${area}.core-idea`, title: 'Core idea', topic, note: `${path}#core-idea`, related: [`${area}.second-idea`, 'dns.ttl'] },
      { id: `${area}.second-idea`, title: 'Second idea', topic, note: `${path}#second-idea`, related: [] },
    ],
  };
}
