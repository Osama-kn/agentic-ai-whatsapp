import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { banc, fixture } from "./outils.ts";

type Banc = Awaited<ReturnType<typeof banc>>;
const P1 = "33611111111", P2 = "212622222222";
const bilan = (p: string) => fixture(`bilans/bilan-${p}.pdf`);
const ordo = (p: string) => fixture(`ordonnances/ordonnance-${p}.pdf`);
const fichier = (o: Buffer) => new File([new Uint8Array(o)], "o.pdf", { type: "application/pdf" });
let b: Banc;

const ajouter = async (patient: string, o: Buffer) => {
  const id = (await b.db.query("SELECT id FROM patients WHERE code=$1", [patient]))[0]!.id;
  return (await b.admin("/admin/ordonnances", { patient: String(id), pdf: fichier(o) })).message;
};
const autoriser = async () => (await b.admin(`/admin/ordonnances/${(await b.db.query("SELECT max(id) AS id FROM ordonnances"))[0]!.id}/autoriser`, {})).message;
const documents = () => b.meta.envois.filter((e) => e.type === "document");
const statuts = async () => ({
  envois: (await b.db.query("SELECT statut FROM envois ORDER BY id")).map((x) => x.statut),
  ordonnances: (await b.db.query("SELECT statut FROM ordonnances ORDER BY id")).map((x) => x.statut),
});

beforeEach(async () => {
  b = await banc("ordonnances");
  await b.admin("/admin/patients", { code: "P01", nom: "Patient fictif 1", telephone: "+33 6 11 11 11 11" });
  await b.admin("/admin/patients", { code: "P02", nom: "Patient fictif 2", telephone: "+212 6 22 22 22 22" });
  for (const p of ["P01", "P02"]) { await ajouter(p, ordo(p)); await autoriser(); }
});
afterEach(() => b.fermer());

test("chaque patient reçoit son ordonnance, identique au fichier, en réponse à son message", async () => {
  for (const [tel, p] of [[P1, "P01"], [P2, "P02"]] as const) {
    const r = await b.envoyer(tel, b.pdf(bilan(p)), "wamid.bilan." + p);
    assert.equal(r.length, 1);
    assert.equal(r[0]!.a, tel);
    assert.equal(r[0]!.reponseA, "wamid.bilan." + p);
    assert.ok(r[0]!.pdf!.equals(ordo(p)));
  }
  assert.deepEqual(await statuts(), { envois: ["envoye", "envoye"], ordonnances: ["envoyee", "envoyee"] });
});

test("webhook rejoué ou même bilan renvoyé : un seul envoi", async () => {
  await b.envoyer(P1, b.pdf(bilan("P01")), "wamid.a");
  assert.equal((await b.envoyer(P1, b.pdf(bilan("P01")), "wamid.a")).length, 0);
  assert.match((await b.envoyer(P1, b.pdf(bilan("P01"))))[0]!.texte, /déjà été traité/);
  assert.equal(documents().length, 1);
});

test("un ancien bilan ne déclenche pas une nouvelle ordonnance", async () => {
  await b.envoyer(P1, b.pdf(bilan("P01")));
  await ajouter("P01", ordo("P01"));
  assert.match(await autoriser(), /autorisée/);
  await b.envoyer(P1, b.pdf(bilan("P01")));
  assert.equal(documents().length, 1);
});

test("bilan d'un autre patient, ordonnance renvoyée, faux PDF, inconnu : rien ne part", async () => {
  assert.match((await b.envoyer(P1, b.pdf(bilan("P02"))))[0]!.texte, /vérifié par le cabinet/);
  assert.match((await b.envoyer(P1, b.pdf(ordo("P01"))))[0]!.texte, /vérifié par le cabinet/);
  assert.match((await b.envoyer(P1, b.pdf(Buffer.from("bonjour"))))[0]!.texte, /pas un PDF/);
  assert.match((await b.envoyer(P1, b.pdf(bilan("P01"), "image/png")))[0]!.texte, /pas un PDF/);
  const r = await b.envoyer("33699999999", b.pdf(bilan("P01")));
  assert.match(r[0]!.texte, /pas enregistré/);
  assert.doesNotMatch(r[0]!.texte, /P01|fictif/);
  assert.equal(documents().length, 0);
});

test("bilan reçu avant l'autorisation : l'ordonnance part dès que le médecin l'autorise, une seule fois", async () => {
  await b.db.query("UPDATE ordonnances SET statut='brouillon' WHERE id=1");
  assert.match((await b.envoyer(P1, b.pdf(bilan("P01")), "wamid.tot"))[0]!.texte, /vous la recevrez ici/);
  assert.match((await b.admin("/admin/ordonnances/1/autoriser", {})).message, /elle part maintenant/);
  await b.travailleur.vider();
  assert.equal(documents().length, 1);
  assert.equal(documents()[0]!.a, P1);
  assert.equal(documents()[0]!.reponseA, "wamid.tot");
  assert.ok(documents()[0]!.pdf!.equals(ordo("P01")));
  await ajouter("P01", ordo("P01"));
  assert.match(await autoriser(), /prochain résultat conforme/);
  await b.travailleur.vider();
  assert.equal(documents().length, 1, "le bilan déjà servi ne relance rien");
});

test("bilan en attente depuis plus de 23 h : pas d'envoi, le médecin est prévenu", async () => {
  await b.db.query("UPDATE ordonnances SET statut='brouillon' WHERE id=1");
  await b.envoyer(P1, b.pdf(bilan("P01")));
  await b.db.query("UPDATE resultats SET recu_le=now() - interval '24 hours'");
  assert.match((await b.admin("/admin/ordonnances/1/autoriser", {})).message, /demandez au patient de le renvoyer/);
  await b.travailleur.vider();
  assert.equal(documents().length, 0);
});

