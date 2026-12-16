/** `humanizeMs` → `humanize ms`, `to_slug` → `to slug`, `HTTPServer` → `http server`, `pad2` → `pad 2`. */
export function splitIdentifiers(text: string): string {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Za-z])([0-9])/g, '$1 $2')
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .toLowerCase()
    .trim();
}

export function tokens(text: string): string[] {
  return splitIdentifiers(text)
    .split(' ')
    .filter((t) => t.length > 1);
}
