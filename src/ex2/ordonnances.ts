import { createHash } from "node:crypto";
import { lireReglage, type Db, type Ligne, type Sql } from "../commun/db.ts";
import { ErreurDefinitive, journal, repondre, type Tache, type Traitement } from "../commun/file.ts";
import { ErreurWhatsApp, FichierTropGros, masquer, type Contact, type Evenement, type MessageSortant, type WhatsApp } from "../commun/whatsapp.ts";
import { analyserPdf, PDF_MAX } from "./pdf.ts";

const texte = (t: string): MessageSortant => ({ type: "texte", texte: t });

const MSG = {
  inconnu: "Ce numéro n'est pas enregistré auprès du cabinet. Merci de contacter directement votre médecin.",
  aide: "Pour transmettre un résultat d'analyse, envoyez-le ici au format PDF.",
  pasPdf: "Ce fichier n'est pas un PDF lisible. Merci d'envoyer votre résultat d'analyse au format PDF, 10 Mo maximum.",
  aControler: "Votre document est bien reçu. Il doit être vérifié par le cabinet, aucune ordonnance n'est envoyée automatiquement.",
  attente: "Votre résultat est bien reçu. Aucune ordonnance n'est prête pour le moment. Si votre médecin l'autorise dans les prochaines heures, vous la recevrez ici. Après 24 heures, renvoyez votre résultat ou contactez le cabinet.",
  deja: "Ce résultat a déjà été traité, l'ordonnance ne sera pas envoyée une seconde fois. En cas de besoin, contactez le cabinet.",
  probleme: "Votre résultat est bien reçu, mais l'envoi automatique n'a pas abouti. Le cabinet doit vérifier, merci de le contacter.",
  panne: "Un problème technique empêche de traiter ce document. Merci de le renvoyer plus tard ou de contacter le cabinet.",
  legende: "Votre résultat est bien reçu. Voici l'ordonnance préparée par votre médecin.",
};

const EN_ATTENTE = "conforme, aucune ordonnance autorisée";

export class TransmissionOrdonnances implements Traitement {
  constructor(private db: Db, private wa: WhatsApp) {}

