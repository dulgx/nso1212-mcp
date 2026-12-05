import type { PxDataResponse, PxMeta, PxVariable } from "./client.js";

const TIME_WORDS = /^(year|month|quarter|period|week|date|он|сар|улирал|хугацаа|огноо|7 хоног|долоо хоног)/i;
const TOTAL_WORDS = /^(total|all|бүгд|улсын дүн|нийт|бүх|дүн|монгол улс)$/i;
// PxWeb placeholders for missing / confidential cells.
const MISSING = new Set(["..", "...", "-", ".", "", "x", "X", ":"]);

export function isTimeVar(v: PxVariable): boolean {
  return v.time === true || TIME_WORDS.test(v.text.trim()) || TIME_WORDS.test(v.code.trim());
}

const lc = (s: string) => s.trim().toLowerCase();

export function findVariable(meta: PxMeta, key: string): PxVariable | undefined {
  const k = lc(key);
  return meta.variables.find((v) => lc(v.code) === k) ?? meta.variables.find((v) => lc(v.text) === k);
}

// Sortable key for period labels such as "2025", "2025-03", "2025-1", "2025 I улирал".
function periodKey(label: string): string {
  const m = label.match(/(\d{4})(?:\D+(\d{1,2}))?/);
  if (!m) return label;
  return `${m[1]}-${(m[2] ?? "0").padStart(2, "0")}`;
}

export type SelectionInput = Record<string, string[] | string>;

export interface Resolved {
  body: { query: { code: string; selection: { filter: string; values: string[] } }[]; response: { format: "json" } };
  notes: string[];
  cells: number;
}

/**
 * Turn a friendly selection ({"Year": ["latest:5"], "Aimag": ["Дархан-Уул"]})
 * into a PxWeb query. Keys may be variable codes or display texts; values may be
 * codes or labels. Special values: "*" (all), "latest:N" (most recent N periods).
 * Unselected variables get a sensible default, reported in `notes`.
 */
export function resolveSelections(meta: PxMeta, input: SelectionInput = {}): Resolved {
  const notes: string[] = [];
  const chosen = new Map<string, string[]>();

  for (const [key, raw] of Object.entries(input)) {
    const v = findVariable(meta, key);
    if (!v) {
      throw new Error(
        `Unknown variable "${key}". Available: ${meta.variables.map((x) => `${x.text} (code: ${x.code})`).join(", ")}`,
      );
    }
    const wanted = (Array.isArray(raw) ? raw : [raw]).map(String);
    chosen.set(v.code, resolveValues(v, wanted));
  }

  for (const v of meta.variables) {
    if (chosen.has(v.code)) continue;
    if (isTimeVar(v)) {
      const vals = latest(v, 5);
      chosen.set(v.code, vals);
      notes.push(`${v.text}: not specified, used latest ${vals.length} periods`);
      continue;
    }
    const totalIdx = v.valueTexts.findIndex((t) => TOTAL_WORDS.test(t.trim()));
    if (totalIdx >= 0) {
      chosen.set(v.code, [v.values[totalIdx]]);
      notes.push(`${v.text}: not specified, used "${v.valueTexts[totalIdx]}"`);
    } else if (v.elimination) {
      notes.push(`${v.text}: not specified, eliminated (aggregated by server)`);
    } else if (v.values.length <= 25) {
      chosen.set(v.code, [...v.values]);
      notes.push(`${v.text}: not specified, used all ${v.values.length} values`);
    } else {
      chosen.set(v.code, [v.values[0]]);
      notes.push(`${v.text}: not specified, used first value "${v.valueTexts[0]}" (${v.values.length} available)`);
    }
  }

  let cells = 1;
  const query = meta.variables
    .filter((v) => chosen.has(v.code))
    .map((v) => {
      const values = chosen.get(v.code)!;
      cells *= values.length;
      return { code: v.code, selection: { filter: "item", values } };
    });
  return { body: { query, response: { format: "json" } }, notes, cells };
}

function latest(v: PxVariable, n: number): string[] {
  const order = v.values
    .map((code, i) => ({ code, key: periodKey(v.valueTexts[i] ?? code) }))
    .sort((a, b) => b.key.localeCompare(a.key));
  return order.slice(0, Math.max(1, n)).map((x) => x.code);
}

function resolveValues(v: PxVariable, wanted: string[]): string[] {
  const out: string[] = [];
  for (const w of wanted) {
    const s = w.trim();
    if (s === "*") return [...v.values];
    const lm = s.match(/^latest:(\d+)$/i);
    if (lm) {
      out.push(...latest(v, Number(lm[1])));
      continue;
    }
    // Labels win over codes: NSO codes are often positional ("0" = Total, "1" = age 0).
    let i = v.valueTexts.findIndex((t) => lc(t) === lc(s));
    if (i < 0) i = v.values.indexOf(s);
    if (i < 0) {
      // Loose match on labels ("Дархан" -> "Дархан-Уул") only when unambiguous.
      const loose = v.valueTexts.map((t, j) => (lc(t).includes(lc(s)) ? j : -1)).filter((j) => j >= 0);
      if (loose.length === 1) i = loose[0];
      else if (loose.length > 1) {
        throw new Error(
          `"${s}" is ambiguous for ${v.text}: ${loose.slice(0, 10).map((j) => v.valueTexts[j]).join(", ")}`,
        );
      }
    }
    if (i < 0) {
      const sample = v.valueTexts.slice(0, 15).join(", ");
      throw new Error(`Value "${s}" not found in ${v.text}. Examples: ${sample}${v.values.length > 15 ? ", ..." : ""}`);
    }
    out.push(v.values[i]);
  }
  return [...new Set(out)];
}

export interface Row {
  [label: string]: string | number | null;
}

/** Convert a PxWeb JSON response into rows labelled with human-readable value texts. */
export function flatten(meta: PxMeta, res: PxDataResponse): { rows: Row[]; dims: string[]; valueCols: string[] } {
  const dimCols = res.columns.filter((c) => c.type === "d" || c.type === "t");
  const valCols = res.columns.filter((c) => c.type === "c");
  const lookups = dimCols.map((c) => {
    const v = meta.variables.find((x) => x.code === c.code);
    const map = new Map<string, string>();
    v?.values.forEach((code, i) => map.set(code, v.valueTexts[i] ?? code));
    return { name: v?.text ?? c.text, map };
  });
  const valueNames = valCols.length === 1 ? ["value"] : valCols.map((c) => c.text);
  const rows = res.data.map((d) => {
    const row: Row = {};
    lookups.forEach((l, i) => (row[l.name] = l.map.get(d.key[i]) ?? d.key[i]));
    d.values.forEach((raw, i) => {
      const s = raw.trim();
      const n = Number(s.replace(/\s/g, ""));
      row[valueNames[i] ?? `value${i + 1}`] = MISSING.has(s) || Number.isNaN(n) ? null : n;
    });
    return row;
  });
  return { rows, dims: lookups.map((l) => l.name), valueCols: valueNames };
}

export function toTsv(rows: Row[], cols: string[]): string {
  const esc = (x: unknown) => (x === null || x === undefined ? "" : String(x).replace(/[\t\n]/g, " "));
  return [cols.join("\t"), ...rows.map((r) => cols.map((c) => esc(r[c])).join("\t"))].join("\n");
}
