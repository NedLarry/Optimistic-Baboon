export interface PageRequest {
  skip: number;
  take: number;
}

export interface PagedResult<T> {
  items: T[];
  skip: number;
  take: number;
  total: number;
  hasMore: boolean;
}

export const DefaultTake = 25;
export const MaxTake = 100;

export const normalizePage = (page: Partial<PageRequest> = {}): PageRequest => ({
  skip: Math.max(0, Math.trunc(page.skip ?? 0)),
  take: Math.min(MaxTake, Math.max(1, Math.trunc(page.take ?? DefaultTake))),
});

export const paged = <T>(items: T[], page: PageRequest, total: number): PagedResult<T> => ({
  items,
  skip: page.skip,
  take: page.take,
  total,
  hasMore: page.skip + items.length < total,
});
