import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { inspectPlayerIdentities, mergePlayerIdentities, planChecksum } from "./player-repair.js";

try {
  const { values } = parseArgs({
    options: {
      database: { type: "string" },
      report: { type: "string" },
      plan: { type: "string" },
      "plan-sha256": { type: "string" },
      apply: { type: "boolean", default: false },
    },
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
  });
  if (!values.database) throw new Error("--database is required");
  if (values.plan) {
    if (values.report) throw new Error("--report is only available for inspection");
    const content = readFileSync(values.plan, "utf8");
    const checksum = planChecksum(content);
    if (values["plan-sha256"] !== checksum) throw new Error("Plan SHA-256 mismatch or missing --plan-sha256");
    const result = mergePlayerIdentities(values.database, JSON.parse(content) as unknown, values.apply);
    console.log(JSON.stringify({ ...result, planSha256: checksum }));
  } else {
    if (values.apply || values["plan-sha256"]) throw new Error("--plan is required for a merge");
    const report = inspectPlayerIdentities(values.database);
    if (values.report) {
      writeFileSync(values.report, JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    }
    console.log(JSON.stringify({
      version: report.version,
      integrity: report.integrity,
      duplicateNameGroups: report.duplicates.length,
      duplicatePlayerIds: report.duplicates.reduce((sum, group) => sum + group.players.length, 0),
      conflictingGroups: report.duplicates.filter((group) => group.sharedSessionPairs.length > 0).length,
    }));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Player identity repair failed");
  process.exitCode = 1;
}
