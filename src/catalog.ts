import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface TableEntry {
  id: string;
  file: string;
  path: string;
  en: string;
  mn: string;
  from: string;
  to: string;
  updated: string;
}

const here = dirname(fileURLToPath(import.meta.url));

export function loadIndex(file = process.env.NSO_INDEX_PATH ?? join(here, "..", "data", "index.json")): TableEntry[] {
  return JSON.parse(readFileSync(file, "utf8")) as TableEntry[];
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[ё]/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const tokens = (s: string) => norm(s).split(" ").filter((t) => t.length > 1);

// Mongolian is agglutinative ("аймаг" / "аймгаар" / "аймгийн"), so beyond exact
// substring hits we also accept a shared stem of the first 4+ letters.
function tokenScore(q: string, words: string[], hay: string): number {
  if (hay.includes(q)) return words.includes(q) ? 3 : 2;
  if (q.length >= 5) {
    const stem = q.slice(0, Math.max(4, q.length - 3));
    if (words.some((w) => w.startsWith(stem))) return 1;
  }
  return 0;
}

export interface SearchHit extends TableEntry {
  score: number;
}

export function searchIndex(
  index: TableEntry[],
  query: string,
  opts: { sector?: string; limit?: number; updatedOnly?: boolean } = {},
): SearchHit[] {
  const qs = tokens(query);
  const idQuery = query.trim().toUpperCase();
  const sector = opts.sector ? norm(opts.sector) : undefined;
  const hits: SearchHit[] = [];
  for (const t of index) {
    if (sector && !norm(t.path).includes(sector)) continue;
    if (t.id.toUpperCase() === idQuery) {
      hits.push({ ...t, score: 1000 });
      continue;
    }
    const hay = norm(`${t.en} ${t.mn} ${t.path} ${t.id}`);
    const words = hay.split(" ");
    let score = 0;
    let matched = 0;
    for (const q of qs) {
      const s = tokenScore(q, words, hay);
      if (s > 0) matched++;
      score += s;
    }
    if (qs.length && matched === 0) continue;
    // Prefer tables matching every term, then fresher ones.
    score += matched === qs.length ? 5 : 0;
    hits.push({ ...t, score });
  }
  hits.sort((a, b) => b.score - a.score || b.to.localeCompare(a.to));
  // The same table can be listed under several folders; show it once.
  const seen = new Set<string>();
  return hits.filter((h) => !seen.has(h.id) && seen.add(h.id)).slice(0, opts.limit ?? 15);
}

export function findTable(index: TableEntry[], id: string): TableEntry | undefined {
  const key = id.trim().replace(/\.px$/i, "").toUpperCase();
  return index.find((t) => t.id.toUpperCase() === key);
}

export function sectors(index: TableEntry[]) {
  const counts = new Map<string, number>();
  for (const t of index) counts.set(t.path, (counts.get(t.path) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}
