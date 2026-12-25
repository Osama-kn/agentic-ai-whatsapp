import { mkdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

export type Ligne = Record<string, any>;
export interface Sql {
  query<T extends Ligne = Ligne>(sql: string, params?: unknown[]): Promise<T[]>;
}
export interface Db extends Sql {
  tx<T>(fn: (sql: Sql) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** PostgreSQL si une URL est fournie, sinon PGlite (le vrai moteur PostgreSQL, embarqué). */
export async function ouvrirDb(url: string | undefined, schema: string, dossier?: string): Promise<Db> {
  const db = url ? ouvrirPg(url) : ouvrirPglite(dossier);
  // Deux instances peuvent démarrer ensemble : une seule crée les tables à la fois.
  await db.tx(async (sql) => {
    await sql.query("SELECT pg_advisory_xact_lock(724001)");
    for (const instruction of schema.split(/;\s*\n/)) {
      if (instruction.trim()) await sql.query(instruction);
    }
  });
  return db;
}

function ouvrirPg(url: string): Db {
  const pool = new pg.Pool({ connectionString: url, max: 5 });
  pool.on("error", (e) => console.error(JSON.stringify({ niveau: "erreur", quoi: "postgres", detail: e.message })));
  return {
    query: async <T extends Ligne>(sql: string, params?: unknown[]) => (await pool.query(sql, params)).rows as T[],
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const r = await fn({
          query: async <T extends Ligne>(sql: string, params?: unknown[]) => (await client.query(sql, params)).rows as T[],
        });
        await client.query("COMMIT");
        return r;
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

function ouvrirPglite(dossier?: string): Db {
  if (dossier) mkdirSync(dossier, { recursive: true });
  const lite = new PGlite(dossier);
  return {
    query: async <T extends Ligne>(sql: string, params?: unknown[]) => (await lite.query<T>(sql, params)).rows,
    tx: (fn) =>
      lite.transaction((t) =>
        fn({ query: async <T extends Ligne>(sql: string, params?: unknown[]) => (await t.query<T>(sql, params)).rows }),
      ),
    close: () => lite.close(),
  };
}

export async function lireReglage(sql: Sql, cle: string): Promise<string | undefined> {
  return (await sql.query("SELECT valeur FROM reglages WHERE cle=$1", [cle]))[0]?.valeur;
}
export async function ecrireReglage(sql: Sql, cle: string, valeur: string): Promise<void> {
  await sql.query("INSERT INTO reglages VALUES ($1,$2) ON CONFLICT (cle) DO UPDATE SET valeur=excluded.valeur", [cle, valeur]);
}

export const SCHEMA_COMMUN = `
CREATE TABLE IF NOT EXISTS reglages (cle text PRIMARY KEY, valeur text NOT NULL);

CREATE TABLE IF NOT EXISTS entrants (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id_externe text NOT NULL UNIQUE,
  contact_cle text NOT NULL,
  evenement jsonb NOT NULL,
  statut text NOT NULL DEFAULT 'attente' CHECK (statut IN ('attente','en_cours','traite','abandonne')),
  essais integer NOT NULL DEFAULT 0,
  prochain_essai timestamptz NOT NULL DEFAULT now(),
  verrou_jusqua timestamptz,
  erreur text,
  recu_le timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS entrants_a_traiter ON entrants (contact_cle, id) WHERE statut IN ('attente','en_cours');

CREATE TABLE IF NOT EXISTS sortants (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  contact_cle text NOT NULL,
  contact jsonb NOT NULL,
  message jsonb NOT NULL,
  statut text NOT NULL DEFAULT 'attente' CHECK (statut IN ('attente','en_cours','envoye','echec')),
  essais integer NOT NULL DEFAULT 0,
  prochain_essai timestamptz NOT NULL DEFAULT now(),
  verrou_jusqua timestamptz,
  wamid text,
  erreur text,
  cree_le timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sortants_a_envoyer ON sortants (contact_cle, id) WHERE statut IN ('attente','en_cours');
CREATE INDEX IF NOT EXISTS sortants_wamid ON sortants (wamid);
`;