  async traiter(t: Tache): Promise<void> {
    const { evenement: e } = t;
    if (e.contenu.type === "statut") return this.suivre(t);

    const patient = await this.identifier(e.contact);
    if (!patient) return this.finir(t, MSG.inconnu);
    if (e.contenu.type !== "document") return this.finir(t, MSG.aide);

    const numero = await lireReglage(this.db, "phone_number_id");
    if (!numero) throw new ErreurDefinitive("aucun numéro configuré");

    // Reprise après une coupure : si un envoi avait commencé, on ne sait pas s'il est parti.
    const interrompu = (await this.db.query(
      "SELECT v.id FROM envois v JOIN resultats r ON r.id=v.resultat_id WHERE r.id_message=$1 AND v.statut='en_cours'", [e.id]))[0];
    if (interrompu) return this.mettreEnDoute(t, interrompu.id, "traitement interrompu pendant l'envoi");

    let pdf: Buffer;
    try {
      if (e.contenu.mime !== "application/pdf") return this.finir(t, MSG.pasPdf);
      pdf = await this.wa.telecharger(e.contenu.mediaId, numero, PDF_MAX);
    } catch (x) {
      if (x instanceof FichierTropGros) return this.finir(t, MSG.pasPdf);
      throw x;
    }
    const analyse = await analyserPdf(pdf);
    if (!analyse) return this.finir(t, MSG.pasPdf);
    const sha256 = createHash("sha256").update(pdf).digest("hex");
    const garder = (sql: Sql, constat: string) => this.enregistrer(sql, e.id, patient.id, pdf, sha256, constat);

    const anomalie =
      analyse.type !== "bilan" ? "à contrôler : ce n'est pas un résultat d'analyse reconnu"
      : analyse.codes.length !== 1 ? "à contrôler : identifiant patient absent ou multiple"
      : analyse.codes[0] !== patient.code ? "à contrôler : le document porte l'identifiant d'un autre patient"
      : undefined;
    if (anomalie) return this.finir(t, MSG.aControler, (sql) => garder(sql, anomalie));

    if (await this.dejaTraite(this.db, patient.id, sha256)) return this.finir(t, MSG.deja, (sql) => garder(sql, "déjà traité"));
    const prete = (await this.db.query("SELECT id, pdf, nom_fichier FROM ordonnances WHERE patient_id=$1 AND statut='autorisee'", [patient.id]))[0];
    if (!prete) {
      return this.finir(t, MSG.attente, async (sql) => {
        // Même verrou que l'autorisation : si elle vient d'avoir lieu, on réessaie au lieu de la manquer.
        await sql.query("SELECT 1 FROM patients WHERE id=$1 FOR UPDATE", [patient.id]);
        if ((await sql.query("SELECT 1 FROM ordonnances WHERE patient_id=$1 AND statut='autorisee'", [patient.id])).length) {
          throw new Error("ordonnance autorisée pendant le traitement");
        }
        await garder(sql, EN_ATTENTE);
      });
    }

    // Le dépôt du fichier n'est pas visible du patient : il peut être rejoué sans risque.
    const mediaId = await this.wa.deposerPdf(numero, prete.pdf, prete.nom_fichier);

    // L'intention est écrite AVANT l'envoi. Les index uniques interdisent un second envoi.
    const envoiId = await this.db.tx(async (sql) => {
      const pris = await sql.query("UPDATE ordonnances SET statut='envoi' WHERE id=$1 AND statut='autorisee' RETURNING id", [prete.id]);
      if (!pris.length) return undefined;
      const resultatId = await garder(sql, "conforme");
      return (await sql.query(
        "INSERT INTO envois (ordonnance_id, resultat_id, patient_id, resultat_sha256) VALUES ($1,$2,$3,$4) RETURNING id",
        [prete.id, resultatId, patient.id, sha256]))[0]!.id as number;
    });
    if (!envoiId) return this.finir(t, MSG.attente, (sql) => garder(sql, "conforme, ordonnance retirée entre-temps"));

    let wamid: string;
    try {
      wamid = await this.wa.envoyer(numero, e.contact, { type: "document", mediaId, nom: prete.nom_fichier, legende: MSG.legende, enReponseA: e.id });
    } catch (x) {
      if (x instanceof ErreurWhatsApp && x.nature === "refus") {
        // Refus net de Meta : rien n'est parti, l'ordonnance redevient disponible.
        await this.db.tx((sql) => this.liberer(sql, envoiId, x.message));
        throw x;
      }
      return this.mettreEnDoute(t, envoiId, (x as Error).message);
    }
    await this.db.tx(async (sql) => {
      await sql.query("UPDATE envois SET statut='envoye', wamid=$2 WHERE id=$1", [envoiId, wamid]);
      await sql.query("UPDATE ordonnances SET statut='envoyee' WHERE id=$1", [prete.id]);
      await t.terminer(sql);
    });
    journal("info", "ordonnance envoyée", { envoi: envoiId, contact: masquer(e.contact) });
  }

  abandon(e: Evenement): MessageSortant | undefined {
    if (e.contenu.type === "statut") return undefined;
    return texte(MSG.panne);
  }

  /**
   * Le numéro vient de Meta, dans un webhook signé : l'expéditeur ne le choisit pas.
   * Le BSUID est mémorisé au premier message ; s'il change pour un même numéro, le numéro
   * a pu être réattribué à quelqu'un d'autre et rien ne part.
   */
  private async identifier(c: Contact): Promise<Ligne | undefined> {
    const parNumero = c.telephone ? (await this.db.query("SELECT * FROM patients WHERE telephone=$1", [c.telephone]))[0] : undefined;
    const parBsuid = c.bsuid ? (await this.db.query("SELECT * FROM patients WHERE bsuid=$1", [c.bsuid]))[0] : undefined;
    if (c.telephone) {
      if (!parNumero || (parBsuid && parBsuid.id !== parNumero.id)) return undefined;
      if (c.bsuid && parNumero.bsuid && parNumero.bsuid !== c.bsuid) {
        journal("alerte", "le compte WhatsApp de ce numéro a changé", { patient: parNumero.code });
        return undefined;
      }
      if (c.bsuid && !parNumero.bsuid) await this.db.query("UPDATE patients SET bsuid=$2 WHERE id=$1 AND bsuid IS NULL", [parNumero.id, c.bsuid]);
      return parNumero;
    }
    return parBsuid;
  }

  private async enregistrer(sql: Sql, idMessage: string, patientId: number, pdf: Buffer, sha256: string, constat: string): Promise<number> {
    return (await sql.query(
      `INSERT INTO resultats (id_message, patient_id, pdf, sha256, constat) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (id_message) DO UPDATE SET constat=excluded.constat RETURNING id`,
      [idMessage, patientId, pdf, sha256, constat]))[0]!.id;
  }
  private async dejaTraite(sql: Sql, patientId: number, sha256: string) {
    return (await sql.query("SELECT 1 FROM envois WHERE patient_id=$1 AND resultat_sha256=$2 AND statut<>'echec'", [patientId, sha256])).length > 0;
  }

