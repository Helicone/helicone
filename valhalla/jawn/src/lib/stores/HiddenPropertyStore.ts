import { clickhouseDb } from "../db/ClickhouseWrapper";
import { isExperientialClickhouse } from "../db/experientialClickhouse";
import { dbQueryClickhouse } from "../shared/db/dbExecute";

/**
 * Hide (or restore) a property key for an organization in ClickHouse.
 * Helicone's ClickHouse: delete any existing entry, then insert the flag.
 * Experiential's ClickHouse takes no mutation: a hide or restore is an event
 * row there and hidden_property_keys reads the newest one.
 */
export async function setHiddenProperty(
  orgId: string,
  key: string,
  hidden: boolean
): Promise<{ data: unknown; error: string | null }> {
  if (!isExperientialClickhouse()) {
    const delRes = await dbQueryClickhouse(
      `
      ALTER TABLE hidden_property_keys
      DELETE WHERE organization_id = {val_0: UUID} AND key = {val_1: String}
    `,
      [orgId, key]
    );
    if (delRes.error) {
      return delRes;
    }
  }
  const insRes = await clickhouseDb.dbInsertClickhouse("hidden_property_keys", [
    { organization_id: orgId, key, is_hidden: hidden ? 1 : 0 },
  ]);
  if (insRes.error) {
    return insRes;
  }
  return { data: { ok: true }, error: null };
}
