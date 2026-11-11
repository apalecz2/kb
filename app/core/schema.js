// Validation for concepts, questions and events. Pure: schemas are passed in.
// Implements the JSON Schema subset used in app/schemas/: type, const, enum, required, properties,
// additionalProperties (boolean), items, minItems, maxItems, minLength, minimum,
// maximum, pattern, allOf, if/then, $ref to #/$defs/*.

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

function typeMatches(v, t) {
  const actual = typeOf(v);
  if (t === 'number') return actual === 'number' || actual === 'integer';
  return actual === t;
}

export function validate(schema, value, root = schema, path = '$') {
  const errs = [];
  if (schema.$ref) {
    const name = schema.$ref.replace('#/$defs/', '');
    return validate(root.$defs[name], value, root, path);
  }
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some(t => typeMatches(value, t))) {
      errs.push(`${path}: expected ${types.join('|')}, got ${typeOf(value)}`);
      return errs;
    }
  }
  if ('const' in schema && value !== schema.const) errs.push(`${path}: must be ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value)) errs.push(`${path}: must be one of ${schema.enum.join(', ')}`);
  if (typeof value === 'string') {
    if (schema.minLength != null && value.length < schema.minLength) errs.push(`${path}: too short`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errs.push(`${path}: does not match ${schema.pattern}`);
  }
  if (typeof value === 'number') {
    if (schema.minimum != null && value < schema.minimum) errs.push(`${path}: below ${schema.minimum}`);
    if (schema.maximum != null && value > schema.maximum) errs.push(`${path}: above ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems != null && value.length < schema.minItems) errs.push(`${path}: needs at least ${schema.minItems} items`);
    if (schema.maxItems != null && value.length > schema.maxItems) errs.push(`${path}: allows at most ${schema.maxItems} items`);
    if (schema.items) value.forEach((v, i) => errs.push(...validate(schema.items, v, root, `${path}[${i}]`)));
  }
  if (typeOf(value) === 'object') {
    for (const k of schema.required || []) if (!(k in value)) errs.push(`${path}: missing "${k}"`);
    const props = schema.properties || {};
    for (const [k, v] of Object.entries(value)) {
      if (props[k]) errs.push(...validate(props[k], v, root, `${path}.${k}`));
      else if (schema.additionalProperties === false) errs.push(`${path}: unexpected "${k}"`);
    }
  }
  for (const sub of schema.allOf || []) errs.push(...validate(sub, value, root, path));
  if (schema.if && validate(schema.if, value, root, path).length === 0 && schema.then) {
    errs.push(...validate(schema.then, value, root, path));
  }
  return errs;
}

/** Build an id -> canonical id resolver from the concept registry, honouring aliases. */
export function conceptIndex(concepts) {
  const byId = new Map();
  const resolve = new Map();
  for (const c of concepts) {
    byId.set(c.id, c);
    resolve.set(c.id, c.id);
  }
  for (const c of concepts) for (const a of c.aliases || []) if (!resolve.has(a)) resolve.set(a, c.id);
  return { byId, resolve: id => resolve.get(id) ?? null };
}

/** Checks beyond the schema: references and internal consistency. */
export function checkQuestion(q, index) {
  const errs = [];
  for (const c of q.concepts || []) if (!index.resolve(c)) errs.push(`unknown concept "${c}"`);
  if (q.type === 'mc' && Array.isArray(q.options) && (q.answer < 0 || q.answer >= q.options.length)) {
    errs.push('answer index out of range');
  }
  if (q.type === 'cloze' && typeof q.text === 'string' && q.text.split('___').length !== 2) {
    errs.push('cloze text must contain exactly one ___');
  }
  if (q.key_points) {
    for (const [i, kp] of q.key_points.entries()) {
      if (!q.concepts.includes(kp.concept)) errs.push(`key point ${i} concept "${kp.concept}" is not in concepts`);
    }
  }
  return errs;
}

export function checkConcepts(doc) {
  const errs = [];
  const ids = new Set();
  const aliases = new Set();
  const concepts = (doc.concepts ?? []).filter(c => c && typeof c === 'object');
  for (const c of concepts) {
    if (ids.has(c.id)) errs.push(`duplicate concept id "${c.id}"`);
    ids.add(c.id);
    for (const a of c.aliases || []) aliases.add(a);
  }
  for (const c of concepts) {
    const related = Array.isArray(c.related) ? c.related : [];
    for (const r of related) if (!ids.has(r) && !aliases.has(r)) errs.push(`${c.id}: related "${r}" does not exist`);
    if (related.includes(c.id)) errs.push(`${c.id}: related to itself`);
  }
  for (const a of aliases) if (ids.has(a)) errs.push(`alias "${a}" is also a live concept id`);
  return errs;
}
