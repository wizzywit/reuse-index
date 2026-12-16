import { describe, expect, it } from 'vitest';
import { extractUnits } from '../src/extract/units.js';
import { fingerprintCompat } from '../src/extract/fingerprint.js';
import { memoryFile } from './helpers/project.js';

const fp = (code: string): string => {
  const [unit] = extractUnits(memoryFile(code), '/');
  if (!unit) throw new Error('no unit extracted');
  return unit.typeFingerprint;
};

describe('typeFingerprint', () => {
  it('matches the spec example', () => {
    expect(fp(`export function f(ms: number, opts?: { short: boolean }): string { return ''; }`)).toBe(
      '(number, ?{boolean}) -> string',
    );
  });

  it('drops names and sorts members', () => {
    expect(fp(`export const g = (a: { z: string; a: number }): void => {};`)).toBe('({number, string}) -> void');
  });

  it('renders promises as async and components as jsx', () => {
    expect(fp(`export const load = async (id: string): Promise<number[]> => [];`)).toBe('(string) -> async number[]');
    expect(fp(`export function Badge({ label }: { label: string }) { return <b>{label}</b>; }`)).toMatch(/-> jsx$/);
  });

  it('sorts unions and limits depth', () => {
    expect(fp(`export function u(x: 'a' | 'b' | null): void {}`)).toBe('(null|string) -> void');
    expect(fp(`export function d(x: { a: { b: { c: { d: number } } } }): void {}`)).toBe('({{{obj}}}) -> void');
  });
});

describe('fingerprintCompat', () => {
  it('is 1 for identical fingerprints', () => {
    expect(fingerprintCompat('(number) -> string', '(number) -> string')).toBe(1);
  });

  it('is high but below 1 when only optional params differ', () => {
    const c = fingerprintCompat('(number) -> string', '(number, ?{boolean}) -> string');
    expect(c).toBeGreaterThanOrEqual(0.6);
    expect(c).toBeLessThan(1);
  });

  it('is 0 when params and return share nothing', () => {
    expect(fingerprintCompat('(string) -> void', '(number) -> number')).toBe(0);
  });
});
