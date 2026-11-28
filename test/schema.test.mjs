/**
 * Offline verification for `$ref` inlining.
 *
 * This is the regression test for the reverse-mode 400: pi-ai projects tools to
 * `{type, properties, required}` for models without strict tool sampling, which
 * drops `$defs`; REA's schemas reference `#/$defs/…`, so they must be inlined
 * before registration.
 *
 * Run: node test/schema.test.mjs
 */

import assert from 'node:assert/strict'

import { hasRefs, inlineSchemaRefs, sanitizeSchemaForModel } from '../lib/schema.js'

let failures = 0
/**
 * @param name - Test name.
 * @param fn - Test body.
 */
function test(name, fn) {
  try {
    fn()
    process.stdout.write(`ok   ${name}\n`)
  } catch (error) {
    failures += 1
    process.stdout.write(`FAIL ${name}\n     ${String(error?.message ?? error)}\n`)
  }
}

test('inlines a top-level $ref and drops the definitions table', () => {
  const schema = {
    type: 'object',
    properties: {
      path: { $ref: '#/$defs/Path' },
      mode: { type: 'string' },
    },
    required: ['path'],
    $defs: { Path: { type: 'string', description: 'file path' } },
  }
  const out = inlineSchemaRefs(schema)
  assert.deepEqual(out.properties.path, { type: 'string', description: 'file path' })
  assert.equal(out.properties.mode.type, 'string')
  assert.deepEqual(out.required, ['path'])
  assert.equal(out.$defs, undefined)
  assert.equal(hasRefs(out), false)
})

test('resolves nested and array references', () => {
  const schema = {
    type: 'object',
    properties: {
      targets: { type: 'array', items: { $ref: '#/$defs/Target' } },
    },
    $defs: {
      Target: {
        type: 'object',
        properties: { name: { type: 'string' }, kind: { $ref: '#/$defs/Kind' } },
        required: ['name'],
      },
      Kind: { type: 'string', enum: ['binary', 'package'] },
    },
  }
  const out = inlineSchemaRefs(schema)
  const items = out.properties.targets.items
  assert.equal(items.type, 'object')
  assert.equal(items.properties.kind.type, 'string')
  assert.deepEqual(items.properties.kind.enum, ['binary', 'package'])
  assert.equal(hasRefs(out), false)
})

test('merges $ref siblings over the definition', () => {
  const out = inlineSchemaRefs({
    type: 'object',
    properties: { count: { $ref: '#/$defs/Count', description: 'how many', default: 3 } },
    $defs: { Count: { type: 'integer', minimum: 1 } },
  })
  assert.deepEqual(out.properties.count, { type: 'integer', minimum: 1, description: 'how many', default: 3 })
})

test('supports the legacy definitions table', () => {
  const out = inlineSchemaRefs({
    type: 'object',
    properties: { x: { $ref: '#/definitions/X' } },
    definitions: { X: { type: 'number' } },
  })
  assert.deepEqual(out.properties.x, { type: 'number' })
  assert.equal(out.definitions, undefined)
})

test('recursive references degrade to an object instead of dangling', () => {
  const out = inlineSchemaRefs({
    type: 'object',
    properties: { node: { $ref: '#/$defs/Node' } },
    $defs: { Node: { type: 'object', properties: { child: { $ref: '#/$defs/Node' } } } },
  })
  assert.equal(out.properties.node.type, 'object')
  assert.equal(out.properties.node.properties.child.type, 'object')
  assert.equal(hasRefs(out), false)
})

test('unresolved and external references degrade safely', () => {
  const out = inlineSchemaRefs({
    type: 'object',
    properties: {
      missing: { $ref: '#/$defs/Nope' },
      remote: { $ref: 'https://example.com/schema.json' },
    },
  })
  assert.deepEqual(out.properties.missing, { type: 'object' })
  assert.deepEqual(out.properties.remote, { type: 'object' })
  assert.equal(hasRefs(out), false)
})

test('a schema without references passes through', () => {
  const schema = {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
    additionalProperties: false,
  }
  assert.deepEqual(inlineSchemaRefs(schema), schema)
})

test('non-object input yields a permissive object schema', () => {
  for (const value of [undefined, null, 42, 'x', []]) {
    assert.deepEqual(inlineSchemaRefs(value), { type: 'object', properties: {} })
  }
})

