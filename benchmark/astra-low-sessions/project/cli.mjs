import { readFileSync } from "node:fs";
import { report } from "./report.mjs";

const entries = JSON.parse(readFileSync(0, "utf8"));
console.log(JSON.stringify(report(entries)));
