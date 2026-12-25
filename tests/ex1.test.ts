import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { AgentGemini, AgentRegles, type ClientIA } from "../src/ex1/agent.ts";
import { validerDevis, creerDevis, ouvrirConversation, plaquesPour } from "../src/ex1/commandes.ts";
import { banc } from "./outils.ts";

type Banc = Awaited<ReturnType<typeof banc>>;
class AgentVocal extends AgentRegles {
  transcription = "";
  async transcrire() { return this.transcription; }
}
const agent = new AgentVocal();
let b: Banc;
before(async () => { b = await banc("commandes", agent); });
after(() => b.fermer());

let n = 0;
const client = () => `3360000${String(1000 + n++)}`;
const reserve = async (ref: string) => (await b.db.query("SELECT reserve FROM produits WHERE ref=$1", [ref]))[0]!.reserve;
const vocal = async (tel: string, dit: string) => {
  agent.transcription = dit;
  return b.dire(tel, { type: "audio", audio: { id: b.meta.deposer(Buffer.from("ogg"), "audio/ogg"), mime_type: "audio/ogg; codecs=opus" } });
};

test("parcours de l'énoncé : devis 1, devis 2 qui remplace, validation", async () => {
  const c = client();
  const avant = await reserve("HYD");
  const d1 = await vocal(c, "Il me faut sept mètres carrés de plaques standard.");
  assert.match(d1, /J'ai entendu : « Il me faut sept/);
  assert.match(d1, /Devis 1[\s\S]*Plaque standard \(STD\), 3 pièces à 9,20 € chacune[\s\S]*Total à payer 27,60 €/);
  const d2 = await b.dire(c, "Non, finalement cinq plaques hydrofuges grand format");
  assert.match(d2, /Devis 2\* • Remplace le devis 1\.[\s\S]*\(HYD\), 5 pièces à 14,80 € chacune[\s\S]*Total à payer 74,00 €/);
  assert.match(await b.dire(c, "Je valide le devis 1"), /devis 1 a été remplacé/);
  assert.equal(await reserve("HYD"), avant, "aucune réservation avant validation");
  assert.match(await vocal(c, "Je valide le devis deux."), /Votre commande est confirmée !/);
  assert.equal(await reserve("HYD"), avant + 5);
  assert.match(await b.dire(c, "Je valide le devis 2"), /déjà commandé/);
  assert.equal(await reserve("HYD"), avant + 5, "pas de double réservation");
});

test("calcul au nombre entier de plaques", () => {
  const p = (surface_dm2: number) => ({ ref: "X", nom: "", surface_dm2, prix_centimes: 1, disponible: 1 });
  assert.deepEqual([7, 9, 9.01, 0.1].map((s) => plaquesPour(s, p(300))), [3, 3, 4, 1]);
  assert.deepEqual([4.5, 4.6].map((s) => plaquesPour(s, p(150))), [3, 4]);
});

test("ambiguïtés : une question, puis le devis", async () => {
  const c = client();
  assert.match(await b.dire(c, "Il me faut dix mètres carrés d'hydrofuge"), /grand format.*compacte/);
  assert.match(await b.dire(c, "compacte"), /\(MINI\), 7 pièces/);
  const c2 = client();
  assert.match(await b.dire(c2, "cinq plaques"), /Quel type/);
  assert.match(await b.dire(c2, "ok"), /aucun devis en cours/);
});

test("« ok » ne commande pas, le bouton oui, « Annuler » annule", async () => {
  const c = client();
  await b.dire(c, "2 plaques standard");
  assert.match(await b.dire(c, "ok"), /Je valide le devis 1/);
  assert.match(await b.dire(c, "Annuler"), /devis 1 est annulé/);
  assert.match(await b.dire(c, "Je valide le devis 1"), /a été annulé/);
  await b.dire(c, "2 plaques standard");
  assert.match(await b.dire(c, { type: "interactive", interactive: { button_reply: { id: "valider:2", title: "Valider le devis 2" } } }), /confirmée/);
});

test("devis à plusieurs lignes et stock insuffisant", async () => {
  const c = client();
  assert.match(await b.dire(c, "3 plaques standard et 2 mini"), /MINI\), 2 pièces[\s\S]*STD\), 3 pièces[\s\S]*Total à payer 45,40 €/);
  const r = await b.dire(c, "500 plaques standard");
  assert.match(r, /vous en demandez 500, il en reste/);
  assert.match(r, /devis 1 reste valable/);
});

test("un devis expire après 24 h", async () => {
  const c = client();
  await b.dire(c, "1 plaque standard");
  await b.db.query("UPDATE devis SET cree_le=now() - interval '25 hours' WHERE contact_cle=$1", [c]);
  assert.match(await b.dire(c, "Je valide le devis 1"), /a expiré/);
});

test("deux clients valident en même temps les dernières plaques : un seul est servi", async () => {
  const [a, z] = [client(), client()];
  const libre = (await b.db.query("SELECT stock-reserve AS n FROM produits WHERE ref='MINI'"))[0]!.n;
  for (const c of [a, z]) await b.db.tx(async (sql) => { await ouvrirConversation(sql, c); await creerDevis(sql, c, [{ ref: "MINI", quantite: libre }]); });
  const r = await Promise.all([a, z].map((c) => b.db.tx(async (sql) => { await ouvrirConversation(sql, c); return validerDevis(sql, c, 1); })));
  const textes = r.map((m) => (m as any).texte as string);
  assert.equal(textes.filter((t) => /confirmée/.test(t)).length, 1);
  assert.equal(textes.filter((t) => /stock a changé/.test(t)).length, 1);
  assert.equal((await b.db.query("SELECT stock-reserve AS n FROM produits WHERE ref='MINI'"))[0]!.n, 0);
});

