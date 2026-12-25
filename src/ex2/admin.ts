import type { Hono } from "hono";
import { html } from "hono/html";
import type { Db } from "../commun/db.ts";
import { quand, retour, tableau } from "../commun/serveur.ts";
import { normaliserNumero } from "../commun/whatsapp.ts";
import type { TransmissionOrdonnances } from "./ordonnances.ts";
import { analyserPdf, PDF_MAX } from "./pdf.ts";

const STATUT: Record<string, string> = {
  brouillon: "À autoriser", autorisee: "Autorisée", envoi: "Envoi en cours", envoyee: "Envoyée", revoquee: "Retirée",
  en_cours: "En cours", envoye: "Envoyé", remis: "Remis", lu: "Lu", echec: "Échec", a_verifier: "À vérifier",
};
const bouton = (chemin: string, libelle: string, second = false) =>
  html`<form method="post" action="${chemin}"><button class="${second ? "second" : ""}">${libelle}</button></form>`;

export function routesMedecin(app: Hono, db: Db, service: TransmissionOrdonnances) {
  app.post("/admin/patients", async (c) => {
    const f = await c.req.parseBody();
    const code = String(f.code ?? "").trim().toUpperCase();
    const nom = String(f.nom ?? "").trim();
    const telephone = normaliserNumero(String(f.telephone ?? ""));
    if (!/^[A-Z0-9][A-Z0-9-]{0,30}$/.test(code) || !nom) return retour(c, "erreur", "Indiquez un identifiant (lettres, chiffres, tirets) et un nom.");
    if (!telephone) return retour(c, "erreur", "Numéro du patient invalide : indiquez l'indicatif du pays, par exemple +33.");
    if ((await db.query("SELECT 1 FROM patients WHERE telephone=$1 AND code<>$2", [telephone, code])).length) return retour(c, "erreur", "Ce numéro appartient déjà à un autre patient.");
    // Réenregistrer un patient réinitialise l'association avec son compte WhatsApp.
    await db.query(
      `INSERT INTO patients (code, nom, telephone) VALUES ($1,$2,$3)
       ON CONFLICT (code) DO UPDATE SET nom=excluded.nom, telephone=excluded.telephone, bsuid=NULL`, [code, nom, telephone]);
    return retour(c, "ok", `Patient ${code} enregistré.`);
  });

  app.post("/admin/ordonnances", async (c) => {
    const f = await c.req.parseBody();
    const patient = (await db.query("SELECT id, code FROM patients WHERE id=$1", [Number(f.patient) || 0]))[0];
    const fichier = f.pdf;
    if (!patient || !(fichier instanceof File)) return retour(c, "erreur", "Choisissez un patient et un fichier PDF.");
    if (fichier.size > PDF_MAX) return retour(c, "erreur", "Le PDF dépasse 10 Mo.");
    const pdf = Buffer.from(await fichier.arrayBuffer());
    const a = await analyserPdf(pdf);
    if (!a) return retour(c, "erreur", "Ce fichier n'est pas un PDF.");
    if (a.type !== "ordonnance") return retour(c, "erreur", "Ce document n'est pas reconnu comme une ordonnance.");
    if (a.codes.length !== 1 || a.codes[0] !== patient.code) {
      return retour(c, "erreur", `Ce PDF porte l'identifiant ${a.codes.join(", ") || "(aucun)"} et non ${patient.code}. Il n'a pas été enregistré.`);
    }
    await db.query("INSERT INTO ordonnances (patient_id, nom_fichier, pdf) VALUES ($1,$2,$3)", [patient.id, `ordonnance-${patient.code}.pdf`, pdf]);
    return retour(c, "ok", "Ordonnance ajoutée. Relisez-la puis autorisez son envoi.");
  });

  app.post("/admin/ordonnances/:id/autoriser", async (c) => {
    const id = Number(c.req.param("id")) || 0;
    const r = await db.tx(async (sql) => {
      const o = (await sql.query("SELECT patient_id FROM ordonnances WHERE id=$1 AND statut='brouillon' FOR UPDATE", [id]))[0];
      if (!o) return { erreur: "Cette ordonnance ne peut plus être autorisée." };
      await sql.query("SELECT 1 FROM patients WHERE id=$1 FOR UPDATE", [o.patient_id]);
      if ((await sql.query("SELECT 1 FROM ordonnances WHERE patient_id=$1 AND statut IN ('autorisee','envoi')", [o.patient_id])).length) {
        return { erreur: "Ce patient a déjà une ordonnance autorisée. Retirez-la d'abord." };
      }
      await sql.query("UPDATE ordonnances SET statut='autorisee' WHERE id=$1", [id]);
      return { suite: await service.relancer(sql, o.patient_id) };
    });
    if ("erreur" in r) return retour(c, "erreur", r.erreur!);
    return retour(c, "ok", "Ordonnance autorisée. " + {
      relance: "Un résultat conforme l'attendait : elle part maintenant.",
      trop_ancien: "Le dernier résultat date de près de 24 heures ou plus : demandez au patient de le renvoyer.",
      rien: "Elle partira au prochain résultat conforme.",
    }[r.suite]);
  });

  app.post("/admin/ordonnances/:id/retirer", async (c) => {
    const r = await db.query("UPDATE ordonnances SET statut='revoquee' WHERE id=$1 AND statut IN ('brouillon','autorisee') RETURNING id", [Number(c.req.param("id")) || 0]);
    return r.length ? retour(c, "ok", "Ordonnance retirée.") : retour(c, "erreur", "Cette ordonnance est déjà partie ou retirée.");
  });

  app.post("/admin/envois/:id/:decision{recu|non-recu}", async (c) => {
    const recu = c.req.param("decision") === "recu";
    if (!(await service.trancher(Number(c.req.param("id")) || 0, recu))) return retour(c, "erreur", "Cet envoi n'est plus à vérifier.");
    return retour(c, "ok", recu ? "Envoi confirmé." : "Ordonnance de nouveau disponible. Le patient doit renvoyer son résultat.");
  });

  app.get("/admin/pdf/:table{ordonnances|resultats}/:id", async (c) => {
    const table = c.req.param("table") === "ordonnances" ? "ordonnances" : "resultats";
    const l = (await db.query(`SELECT pdf FROM ${table} WHERE id=$1`, [Number(c.req.param("id")) || 0]))[0];
    if (!l) return c.text("Introuvable", 404);
    return c.body(new Uint8Array(l.pdf), 200, { "content-type": "application/pdf", "content-disposition": "inline" });
  });
}