  private finir(t: Tache, message: string, effet?: (sql: Sql) => Promise<unknown>) {
    return this.db.tx(async (sql) => {
      await effet?.(sql);
      await repondre(sql, t.evenement.contact, texte(message));
      await t.terminer(sql);
    });
  }

  /** Mieux vaut un envoi à vérifier par le cabinet qu'une ordonnance envoyée deux fois. */
  private mettreEnDoute(t: Tache, envoiId: number, motif: string) {
    journal("erreur", "envoi à vérifier", { envoi: envoiId, motif });
    return this.finir(t, MSG.probleme, (sql) =>
      sql.query("UPDATE envois SET statut='a_verifier', erreur=$2 WHERE id=$1 AND statut='en_cours'", [envoiId, motif]));
  }

  private async liberer(sql: Sql, envoiId: number, erreur: string) {
    const v = (await sql.query("UPDATE envois SET statut='echec', erreur=$2 WHERE id=$1 AND statut<>'echec' RETURNING ordonnance_id, patient_id", [envoiId, erreur]))[0];
    if (!v) return;
    // Si le médecin a autorisé une autre ordonnance entre-temps, celle-ci reste en brouillon.
    const autre = await sql.query("SELECT 1 FROM ordonnances WHERE patient_id=$1 AND id<>$2 AND statut IN ('autorisee','envoi')", [v.patient_id, v.ordonnance_id]);
    await sql.query("UPDATE ordonnances SET statut=$2 WHERE id=$1", [v.ordonnance_id, autre.length ? "brouillon" : "autorisee"]);
  }

  /** Accusés de WhatsApp : remis, lu, ou échec après acceptation. */
  private async suivre(t: Tache) {
    const s = t.evenement.contenu;
    if (s.type !== "statut") return;
    await this.db.tx(async (sql) => {
      const v = (await sql.query("SELECT id, statut FROM envois WHERE wamid=$1 FOR UPDATE", [s.wamid]))[0];
      if (!v && t.essai < 3 && !(await sql.query("SELECT 1 FROM sortants WHERE wamid=$1", [s.wamid])).length) {
        throw new Error("accusé reçu avant l'enregistrement de l'envoi");
      }
      if (v && s.statut === "failed") await this.liberer(sql, v.id, s.erreur ?? "échec signalé par WhatsApp");
      if (v && s.statut === "delivered") await sql.query("UPDATE envois SET statut='remis' WHERE id=$1 AND statut='envoye'", [v.id]);
      if (v && s.statut === "read") await sql.query("UPDATE envois SET statut='lu' WHERE id=$1 AND statut IN ('envoye','remis')", [v.id]);
      await t.terminer(sql);
    });
  }

  /**
   * À l'autorisation : si le dernier résultat du patient attendait une ordonnance, son message est
   * remis dans la file. Il repasse par tous les contrôles, donc sans risque de doublon.
   * WhatsApp n'accepte une réponse libre que dans les 24 h ; on garde une heure de marge.
   */
  async relancer(sql: Sql, patientId: number): Promise<"relance" | "trop_ancien" | "rien"> {
    const r = (await sql.query(
      `SELECT id_message, constat, recu_le > now() - interval '23 hours' AS recent
       FROM resultats WHERE patient_id=$1 ORDER BY id DESC LIMIT 1`, [patientId]))[0];
    if (r?.constat !== EN_ATTENTE) return "rien";
    if (!r.recent) return "trop_ancien";
    const l = await sql.query(
      "UPDATE entrants SET statut='attente', essais=0, prochain_essai=now(), erreur=NULL WHERE id_externe=$1 AND statut='traite' RETURNING id", [r.id_message]);
    return l.length ? "relance" : "rien";
  }

  /** Décision du médecin sur un envoi incertain. */
  async trancher(envoiId: number, recu: boolean): Promise<boolean> {
    return this.db.tx(async (sql) => {
      const v = (await sql.query("SELECT ordonnance_id FROM envois WHERE id=$1 AND statut='a_verifier' FOR UPDATE", [envoiId]))[0];
      if (!v) return false;
      if (recu) {
        await sql.query("UPDATE envois SET statut='remis' WHERE id=$1", [envoiId]);
        await sql.query("UPDATE ordonnances SET statut='envoyee' WHERE id=$1", [v.ordonnance_id]);
      } else await this.liberer(sql, envoiId, "non reçue, confirmé par le cabinet");
      return true;
    });
  }
}
