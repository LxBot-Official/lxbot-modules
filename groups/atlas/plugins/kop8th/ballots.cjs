"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomBytes, createHmac } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

// The runtime gives each conversation its own /workspace. Keep ballots separate
// from ranking PNGs, and never store a group member's ID or display name.
function transaction(outDir, userId, action) {
  const folder = path.join(outDir, ".champions-8th");
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(folder, "ballots.sqlite"));
  try {
    db.exec(`PRAGMA busy_timeout = 3000;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK(id=1), salt BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS checks (id INTEGER PRIMARY KEY CHECK(id=1), slot INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS rounds (
        region TEXT PRIMARY KEY CHECK(region IN ('jp','intl')),
        snapshot TEXT, roster TEXT, closed INTEGER, winner TEXT,
        CHECK(winner IS NULL OR closed IS NOT NULL)
      );
      INSERT OR IGNORE INTO rounds(region) VALUES ('jp'),('intl');
      CREATE TABLE IF NOT EXISTS votes (
        region TEXT NOT NULL REFERENCES rounds(region), voter TEXT NOT NULL, player TEXT NOT NULL,
        PRIMARY KEY(region, voter)
      );
      CREATE TABLE IF NOT EXISTS pending_votes (
        region TEXT NOT NULL REFERENCES rounds(region), voter TEXT NOT NULL,
        code TEXT NOT NULL UNIQUE, player TEXT NOT NULL, previous TEXT,
        issued INTEGER NOT NULL, expires INTEGER NOT NULL,
        PRIMARY KEY(region, voter)
      );`);
    db.prepare("INSERT OR IGNORE INTO settings VALUES (1, ?)").run(randomBytes(32));
    const { salt } = db.prepare("SELECT salt FROM settings WHERE id=1").get();
    const voter = userId ? createHmac("sha256", salt).update(userId).digest("hex") : null;
    const store = {
      lastCheck() {
        return db.prepare("SELECT slot FROM checks WHERE id=1").get()?.slot ?? -1;
      },
      markCheck(slot) {
        db.prepare("INSERT OR REPLACE INTO checks VALUES (1, ?)").run(slot);
      },
      round(region) {
        const row = db.prepare("SELECT * FROM rounds WHERE region=?").get(region);
        return { ...row, snapshot: JSON.parse(row.snapshot), roster: JSON.parse(row.roster) };
      },
      save(round) {
        // Replacing the roster (even if a player returns), closing or settling
        // a region invalidates its outstanding previews in the same transaction.
        db.prepare("DELETE FROM pending_votes WHERE region=?").run(round.region);
        db.prepare("UPDATE rounds SET snapshot=?, roster=?, closed=?, winner=? WHERE region=?")
          .run(round.snapshot && JSON.stringify(round.snapshot), round.roster && JSON.stringify(round.roster),
            round.closed, round.winner, round.region);
      },
      mine(region) {
        if (!voter) return null;
        return db.prepare("SELECT player FROM votes WHERE region=? AND voter=?").get(region, voter)?.player ?? null;
      },
      clearPreview(region) {
        db.prepare("DELETE FROM pending_votes WHERE region=? AND voter=?").run(region, voter);
      },
      preview(region, player, previous, issued, expires) {
        if (!voter) throw new Error("Missing voter");
        const code = randomBytes(5).toString("hex").toUpperCase();
        db.prepare("DELETE FROM pending_votes WHERE expires <= ?").run(issued);
        db.prepare(`INSERT INTO pending_votes(region,voter,code,player,previous,issued,expires)
          VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(region, voter) DO UPDATE SET
          code=excluded.code, player=excluded.player, previous=excluded.previous,
          issued=excluded.issued, expires=excluded.expires`)
          .run(region, voter, code, player, previous, issued, expires);
        return code;
      },
      takePreview(region, code) {
        return db.prepare(`DELETE FROM pending_votes WHERE region=? AND voter=? AND code=?
          RETURNING player, previous, issued, expires`).get(region, voter, code);
      },
      vote(region, player) {
        if (!voter) throw new Error("Missing voter");
        db.prepare(`INSERT INTO votes VALUES (?, ?, ?)
          ON CONFLICT(region, voter) DO UPDATE SET player=excluded.player`).run(region, voter, player);
      },
      tallies(region) {
        return db.prepare("SELECT player, COUNT(*) AS count FROM votes WHERE region=? GROUP BY player").all(region);
      },
    };
    const result = action(store);
    db.exec("COMMIT");
    return result;
  } finally {
    // Closing also rolls back an incomplete transaction. No transaction crosses a network await.
    db.close();
  }
}

module.exports = { transaction };
