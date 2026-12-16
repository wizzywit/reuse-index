export function l2normalize(v: Float32Array): Float32Array {
  let sum = 0;
  for (const x of v) sum += x * x;
  const n = Math.sqrt(sum);
  if (n === 0) return v;
  return v.map((x) => x / n);
}

/** Matryoshka truncation: keep the first `dims` values and re-normalize. */
export function truncateNormalize(v: Float32Array, dims: number): Float32Array {
  if (v.length < dims) throw new Error(`vector of ${v.length} values is shorter than ${dims} dims`);
  return l2normalize(v.slice(0, dims));
}

export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}
