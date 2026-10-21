import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { FetchLike } from "../src/openrouter/http.js";
import { exportProduct } from "../src/research/export.js";
import { select } from "../src/research/score.js";
import { normalize } from "../src/research/shopee.js";
import { DEFAULT_STORE, loadStore, markExported, upsert } from "../src/research/store.js";

export interface PickDeps {
  storePath?: string;
  samplesDir?: string;
  fetchImpl?: FetchLike;
  out?: (line: string) => void;
  now?: Date;
}

const USAGE = "usage: research:pick [--import <response.json>] [--top 10] [--cat <catId>] [--min-commission <THB>] [--export <id> [--force]]";

export async function main(argv: string[], deps: PickDeps = {}): Promise<number> {
  const out = deps.out ?? ((l: string) => console.log(l));
  const storePath = deps.storePath ?? DEFAULT_STORE;
  const { values } = parseArgs({
    args: argv.filter((a) => a !== "--"),
    options: {
      top: { type: "string", default: "10" },
      cat: { type: "string" },
      "min-commission": { type: "string" },
      import: { type: "string" },
      export: { type: "string" },
      force: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    out(USAGE);
    return 2;
  }
  const top = Number(values.top);
  if (!Number.isInteger(top) || top < 1) throw new Error(`bad --top ${values.top}`);
  const catId = values.cat === undefined ? undefined : Number(values.cat);
  if (catId !== undefined && !Number.isInteger(catId)) throw new Error(`bad --cat ${values.cat}`);
  const minCommissionTHB = values["min-commission"] === undefined ? undefined : Number(values["min-commission"]);
  if (minCommissionTHB !== undefined && !(minCommissionTHB >= 0)) throw new Error(`bad --min-commission ${values["min-commission"]}`);

  if (values.import) {
    const { products, skipped } = normalize(JSON.parse(await readFile(values.import, "utf8")), deps.now);
    const { added, updated } = await upsert(products, storePath, deps.now);
    out(`imported ${products.length} (added ${added}, updated ${updated}, skipped ${skipped})`);
  }

  const store = await loadStore(storePath);

  if (values.export) {
    const id = values.export.startsWith("shopee:") ? values.export : `shopee:${values.export}`;
    const p = store[id];
    if (!p) throw new Error(`unknown product ${id}; --import a response first`);
    const res = await exportProduct(p, { samplesDir: deps.samplesDir, fetchImpl: deps.fetchImpl, force: values.force });
    await markExported(id, storePath, deps.now);
    for (const s of res.skipped) out(`skipped image ${s}`);
    out(`exported ${id} -> ${res.dir} (${res.images.length} images)`);
    return 0;
  }

  const ranked = select(Object.values(store), { top, catId, minCommissionTHB, now: deps.now });
  if (!ranked.length) {
    out(Object.keys(store).length ? "no product passes the filters" : "store is empty; run with --import <response.json>");
    return values.import ? 0 : 1;
  }
  ranked.forEach((r, i) => {
    out(`${String(i + 1).padStart(2)}. ${r.product.id}  ${r.product.title}`);
    out(`    ฿${r.product.priceTHB ?? "?"}  score ${r.score.toFixed(1)}  ${r.reason}`);
  });
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e instanceof Error ? e.message : String(e));
      process.exit(1);
    },
  );
}