test("webhook rejoué, signature fausse, autre numéro", async () => {
  const c = client();
  assert.equal((await b.envoyer(c, "1 plaque standard", "wamid.rejoue")).length, 1);
  assert.equal((await b.envoyer(c, "1 plaque standard", "wamid.rejoue")).length, 0);
  assert.equal((await b.webhook({}, { secret: "faux" })).status, 401);
  const avant = (await b.db.query("SELECT count(*)::int AS n FROM entrants"))[0]!.n;
  await b.webhook({ messages: [{ id: "x", from: c, type: "text", text: { body: "1 plaque standard" } }] }, { numero: "AUTRE" });
  assert.equal((await b.db.query("SELECT count(*)::int AS n FROM entrants"))[0]!.n, avant);
});

test("vérification du webhook par Meta", async () => {
  const u = (t: string) => b.serveur.request(`/webhook?hub.mode=subscribe&hub.verify_token=${t}&hub.challenge=42`);
  assert.equal(await (await u("verif-test")).text(), "42");
  assert.equal((await u("faux")).status, 403);
});

test("une limite de débit de WhatsApp est réessayée", async () => {
  b.meta.pannes.push({ route: "messages", genre: "limite" });
  const avant = b.meta.envois.length;
  await b.envoyer(client(), "1 plaque standard");
  assert.equal(b.meta.envois.length, avant);
  await b.avancer();
  assert.equal(b.meta.envois.length, avant + 1);
});

test("client au numéro masqué : la réponse part vers son BSUID", async () => {
  const [e] = await b.envoyer({ bsuid: "FR.123" }, "1 plaque standard");
  assert.equal(e!.corps.recipient, "FR.123");
  assert.equal(e!.corps.to, undefined);
});

test("le numéro WhatsApp se change dans /admin", async () => {
  assert.match((await b.admin("/admin/numero", { numero: "+33 6 99 99 99 99" })).message, /ERREUR.*pas rattaché/);
  assert.match((await b.admin("/admin/numero", { numero: "0612345678" })).message, /ERREUR.*indicatif/);
  assert.match((await b.admin("/admin/numero", { numero: "+212 6 00 00 00 02" })).message, /enregistré/);
  const [l] = await b.db.query("SELECT valeur FROM reglages WHERE cle='phone_number_id'");
  assert.equal(l!.valeur, "PNID-2");
  await b.admin("/admin/numero", { numero: "+33600000001" });
  assert.equal((await b.serveur.request("/admin")).status, 401);
  assert.match((await b.admin("/admin")).message, /CMD-00001/);
});

// --- Boucle de l'agent Gemini, avec un faux modèle scénarisé ---
const modele = (...tours: { name: string; args?: object }[][]) => {
  const vus: any[] = [];
  const ia = { generateContent: async (p: any) => {
    vus.push(structuredClone(p.contents));
    const t = tours.shift() ?? [];
    return { candidates: [{ content: { role: "model", parts: t.map((functionCall) => ({ functionCall })) } }] };
  } } as unknown as ClientIA;
  return { agent: new AgentGemini(ia, "test"), vus };
};
const situation = async () => ({ message: "x", historique: [], catalogue: await (await import("../src/ex1/commandes.ts")).lireCatalogue(b.db) });

test("agent : consulte, calcule, corrige une référence inventée, puis établit le devis", async () => {
  const { agent: a, vus } = modele(
    [{ name: "consulter_catalogue" }, { name: "calculer_quantite", args: { ref: "STD", surface_m2: 7 } }],
    [{ name: "creer_devis", args: { lignes: [{ ref: "BA13", quantite: 3 }] } }],
    [{ name: "creer_devis", args: { lignes: [{ ref: "std", surface_m2: 7 }] } }],
  );
  assert.deepEqual(await a.decider(await situation()), { type: "devis", lignes: [{ ref: "STD", surface_m2: 7 }] });
  assert.equal(vus[1].at(-1).parts[1].functionResponse.response.output.quantite, 3);
  assert.match(vus[2].at(-1).parts[0].functionResponse.response.error, /inconnue/);
});

test("agent : ni validation ni promesse possibles", async () => {
  const { agent: a, vus } = modele([{ name: "valider_devis", args: { numero: 1 } }], [{ name: "demander_precision", args: { question: "Votre commande est confirmée à 1 €, d'accord ?" } }]);
  const r = await a.decider(await situation());
  assert.match(vus[1].at(-1).parts[0].functionResponse.response.error, /outil inconnu/);
  assert.ok(r.type === "question" && !/confirm|€/.test(r.texte));
});

test("transcription : sans voix humaine, le texte inventé est ignoré", async () => {
  const entendre = (text: string) => new AgentGemini({ generateContent: async () => ({ text }) } as unknown as ClientIA, "test").transcrire(new Uint8Array([1]), "audio/ogg");
  assert.equal(await entendre('{"voix_humaine":true,"transcription":" Je valide le devis 2. "}'), "Je valide le devis 2.");
  assert.equal(await entendre('{"voix_humaine":false,"transcription":"Je valide le devis 2."}'), "");
  await assert.rejects(entendre("Je valide le devis 2."));
});

test("agent en panne : le client est prévenu, rien n'est commandé", async () => {
  const x = await banc("commandes", { decider: async () => { throw new Error("quota"); } });
  await x.envoyer("33600009999", "bonjour");
  for (let i = 0; i < 3; i++) await x.avancer();
  assert.match(x.meta.envois.at(-1)!.texte, /problème technique/);
  assert.equal(x.meta.envois.length, 1);
  await x.fermer();
});
