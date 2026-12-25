export const SCHEMA_EX2 = `
CREATE TABLE IF NOT EXISTS patients (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code text NOT NULL UNIQUE,
  nom text NOT NULL,
  telephone text NOT NULL UNIQUE,
  bsuid text UNIQUE
);
CREATE TABLE IF NOT EXISTS ordonnances (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  patient_id integer NOT NULL REFERENCES patients,
  nom_fichier text NOT NULL,
  pdf bytea NOT NULL,
  statut text NOT NULL DEFAULT 'brouillon' CHECK (statut IN ('brouillon','autorisee','envoi','envoyee','revoquee')),
  cree_le timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS une_ordonnance_prete ON ordonnances (patient_id) WHERE statut IN ('autorisee','envoi');
CREATE TABLE IF NOT EXISTS resultats (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id_message text NOT NULL UNIQUE,
  patient_id integer NOT NULL REFERENCES patients,
  pdf bytea NOT NULL,
  sha256 text NOT NULL,
  constat text NOT NULL,
  recu_le timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS envois (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ordonnance_id integer NOT NULL REFERENCES ordonnances,
  resultat_id integer NOT NULL REFERENCES resultats,
  patient_id integer NOT NULL REFERENCES patients,
  resultat_sha256 text NOT NULL,
  statut text NOT NULL DEFAULT 'en_cours' CHECK (statut IN ('en_cours','envoye','remis','lu','echec','a_verifier')),
  wamid text UNIQUE,
  erreur text,
  cree_le timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ordonnance_envoyee_une_fois ON envois (ordonnance_id) WHERE statut <> 'echec';
CREATE UNIQUE INDEX IF NOT EXISTS resultat_utilise_une_fois ON envois (patient_id, resultat_sha256) WHERE statut <> 'echec';
`;
