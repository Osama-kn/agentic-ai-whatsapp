/** Conversation de l'énoncé, hors ligne : vrai code, Meta simulée, notes vocales remplacées par leur transcription. */
import { AgentRegles } from "../src/ex1/agent.ts";
import { banc } from "./outils.ts";

let entendu = "";
const agent = Object.assign(new AgentRegles(), { transcrire: async () => entendu });
const b = await banc("commandes", agent);
const dialogue = async (dit: string, vocal = false) => {
  console.log(`\nCHEF DE CHANTIER${vocal ? " (note vocale)" : ""}\n  ${dit}`);
  entendu = dit;
  const m = vocal ? { type: "audio", audio: { id: b.meta.deposer(Buffer.from("ogg"), "audio/ogg"), mime_type: "audio/ogg; codecs=opus" } } : dit;
  for (const e of await b.envoyer("33612345678", m)) {
    const boutons = e.corps.interactive?.action.buttons.map((x: any) => `[${x.reply.title}]`).join(" ");
    console.log(`PIOLET\n  ${e.texte.replaceAll("\n", "\n  ")}${boutons ? "\n  " + boutons : ""}`);
  }
};
await dialogue("Il me faut sept mètres carrés de plaques standard.", true);
await dialogue("Non, finalement cinq plaques hydrofuges grand format");
await dialogue("Je valide le devis 1");
await dialogue("ok");
await dialogue("Je valide le devis 2", true);
await dialogue("Je valide le devis 2");
console.log("\nSTOCK");
for (const p of await b.db.query("SELECT ref, stock, reserve FROM produits ORDER BY ref")) console.log(`  ${p.ref} : ${p.stock} en stock, ${p.reserve} réservées`);
await b.fermer();
