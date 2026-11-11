#!/usr/bin/env node
// Stand-in for `claude -p` in tests. Reads the prompt on stdin, looks at --json-schema to tell
// which task is calling, and prints stream-json like the real CLI: an init line, one tool call,
// and a result carrying structured_output. Answers are deterministic and valid.
const args = process.argv.slice(2);
const schema = JSON.parse(args[args.indexOf('--json-schema') + 1]);
let prompt = '';
process.stdin.on('data', d => { prompt += d; });
process.stdin.on('end', () => {
  const props = schema.properties ?? {};
  let out;
  if (props.results) out = review();
  else if (props.questions) out = generate();
  else if (props.parts) out = plan();
  else if (props.notes) out = ingest();
  else out = {};
  const emit = o => process.stdout.write(JSON.stringify(o) + '\n');
  emit({ type: 'system', subtype: 'init', model: 'fake-model' });
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: `${process.cwd()}/something.md` } }] } });
  emit({ type: 'result', subtype: 'success', is_error: false, result: '', structured_output: out, total_cost_usd: 0.01, duration_ms: 5, modelUsage: { 'fake-model': {} } });
});

function review() {
  const items = JSON.parse(prompt.slice(prompt.indexOf('[', prompt.indexOf('Attempts (JSON):'))));
  // Hit the first key point only.
  return { results: items.map(a => ({ attempt_id: a.attempt_id, points_hit: [0], missed: a.key_points.slice(1).map(k => ({ index: k.index, note: 'Not mentioned.' })), comment: a.type === 'long' ? 'Partial understanding.' : '' })) };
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

function plan() {
  return { summary: 'A short source.', topic: prompt.match(/`([a-z0-9/-]+)`, /)?.[1] ?? 'misc/fake', parts: [{ label: 'Part one', focus: 'The first half' }, { label: 'Part two', focus: 'The second half' }] };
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
