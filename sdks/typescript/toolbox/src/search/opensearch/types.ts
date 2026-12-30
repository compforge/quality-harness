export type SearchQuery = Record<string, unknown>;
export type SearchResult = Record<string, unknown>;

/** Engine-neutral operations used by collect domains. */
export interface SearchEngine {
  count(index: string, query: SearchQuery, signal?: AbortSignal): Promise<number>;
  search(index: string, body: SearchQuery, signal?: AbortSignal): Promise<SearchResult>;
  close?(): Promise<void>;
}
