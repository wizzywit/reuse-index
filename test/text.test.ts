import { describe, expect, it } from 'vitest';
import { splitIdentifiers, tokens } from '../src/text.js';

describe('splitIdentifiers', () => {
  it('splits camelCase, acronyms, snake_case and letter-digit boundaries', () => {
    expect(splitIdentifiers('humanizeMs')).toBe('humanize ms');
    expect(splitIdentifiers('HTTPServer')).toBe('http server');
    expect(splitIdentifiers('to_slug')).toBe('to slug');
    expect(splitIdentifiers('pad2')).toBe('pad 2');
  });

  it('tokens drops one-character pieces', () => {
    expect(tokens('pad2 a bc')).toEqual(['pad', 'bc']);
  });
});
