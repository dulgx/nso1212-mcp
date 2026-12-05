import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { NsoClient } from "../src/client.js";
import { loadIndex, searchIndex } from "../src/catalog.js";
import { flatten, resolveSelections } from "../src/query.js";
import { createServer } from "../src/server.js";

const fx = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const metaEn = JSON.parse(fx("./px_meta/px/en/DT_NSO_0300_001V2.px.json"));
const dataEn = JSON.parse(fx("./px_data/px/en/DT_NSO_0300_001V2.px-038330-POST.json"));
const index = loadIndex();

test("search finds Mongolian inflected forms and English", () => {
  const mn = searchIndex(index, "хэрэглээний үнийн индекс аймгаар", { limit: 5 });
  assert.ok(mn.length > 0);
  assert.match(mn[0].mn, /ҮНИЙН ИНДЕКС/);
  const en = searchIndex(index, "unemployment", { limit: 5 });
  assert.ok(en.some((h) => /UNEMPLOY/i.test(h.en)));
  assert.equal(searchIndex(index, "DT_NSO_0300_001V2")[0].id, "DT_NSO_0300_001V2");
});

test("resolveSelections: labels over positional codes, latest:N, defaults", () => {
  const r = resolveSelections(metaEn, { Age: ["30"], Year: "latest:3" });
  const age = r.body.query.find((q) => q.code === "Нас")!;
  const ageVar = metaEn.variables.find((v: any) => v.code === "Нас");
  assert.equal(ageVar.valueTexts[ageVar.values.indexOf(age.selection.values[0])], "30");
  const year = r.body.query.find((q) => q.code === "Он")!;
  const yearVar = metaEn.variables.find((v: any) => v.code === "Он");
  const labels = year.selection.values.map((c: string) => yearVar.valueTexts[yearVar.values.indexOf(c)]);
  assert.deepEqual(labels, ["2025", "2024", "2023"]);
  assert.ok(r.notes.some((n) => n.includes("Total"))); // Sex defaulted to Total
  assert.equal(r.cells, 3);
  assert.throws(() => resolveSelections(metaEn, { Region: "x" }), /Unknown variable/);
  assert.throws(() => resolveSelections(metaEn, { Sex: "Robot" }), /not found/);
});

test("flatten labels keys and parses numbers", () => {
  const { rows, dims } = flatten(metaEn, dataEn);
  assert.deepEqual(dims, ["Sex", "Age", "Year"]);
  assert.equal(rows[0].Sex, "Total");
  assert.equal(typeof rows[0].value, "number");
});

test("end-to-end over MCP with mocked 1212.mn", async () => {
  const calls: string[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${decodeURIComponent(url)}`);
    const body = init?.method === "POST" ? dataEn : metaEn;
    return new Response("﻿" + JSON.stringify(body), { status: 200, headers: { "set-cookie": "rxid=abc; path=/" } });
  }) as typeof fetch;
  const nso = new NsoClient({ fetchImpl, minIntervalMs: 0 });
  const server = createServer(nso, index, "en");
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(b);

  const tools = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(tools, ["nso_get_table_info", "nso_list_sectors", "nso_query_table", "nso_search_tables"]);

  const info: any = await client.callTool({ name: "nso_get_table_info", arguments: { table_id: "DT_NSO_0300_001V2" } });
  assert.match(info.content[0].text, /## Year \[code: Он\] \(time\)/);

  const q: any = await client.callTool({
    name: "nso_query_table",
    arguments: { table_id: "DT_NSO_0300_001V2", selections: { Year: ["latest:2"] } },
  });
  assert.ok(!q.isError, q.content[0].text);
  assert.match(q.content[0].text, /Sex\tAge\tYear\tvalue/);
  assert.match(q.content[0].text, /CC BY 4.0/);
  assert.ok(calls.some((c) => c.startsWith("POST https://data.1212.mn/api/v1/en/NSO/Population, household/")));

  const big: any = await client.callTool({
    name: "nso_query_table",
    arguments: { table_id: "DT_NSO_0300_001V2", selections: { Age: "*", Year: "*" }, max_cells: 100 },
  });
  assert.equal(big.isError, true);
  assert.match(big.content[0].text, /cells/);
  await client.close();
});
