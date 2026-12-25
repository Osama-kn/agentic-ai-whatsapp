import type { Config } from "./commun/config.ts";
import { ecrireReglage, lireReglage, ouvrirDb, SCHEMA_COMMUN } from "./commun/db.ts";
import { Travailleur } from "./commun/file.ts";
import { creerServeur } from "./commun/serveur.ts";
import { WhatsApp } from "./commun/whatsapp.ts";
import { AgentGemini, AgentRegles, type Agent } from "./ex1/agent.ts";
import { AssistantCommandes } from "./ex1/assistant.ts";
import { SCHEMA_EX1, semerCatalogue } from "./ex1/schema.ts";
import { pageMedecin, routesMedecin } from "./ex2/admin.ts";
import { TransmissionOrdonnances } from "./ex2/ordonnances.ts";
import { SCHEMA_EX2 } from "./ex2/schema.ts";

/** Une image, deux services : APP choisit l'exercice. Chacun a sa base et ses droits. */
export async function creerApp(config: Config, o: { dossier?: string; agent?: Agent } = {}) {
  const commandes = config.APP === "commandes";
  const db = await ouvrirDb(config.DATABASE_URL, SCHEMA_COMMUN + (commandes ? SCHEMA_EX1 : SCHEMA_EX2), o.dossier);
  if (config.WHATSAPP_PHONE_NUMBER_ID && !(await lireReglage(db, "phone_number_id"))) {
    await ecrireReglage(db, "phone_number_id", config.WHATSAPP_PHONE_NUMBER_ID);
  }
  const wa = new WhatsApp({ url: config.GRAPH_URL, token: config.WHATSAPP_TOKEN, wabaId: config.WHATSAPP_WABA_ID });

  if (commandes) {
    await semerCatalogue(db);
    const agent = o.agent ?? (config.AGENT === "gemini" ? AgentGemini.depuisConfig(config) : new AgentRegles());
    const assistant = new AssistantCommandes(db, wa, agent);
    const travailleur = new Travailleur(db, wa, assistant);
    return { db, travailleur, serveur: creerServeur({ config, db, wa, travailleur }, "PIOLET, commandes WhatsApp", () => assistant.admin()) };
  }
  const service = new TransmissionOrdonnances(db, wa);
  const travailleur = new Travailleur(db, wa, service);
  const serveur = creerServeur({ config, db, wa, travailleur }, "Cabinet, résultats et ordonnances", () => pageMedecin(db));
  routesMedecin(serveur, db, service);
  return { db, travailleur, serveur };
}
