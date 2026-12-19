import config from "../server/config.ts";
import { getUsers } from "../server/utils/firebase.ts";
import { postgres } from "../server/utils/postgres.ts";

const dryRun = process.argv.includes("--dry-run");

async function cleanupOrphanedRooms() {
  if (!postgres) {
    console.error("DATABASE_URL is not configured");
    process.exitCode = 1;
    return;
  }
  if (!config.FIREBASE_ADMIN_SDK_CONFIG) {
    console.error("FIREBASE_ADMIN_SDK_CONFIG is not configured");
    process.exitCode = 1;
    return;
  }

  console.time("[CLEANUP-ORPHANED-ROOMS]");
  try {
    const ownersResult = await postgres.query(
      `SELECT DISTINCT owner FROM room WHERE owner IS NOT NULL AND owner != ''`,
    );
    const owners: string[] = ownersResult.rows.map((r) => r.owner);
    console.log(`Checking ${owners.length} distinct room owners in Firebase Auth...`);
    const notFoundUids: string[] = [];

    // Firebase Auth getUsers supports up to 100 identifiers per batch
    const batchSize = 100;
    for (let i = 0; i < owners.length; i += batchSize) {
      const batch = owners.slice(i, i + batchSize);
      try {
        const result = await getUsers(batch);
        if (!result) {
          return;
        }
        for (const identifier of result.notFound) {
          if ("uid" in identifier) {
            notFoundUids.push(identifier.uid);
          }
        }
      } catch (e) {
        console.error("[CLEANUP-ORPHANED-ROOMS] batch failed", e);
      }
    }

    if (notFoundUids.length === 0) {
      console.log("0 orphaned rooms found");
      return;
    }

    if (dryRun) {
      const countResult = await postgres.query(
        `SELECT count(1) FROM room WHERE owner = ANY($1::text[])`,
        [notFoundUids],
      );
      console.log(
        `[DRY RUN] Would delete ${countResult.rows[0].count} rooms for ${notFoundUids.length} deleted accounts`,
      );
      return;
    }

    const deleteResult = await postgres.query(
      `DELETE FROM room WHERE owner = ANY($1::text[])`,
      [notFoundUids],
    );
    console.log(
      deleteResult.command,
      deleteResult.rowCount,
      "rooms for",
      notFoundUids.length,
      "deleted accounts",
    );
  } finally {
    await postgres.end();
    console.timeEnd("[CLEANUP-ORPHANED-ROOMS]");
  }
}

await cleanupOrphanedRooms();
