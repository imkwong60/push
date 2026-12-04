export function mergeItems(found, previousItems, configuredWatchIds, maxKeep) {
  const configuredIds = new Set([...configuredWatchIds].map(String));
  const previousIds = new Set(previousItems.map((item) => String(item.id)));
  const fresh = found.filter((item) => !previousIds.has(String(item.id)));
  const currentById = new Map(found.map((item) => [String(item.id), item]));

  const retainedPrevious = previousItems
    .map((previous) => {
      const current = currentById.get(String(previous.id));
      const oldWatchIds =
        previous.watchIds?.length
          ? previous.watchIds
          : previous.watchId != null
            ? [previous.watchId]
            : [];
      const watchIds = [
        ...new Set([
          ...oldWatchIds.map(String).filter((id) => configuredIds.has(id)),
          ...(current?.watchIds || []).map(String).filter((id) => configuredIds.has(id)),
        ]),
      ];
      if (!watchIds.length) return null;

      return {
        ...previous,
        ...current,
        watchId: current?.watchId || watchIds[0],
        watchIds,
      };
    })
    .filter(Boolean);

  const items = [...fresh, ...retainedPrevious]
    .filter((item, index, list) => list.findIndex((other) => String(other.id) === String(item.id)) === index)
    .slice(0, maxKeep);

  return { fresh, items };
}
