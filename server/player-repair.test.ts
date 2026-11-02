import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import type { Session } from "../shared/types.js";
import { buildAnalytics } from "./analytics.js";
import {
  inspectPlayerIdentities,
  mergePlayerIdentities,
  parsePlayerMergePlan,
  planChecksum,
  type PlayerMergePlan,
} from "./player-repair.js";
import { PlayerIdentityConflictError, SessionConflictError, SessionRepository } from "./storage.js";

const directories: string[] = [];
afterEach(() => {
  directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true }));
});

const createSession = (id: string, playerId: string, name: string, scores: number[]): Session => ({
  id,
  createdAt: `2026-08-0${id === "first" ? 1 : 2}T00:00:00.000Z`,
  players: [{ id: playerId, name }, ...["b", "c", "d"].map((id) => ({ id, name: id }))],
  hands: [{
    id: `${id}-hand`,
    createdAt: "2026-08-02T00:00:00.000Z",
    seats: scores.map((score, index) => ({ playerId: [playerId, "b", "c", "d"][index]!, score })),
  }],
});

const fixture = () => {
  const directory = mkdtempSync(path.join(tmpdir(), "mjscore-player-repair-"));
  directories.push(directory);
  const databasePath = path.join(directory, "mjscore.sqlite");
  const repository = new SessionRepository(databasePath);
  try {
    repository.saveActiveSession(createSession("first", "a", "Alice", [40000, 30000, 20000, 10000]), 0);
    repository.saveActiveSession(createSession("second", "old-a", "Legacy", [10000, 40000, 30000, 20000]), 1);
    repository.finalizeActiveSession("second", 2);
  } finally {
    repository.close();
  }
  const db = new DatabaseSync(databasePath);
  try {
    // Reproduce a pre-fix database containing separate identities for the same person.
    db.prepare("UPDATE players SET current_name = ? WHERE id = ?").run(" ＡＬＩＣＥ ", "old-a");
    db.prepare("UPDATE session_players SET display_name = ? WHERE player_id = ?").run("Alice", "old-a");
  } finally {
    db.close();
  }
  const plan: PlayerMergePlan = {
    format: 1, baseVersion: 3, sourcePlayerId: "old-a", targetPlayerId: "a",
    maxSessions: 1, maxHandResults: 1,
  };
  return { directory, databasePath, plan };
};

const snapshot = (databasePath: string): string => {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    return JSON.stringify(["metadata", "players", "sessions", "session_players", "hands", "hand_results", "seasons"]
      .map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
  } finally {
    db.close();
  }
};

