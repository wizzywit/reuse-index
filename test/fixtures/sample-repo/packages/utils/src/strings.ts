/** Turns a title into a lowercase, url-safe string. */
export function slugify(input: string): string {
  return input.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/** @deprecated use slugify */
export function toSlug(s: string): string {
  return slugify(s);
}
