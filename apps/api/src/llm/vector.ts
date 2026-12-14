export function l2Norm(values: readonly number[]): number {
  let sumSquares = 0;
  for (const value of values) sumSquares += value * value;
  return Math.sqrt(sumSquares);
}

/** gemini-embedding-001 does not unit-normalize vectors shorter than 3072. */
export function l2Normalize(values: readonly number[]): number[] {
  const norm = l2Norm(values);
  if (norm === 0) {
    throw new Error("Cannot normalize a zero embedding");
  }
  return values.map((value) => value / norm);
}

export function dot(left: readonly number[], right: readonly number[]): number {
  const length = Math.min(left.length, right.length);
  let sum = 0;
  for (let index = 0; index < length; index += 1) {
    sum += (left[index] ?? 0) * (right[index] ?? 0);
  }
  return sum;
}
