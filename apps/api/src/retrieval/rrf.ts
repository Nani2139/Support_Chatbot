export const RRF_K = 60;

export interface FusedRank<T> {
  item: T;
  score: number;
  ranks: Array<number | null>;
}

export function fuseRrf<T>(
  lists: readonly (readonly T[])[],
  idOf: (item: T) => string,
  k = RRF_K,
): FusedRank<T>[] {
  const fused = new Map<string, FusedRank<T>>();
  lists.forEach((list, listIndex) => {
    list.forEach((item, index) => {
      const id = idOf(item);
      const rank = index + 1;
      const current = fused.get(id) ?? {
        item,
        score: 0,
        ranks: lists.map(() => null),
      };
      current.score += 1 / (k + rank);
      current.ranks[listIndex] = rank;
      fused.set(id, current);
    });
  });
  return [...fused.values()].sort((left, right) => right.score - left.score);
}
