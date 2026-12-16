import { ts, type Type } from 'ts-morph';

/** Object types nested deeper than this render as `obj`. */
const MAX_DEPTH = 2;
const JSX_NAMES = new Set(['Element', 'ReactElement', 'ReactNode', 'ReactPortal']);
const KEPT_NAMES = new Set(['Date', 'RegExp', 'Map', 'Set', 'Error', 'URL', 'Blob', 'File']);

export interface FingerprintParam {
  type: string;
  optional: boolean;
}

interface NormalizeOptions {
  /** Drop `undefined` from unions, used for optional params and properties. */
  dropUndefined?: boolean;
  /** Types being rendered, to stop at a type that contains itself. */
  within?: readonly Type[];
}

/** Renders a type as a name-free, order-stable string so structurally similar units compare equal. */
export function normalizeType(t: Type, depth = 0, options: NormalizeOptions = {}): string {
  if (t.isAny() || t.isUnknown()) return 'unknown';
  if (t.isNull()) return 'null';
  if (t.isUndefined()) return 'undefined';
  if (t.getFlags() & ts.TypeFlags.Void) return 'void';
  if (t.getFlags() & ts.TypeFlags.Never) return 'never';
  if (t.isBoolean() || t.isBooleanLiteral()) return 'boolean';
  if (t.isString() || t.isStringLiteral() || t.isTemplateLiteral()) return 'string';
  if (t.isNumber() || t.isNumberLiteral()) return 'number';
  if (t.getFlags() & ts.TypeFlags.BigIntLike) return 'bigint';
  if (t.isTypeParameter()) return 'T';
  if (options.within?.includes(t)) return 'obj';
  const within = [...(options.within ?? []), t];
  if (t.isUnion()) {
    const members = t
      .getUnionTypes()
      .filter((m) => !(options.dropUndefined && m.isUndefined()))
      .map((m) => normalizeType(m, depth, { within }));
    return [...new Set(members)].sort().join('|');
  }
  if (t.isArray()) {
    const elem = t.getArrayElementType();
    return `${elem ? normalizeType(elem, depth, { within }) : 'unknown'}[]`;
  }
  if (t.isTuple()) return `[${t.getTupleElements().map((e) => normalizeType(e, depth, { within })).join(', ')}]`;

  const name = (t.getAliasSymbol() ?? t.getSymbol())?.getName();
  if (name === 'Promise') {
    const [arg] = t.getTypeArguments();
    return `async ${arg ? normalizeType(arg, depth, { within }) : 'unknown'}`;
  }
  if (name !== undefined && JSX_NAMES.has(name)) return 'jsx';
  if (name !== undefined && KEPT_NAMES.has(name)) return name;
  if (t.getCallSignatures().length > 0) return 'fn';

  if (t.isObject()) {
    if (depth > MAX_DEPTH) return 'obj';
    const members = t.getProperties().map((p) => {
      const decl = p.getValueDeclaration() ?? p.getDeclarations()[0];
      const optional = p.hasFlags(ts.SymbolFlags.Optional);
      const pt = decl ? p.getTypeAtLocation(decl) : p.getDeclaredType();
      return `${optional ? '?' : ''}${normalizeType(pt, depth + 1, { dropUndefined: optional, within })}`;
    });
    return `{${members.sort().join(', ')}}`;
  }
  return 'unknown';
}

export function typeFingerprint(params: readonly FingerprintParam[], returnType: string): string {
  return `(${params.map((p) => (p.optional ? '?' : '') + p.type).join(', ')}) -> ${returnType}`;
}

/** Splits on `, ` that is not nested inside brackets. */
function splitTopLevel(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (let i = 0; i < list.length; i++) {
    const ch = list.charAt(i);
    if ('{[('.includes(ch)) depth++;
    if ('}])'.includes(ch)) depth--;
    if (depth === 0 && ch === ',' && list.charAt(i + 1) === ' ') {
      parts.push(current);
      current = '';
      i++;
      continue;
    }
    current += ch;
  }
  if (current !== '') parts.push(current);
  return parts;
}

interface ParsedFingerprint {
  required: string[];
  all: string[];
  returns: string;
}

function parse(fp: string): ParsedFingerprint | null {
  const arrow = fp.lastIndexOf(') -> ');
  if (!fp.startsWith('(') || arrow < 0) return null;
  const params = splitTopLevel(fp.slice(1, arrow));
  return {
    required: params.filter((p) => !p.startsWith('?')),
    all: params.map((p) => (p.startsWith('?') ? p.slice(1) : p)),
    returns: fp.slice(arrow + 5),
  };
}

/** Jaccard similarity of two multisets; 1 when both are empty. */
export function jaccard(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) return 1;
  const counts = new Map<string, number>();
  for (const x of a) counts.set(x, (counts.get(x) ?? 0) + 1);
  let shared = 0;
  for (const x of b) {
    const n = counts.get(x) ?? 0;
    if (n > 0) {
      shared++;
      counts.set(x, n - 1);
    }
  }
  return shared / (a.length + b.length - shared);
}

/** 0..1 structural compatibility of two fingerprints. */
export function fingerprintCompat(a: string, b: string): number {
  if (a === '' || b === '') return 0;
  if (a === b) return 1;
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return 0;
  const required = jaccard(pa.required, pb.required);
  const returns = pa.returns === pb.returns ? 1 : 0;
  if (required === 0 && returns === 0) return 0;
  return 0.5 * required + 0.2 * jaccard(pa.all, pb.all) + 0.3 * returns;
}
