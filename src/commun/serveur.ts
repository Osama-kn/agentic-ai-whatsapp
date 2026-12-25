import { Hono } from "hono";
import { basicAuth } from "hono/basic-auth";
import { bodyLimit } from "hono/body-limit";
import { csrf } from "hono/csrf";
import { html } from "hono/html";
import { timingSafeEqual, createHash } from "node:crypto";
import type { Config } from "./config.ts";
import { ecrireReglage, lireReglage, type Db } from "./db.ts";
import { journal, recevoir, type Travailleur } from "./file.ts";
import { lireWebhook, normaliserNumero, signatureValide, type WhatsApp } from "./whatsapp.ts";

export interface Contexte {
  config: Config;
  db: Db;
  wa: WhatsApp;
  travailleur: Travailleur;
}
type Fragment = ReturnType<typeof html>;

const egal = (a: string, b: string) => {
  const h = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(h(a), h(b));
};

export function creerServeur(ctx: Contexte, titre: string, contenuAdmin: () => Promise<Fragment>) {
  const { config, db, wa } = ctx;
  const app = new Hono();
  app.onError((e, c) => {
    if ("getResponse" in e) return (e as any).getResponse();
    journal("erreur", "requête en échec", { chemin: c.req.path, detail: e.message });
    return c.text("Erreur interne", 500);
  });

  app.get("/sante", async (c) => {
    await db.query("SELECT 1");
    return c.text("ok");
  });

  app.get("/webhook", (c) => {
    const ok = c.req.query("hub.mode") === "subscribe" && egal(c.req.query("hub.verify_token") ?? "", config.WHATSAPP_VERIFY_TOKEN);
    return ok ? c.text(c.req.query("hub.challenge") ?? "") : c.text("Refusé", 403);
  });

  app.post("/webhook", bodyLimit({ maxSize: 4 * 1024 * 1024 }), async (c) => {
    const corps = Buffer.from(await c.req.arrayBuffer());
    if (!signatureValide(corps, c.req.header("x-hub-signature-256"), config.WHATSAPP_APP_SECRET)) return c.text("Signature invalide", 401);
    let json: unknown;
    try {
      json = JSON.parse(corps.toString("utf8"));
    } catch {
      return c.text("JSON invalide", 400);
    }
    const { evenements, ignores } = lireWebhook(json, await lireReglage(db, "phone_number_id"));
    if (ignores) journal("alerte", "événements ignorés : autre numéro ou expéditeur illisible", { nombre: ignores });
    // On ne répond 200 qu'une fois tout enregistré ; sinon Meta renverra le webhook.
    await db.tx(async (sql) => {
      for (const e of evenements) await recevoir(sql, e);
    });
    ctx.travailleur.reveiller();
    return c.text("ok");
  });

  app.use("/admin/*", bodyLimit({ maxSize: 12 * 1024 * 1024 }));
  app.use("/admin/*", basicAuth({ verifyUser: (u, p) => egal(u, "admin") && egal(p, config.ADMIN_PASSWORD) }));
  app.use("/admin/*", csrf());
  app.use("/admin/*", async (c, next) => {
    await next();
    c.header("cache-control", "no-store");
    c.header("x-content-type-options", "nosniff");
    c.header("x-frame-options", "DENY");
    c.header("referrer-policy", "same-origin");
  });

  app.get("/admin", async (c) => {
    const numero = await lireReglage(db, "numero_affiche");
    const id = await lireReglage(db, "phone_number_id");
    return c.html(page(titre, c.req.query("ok"), c.req.query("erreur"), html`
      <section>
        <h2>Numéro WhatsApp</h2>
        <p>${id ? html`Actif : <strong>${numero ?? "défini au démarrage"}</strong>` : "Aucun numéro actif : les messages reçus sont ignorés."}</p>
        <form method="post" action="/admin/numero">
          <label>Numéro avec indicatif <input name="numero" required placeholder="+33 6 12 34 56 78"></label>
          <button>Utiliser ce numéro</button>
        </form>
      </section>
      ${await contenuAdmin()}`));
  });

  app.post("/admin/numero", async (c) => {
    const saisie = normaliserNumero(String((await c.req.parseBody()).numero ?? ""));
    if (!saisie) return retour(c, "erreur", "Numéro invalide : indiquez l'indicatif du pays, par exemple +33.");
    const trouve = await wa.trouverNumero(saisie).catch((e) => {
      journal("erreur", "recherche du numéro", { detail: (e as Error).message });
      return null;
    });
    if (trouve === null) return retour(c, "erreur", "WhatsApp ne répond pas. Le numéro n'a pas été changé.");
    if (!trouve) return retour(c, "erreur", "Ce numéro n'est pas rattaché au compte WhatsApp Business.");
    await db.tx(async (sql) => {
      await ecrireReglage(sql, "phone_number_id", trouve.id);
      await ecrireReglage(sql, "numero_affiche", trouve.affiche);
    });
    return retour(c, "ok", "Numéro enregistré.");
  });
  return app;
}

export const retour = (c: any, type: "ok" | "erreur", message: string) =>
  c.redirect(`/admin?${type}=${encodeURIComponent(message)}`, 303);

const page = (titre: string, ok: string | undefined, erreur: string | undefined, contenu: Fragment) => html`<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${titre}</title>
<style>
:root{color-scheme:light}
body{font:16px/1.5 system-ui,sans-serif;max-width:1040px;margin:0 auto;padding:24px 16px 64px;color:#1c2526;background:#fff}
h1{font-size:26px;margin:0 0 8px}h2{font-size:19px;margin:0 0 8px}
section{border-top:1px solid #cfd8d6;padding:20px 0}
form{display:flex;flex-wrap:wrap;gap:12px;align-items:end;margin:8px 0}td form{display:inline-flex;margin:0 6px 0 0}
label{display:grid;gap:4px;font-size:14px}input,select,button{font:inherit;padding:8px 10px;border:1px solid #879693;border-radius:6px;background:#fff}
button{background:#0b5d4e;border-color:#0b5d4e;color:#fff;cursor:pointer}button.second{background:#fff;color:#0b5d4e}
.table{overflow-x:auto}table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:8px 12px 8px 0;border-bottom:1px solid #e3e9e8;vertical-align:top}th{font-size:14px;font-weight:600}
.note{padding:10px 14px;border-radius:6px;background:#e2f3ec}.erreur{background:#fbe6e2}
</style></head><body><h1>${titre}</h1>
${ok ? html`<p class="note" role="status">${ok}</p>` : ""}${erreur ? html`<p class="note erreur" role="alert">${erreur}</p>` : ""}
${contenu}</body></html>`;

export function tableau(colonnes: string[], lignes: unknown[][], vide: string): Fragment {
  if (!lignes.length) return html`<p>${vide}</p>`;
  return html`<div class="table"><table><thead><tr>${colonnes.map((c) => html`<th>${c}</th>`)}</tr></thead>
    <tbody>${lignes.map((l) => html`<tr>${l.map((v) => html`<td>${v as any}</td>`)}</tr>`)}</tbody></table></div>`;
}
export const quand = (d: Date | string) =>
  new Date(d).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short", timeZone: process.env.TZ_AFFICHAGE ?? "Europe/Paris" });
