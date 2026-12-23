import { writeFileSync } from "node:fs";
import { ownParams, params } from "./params.js";
/** Flat JSON the Foundry scripts read with vm.parseJson*. Big numbers are decimal strings. params.own.json is for our own chain. */
const write = (name: string, value: object) =>
  writeFileSync(new URL(`../${name}`, import.meta.url), JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
write("params.json", params);
write("params.own.json", ownParams);
