import { useCallback, useEffect, useRef, useState } from "react";
import type { ShopPageData } from "@/lib/shop-catalog";
import type { ShopFilters } from "@/lib/shop-filters";

function getQuery(filters: ShopFilters) {
  return new URLSearchParams({
    q: filters.searchQuery.trim().toLowerCase(),
    category: filters.activeCategory,
    team: filters.activeTeam,
    tag: filters.activeTag,
  }).toString();
}

async function fetchPage(query: string, signal: AbortSignal): Promise<ShopPageData> {
  const response = await fetch(`/api/shop?${query}`, { signal });
  if (!response.ok) throw new Error("Could not load shop products");
  return response.json();
}

export function useShopPages(filters: ShopFilters, initialFilters: ShopFilters, initialPage: ShopPageData) {
  const query = getQuery(filters);
  const initialQuery = getQuery(initialFilters);
  const [results, setResults] = useState({ query: initialQuery, page: initialPage });
  const [failure, setFailure] = useState<{ query: string; firstPage: boolean } | null>(null);
  const [retry, setRetry] = useState(0);
  const changed = useRef(false);
  const requests = useRef<{
    query: string;
    controller: AbortController;
    ready: boolean;
    loadingMore: boolean;
  } | null>(null);
  const [loadingQuery, setLoadingQuery] = useState<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const shouldFetch = changed.current || query !== initialQuery || retry > 0;
    const request = { query, controller, ready: !shouldFetch, loadingMore: false };
    requests.current = request;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (shouldFetch) {
      changed.current = true;
      timer = setTimeout(async () => {
        try {
          const page = await fetchPage(query, controller.signal);
          if (!controller.signal.aborted) {
            request.ready = true;
            setResults({ query, page });
            setFailure(null);
          }
        } catch {
          if (!controller.signal.aborted) setFailure({ query, firstPage: true });
        }
      }, 200);
    }

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, initialQuery, retry]);

  const error = failure?.query === query;
  const page = results.query === query && !(error && failure.firstPage) ? results.page : null;
  const loadingMore = loadingQuery !== null && !loadingQuery.signal.aborted;

  const loadMore = useCallback(async () => {
    const request = requests.current;
    if (!page?.next || !request?.ready || request.query !== query || request.loadingMore) return;

    request.loadingMore = true;
    setLoadingQuery(request.controller);
    setFailure(null);
    const { signal } = request.controller;
    const params = new URLSearchParams(query);
    params.set("after", page.next.after);
    params.set("offset", String(page.next.offset));

    try {
      const nextPage = await fetchPage(params.toString(), signal);
      if (signal.aborted) return;
      setResults((current) => {
        const seen = new Set(current.page.products.map(({ id }) => id));
        return {
          query,
          page: {
            ...nextPage,
            products: [...current.page.products, ...nextPage.products.filter(({ id }) => !seen.has(id))],
          },
        };
      });
    } catch {
      if (!signal.aborted) setFailure({ query, firstPage: false });
    } finally {
      request.loadingMore = false;
      setLoadingQuery((current) => current === request.controller ? null : current);
    }
  }, [page, query]);

  return {
    page,
    error,
    loadingMore,
    loadMore,
    retryFirstPage: () => {
      setFailure(null);
      setRetry((attempt) => attempt + 1);
    },
  };
}
