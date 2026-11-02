import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { normalizePlayerName } from "../shared/playerIdentity.js";

export type PlayerMergePlan = {
  format: 1;
  baseVersion: number;
  sourcePlayerId: string;
  targetPlayerId: string;
  maxSessions: number;
  maxHandResults: number;
};

const integer = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export const parsePlayerMergePlan = (value: unknown): PlayerMergePlan => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid player merge plan");
  }
  const plan = value as Record<string, unknown>;
  const validId = (id: unknown): id is string =>
    typeof id === "string" && id.length > 0 && id.length <= 200;
  if (
    plan.format !== 1 || !integer(plan.baseVersion) ||
    !validId(plan.sourcePlayerId) || !validId(plan.targetPlayerId) ||
    plan.sourcePlayerId === plan.targetPlayerId ||
    !integer(plan.maxSessions) || !integer(plan.maxHandResults)
  ) {
    throw new Error("Invalid player merge plan");
  }
  return {
    format: 1,
    baseVersion: plan.baseVersion,
    sourcePlayerId: plan.sourcePlayerId,
    targetPlayerId: plan.targetPlayerId,
    maxSessions: plan.maxSessions,
    maxHandResults: plan.maxHandResults,
  };
};

export const planChecksum = (content: string): string =>
  createHash("sha256").update(content).digest("hex");

const openDatabase = (databasePath: string, readOnly: boolean): DatabaseSync => {
  if (!existsSync(databasePath)) throw new Error("Database does not exist");
  const db = new DatabaseSync(databasePath, { readOnly });
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
};

const readVersion = (db: DatabaseSync): number => {
  const schema = db.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get();
  if (schema?.value !== "2") throw new Error("Unsupported database schema version");
  const row = db.prepare("SELECT value FROM metadata WHERE key = 'global_version'").get();
  const version = typeof row?.value === "string" ? Number(row.value) : NaN;
  if (!integer(version)) throw new Error("Invalid database version");
  return version;
};

const checkIntegrity = (db: DatabaseSync): void => {
  const checks = db.prepare("PRAGMA quick_check").all();
  if (checks.length !== 1 || checks[0]?.quick_check !== "ok") {
    throw new Error("SQLite quick_check failed");
  }
  if (db.prepare("PRAGMA foreign_key_check").all().length > 0) {
    throw new Error("SQLite foreign_key_check failed");
  }
  const invalid = db.prepare(`
    SELECT 1 FROM hand_results r JOIN hands h ON h.id = r.hand_id
    LEFT JOIN session_players p ON p.session_id = h.session_id AND p.player_id = r.player_id
    WHERE p.player_id IS NULL LIMIT 1
  `).get();
  const invalidHand = db.prepare(`
    SELECT h.id FROM hands h LEFT JOIN hand_results r ON r.hand_id = h.id
    GROUP BY h.id HAVING COUNT(r.player_id) != 4 LIMIT 1
  `).get();
  if (invalid || invalidHand) throw new Error("Invalid hand or roster references");
};

type PlayerUsage = {
  id: string;
  name: string;
  active: boolean;
  sessions: number;
  handResults: number;
  finalizedHands: number;
};

const readPlayers = (db: DatabaseSync): PlayerUsage[] =>
  db.prepare(`
    SELECT p.id, p.current_name, p.active,
      (SELECT COUNT(*) FROM session_players WHERE player_id = p.id) AS sessions,
      (SELECT COUNT(*) FROM hand_results WHERE player_id = p.id) AS hand_results,
      (SELECT COUNT(*) FROM hand_results r JOIN hands h ON h.id = r.hand_id
       JOIN sessions s ON s.id = h.session_id
       WHERE r.player_id = p.id AND h.voided_at IS NULL AND s.status = 'finalized') AS finalized_hands
    FROM players p ORDER BY p.created_at, p.id
  `).all().map((row) => {
    if (
      typeof row.id !== "string" || typeof row.current_name !== "string" ||
      !integer(row.sessions) || !integer(row.hand_results) || !integer(row.finalized_hands)
    ) throw new Error("Invalid player catalog");
    return {
      id: row.id,
      name: row.current_name,
      active: row.active === 1,
      sessions: row.sessions,
      handResults: row.hand_results,
      finalizedHands: row.finalized_hands,
    };
  });

const sharedSessions = (db: DatabaseSync, sourceId: string, targetId: string): number => {
  const row = db.prepare(`
    SELECT COUNT(*) AS count FROM session_players a JOIN session_players b
    ON a.session_id = b.session_id WHERE a.player_id = ? AND b.player_id = ?
  `).get(sourceId, targetId);
  if (!integer(row?.count)) throw new Error("Invalid session count");
  return row.count;
};