export async function pageMedecin(db: Db) {
  const patients = await db.query("SELECT id, code, nom, telephone FROM patients ORDER BY code");
  const ordonnances = await db.query("SELECT o.id, o.statut, o.cree_le, p.code, p.nom FROM ordonnances o JOIN patients p ON p.id=o.patient_id ORDER BY o.id DESC LIMIT 50");
  const envois = await db.query("SELECT v.*, p.code FROM envois v JOIN patients p ON p.id=v.patient_id ORDER BY v.id DESC LIMIT 50");
  const resultats = await db.query("SELECT r.id, r.constat, r.recu_le, p.code FROM resultats r JOIN patients p ON p.id=r.patient_id ORDER BY r.id DESC LIMIT 50");
  return html`
    <section><h2>Patients</h2>
      <form method="post" action="/admin/patients">
        <label>Identifiant <input name="code" required placeholder="P01"></label>
        <label>Nom <input name="nom" required></label>
        <label>WhatsApp avec indicatif <input name="telephone" required placeholder="+33 6 12 34 56 78"></label>
        <button>Enregistrer</button>
      </form>
      ${tableau(["Identifiant", "Nom", "WhatsApp"], patients.map((p) => [p.code, p.nom, "+" + p.telephone]), "Aucun patient.")}
    </section>
    <section><h2>Ordonnances</h2>
      <form method="post" action="/admin/ordonnances" enctype="multipart/form-data">
        <label>Patient <select name="patient" required>${patients.map((p) => html`<option value="${p.id}">${p.code} ${p.nom}</option>`)}</select></label>
        <label>Fichier PDF <input type="file" name="pdf" accept="application/pdf" required></label>
        <button>Ajouter</button>
      </form>
      ${tableau(["Patient", "Ajoutée", "Statut", ""], ordonnances.map((o) => [
        `${o.code} ${o.nom}`, quand(o.cree_le), STATUT[o.statut],
        html`<a href="/admin/pdf/ordonnances/${o.id}">Voir</a> ${o.statut === "brouillon" ? bouton(`/admin/ordonnances/${o.id}/autoriser`, "Autoriser") : ""}${["brouillon", "autorisee"].includes(o.statut) ? bouton(`/admin/ordonnances/${o.id}/retirer`, "Retirer", true) : ""}`,
      ]), "Aucune ordonnance.")}
    </section>
    <section><h2>Envois</h2>
      ${tableau(["Patient", "Date", "Statut", "Détail", ""], envois.map((v) => [
        v.code, quand(v.cree_le), STATUT[v.statut], v.erreur ?? "",
        v.statut === "a_verifier" ? html`${bouton(`/admin/envois/${v.id}/recu`, "Le patient l'a reçue")}${bouton(`/admin/envois/${v.id}/non-recu`, "Il ne l'a pas reçue", true)}` : "",
      ]), "Aucun envoi.")}
    </section>
    <section><h2>Résultats reçus</h2>
      ${tableau(["Patient", "Date", "Constat", ""], resultats.map((r) => [r.code, quand(r.recu_le), r.constat, html`<a href="/admin/pdf/resultats/${r.id}">Voir</a>`]), "Aucun résultat.")}
    </section>`;
}
