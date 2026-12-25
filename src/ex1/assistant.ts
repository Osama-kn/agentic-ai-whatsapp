import { html } from "hono/html";
import { lireReglage, type Db, type Sql } from "../commun/db.ts";
import { ErreurDefinitive, repondre, type Tache, type Traitement } from "../commun/file.ts";
import { quand, tableau } from "../commun/serveur.ts";
import { FichierTropGros, type Evenement, type MessageSortant, type WhatsApp } from "../commun/whatsapp.ts";
import type { Agent, Echange } from "./agent.ts";
import {
  annulerDevis, creerDevis, devisActif, euros, lireCatalogue, ouvrirConversation, presenterCatalogue, rappelerValidation, validerDevis,
} from "./commandes.ts";
import { lireAnnulation, lireValidation } from "./langue.ts";

const AUDIO_MAX = 16 * 1024 * 1024;
const texte = (t: string): MessageSortant => ({ type: "texte", texte: t });
type Effet = (sql: Sql) => Promise<{ message: MessageSortant; question?: boolean }>;

export class AssistantCommandes implements Traitement {
  constructor(private db: Db, private wa: WhatsApp, private agent: Agent) {}

  async traiter({ evenement, terminer }: Tache): Promise<void> {
    const { contact, contenu } = evenement;
    if (contenu.type === "statut") return terminer(this.db);

    let dit = "";
    let effet: Effet | undefined;
    if (contenu.type === "texte") dit = contenu.texte.trim().slice(0, 2000);
    else if (contenu.type === "audio") {
      const t = await this.transcrire(contenu.mediaId, contenu.mime);
      if ("refus" in t) effet = async () => ({ message: texte(t.refus) });
      else dit = t.texte.slice(0, 2000);
    } else if (contenu.type === "bouton") {
      dit = contenu.titre;
      const [action, n] = contenu.id.split(":");
      if (action === "valider") effet = async (sql) => ({ message: await validerDevis(sql, contact.cle, Number(n)) });
      if (action === "annuler") effet = async (sql) => ({ message: await annulerDevis(sql, contact.cle, Number(n)) });
    }
    if (!effet && !dit) effet = async () => ({ message: texte("Je lis les messages écrits et les notes vocales. Dites-moi quelles plaques il vous faut.") });

    // L'appel au modèle, lent, reste hors de la transaction.
    effet ??= await this.comprendre(contact.cle, dit);

    await this.db.tx(async (sql) => {
      await ouvrirConversation(sql, contact.cle);
      let { message, question = false } = await effet(sql);
      if (contenu.type === "audio" && dit && message.type !== "document") {
        message = { ...message, texte: `J'ai entendu : « ${dit.length > 200 ? dit.slice(0, 200) + "…" : dit} »\n\n${message.texte}` };
      }
      if (dit) await this.noter(sql, contact.cle, "client", dit, false);
      if (message.type !== "document") await this.noter(sql, contact.cle, "assistant", message.texte, question);
      await repondre(sql, contact, message);
      await terminer(sql);
    });
  }

  abandon(e: Evenement): MessageSortant | undefined {
    return e.contenu.type === "statut" ? undefined : texte("Un problème technique m'empêche de répondre à ce message. Rien n'a été commandé. Pouvez-vous le renvoyer dans quelques minutes ?");
  }

  private async comprendre(cle: string, dit: string): Promise<Effet> {
    // Valider engage le client : la phrase est reconnue par le code, jamais interprétée par le modèle.
    const numero = lireValidation(dit);
    if (numero !== undefined) return async (sql) => ({ message: await validerDevis(sql, cle, numero) });
    const annulation = lireAnnulation(dit);
    if (annulation) return async (sql) => ({ message: await annulerDevis(sql, cle, annulation.numero) });

    const historique = (await this.db.query<Echange>("SELECT auteur, texte, question FROM messages WHERE contact_cle=$1 ORDER BY id DESC LIMIT 10", [cle])).reverse();
    const devis = await devisActif(this.db, cle);
    const action = await this.agent.decider({ message: dit, historique, catalogue: await lireCatalogue(this.db), ...(devis ? { devis } : {}) });
    return async (sql) => {
      switch (action.type) {
        case "devis": return { message: await creerDevis(sql, cle, action.lignes) };
        case "question": return { message: texte(action.texte), question: true };
        case "catalogue": return { message: await presenterCatalogue(sql) };
        case "annuler": return { message: await annulerDevis(sql, cle) };
        case "rappel": return { message: await rappelerValidation(sql, cle) };
      }
    };
  }

  private async transcrire(mediaId: string, mime: string): Promise<{ texte: string } | { refus: string }> {
    if (!this.agent.transcrire) return { refus: "Les notes vocales ne sont pas disponibles pour le moment. Pouvez-vous écrire votre demande ?" };
    const numero = await lireReglage(this.db, "phone_number_id");
    if (!numero) throw new ErreurDefinitive("aucun numéro configuré");
    try {
      const t = await this.agent.transcrire(await this.wa.telecharger(mediaId, numero, AUDIO_MAX), mime);
      return t ? { texte: t } : { refus: "Je n'ai pas compris la note vocale. Pouvez-vous la refaire ou écrire votre demande ?" };
    } catch (e) {
      if (e instanceof FichierTropGros) return { refus: "Cette note vocale est trop longue. Pouvez-vous en envoyer une plus courte ?" };
      throw e;
    }
  }

  private noter(sql: Sql, cle: string, auteur: Echange["auteur"], t: string, question: boolean) {
    return sql.query("INSERT INTO messages (contact_cle, auteur, texte, question) VALUES ($1,$2,$3,$4)", [cle, auteur, t, question]);
  }

  async admin() {
    const produits = await this.db.query("SELECT * FROM produits ORDER BY ref");
    const commandes = await this.db.query(`
      SELECT c.id, c.cree_le, d.numero, d.total_centimes, d.contact_cle,
        (SELECT string_agg(l.quantite || ' × ' || l.ref, ', ' ORDER BY l.ref) FROM lignes_devis l WHERE l.devis_id=d.id) AS contenu
      FROM commandes c JOIN devis d ON d.id=c.devis_id ORDER BY c.id DESC LIMIT 50`);
    return html`
      <section><h2>Commandes</h2>${tableau(["Référence", "Date", "Client", "Devis", "Contenu", "Total"],
        commandes.map((c) => [`CMD-${String(c.id).padStart(5, "0")}`, quand(c.cree_le), "…" + c.contact_cle.slice(-4), c.numero, c.contenu, euros(c.total_centimes)]),
        "Aucune commande pour le moment.")}</section>
      <section><h2>Stock</h2>${tableau(["Référence", "Produit", "Prix", "Stock", "Réservé", "Disponible"],
        produits.map((p) => [p.ref, p.nom, euros(p.prix_centimes), p.stock, p.reserve, p.stock - p.reserve]), "Catalogue vide.")}</section>`;
  }
}
