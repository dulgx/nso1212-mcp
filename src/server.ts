import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { NsoClient, type Lang, type PxMeta } from "./client.js";
import { findTable, searchIndex, sectors, type TableEntry } from "./catalog.js";
import { flatten, isTimeVar, resolveSelections, toTsv } from "./query.js";

const ATTRIBUTION = "Эх сурвалж / Source: Үндэсний статистикийн хороо (NSO Mongolia), 1212.mn — CC BY 4.0";
const langSchema = z.enum(["mn", "en"]).optional().describe('Label language: "mn" (default) or "en"');

const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });
const fail = (s: string) => ({ content: [{ type: "text" as const, text: s }], isError: true });

export function createServer(client: NsoClient, index: TableEntry[], defaultLang: Lang = "mn") {
  const server = new McpServer({ name: "nso1212", version: "0.1.0" });

  async function locate(tableId: string, lang: Lang): Promise<{ path: string; file: string; entry?: TableEntry }> {
    const entry = findTable(index, tableId);
    if (entry) return { path: entry.path, file: entry.file, entry };
    // Table newer than the bundled catalogue: ask the live search service.
    const id = tableId.replace(/\.px$/i, "");
    const hits = await client.search(lang, id);
    const hit = hits.find((h) => h.id.replace(/\.px$/i, "").toUpperCase() === id.toUpperCase());
    if (!hit) throw new Error(`Table ${tableId} not found. Use nso_search_tables first.`);
    return { path: hit.path.replace(/^\/+|\/+$/g, ""), file: hit.id.endsWith(".px") ? hit.id : `${hit.id}.px` };
  }

  server.registerTool(
    "nso_search_tables",
    {
      title: "Search NSO tables",
      description:
        "Search ~1,450 official statistics tables of Mongolia (1212.mn) by keyword in Mongolian or English " +
        "(e.g. 'ажилгүйдэл аймгаар', 'consumer price index', 'мал'). Returns table ids, titles, period coverage. " +
        "Always start here, then call nso_get_table_info before querying.",
      inputSchema: {
        query: z.string().min(1).describe("Keywords or an exact table id like DT_NSO_0300_001V2"),
        sector: z.string().optional().describe("Optional folder filter, e.g. 'Regional development', 'Labour'"),
        limit: z.number().int().min(1).max(50).optional().describe("Max results (default 15)"),
        live: z.boolean().optional().describe("Also query the live 1212.mn search (finds tables newer than the bundled catalogue)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ query, sector, limit, live }) => {
      const hits = searchIndex(index, query, { sector, limit });
      const lines = hits.map(
        (h) => `- ${h.id} | ${h.mn} | ${h.en} | ${h.from} → ${h.to} | ${h.path}`,
      );
      let extra = "";
      if (live) {
        try {
          const known = new Set(hits.map((h) => h.id.toUpperCase()));
          const remote = (await client.search(defaultLang, query))
            .filter((r) => !known.has(r.id.replace(/\.px$/i, "").toUpperCase()))
            .slice(0, limit ?? 15);
          if (remote.length) {
            extra = "\n\nLive search (not in bundled catalogue):\n" +
              remote.map((r) => `- ${r.id.replace(/\.px$/i, "")} | ${r.title} | ${r.path}`).join("\n");
          }
        } catch (e) {
          extra = `\n\n(Live search failed: ${(e as Error).message})`;
        }
      }
      if (!lines.length && !extra) {
        return text(`No tables matched "${query}". Try fewer or broader words, the other language, or live: true.`);
      }
      return text(`id | монгол нэр | English title | period | folder\n${lines.join("\n")}${extra}`);
    },
  );

  server.registerTool(
    "nso_list_sectors",
    {
      title: "List NSO folders",
      description: "List all statistics folders (sectors/sub-sectors) with table counts, to browse when keywords fail.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => text(sectors(index).map(([p, n]) => `${p} (${n})`).join("\n")),
  );

  server.registerTool(
    "nso_get_table_info",
    {
      title: "Describe an NSO table",
      description:
        "Fetch a table's dimensions (variables) and their allowed values. Use the labels shown here as " +
        "selection values in nso_query_table. Long value lists are truncated; pass value_filter to find specific values.",
      inputSchema: {
        table_id: z.string().describe("Table id, e.g. DT_NSO_0400_001V1"),
        lang: langSchema,
        value_filter: z.string().optional().describe("Only list values whose label contains this text (e.g. 'Дархан')"),
        max_values: z.number().int().min(5).max(500).optional().describe("Max values listed per variable (default 40)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ table_id, lang, value_filter, max_values }) => {
      const l = lang ?? defaultLang;
      try {
        const loc = await locate(table_id, l);
        const meta = await client.meta(l, loc.path, loc.file);
        const max = max_values ?? 40;
        const f = value_filter?.toLowerCase();
        const parts = meta.variables.map((v) => {
          let idx = v.valueTexts.map((_, i) => i);
          if (f) idx = idx.filter((i) => v.valueTexts[i].toLowerCase().includes(f));
          const shown = idx.slice(0, max).map((i) => v.valueTexts[i]);
          const more = idx.length > max ? ` … (+${idx.length - max} more)` : "";
          const flags = [isTimeVar(v) ? "time" : "", v.elimination ? "optional" : ""].filter(Boolean).join(", ");
          return `## ${v.text} [code: ${v.code}]${flags ? ` (${flags})` : ""} — ${v.values.length} values\n${shown.join(" | ")}${more}`;
        });
        const head = `# ${meta.title}\nid: ${table_id}` +
          (loc.entry ? `\nperiod: ${loc.entry.from} → ${loc.entry.to}\nupdated (catalogue): ${loc.entry.updated}` : "");
        return text(`${head}\n\n${parts.join("\n\n")}\n\n${ATTRIBUTION}`);
      } catch (e) {
        return fail(`Failed to get table info: ${(e as Error).message}`);
      }
    },
  );

  server.registerTool(
    "nso_query_table",
    {
      title: "Query NSO table data",
      description:
        "Fetch data from a 1212.mn table. `selections` maps a variable (its label or code) to a list of value labels. " +
        'Special values: "*" = all, "latest:N" = most recent N periods. Unspecified variables default to the total ' +
        "(or latest 5 periods for time). Returns tab-separated rows; empty values are missing/confidential cells.",
      inputSchema: {
        table_id: z.string(),
        selections: z
          .record(z.string(), z.union([z.string(), z.array(z.string())]))
          .optional()
          .describe('e.g. {"Он": ["latest:10"], "Аймаг": ["Дархан-Уул", "Орхон"]}'),
        lang: langSchema,
        max_cells: z.number().int().min(1).max(20000).optional().describe("Refuse queries larger than this (default 3000)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ table_id, selections, lang, max_cells }) => {
      const l = lang ?? defaultLang;
      try {
        const loc = await locate(table_id, l);
        const meta: PxMeta = await client.meta(l, loc.path, loc.file);
        const resolved = resolveSelections(meta, selections ?? {});
        const limit = max_cells ?? 3000;
        if (resolved.cells > limit) {
          return fail(
            `Query would return ${resolved.cells} cells (limit ${limit}). Narrow the selection ` +
              `(fewer periods/regions) or raise max_cells.`,
          );
        }
        const res = await client.data(l, loc.path, loc.file, resolved.body);
        const { rows, dims, valueCols } = flatten(meta, res);
        const updated = res.metadata?.[0]?.updated;
        const header = [
          `# ${meta.title}`,
          `id: ${table_id} | rows: ${rows.length}${updated ? ` | updated: ${updated}` : ""}`,
          ...resolved.notes.map((n) => `note: ${n}`),
        ].join("\n");
        return {
          content: [{ type: "text" as const, text: `${header}\n\n${toTsv(rows, [...dims, ...valueCols])}\n\n${ATTRIBUTION}` }],
          structuredContent: { table_id, title: meta.title, updated: updated ?? null, rows },
        };
      } catch (e) {
        return fail(`Query failed: ${(e as Error).message}`);
      }
    },
  );

  return server;
}