describe("player identity repair", () => {
  it("finds duplicate identities without modifying data or opening a missing database", () => {
    const { databasePath, directory } = fixture();
    const before = snapshot(databasePath);
    const report = inspectPlayerIdentities(databasePath);
    expect(report).toMatchObject({ version: 3, integrity: "ok" });
    expect(report.duplicates).toHaveLength(1);
    expect(report.duplicates[0]?.players).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "a", sessions: 1, handResults: 1, finalizedHands: 1 }),
      expect.objectContaining({ id: "old-a", sessions: 1, handResults: 1, finalizedHands: 1 }),
    ]));
    expect(snapshot(databasePath)).toBe(before);
    expect(() => inspectPlayerIdentities(path.join(directory, "missing.sqlite"))).toThrow("does not exist");
  });

  it("rolls back a full dry run, then combines rankings, records and head-to-head results", () => {
    const { databasePath, plan } = fixture();
    const before = snapshot(databasePath);
    const repository = new SessionRepository(databasePath);
    try {
      const beforeAnalytics = buildAnalytics(repository.listFinalizedSessions(null, null));
      expect(beforeAnalytics.players.filter((player) => player.name === "Alice")).toHaveLength(2);
      expect(mergePlayerIdentities(databasePath, plan)).toEqual({ status: "dry-run", version: 3, sessions: 1, handResults: 1 });
      expect(snapshot(databasePath)).toBe(before);
      expect(mergePlayerIdentities(databasePath, plan, true)).toEqual({ status: "applied", version: 4, sessions: 1, handResults: 1 });
      const result = buildAnalytics(repository.listFinalizedSessions(null, null));
      expect(result.players.filter((player) => player.name === "Alice")).toEqual([
        expect.objectContaining({ playerId: "a", hands: 2, totalPoint: 10, rankCounts: [1, 0, 0, 1] }),
      ]);
      expect(result.records.find((record) => record.playerId === "a")).toMatchObject({
        highestScore: 40000, lowestScore: 10000, bestPoint: 60, worstPoint: -50,
      });
      expect(result.headToHead.find((pair) => pair.playerAId === "a" && pair.playerBId === "b"))
        .toMatchObject({ sharedHands: 2, playerAHigher: 1, playerBHigher: 1 });
      expect(result.sessions).toBe(beforeAnalytics.sessions);
      expect(result.hands).toBe(beforeAnalytics.hands);
      expect(result.players.reduce((sum, player) => sum + player.hands, 0)).toBe(8);
      expect(repository.listAllPlayers().map((player) => player.id)).not.toContain("old-a");
      expect(inspectPlayerIdentities(databasePath).duplicates).toEqual([]);
      const after = snapshot(databasePath);
      expect(mergePlayerIdentities(databasePath, plan, true).status).toBe("already-merged");
      expect(snapshot(databasePath)).toBe(after);
      expect(buildAnalytics(repository.listFinalizedSessions("2026-08-02", "2026-08-02"))
        .players.find((player) => player.playerId === "a")).toMatchObject({ hands: 1, totalPoint: -50 });
    } finally {
      repository.close();
    }
  });

  it("updates active and excluded history and rejects stale saves without resurrecting retired IDs", () => {
    const { databasePath, plan } = fixture();
    const repository = new SessionRepository(databasePath);
    try {
      repository.voidSession("first", 3);
      const active = repository.reopenSession("second", 4);
      mergePlayerIdentities(databasePath, { ...plan, baseVersion: 5 }, true);
      expect(repository.readEnvelope().session?.players[0]?.id).toBe("a");
      expect(repository.readSessionDetail("first")?.summary.status).toBe("voided");
      expect(() => repository.saveActiveSession(active.session, 5)).toThrow(SessionConflictError);
      const saved = repository.saveActiveSession(active.session, 6);
      expect(saved.session?.players[0]?.id).toBe("a");
      expect(repository.listAllPlayers()).toHaveLength(4);
      const renamed = { ...active.session!, players: active.session!.players.map((player) =>
        player.id === "old-a" ? { ...player, name: "Another person" } : player,
      ) };
      expect(() => repository.saveActiveSession(renamed, 7)).toThrow(PlayerIdentityConflictError);
      expect(repository.readEnvelope()).toEqual(saved);
    } finally {
      repository.close();
    }
  });

  it.each([
    { changes: { baseVersion: 2 }, message: "version changed" },
    { changes: { maxSessions: 0 }, message: "row limits" },
    { changes: { maxHandResults: 0 }, message: "row limits" },
    { changes: { targetPlayerId: "b" }, message: "names differ" },
    { changes: { targetPlayerId: "missing" }, message: "not found" },
  ])("rejects an unsafe plan: $message", ({ changes, message }) => {
    const { databasePath, plan } = fixture();
    const before = snapshot(databasePath);
    expect(() => mergePlayerIdentities(databasePath, { ...plan, ...changes }, true)).toThrow(message);
    expect(snapshot(databasePath)).toBe(before);
  });

  it("refuses same-name identities that appear in one roster, even if they did not play together", () => {
    const { databasePath, plan } = fixture();
    const db = new DatabaseSync(databasePath);
    try {
      db.prepare("INSERT INTO session_players(session_id, player_id, display_name, position) VALUES (?, ?, ?, ?)")
        .run("first", "old-a", "Alice", 4);
    } finally {
      db.close();
    }
    expect(inspectPlayerIdentities(databasePath).duplicates[0]?.sharedSessionPairs).toHaveLength(1);
    const before = snapshot(databasePath);
    expect(() => mergePlayerIdentities(databasePath, { ...plan, maxSessions: 2 }, true)).toThrow("share a table");
    expect(snapshot(databasePath)).toBe(before);
  });

  it("rolls back if a write fails after identity references have changed", () => {
    const { databasePath, plan } = fixture();
    const db = new DatabaseSync(databasePath);
    try {
      db.exec("CREATE TRIGGER fail_merge BEFORE UPDATE ON metadata BEGIN SELECT RAISE(ABORT, 'test failure'); END");
    } finally {
      db.close();
    }
    const before = snapshot(databasePath);
    expect(() => mergePlayerIdentities(databasePath, plan, true)).toThrow("test failure");
    expect(snapshot(databasePath)).toBe(before);
  });

  it("refuses a database with an invalid hand roster", () => {
    const { databasePath, plan } = fixture();
    const db = new DatabaseSync(databasePath);
    try {
      db.prepare("DELETE FROM session_players WHERE session_id = ? AND player_id = ?").run("second", "old-a");
    } finally {
      db.close();
    }
    const before = snapshot(databasePath);
    expect(() => mergePlayerIdentities(databasePath, plan, true)).toThrow("Invalid hand or roster");
    expect(snapshot(databasePath)).toBe(before);
  });

  it("rolls back if scores are changed by an unexpected database trigger", () => {
    const { databasePath, plan } = fixture();
    const db = new DatabaseSync(databasePath);
    try {
      db.exec(`CREATE TRIGGER alter_score AFTER UPDATE OF player_id ON hand_results
        BEGIN UPDATE hand_results SET score = score + 100 WHERE hand_id = NEW.hand_id; END`);
    } finally {
      db.close();
    }
    const before = snapshot(databasePath);
    expect(() => mergePlayerIdentities(databasePath, plan, true)).toThrow("Merge invariants failed");
    expect(snapshot(databasePath)).toBe(before);
  });

  it("repairs references in excluded tables without including those scores in analytics", () => {
    const { databasePath, plan } = fixture();
    const repository = new SessionRepository(databasePath);
    try {
      repository.voidSession("second", 3);
      mergePlayerIdentities(databasePath, { ...plan, baseVersion: 4 }, true);
      expect(repository.readSessionDetail("second")?.summary.status).toBe("voided");
      expect(repository.readSession("second")?.hands[0]?.seats[0]?.playerId).toBe("a");
      expect(buildAnalytics(repository.listFinalizedSessions(null, null)).players
        .find((player) => player.playerId === "a")).toMatchObject({ hands: 1, totalPoint: 60 });
    } finally {
      repository.close();
    }
  });

  it.each([
    null, {}, { format: 1, baseVersion: -1 },
    { format: 1, baseVersion: 0, sourcePlayerId: "a", targetPlayerId: "a", maxSessions: 1, maxHandResults: 1 },
  ])("rejects malformed input", (input) => {
    expect(() => parsePlayerMergePlan(input)).toThrow("Invalid player merge plan");
  });

  it("keeps CLI output anonymous, protects the report, and requires the exact plan checksum", () => {
    const { databasePath, directory, plan } = fixture();
    const reportPath = path.join(directory, "report.json");
    const planPath = path.join(directory, "plan.json");
    const content = JSON.stringify(plan);
    writeFileSync(planPath, content);
    const run = (args: string[]) => spawnSync(process.execPath, [
      "--import", "tsx", fileURLToPath(new URL("./repair-players.ts", import.meta.url)),
      "--database", databasePath, ...args,
    ], { encoding: "utf8" });
    const inspection = run(["--report", reportPath]);
    expect(inspection.status, inspection.stderr).toBe(0);
    expect(JSON.parse(inspection.stdout)).toMatchObject({ duplicateNameGroups: 1, duplicatePlayerIds: 2 });
    expect(inspection.stdout).not.toContain("Alice");
    expect(statSync(reportPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(reportPath, "utf8")).duplicates).toHaveLength(1);
    expect(run(["--report", reportPath]).status).toBe(1);
    const before = snapshot(databasePath);
    expect(run(["--plan", planPath, "--apply"]).status).toBe(1);
    expect(run(["--plan", planPath, "--plan-sha256", "wrong", "--apply"]).status).toBe(1);
    const dryRun = run(["--plan", planPath, "--plan-sha256", planChecksum(content)]);
    expect(dryRun.status, dryRun.stderr).toBe(0);
    expect(JSON.parse(dryRun.stdout).status).toBe("dry-run");
    expect(snapshot(databasePath)).toBe(before);
    const apply = run(["--plan", planPath, "--plan-sha256", planChecksum(content), "--apply"]);
    expect(apply.status, apply.stderr).toBe(0);
    expect(JSON.parse(apply.stdout).status).toBe("applied");
  });
});
