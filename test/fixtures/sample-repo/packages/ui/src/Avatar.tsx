/** Round user image with initials fallback. */
export function Avatar({ label, src }: { label: string; src?: string }) {
  const initials = label.split(' ').map((p) => p[0]).join('');
  return src ? <img className="avatar" src={src} alt={label} /> : <span className="avatar">{initials}</span>;
}
