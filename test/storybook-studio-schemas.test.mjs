import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import Ajv from 'ajv';
import { parse, parseAllDocuments } from 'yaml';
import { isDismissalTimestamp } from '../server/registry/audit.mjs';

const schemaDir = fileURLToPath(new URL('../server/storybook/studio-schemas/', import.meta.url));
const fixtureDir = fileURLToPath(new URL('./fixtures/story/', import.meta.url));
const sampleDir = fileURLToPath(new URL('../godot/sample/', import.meta.url));

const ajv = new Ajv({ allErrors: true, strict: true, strictRequired: false });
ajv.addFormat('date-time', isDismissalTimestamp);
const schemaIds = new Map();
for (const file of readdirSync(schemaDir).filter((name) => name.endsWith('.schema.json'))) {
  const schema = JSON.parse(readFileSync(join(schemaDir, file), 'utf8'));
  ajv.addSchema(schema);
  schemaIds.set(file.replace('.schema.json', ''), schema.$id);
}

const schemaPaths = [
  [/^studio\/studio\.yaml$/, 'studio'],
  [/^studio\/schemas\/entity-types\/[^/]+\.yaml$/, 'entity-type'],
  [/^studio\/entities\/[^/]+\/[^/]+\.yaml$/, 'entity'],
  [/^studio\/narrative\/quests\/[^/]+\.yaml$/, 'quest'],
  [/^studio\/narrative\/dialogue\/[^/]+\.yaml$/, 'dialogue'],
  [/^studio\/narrative\/flags\/[^/]+\.yaml$/, 'flags'],
  [/^studio\/findings\/dismissed\/[a-f0-9]{40}\.yaml$/, 'dismissal'],
];

function validateWith(name, record) {
  const validate = ajv.getSchema(schemaIds.get(name));
  validate(record);
  return validate.errors;
}

const manifest = parse(readFileSync(join(fixtureDir, 'violations.yaml'), 'utf8'));
function studioFiles(root) {
  return readdirSync(join(root, 'studio'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort();
}

const fixtureFiles = studioFiles(fixtureDir);

test('Studio fixture copies match and their records validate except for the planted schema violation', () => {
  const sampleFiles = studioFiles(sampleDir);
  assert.deepEqual(sampleFiles, fixtureFiles);
  assert.equal(manifest.schemaVersion, 1);
  assert.deepEqual(manifest.violations.map(({ rule }) => rule),
    Array.from({ length: 12 }, (_, index) => 'NAR' + String(index + 1).padStart(3, '0')));
  for (const { file, subject } of manifest.violations) {
    assert.ok(fixtureFiles.includes(file), file);
    assert.ok(subject, file);
  }
  const invalid = manifest.violations.find(({ rule }) => rule === 'NAR010').file;
  const index = manifest.violations.find(({ rule }) => rule === 'NAR012').file;
  const entityTypes = new Map();

  for (const file of fixtureFiles) {
    const source = readFileSync(join(fixtureDir, file), 'utf8');
    const sampleSource = readFileSync(join(sampleDir, file), 'utf8');
    const record = parse(source);
    if (file === 'studio/studio.yaml') {
      const sample = parse(sampleSource);
      assert.equal(validateWith('studio', sample), null);
      assert.equal(resolve(fixtureDir, 'studio', record.godotRoot), resolve(fixtureDir));
      const godotRoot = resolve(sampleDir, 'studio', sample.godotRoot);
      assert.equal(godotRoot, resolve(sampleDir, '..'));
      assert.ok(statSync(join(godotRoot, 'project.godot')).isFile());
      assert.deepEqual({ ...sample, godotRoot: record.godotRoot }, record);
    } else {
      assert.equal(sampleSource, source, file);
    }
    if (file === 'studio/.gdignore') {
      assert.equal(source, '');
      continue;
    }
    if (file === index) {
      assert.deepEqual(record, {});
      continue;
    }

    const schemaName = schemaPaths.find(([pattern]) => pattern.test(file))?.[1];
    assert.ok(schemaName, file);
    const errors = validateWith(schemaName, record);
    if (file === invalid) {
      assert.deepEqual(errors?.map(({ instancePath, keyword }) => ({ instancePath, keyword })),
        [{ instancePath: '/schemaVersion', keyword: 'const' }], file);
    } else {
      assert.equal(errors, null, file + ' ' + JSON.stringify(errors));
    }
    if (schemaName === 'entity-type') entityTypes.set(record.type, ajv.compile(record.schema));
  }

  for (const file of fixtureFiles.filter((file) => file.startsWith('studio/entities/'))) {
    const record = parse(readFileSync(join(fixtureDir, file), 'utf8'));
    const validate = entityTypes.get(record.type);
    assert.ok(validate, file);
    assert.ok(validate(record), file + ' ' + JSON.stringify(validate.errors));
  }
});

test('each starter is a valid entity-type declaration with a compilable schema', () => {
  for (const pack of ['generic', 'rpg', 'action']) {
    const folder = join(schemaDir, 'starters', pack);
    for (const file of readdirSync(folder)) {
      const record = parse(readFileSync(join(folder, file), 'utf8'));
      assert.equal(validateWith('entity-type', record), null, file);
      assert.equal(file, record.type + '.yaml');
      ajv.compile(record.schema);
    }
  }
});

test('the four PLAN_V1 source examples validate against their schemas', () => {
  const documents = parseAllDocuments(readFileSync(join(fixtureDir, 'plan-v1-examples.yaml'), 'utf8'));
  const schemaNames = ['entity', 'quest', 'dialogue', 'flags'];
  assert.equal(documents.length, schemaNames.length);
  for (const [index, schemaName] of schemaNames.entries()) {
    assert.deepEqual(documents[index].errors, [], schemaName);
    assert.equal(validateWith(schemaName, documents[index].toJS()), null, schemaName);
  }
});

test('dialogue nodes require text or at least one exit', () => {
  const dialogue = { schemaVersion: 1, id: 'dlg.test', start: 'entry' };
  for (const entry of [
    { goto: 'next' }, { choices: [{ text: 'Next', to: 'next' }] },
    { startsQuest: 'quest.test' }, { end: true }, { text: 'Dead end for lint' },
  ]) {
    assert.equal(validateWith('dialogue', { ...dialogue, nodes: { entry } }), null);
  }
  for (const entry of [{}, { speaker: 'npc.bob' }, { choices: [] }, { end: false }]) {
    const errors = validateWith('dialogue', { ...dialogue, nodes: { entry } });
    assert.ok(errors?.some(({ instancePath }) => instancePath.startsWith('/nodes/entry')), JSON.stringify(entry));
  }
  const badGoto = validateWith('dialogue', { ...dialogue, nodes: { entry: { goto: 'dlg.missing_node_key' } } });
  assert.deepEqual(badGoto.map(({ instancePath, keyword }) => ({ instancePath, keyword })),
    [{ instancePath: '/nodes/entry/goto', keyword: 'pattern' }]);
});

test('quest triggers require a qualified dialogue node ID', () => {
  const quest = { schemaVersion: 1, id: 'quest.test', title: 'Test', steps: [], outcomes: [] };
  assert.equal(validateWith('quest', { ...quest, trigger: 'dlg.arrival#greet' }), null);
  for (const trigger of ['greet', 'dlg.arrival']) {
    const errors = validateWith('quest', { ...quest, trigger });
    assert.ok(errors?.some(({ instancePath }) => instancePath === '/trigger'), trigger);
  }
});
