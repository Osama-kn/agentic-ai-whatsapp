import type { Sql } from "../commun/db.ts";

/** Montants en centimes et surfaces en dm² : que des entiers, donc aucun arrondi flottant. */
export const SCHEMA_EX1 = `
CREATE TABLE IF NOT EXISTS produits (
  ref text PRIMARY KEY,
  nom text NOT NULL,
  surface_dm2 integer NOT NULL CHECK (surface_dm2 > 0),
  prix_centimes integer NOT NULL CHECK (prix_centimes >= 0),
  stock integer NOT NULL CHECK (stock >= 0),
  reserve integer NOT NULL DEFAULT 0 CHECK (reserve >= 0 AND reserve <= stock)
);
CREATE TABLE IF NOT EXISTS conversations (
  contact_cle text PRIMARY KEY,
  dernier_devis integer NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS messages (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  contact_cle text NOT NULL REFERENCES conversations,
  auteur text NOT NULL CHECK (auteur IN ('client','assistant')),
  texte text NOT NULL,
  question boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS messages_contact ON messages (contact_cle, id);
CREATE TABLE IF NOT EXISTS devis (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  contact_cle text NOT NULL REFERENCES conversations,
  numero integer NOT NULL,
  statut text NOT NULL DEFAULT 'actif' CHECK (statut IN ('actif','remplace','annule','expire','commande')),
  total_centimes integer NOT NULL,
  cree_le timestamptz NOT NULL DEFAULT now(),
  UNIQUE (contact_cle, numero)
);
CREATE UNIQUE INDEX IF NOT EXISTS un_seul_devis_actif ON devis (contact_cle) WHERE statut='actif';
CREATE TABLE IF NOT EXISTS lignes_devis (
  devis_id integer NOT NULL REFERENCES devis,
  ref text NOT NULL REFERENCES produits,
  nom text NOT NULL,
  quantite integer NOT NULL CHECK (quantite > 0),
  prix_centimes integer NOT NULL,
  PRIMARY KEY (devis_id, ref)
);
CREATE TABLE IF NOT EXISTS commandes (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  devis_id integer NOT NULL UNIQUE REFERENCES devis,
  cree_le timestamptz NOT NULL DEFAULT now()
);
`;

/** Catalogue de l'énoncé. Un produit déjà présent n'est jamais écrasé au redémarrage. */
export async function semerCatalogue(sql: Sql) {
  await sql.query(`INSERT INTO produits (ref, nom, surface_dm2, prix_centimes, stock) VALUES
    ('STD','Plaque standard',300,920,40),
    ('HYD','Plaque hydrofuge grand format',300,1480,12),
    ('MINI','Plaque hydrofuge compacte',150,890,20)
    ON CONFLICT (ref) DO NOTHING`);
}
