import { lireReglage, type Db, type Sql } from "./db.ts";
import { ErreurWhatsApp, masquer, type Contact, type Evenement, type MessageSortant, type WhatsApp } from "./whatsapp.ts";

export function journal(niveau: "info" | "alerte" | "erreur", quoi: string, d: Record<string, unknown> = {}) {
  if (process.env.SILENCE !== "1") {
    const severity = { info: "INFO", alerte: "WARNING", erreur: "ERROR" }[niveau];
    console.log(JSON.stringify({ severity, message: quoi, ...d }));
  }
}

/** Le traitement est repris par une autre instance : ne rien valider. */
export class VerrouPerdu extends Error {}
/** Échec sur lequel réessayer ne changerait rien. */
export class ErreurDefinitive extends Error {}

export interface Tache {
  evenement: Evenement;
  essai: number;
  /** À appeler dans la transaction qui applique les effets. */
  terminer(sql: Sql): Promise<void>;
}
export interface Traitement {
  traiter(t: Tache): Promise<void>;
  /** Message au client quand tous les essais ont échoué. */
  abandon(e: Evenement): MessageSortant | undefined;
}

const ESSAIS_MAX = 4;

export async function recevoir(sql: Sql, e: Evenement): Promise<boolean> {
  const r = await sql.query(
    "INSERT INTO entrants (id_externe, contact_cle, evenement) VALUES ($1,$2,$3::jsonb) ON CONFLICT (id_externe) DO NOTHING RETURNING id",
    [e.id, e.contact.cle, JSON.stringify(e)],
  );
  return r.length > 0;
}

export async function repondre(sql: Sql, contact: Contact, message: MessageSortant): Promise<void> {
  await sql.query("INSERT INTO sortants (contact_cle, contact, message) VALUES ($1,$2::jsonb,$3::jsonb)", [
    contact.cle, JSON.stringify(contact), JSON.stringify(message),
  ]);
}

/**
 * Prend la plus ancienne ligne prête, sans jamais dépasser une ligne encore en cours
 * pour le même contact : les messages d'une conversation restent dans l'ordre.
 */
const prendre = (table: "entrants" | "sortants") => `
  UPDATE ${table} SET statut='en_cours', essais=essais+1, verrou_jusqua=now() + interval '5 minutes'
  WHERE id = (
    SELECT t.id FROM ${table} t
    WHERE ((t.statut='attente' AND t.prochain_essai <= now()) OR (t.statut='en_cours' AND t.verrou_jusqua < now()))
      AND NOT EXISTS (SELECT 1 FROM ${table} a WHERE a.contact_cle=t.contact_cle AND a.id<t.id AND a.statut IN ('attente','en_cours'))
    ORDER BY t.id LIMIT 1 FOR UPDATE SKIP LOCKED)
  RETURNING *`;

export class Travailleur {
  private actif = false;
  private boucles: Promise<void>[] = [];
  private reveils = new Set<() => void>();
  constructor(private db: Db, private wa: WhatsApp, private traitement: Traitement) {}

  demarrer(paralleles = 4) {
    this.actif = true;
    for (let i = 0; i < paralleles; i++) this.boucles.push(this.boucle());
  }
  reveiller() {
    for (const r of this.reveils) r();
  }
  async arreter() {
    this.actif = false;
    this.reveiller();
    await Promise.all(this.boucles);
  }
  /** Pour les tests : vide les files. */
  async vider() {
    while (await this.unTour());
  }

  private async boucle() {
    while (this.actif) {
      const travail = await this.unTour().catch((e) => {
        journal("erreur", "boucle", { detail: (e as Error).message });
        return false;
      });
      if (travail || !this.actif) continue;
      await new Promise<void>((ok) => {
        const fin = () => { clearTimeout(t); this.reveils.delete(fin); ok(); };
        const t = setTimeout(fin, 1000);
        this.reveils.add(fin);
      });
    }
  }

  private async unTour(): Promise<boolean> {
    const e = await this.unEntrant();
    const s = await this.unSortant();
    return e || s;
  }

  private async unEntrant(): Promise<boolean> {
    const l = (await this.db.query(prendre("entrants")))[0];
    if (!l) return false;
    const evenement = l.evenement as Evenement;
    const terminer = async (sql: Sql, statut = "traite", erreur: string | null = null) => {
      // `essais` sert de jeton : une instance dont le verrou a expiré ne peut plus valider.
      const r = await sql.query(
        "UPDATE entrants SET statut=$3, erreur=$4 WHERE id=$1 AND essais=$2 AND statut='en_cours' RETURNING id",
        [l.id, l.essais, statut, erreur],
      );
      if (!r.length) throw new VerrouPerdu();
    };
    try {
      await this.traitement.traiter({ evenement, essai: l.essais, terminer: (sql) => terminer(sql) });
    } catch (e) {
      if (e instanceof VerrouPerdu) return true;
      const detail = (e as Error).message;
      const final =
        l.essais >= ESSAIS_MAX || e instanceof ErreurDefinitive || (e instanceof ErreurWhatsApp && !e.passagere);
      journal(final ? "erreur" : "alerte", "message entrant en échec", { contact: masquer(evenement.contact), essai: l.essais, final, detail });
      if (!final) {
        await this.db.query(
          "UPDATE entrants SET statut='attente', erreur=$3, prochain_essai=now() + $4 * interval '1 second' WHERE id=$1 AND essais=$2",
          [l.id, l.essais, detail, 2 ** l.essais],
        );
        return true;
      }
      await this.db
        .tx(async (sql) => {
          await terminer(sql, "abandonne", detail);
          const m = this.traitement.abandon(evenement);
          if (m) await repondre(sql, evenement.contact, m);
        })
        .catch((x) => { if (!(x instanceof VerrouPerdu)) throw x; });
    }
    return true;
  }

  private async unSortant(): Promise<boolean> {
    const l = (await this.db.query(prendre("sortants")))[0];
    if (!l) return false;
    const finir = (statut: string, wamid: string | null, erreur: string | null, delai = 0) =>
      this.db.query(
        "UPDATE sortants SET statut=$3, wamid=$4, erreur=$5, prochain_essai=now() + $6 * interval '1 second' WHERE id=$1 AND essais=$2",
        [l.id, l.essais, statut, wamid, erreur, delai],
      );
    try {
      const numero = await lireReglage(this.db, "phone_number_id");
      if (!numero) throw new ErreurWhatsApp("aucun numéro configuré", "refus", false);
      await finir("envoye", await this.wa.envoyer(numero, l.contact, l.message), null);
    } catch (e) {
      const passagere = e instanceof ErreurWhatsApp ? e.passagere : true;
      const final = !passagere || l.essais >= ESSAIS_MAX;
      journal(final ? "erreur" : "alerte", "envoi en échec", { contact: masquer(l.contact), essai: l.essais, final, detail: (e as Error).message });
      await finir(final ? "echec" : "attente", null, (e as Error).message, 2 ** l.essais);
    }
    return true;
  }
}
