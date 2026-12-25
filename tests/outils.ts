import { createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { creerApp } from "../src/app.ts";
import { lireConfig } from "../src/commun/config.ts";
import type { Agent } from "../src/ex1/agent.ts";

process.env.SILENCE ??= "1";
export const NUMERO = "PNID-1";
export const fixture = (chemin: string) => readFileSync(new URL(`../fixtures/${chemin}`, import.meta.url));

export interface Envoi { a: string; type: string; texte: string; pdf?: Buffer; reponseA?: string; corps: any; wamid: string }

/** Faux serveur Graph API : mêmes routes que Meta, pannes à la demande. */
export async function metaSimulee() {
  const envois: Envoi[] = [];
  const medias = new Map<string, { octets: Buffer; mime: string }>();
  const pannes: { route: "messages" | "media"; genre: "refus" | "limite" | "coupure"; siDocument?: boolean }[] = [];
  const serveur = createServer(async (req, res) => {
    const morceaux: Buffer[] = [];
    for await (const m of req) morceaux.push(m as Buffer);
    const corps = Buffer.concat(morceaux);
    const url = new URL(req.url!, base);
    const json = (statut: number, o: unknown) => { res.writeHead(statut, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.headers.authorization !== "Bearer jeton-test") return json(401, { error: { code: 190, message: "jeton" } });
    const dernier = url.pathname.split("/").at(-1)!;
    const enPanne = (route: string, document: boolean) => {
      const i = pannes.findIndex((p) => p.route === route && (!p.siDocument || document));
      return i < 0 ? undefined : pannes.splice(i, 1)[0]!.genre;
    };
    const panne = (g: string) => {
      if (g === "coupure") return void req.socket.destroy();
      if (g === "limite") return json(400, { error: { code: 131056, message: "trop de messages" } });
      return json(400, { error: { code: 131026, message: "non distribuable" } });
    };
    if (dernier === "phone_numbers") {
      return json(200, { data: [{ id: NUMERO, display_phone_number: "+33 6 00 00 00 01" }, { id: "PNID-2", display_phone_number: "+212 600-000002" }] });
    }
    if (dernier === "media") {
      const g = enPanne("media", true);
      if (g) return panne(g);
      const f = await new Response(corps, { headers: { "content-type": req.headers["content-type"]! } }).formData();
      return json(200, { id: deposer(Buffer.from(await (f.get("file") as File).arrayBuffer()), "application/pdf") });
    }
    if (dernier === "messages") {
      const m = JSON.parse(corps.toString());
      const envoi: Envoi = {
        a: m.to ?? m.recipient, type: m.type, corps: m, wamid: "wamid.sortant." + randomUUID(),
        texte: m.text?.body ?? m.interactive?.body?.text ?? m.document?.caption ?? "",
        ...(m.document ? { pdf: medias.get(m.document.id)!.octets, reponseA: m.context?.message_id } : {}),
      };
      const g = enPanne("messages", m.type === "document");
      // Coupure : le message est bien parti, mais la réponse se perd.
      if (!g || g === "coupure") envois.push(envoi);
      return g ? panne(g) : json(200, { messages: [{ id: envoi.wamid }] });
    }
    const media = medias.get(dernier);
    if (!media) return json(404, { error: { code: 100, message: "média inconnu" } });
    if (url.pathname.includes("/fichiers/")) { res.writeHead(200, { "content-type": media.mime }); return res.end(media.octets); }
    return json(200, { url: `${base}/fichiers/${dernier}`, file_size: media.octets.length, mime_type: media.mime });
  });
  await new Promise<void>((ok) => serveur.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${(serveur.address() as AddressInfo).port}`;
  const deposer = (octets: Buffer, mime: string) => { const id = "media-" + randomUUID(); medias.set(id, { octets, mime }); return id; };
  return { base, envois, pannes, deposer, fermer: () => { serveur.closeAllConnections(); serveur.close(); } };
}

async function baseNeuve() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) return { fermer: async () => {} };
  const nom = "test_" + randomUUID().replaceAll("-", "");
  const executer = async (sql: string) => { const c = new pg.Client(url); await c.connect(); await c.query(sql); await c.end(); };
  await executer(`CREATE DATABASE ${nom}`);
  const u = new URL(url);
  u.pathname = "/" + nom;
  return { url: u.toString(), fermer: () => executer(`DROP DATABASE ${nom} WITH (FORCE)`) };
}

export async function banc(app: "commandes" | "ordonnances", agent?: Agent) {
  const meta = await metaSimulee();
  const base = await baseNeuve();
  const config = lireConfig({
    APP: app, AGENT: "regles", ADMIN_PASSWORD: "mot-de-passe-test", WHATSAPP_TOKEN: "jeton-test", WHATSAPP_APP_SECRET: "secret-test",
    WHATSAPP_VERIFY_TOKEN: "verif-test", WHATSAPP_WABA_ID: "WABA-1", WHATSAPP_PHONE_NUMBER_ID: NUMERO, GRAPH_URL: meta.base,
    ...(base.url ? { DATABASE_URL: base.url } : {}),
  });
  const a = await creerApp(config, agent ? { agent } : {});

  const webhook = (value: object, { secret = "secret-test", numero = NUMERO } = {}) => {
    const corps = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "WABA-1", changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: numero }, ...value } }] }] });
    return a.serveur.request("/webhook", { method: "POST", body: corps, headers: { "x-hub-signature-256": "sha256=" + createHmac("sha256", secret).update(corps).digest("hex") } });
  };
  /** Dépose un message sans le traiter. */
  const deposer = async (de: string | { bsuid: string; tel?: string }, message: object, id = "wamid.entrant." + randomUUID()) => {
    const exp = typeof de === "string" ? { from: de } : { from_user_id: de.bsuid, ...(de.tel ? { from: de.tel } : {}) };
    const r = await webhook({ messages: [{ id, timestamp: "1", ...exp, ...message }] });
    if (r.status !== 200) throw new Error("webhook " + r.status);
    return id;
  };
  const texte = (body: string) => ({ type: "text", text: { body } });
  const pdf = (octets: Buffer, mime = "application/pdf") => ({ type: "document", document: { id: meta.deposer(octets, mime), mime_type: mime, filename: "f.pdf" } });
  /** Dépose, traite et rend les réponses reçues par le client. */
  const envoyer = async (de: Parameters<typeof deposer>[0], message: string | object, id?: string) => {
    const avant = meta.envois.length;
    await deposer(de, typeof message === "string" ? texte(message) : message, id);
    await a.travailleur.vider();
    return meta.envois.slice(avant);
  };
  const dire = async (de: string, t: string | object) => (await envoyer(de, t)).map((e) => e.texte).join("\n---\n");
  /** Rend possibles tout de suite les nouveaux essais programmés. */
  const avancer = async () => {
    await a.db.query("UPDATE entrants SET prochain_essai=now()");
    await a.db.query("UPDATE sortants SET prochain_essai=now()");
    await a.travailleur.vider();
  };
  const admin = async (chemin: string, champs?: Record<string, string | File>) => {
    const headers: Record<string, string> = { authorization: "Basic " + Buffer.from("admin:mot-de-passe-test").toString("base64"), "sec-fetch-site": "same-origin" };
    if (!champs) return { statut: 200, message: await (await a.serveur.request(chemin, { headers })).text() };
    const f = new FormData();
    for (const [k, v] of Object.entries(champs)) f.set(k, v);
    const r = await a.serveur.request(chemin, { method: "POST", body: f, headers });
    const u = new URL(r.headers.get("location") ?? "/", "http://x");
    return { statut: r.status, message: u.searchParams.get("ok") ?? "ERREUR " + u.searchParams.get("erreur") };
  };
  const fermer = async () => { await a.db.close(); meta.fermer(); await base.fermer(); };
  return { ...a, meta, webhook, deposer, envoyer, dire, texte, pdf, avancer, admin, fermer };
}
