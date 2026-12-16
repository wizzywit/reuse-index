import { describe, expect, it } from 'vitest';
import { reactCompat, type ReactShape } from '../src/extract/react-shape.js';
import { extractUnits } from '../src/extract/units.js';
import { memoryFile } from './helpers/project.js';

const REACT = `
declare function useState<T>(v: T): [T, (v: T) => void];
declare function useEffect(f: () => void, deps: unknown[]): void;
`;
const shape = (code: string, name: string): ReactShape => {
  const unit = extractUnits(memoryFile(REACT + code), '/', null).find((u) => u.name === name);
  if (!unit?.reactShape) throw new Error(`no shape for ${name}`);
  return unit.reactShape;
};

const AVATAR = `export function Avatar({ label, src }: { label: string; src?: string }) {
  return src ? <img src={src} alt={label} /> : <span>{label}</span>;
}`;
const BADGE = `export const UserBadge = ({ name, avatar }: { name: string; avatar?: string }) => <img src={avatar} alt={name} />;`;
const DIALOG = `export function Dialog({ open, onClose, rows }: { open: boolean; onClose: () => void; rows: number[] }) {
  return <Modal open={open}><Table rows={rows} /><Button onClick={onClose} /></Modal>;
}`;

describe('reactShape', () => {
  it('describes a component by props, root element and the components it renders', () => {
    expect(shape(AVATAR, 'Avatar')).toEqual({ kind: 'component', props: ['?string', 'string'], root: 'img', renders: [] });
    expect(shape(DIALOG, 'Dialog')).toEqual({
      kind: 'component',
      props: ['boolean', 'fn', 'number[]'],
      root: 'Modal',
      renders: ['Button', 'Modal', 'Table'],
    });
  });

  it('describes a hook by state, effects and what it returns', () => {
    const hook = `export function useToggle(initial: boolean) {
  const [on, setOn] = useState(initial);
  const [n] = useState(0);
  useEffect(() => { setOn(initial); }, [initial]);
  return { on, setOn };
}`;
    expect(shape(hook, 'useToggle')).toEqual({ kind: 'hook', state: ['boolean', 'number'], effects: 1, returns: ['boolean', 'fn'] });
  });

  it('is absent for anything else', () => {
    expect(extractUnits(memoryFile('export const f = (n: number) => n;'), '/', null)[0]?.reactShape).toBeNull();
  });
});

describe('reactCompat', () => {
  it('matches a renamed twin and tells different components apart', () => {
    expect(reactCompat(shape(BADGE, 'UserBadge'), shape(AVATAR, 'Avatar'))).toBe(1);
    expect(reactCompat(shape(BADGE, 'UserBadge'), shape(DIALOG, 'Dialog'))).toBeLessThan(0.3);
  });

  it('compares hooks, and never a hook with a component', () => {
    const toggle = shape('export function useToggle() { const [on, set] = useState(false); return [on, set] as const; }', 'useToggle');
    const flag = shape('export function useFlag() { const [f, s] = useState(true); return [f, s] as const; }', 'useFlag');
    const count = shape('export function useCount() { const [n] = useState(0); useEffect(() => {}, []); return n; }', 'useCount');
    expect(reactCompat(toggle, flag)).toBe(1);
    expect(reactCompat(toggle, count)).toBeLessThan(0.3);
    expect(reactCompat(toggle, shape(AVATAR, 'Avatar'))).toBe(0);
  });
});