test('does not mutate the input', () => {
  const schema = {
    type: 'object',
    properties: { path: { $ref: '#/$defs/Path' } },
    $defs: { Path: { type: 'string' } },
  }
  const snapshot = JSON.parse(JSON.stringify(schema))
  inlineSchemaRefs(schema)
  assert.deepEqual(schema, snapshot)
})


// ---------------------------------------------------------------------------
// Provider-compatible patterns (REA 6.9 ships a JS-only `\uD800` escape that
// DeepSeek's regex engine rejects with `… is not a "regex"` and fails the
// whole request)
// ---------------------------------------------------------------------------

test('drops the JS-only surrogate pattern but keeps sibling allOf branches', () => {
  const schema = {
    type: 'object',
    properties: {
      expected_server_path: {
        type: 'string',
        minLength: 1,
        allOf: [
          { pattern: '^[^\\x00]*$' },
          { pattern: '^[^\\uD800-\\uDFFF]*$' },
          { pattern: '^\\/' },
        ],
      },
    },
  }
  const stats = { droppedPatterns: 0 }
  const out = sanitizeSchemaForModel(schema, stats)
  assert.equal(stats.droppedPatterns, 1)
  assert.deepEqual(out.properties.expected_server_path.allOf, [
    { pattern: '^[^\\x00]*$' },
    { pattern: '^\\/' },
  ])
  assert.equal(out.properties.expected_server_path.minLength, 1, 'sibling keys survive')
})

test('keeps ordinary regex patterns untouched', () => {
  const schema = {
    type: 'object',
    properties: {
      digest: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      path: { type: 'string', pattern: '^[^\\x00]*$' },
    },
  }
  const snapshot = JSON.parse(JSON.stringify(schema))
  const stats = { droppedPatterns: 0 }
  assert.deepEqual(sanitizeSchemaForModel(schema, stats), schema)
  assert.equal(stats.droppedPatterns, 0)
  assert.deepEqual(schema, snapshot, 'the input is never mutated')
})

test('drops any \\uXXXX escape, not only the observed surrogate range', () => {
  const schema = {
    type: 'object',
    properties: {
      lower: { type: 'string', pattern: '^\\u1234$' },
      upper: { type: 'string', pattern: '^[^\\uFFFF]*$' },
      literalU: { type: 'string', pattern: '^\\x75$' },
    },
  }
  const stats = { droppedPatterns: 0 }
  const out = sanitizeSchemaForModel(schema, stats)
  assert.equal(stats.droppedPatterns, 2)
  assert.equal(out.properties.lower.pattern, undefined)
  assert.equal(out.properties.upper.pattern, undefined)
  assert.equal(out.properties.literalU.pattern, '^\\x75$', 'hex escapes stay')
})

test('sanitizes nested arrays and objects, including patternProperties', () => {
  const schema = {
    type: 'object',
    properties: {
      list: {
        type: 'array',
        items: { type: 'string', pattern: '^[^\\ud800-\\udfff]*$' },
      },
      map: {
        type: 'object',
        patternProperties: {
          '^[^\\uDFFF]*$': { type: 'string' },
          '^ok-[a-z]+$': { type: 'string', pattern: '^[^\\uD800-\\uDFFF]*$' },
        },
      },
    },
  }
  const stats = { droppedPatterns: 0 }
  const out = sanitizeSchemaForModel(schema, stats)
  assert.equal(stats.droppedPatterns, 3, 'nested pattern + bad patternProperties key + nested value')
  assert.equal(out.properties.list.items.pattern, undefined)
  assert.deepEqual(Object.keys(out.properties.map.patternProperties), ['^ok-[a-z]+$'])
  assert.equal(out.properties.map.patternProperties['^ok-[a-z]+$'].pattern, undefined)
})

test('counts every dropped pattern across a catalog', () => {
  const stats = { droppedPatterns: 0 }
  const tool = {
    type: 'object',
    properties: {
      a: { type: 'string', allOf: [{ pattern: '^[^\\uD800-\\uDFFF]*$' }] },
      b: { type: 'string', allOf: [{ pattern: '^[^\\uDFFF]*$' }, { pattern: '^[^\\uD800]*$' }] },
    },
  }
  sanitizeSchemaForModel(tool, stats)
  assert.equal(stats.droppedPatterns, 3)
})

process.stdout.write(failures === 0 ? '\nall tests passed\n' : `\n${String(failures)} test(s) failed\n`)
process.exitCode = failures === 0 ? 0 : 1