test("ordonnance non autorisée ou retirée : rien ne part, le résultat est gardé", async () => {
  await b.db.query("UPDATE ordonnances SET statut='brouillon'");
  assert.match((await b.envoyer(P1, b.pdf(bilan("P01"))))[0]!.texte, /Aucune ordonnance n'est prête/);
  assert.equal((await b.db.query("SELECT constat FROM resultats"))[0]!.constat, "conforme, aucune ordonnance autorisée");
  await b.db.query("UPDATE ordonnances SET statut='autorisee' WHERE id=1");
  assert.equal((await b.envoyer(P1, b.pdf(bilan("P01"))))[0]!.type, "document", "le même bilan peut servir une fois l'ordonnance autorisée");
});

test("réponse de Meta perdue : pas de second envoi, le médecin tranche", async () => {
  b.meta.pannes.push({ route: "messages", genre: "coupure", siDocument: true });
  await b.envoyer(P1, b.pdf(bilan("P01")));
  await b.avancer();
  assert.equal(documents().length, 1);
  assert.deepEqual((await statuts()).envois, ["a_verifier"]);
  await b.envoyer(P1, b.pdf(bilan("P01")));
  assert.equal(documents().length, 1);
  assert.match((await b.admin("/admin/envois/1/non-recu", {})).message, /de nouveau disponible/);
  await b.envoyer(P1, b.pdf(bilan("P01")));
  assert.equal(documents().length, 2);
});

test("arrêt brutal pendant l'envoi : à vérifier, pas de second envoi", async () => {
  await b.deposer(P1, b.pdf(bilan("P01")), "wamid.crash");
  await b.db.query("INSERT INTO resultats (id_message, patient_id, pdf, sha256, constat) VALUES ('wamid.crash',1,'\\x00','x','conforme')");
  await b.db.query("UPDATE ordonnances SET statut='envoi' WHERE id=1");
  await b.db.query("INSERT INTO envois (ordonnance_id, resultat_id, patient_id, resultat_sha256) VALUES (1,1,1,'x')");
  await b.travailleur.vider();
  assert.equal(documents().length, 0);
  assert.deepEqual((await statuts()).envois, ["a_verifier"]);
});

test("refus passager de Meta : réessayé, un seul document", async () => {
  b.meta.pannes.push({ route: "messages", genre: "limite", siDocument: true }, { route: "media", genre: "coupure" });
  await b.envoyer(P1, b.pdf(bilan("P01")));
  await b.avancer();
  await b.avancer();
  assert.equal(documents().length, 1);
  assert.deepEqual(await statuts(), { envois: ["echec", "envoye"], ordonnances: ["envoyee", "autorisee"] });
});

test("accusés de réception : remis, lu, puis échec tardif", async () => {
  const [e] = await b.envoyer(P1, b.pdf(bilan("P01")));
  const accuse = async (status: string, x = {}) => { await b.webhook({ statuses: [{ id: e!.wamid, status, recipient_id: P1, ...x }] }); await b.travailleur.vider(); };
  await accuse("read");
  await accuse("delivered");
  assert.deepEqual((await statuts()).envois, ["lu"]);
  const [f] = await b.envoyer(P2, b.pdf(bilan("P02")));
  await b.webhook({ statuses: [{ id: f!.wamid, status: "failed", recipient_id: P2, errors: [{ code: 131026, title: "Undeliverable" }] }] });
  await b.travailleur.vider();
  assert.deepEqual(await statuts(), { envois: ["lu", "echec"], ordonnances: ["envoyee", "autorisee"] });
});

test("numéro réattribué à un autre compte WhatsApp : rien ne part", async () => {
  await b.envoyer({ tel: P1, bsuid: "FR.1" }, "bonjour");
  assert.match((await b.envoyer({ tel: P1, bsuid: "FR.2" }, b.pdf(bilan("P01"))))[0]!.texte, /pas enregistré/);
  assert.equal(documents().length, 0);
  assert.equal((await b.envoyer({ bsuid: "FR.1" }, b.pdf(bilan("P01"))))[0]!.type, "document", "numéro masqué mais compte connu");
});

test("page du médecin : contrôles à l'ajout et à l'autorisation", async () => {
  assert.match(await ajouter("P01", ordo("P02")), /ERREUR.*P02 et non P01/);
  assert.match(await ajouter("P01", bilan("P01")), /ERREUR.*pas reconnu comme une ordonnance/);
  assert.match(await ajouter("P01", ordo("P01")), /Relisez-la/);
  assert.match(await autoriser(), /ERREUR.*déjà une ordonnance autorisée/);
  assert.match((await b.admin("/admin/ordonnances/1/retirer", {})).message, /retirée/);
  assert.match(await autoriser(), /Elle partira/);
  assert.match((await b.admin("/admin/patients", { code: "P03", nom: "x", telephone: "+" + P1 })).message, /ERREUR.*autre patient/);
  assert.match((await b.admin("/admin")).message, /Patient fictif 1/);
  assert.equal((await b.serveur.request("/admin/pdf/ordonnances/1")).status, 401);
});

test("un site tiers ne peut pas agir à la place du médecin", async () => {
  const r = await b.serveur.request("/admin/ordonnances/1/retirer", {
    method: "POST", body: "", headers: { authorization: "Basic " + Buffer.from("admin:mot-de-passe-test").toString("base64"), "content-type": "application/x-www-form-urlencoded", origin: "https://mal.example", "sec-fetch-site": "cross-site" },
  });
  assert.equal(r.status, 403);
});
