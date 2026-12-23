// Compares exact version numbers like 1.2.3.
const parts = (v) => (/^\d+\.\d+\.\d+$/.test(v ?? '') ? v.split('.').map(Number) : null);

/** True only when both are exact versions and `current` is the lower one. */
export function isOlder(current, wanted) {
  const [a, b] = [parts(current), parts(wanted)];
  if (!a || !b) return false;
  const i = a.findIndex((n, at) => n !== b[at]);
  return i !== -1 && a[i] < b[i];
}

export const major = (v) => parts(v)?.[0] ?? 0;
