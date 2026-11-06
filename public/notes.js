// Structured daily-note entries. A note is still one free-text field per project
// per day; this is only a formatter that builds a consistent entry from a type,
// an optional GitHub issue number and optional details, then appends it to the
// note as a comma-delimited list. Nothing about how notes are stored changes.
//
//   development + 123                      → "development: #123"
//   development + 123 + "data seeding"     → "development: data seeding for #123"
//   call + "with Bob"                      → "call: with Bob"
//   testing                                → "testing"

export const NOTE_TYPES = ['development', 'call', 'testing', 'platform', 'product'];

// "123", "#123" and " #123 " all mean issue 123. Anything without a digit is
// treated as no issue at all rather than as an error.
export function normalizeIssue(raw) {
  const digits = String(raw ?? '').replace(/\D/g, '').replace(/^0+/, '');
  return digits;
}

export function formatNoteEntry({ type = '', issue = '', text = '' } = {}) {
  const kind = type.trim();
  // Trailing commas would split the entry in two once it is joined to others.
  const details = text.trim().replace(/[\s,]+$/, '');
  const num = normalizeIssue(issue);
  const ref = num ? `#${num}` : '';

  let body = details || ref;
  // Don't repeat the reference if the details already mention it.
  if (details && ref && !new RegExp(`#${num}(?!\\d)`).test(details)) body = `${details} for ${ref}`;

  if (!kind) return body;
  return body ? `${kind}: ${body}` : kind;
}

// Append an entry to an existing note, comma-delimited. Trailing commas or
// whitespace left on the note (e.g. from hand edits) are tidied first so the
// result never reads "a, , b".
export function appendNoteEntry(note, entry) {
  const add = (entry ?? '').trim();
  const base = (note ?? '').replace(/[\s,]+$/, '');
  if (!add) return base;
  return base ? `${base}, ${add}` : add;
}
