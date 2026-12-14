import test from 'node:test';
import assert from 'node:assert/strict';
import { NOTE_TYPES, normalizeIssue, formatNoteEntry, appendNoteEntry } from './public/notes.js';

test('the note types are the agreed options', () => {
  assert.deepEqual(NOTE_TYPES, ['development', 'call', 'testing', 'platform', 'product']);
});

test('normalizeIssue accepts a bare or #-prefixed number', () => {
  assert.equal(normalizeIssue('123'), '123');
  assert.equal(normalizeIssue('#123'), '123');
  assert.equal(normalizeIssue('  #123 '), '123');
  assert.equal(normalizeIssue('007'), '7');
  assert.equal(normalizeIssue(''), '');
  assert.equal(normalizeIssue('#'), '');
  assert.equal(normalizeIssue(undefined), '');
});

test('formatNoteEntry matches the examples', () => {
  assert.equal(formatNoteEntry({ type: 'development', issue: '123' }), 'development: #123');
  assert.equal(
    formatNoteEntry({ type: 'development', issue: '123', text: 'data seeding' }),
    'development: data seeding for #123'
  );
  assert.equal(formatNoteEntry({ type: 'call', text: 'with Bob' }), 'call: with Bob');
  assert.equal(
    formatNoteEntry({ type: 'call', issue: '#123', text: 'with Bob to discuss data seeding' }),
    'call: with Bob to discuss data seeding for #123'
  );
});

test('formatNoteEntry with a type alone is just the type', () => {
  assert.equal(formatNoteEntry({ type: 'testing' }), 'testing');
  assert.equal(formatNoteEntry({ type: 'testing', issue: '#', text: '   ' }), 'testing');
});

test('formatNoteEntry does not repeat an issue the details already mention', () => {
  assert.equal(
    formatNoteEntry({ type: 'development', issue: '123', text: 'review #123 feedback' }),
    'development: review #123 feedback'
  );
  // #1234 is not #123, so the reference is still added.
  assert.equal(
    formatNoteEntry({ type: 'development', issue: '123', text: 'follow-up to #1234' }),
    'development: follow-up to #1234 for #123'
  );
});

test('formatNoteEntry trims details and drops trailing commas', () => {
  assert.equal(formatNoteEntry({ type: 'platform', text: '  upgrade node,  ' }), 'platform: upgrade node');
});

test('appendNoteEntry comma-delimits entries', () => {
  assert.equal(appendNoteEntry('', 'development: #123'), 'development: #123');
  assert.equal(
    appendNoteEntry('development: data seeding for #123', 'call: with Bob to discuss data seeding for #123'),
    'development: data seeding for #123, call: with Bob to discuss data seeding for #123'
  );
});

test('appendNoteEntry tidies a trailing comma or whitespace on the note', () => {
  assert.equal(appendNoteEntry('testing, ', 'call: with Bob'), 'testing, call: with Bob');
  assert.equal(appendNoteEntry('testing\n', 'call: with Bob'), 'testing, call: with Bob');
  assert.equal(appendNoteEntry('   ', 'call: with Bob'), 'call: with Bob');
});

test('appendNoteEntry with an empty entry leaves the note alone', () => {
  assert.equal(appendNoteEntry('testing', ''), 'testing');
});
