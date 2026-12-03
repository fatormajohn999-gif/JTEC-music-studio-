export interface VirtualWindowRange {
  startIndex: number;
  endIndex: number;
  paddingTop: number;
  paddingBottom: number;
  visibleCount: number;
}

export interface VirtualWindowInput {
  itemCount: number;
  scrollOffset: number;
  viewportHeight: number;
  itemStride: number;
  overscan?: number;
  virtualizeThreshold?: number;
}

/**
 * Computes a bounded slice [startIndex, endIndex) and top/bottom padding
 * for fixed-stride song rows without external virtualization dependencies.
 */
export function computeVirtualWindow({
  itemCount,
  scrollOffset,
  viewportHeight,
  itemStride,
  overscan = 10,
  virtualizeThreshold = 60,
}: VirtualWindowInput): VirtualWindowRange {
  if (itemCount <= 0 || itemStride <= 0) {
    return {
      startIndex: 0,
      endIndex: 0,
      paddingTop: 0,
      paddingBottom: 0,
      visibleCount: 0,
    };
  }

  if (itemCount <= virtualizeThreshold) {
    return {
      startIndex: 0,
      endIndex: itemCount,
      paddingTop: 0,
      paddingBottom: 0,
      visibleCount: itemCount,
    };
  }

  const effectiveViewport = viewportHeight > 0 ? viewportHeight : 800;
  const clampedScroll = Math.max(0, scrollOffset);
  const firstVisible = Math.floor(clampedScroll / itemStride);
  const visibleRows = Math.ceil(effectiveViewport / itemStride);

  const startIndex = Math.max(0, firstVisible - overscan);
  const endIndex = Math.min(itemCount, firstVisible + visibleRows + overscan);

  return {
    startIndex,
    endIndex,
    paddingTop: startIndex * itemStride,
    paddingBottom: Math.max(0, (itemCount - endIndex) * itemStride),
    visibleCount: Math.max(0, endIndex - startIndex),
  };
}
