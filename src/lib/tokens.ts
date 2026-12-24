import crypto from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { getPool } from "@/lib/db";

export interface ResolvedTokenUser {
  id: string;
  email: string | null;
  is_eval: boolean;
  tokenId: string;
}

export type ResolveBearerTokenResult =
  | { ok: true; user: ResolvedTokenUser }
  | { ok: false; status: 401; error: string };

interface TokenLookupRow {
  token_id: string;
  expires_at: Date;
  revoked_at: Date | null;
  user_id: string;
  email: string | null;
  is_eval: boolean;
}

export function generateRawToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function hashToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}

export function extractBearerToken(
  authorizationHeader: string | null | undefined
): string | null {
  if (!authorizationHeader) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  return match ? match[1] : null;
}

export async function createTokenForUser(
  executor: Pool | PoolClient,
  userId: string,
  label: string | null = null
): Promise<{ token: string; tokenId: string; expiresAt: Date }> {
  const token = generateRawToken();
  const tokenHash = hashToken(token);

  const result = await executor.query<{ id: string; expires_at: Date }>(
    `INSERT INTO tokens (user_id, token_hash, label, created_at, expires_at)
     VALUES ($1, $2, $3, now(), now() + interval '14 days')
     RETURNING id, expires_at`,
    [userId, tokenHash, label]
  );

  const row = result.rows[0];
  return {
    token,
    tokenId: row.id,
    expiresAt: row.expires_at,
  };
}

/**
 * Mints a short-lived MCP bearer token kept strictly server-side for a single Genie turn.
 * Lifetime is clamped between 1 minute and 14 days to match DB constraints.
 */
export async function createShortLivedTokenForUser(
  executor: Pool | PoolClient,
  userId: string,
  ttlMinutes = 10,
  label = "genie-ephemeral"
): Promise<{ token: string; tokenId: string; expiresAt: Date }> {
  const clampedMinutes = Math.max(1, Math.min(14 * 24 * 60, Math.floor(ttlMinutes)));
  const token = generateRawToken();
  const tokenHash = hashToken(token);

  const result = await executor.query<{ id: string; expires_at: Date }>(
    `INSERT INTO tokens (user_id, token_hash, label, created_at, expires_at)
     VALUES ($1, $2, $3, now(), now() + ($4::int * interval '1 minute'))
     RETURNING id, expires_at`,
    [userId, tokenHash, label, clampedMinutes]
  );

  const row = result.rows[0];
  return {
    token,
    tokenId: row.id,
    expiresAt: row.expires_at,
  };
}

/**
 * Shared bearer token resolver for MCP and token-authenticated API routes.
 * Never logs or returns raw tokens or hashes.
 */
export async function resolveBearerToken(
  authorizationHeader: string | null | undefined,
  now: Date = new Date()
): Promise<ResolveBearerTokenResult> {
  const rawToken = extractBearerToken(authorizationHeader);
  if (!rawToken) {
    return { ok: false, status: 401, error: "Missing bearer token." };
  }

  const tokenHash = hashToken(rawToken);
  const pool = getPool();

  const result = await pool.query<TokenLookupRow>(
    `SELECT
       t.id AS token_id,
       t.expires_at,
       t.revoked_at,
       u.id AS user_id,
       u.email,
       u.is_eval
     FROM tokens t
     JOIN users u ON u.id = t.user_id
     WHERE t.token_hash = $1
     LIMIT 1`,
    [tokenHash]
  );

  const row = result.rows[0];
  if (!row) {
    return { ok: false, status: 401, error: "Invalid token." };
  }
  if (row.revoked_at !== null) {
    return { ok: false, status: 401, error: "Token revoked." };
  }
  if (row.expires_at.getTime() <= now.getTime()) {
    return { ok: false, status: 401, error: "Token expired." };
  }

  const touched = await pool.query(
    `UPDATE tokens
     SET last_used_at = $2
     WHERE id = $1
       AND revoked_at IS NULL
       AND expires_at > $2`,
    [row.token_id, now]
  );

  if (touched.rowCount !== 1) {
    return { ok: false, status: 401, error: "Token revoked or expired." };
  }

  return {
    ok: true,
    user: {
      id: row.user_id,
      email: row.email,
      is_eval: row.is_eval,
      tokenId: row.token_id,
    },
  };
}

export async function revokeTokenByIdForUser(
  userId: string,
  tokenId: string
): Promise<boolean> {
  const pool = getPool();
  const result = await pool.query(
    `UPDATE tokens
     SET revoked_at = now()
     WHERE id = $1
       AND user_id = $2
       AND revoked_at IS NULL`,
    [tokenId, userId]
  );
  return result.rowCount === 1;
}
