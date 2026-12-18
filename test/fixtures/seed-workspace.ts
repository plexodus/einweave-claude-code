/**
 * A workspace WITH its #general, in ONE transaction, as signup makes it — the API's `tenantSql` (packages/api
 * test/fixtures.ts). From RFC-043 PR 2a (migration 60) every space has its home channel at commit, and the default
 * space's is #general (`space_home`): a bare `INSERT INTO tenants` no longer commits. Against an older API (no
 * `space_home` column) the column is left out, so one seed serves both.
 */
type Pool = { connect(): Promise<{ query(sql: string, params?: unknown[]): Promise<{ rowCount: number | null }>; release(): void }> };

export async function seedWorkspace(pool: Pool, tenantId: string, name: string, at: Date = new Date()): Promise<void> {
  const c = await pool.connect();
  try {
    const homes = ((await c.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'channels' AND column_name = 'space_home'`)).rowCount ?? 0) > 0;
    await c.query("BEGIN");
    await c.query(`INSERT INTO tenants (id, name, region, shard, created_at) VALUES ($1, $2, 'eu', 0, $3)`, [tenantId, name, at]);
    await c.query(
      `INSERT INTO channels (tenant_id, id, kind, name, visibility, created_at, workspace_default${homes ? ", space_home" : ""})
       VALUES ($1, $2, 'channel', 'general', 'public', $3, true${homes ? ", true" : ""})`,
      [tenantId, crypto.randomUUID(), at]
    );
    await c.query("COMMIT");
  } catch (err) {
    await c.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}