export const inspectPlayerIdentities = (databasePath: string) => {
  const db = openDatabase(databasePath, true);
  try {
    db.exec("BEGIN");
    const version = readVersion(db);
    checkIntegrity(db);
    const groups = new Map<string, PlayerUsage[]>();
    for (const player of readPlayers(db).filter((player) => player.active)) {
      const name = normalizePlayerName(player.name);
      const group = groups.get(name) ?? [];
      group.push(player);
      groups.set(name, group);
    }
    const duplicates = [...groups.values()].filter((group) => group.length > 1).map((players) => ({
      players,
      sharedSessionPairs: players.flatMap((source, index) =>
        players.slice(index + 1).flatMap((target) => {
          const sessions = sharedSessions(db, source.id, target.id);
          return sessions > 0 ? [{ sourceId: source.id, targetId: target.id, sessions }] : [];
        }),
      ),
    }));
    return { version, integrity: "ok" as const, duplicates };
  } finally {
    db.close();
  }
};

// Identity references may change; all game data, ordering and table states must stay identical.
const gameFingerprint = (db: DatabaseSync): string => {
  const hash = createHash("sha256");
  for (const sql of [
    "SELECT id, day, label, status, ruleset_json, created_at, finalized_at, voided_at FROM sessions ORDER BY id",
    "SELECT * FROM hands ORDER BY id",
    "SELECT hand_id, seat_index, score FROM hand_results ORDER BY hand_id, seat_index",
    "SELECT session_id, display_name, position FROM session_players ORDER BY session_id, position",
  ]) {
    hash.update(JSON.stringify(db.prepare(sql).all()));
  }
  return hash.digest("hex");
};

export const mergePlayerIdentities = (
  databasePath: string,
  planValue: unknown,
  apply = false,
) => {
  const plan = parsePlayerMergePlan(planValue);
  const db = openDatabase(databasePath, false);
  let inTransaction = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    inTransaction = true;
    const version = readVersion(db);
    checkIntegrity(db);
    const players = readPlayers(db);
    const source = players.find((player) => player.id === plan.sourcePlayerId);
    const target = players.find((player) => player.id === plan.targetPlayerId);
    if (!source || !target || !target.active) throw new Error("Merge players not found or inactive");
    if (normalizePlayerName(source.name) !== normalizePlayerName(target.name)) {
      throw new Error("Player names differ; manual identity review required");
    }
    if (!source.active && source.sessions === 0 && source.handResults === 0) {
      db.exec("ROLLBACK");
      inTransaction = false;
      return { status: "already-merged" as const, version, sessions: 0, handResults: 0 };
    }
    if (!source.active) throw new Error("Source player is inactive but still referenced");
    if (version !== plan.baseVersion) throw new Error("Database version changed; recreate the plan");
    if (source.sessions > plan.maxSessions || source.handResults > plan.maxHandResults) {
      throw new Error("Merge exceeds the planned row limits");
    }
    if (sharedSessions(db, source.id, target.id) > 0) {
      throw new Error("Players share a table; manual identity review required");
    }
    const before = gameFingerprint(db);
    const now = new Date().toISOString();
    const nextVersion = version + 1;
    if (!integer(nextVersion)) throw new Error("Database version limit reached");
    db.prepare(`UPDATE sessions SET version = ?, updated_at = ? WHERE id IN
      (SELECT session_id FROM session_players WHERE player_id = ?)`)
      .run(nextVersion, now, source.id);
    const rosterChanges = db.prepare("UPDATE session_players SET player_id = ? WHERE player_id = ?")
      .run(target.id, source.id).changes;
    const resultChanges = db.prepare("UPDATE hand_results SET player_id = ? WHERE player_id = ?")
      .run(target.id, source.id).changes;
    db.prepare("UPDATE players SET active = 0, updated_at = ? WHERE id = ?").run(now, source.id);
    db.prepare("UPDATE metadata SET value = ? WHERE key = 'global_version'").run(String(nextVersion));
    db.prepare("UPDATE metadata SET value = ? WHERE key = 'updated_at'").run(now);
    checkIntegrity(db);
    const updated = readPlayers(db);
    const updatedSource = updated.find((player) => player.id === source.id);
    const updatedTarget = updated.find((player) => player.id === target.id);
    if (
      rosterChanges !== source.sessions || resultChanges !== source.handResults ||
      updatedSource?.sessions !== 0 || updatedSource.handResults !== 0 ||
      updatedTarget?.sessions !== target.sessions + source.sessions ||
      updatedTarget.handResults !== target.handResults + source.handResults ||
      before !== gameFingerprint(db)
    ) throw new Error("Merge invariants failed");
    db.exec(apply ? "COMMIT" : "ROLLBACK");
    inTransaction = false;
    return {
      status: apply ? "applied" as const : "dry-run" as const,
      version: apply ? nextVersion : version,
      sessions: source.sessions,
      handResults: source.handResults,
    };
  } catch (error) {
    if (inTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    db.close();
  }
};
