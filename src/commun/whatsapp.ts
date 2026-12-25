import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Depuis 2026, un client WhatsApp qui adopte un nom d'utilisateur peut masquer son numéro.
 * Meta fournit alors seulement un identifiant propre à l'entreprise (BSUID).
 */
export interface Contact {
  cle: string;
  telephone?: string;
  bsuid?: string;
}

export type Contenu =
  | { type: "texte"; texte: string }
  | { type: "bouton"; id: string; titre: string }
  | { type: "audio"; mediaId: string; mime: string }
  | { type: "document"; mediaId: string; mime: string; nom: string }
  | { type: "statut"; wamid: string; statut: string; erreur?: string }
  | { type: "autre"; nature: string };

export interface Evenement {
  id: string;
  contact: Contact;
  contenu: Contenu;
}

export type MessageSortant =
  | { type: "texte"; texte: string }
  | { type: "boutons"; texte: string; boutons: { id: string; titre: string }[] }
  | { type: "document"; mediaId: string; nom: string; legende: string; enReponseA: string };

export function signatureValide(corps: Uint8Array, entete: string | undefined, secret: string): boolean {
  const attendu = Buffer.from("sha256=" + createHmac("sha256", secret).update(corps).digest("hex"));
  const recu = Buffer.from(entete ?? "");
  return attendu.length === recu.length && timingSafeEqual(attendu, recu);
}

/** Ne garde que ce qui est adressé au numéro configuré. */
export function lireWebhook(corps: any, phoneNumberId: string | undefined): { evenements: Evenement[]; ignores: number } {
  const evenements: Evenement[] = [];
  let ignores = 0;
  for (const entry of corps?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      const v = change?.value;
      if (change?.field !== "messages" || !v) continue;
      if (!phoneNumberId || v.metadata?.phone_number_id !== phoneNumberId) {
        ignores += (v.messages?.length ?? 0) + (v.statuses?.length ?? 0);
        continue;
      }
      for (const m of v.messages ?? []) {
        const contact = creerContact(m.from, m.from_user_id);
        if (contact && m.id) evenements.push({ id: m.id, contact, contenu: lireContenu(m) });
        else ignores++;
      }
      for (const s of v.statuses ?? []) {
        const contact = creerContact(s.recipient_id, s.recipient_user_id);
        if (!contact || !s.id) continue;
        const e = s.errors?.[0];
        evenements.push({
          id: `${s.id}:${s.status}`,
          contact,
          contenu: {
            type: "statut", wamid: s.id, statut: s.status,
            ...(e ? { erreur: `${e.code} ${e.title ?? ""}`.trim() } : {}),
          },
        });
      }
    }
  }
  return { evenements, ignores };
}

function creerContact(telephone?: string, bsuid?: string): Contact | undefined {
  const cle = bsuid ?? telephone;
  if (!cle) return undefined;
  return { cle, ...(telephone ? { telephone } : {}), ...(bsuid ? { bsuid } : {}) };
}

function lireContenu(m: any): Contenu {
  const mime = (s?: string) => (s ?? "").split(";")[0]!.trim().toLowerCase();
  if (m.type === "text") return { type: "texte", texte: String(m.text?.body ?? "") };
  if (m.type === "interactive" && m.interactive?.button_reply) {
    return { type: "bouton", id: m.interactive.button_reply.id, titre: m.interactive.button_reply.title };
  }
  if (m.type === "audio") return { type: "audio", mediaId: m.audio?.id, mime: mime(m.audio?.mime_type) };
  if (m.type === "document") {
    return { type: "document", mediaId: m.document?.id, mime: mime(m.document?.mime_type), nom: m.document?.filename ?? "document" };
  }
  return { type: "autre", nature: String(m.type) };
}

/**
 * `refus` : Meta a répondu non, rien n'est parti.
 * `incertain` : coupure ou erreur serveur, le message est peut-être parti.
 */
export class ErreurWhatsApp extends Error {
  constructor(message: string, readonly nature: "refus" | "incertain", readonly passagere: boolean) {
    super(message);
  }
}
const CODES_PASSAGERS = new Set([4, 80007, 130429, 131048, 131056]);

export class WhatsApp {
  constructor(private o: { url: string; token: string; wabaId: string }) {}

  async envoyer(phoneNumberId: string, contact: Contact, message: MessageSortant): Promise<string> {
    const r = await this.appel(`${this.o.url}/${phoneNumberId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        ...(contact.telephone ? { to: contact.telephone } : { recipient: contact.bsuid }),
        ...charge(message),
      }),
    });
    const id = r?.messages?.[0]?.id;
    if (!id) throw new ErreurWhatsApp("réponse sans identifiant de message", "incertain", true);
    return id;
  }

  async deposerPdf(phoneNumberId: string, pdf: Uint8Array, nom: string): Promise<string> {
    const f = new FormData();
    f.set("messaging_product", "whatsapp");
    f.set("type", "application/pdf");
    f.set("file", new Blob([Buffer.from(pdf)], { type: "application/pdf" }), nom);
    const r = await this.appel(`${this.o.url}/${phoneNumberId}/media`, { method: "POST", body: f });
    if (!r?.id) throw new ErreurWhatsApp("dépôt du PDF sans identifiant", "incertain", true);
    return r.id;
  }

  async telecharger(mediaId: string, phoneNumberId: string, tailleMax: number): Promise<Buffer> {
    const meta = await this.appel(`${this.o.url}/${encodeURIComponent(mediaId)}?phone_number_id=${phoneNumberId}`);
    if (Number(meta.file_size) > tailleMax) throw new FichierTropGros();
    const r = await this.http(meta.url);
    const morceaux: Uint8Array[] = [];
    let taille = 0;
    for await (const m of r.body as unknown as AsyncIterable<Uint8Array>) {
      if ((taille += m.length) > tailleMax) throw new FichierTropGros();
      morceaux.push(m);
    }
    return Buffer.concat(morceaux);
  }

  /** L'utilisateur saisit un numéro ; Meta donne l'identifiant technique correspondant. */
  async trouverNumero(numero: string): Promise<{ id: string; affiche: string } | undefined> {
    const r = await this.appel(`${this.o.url}/${this.o.wabaId}/phone_numbers?fields=id,display_phone_number&limit=100`);
    const n = (r.data ?? []).find((x: any) => String(x.display_phone_number).replace(/\D/g, "") === numero);
    return n && { id: n.id, affiche: n.display_phone_number };
  }

  private async appel(url: string, init?: RequestInit): Promise<any> {
    const r = await this.http(url, init);
    try {
      return await r.json();
    } catch {
      throw new ErreurWhatsApp("réponse illisible de WhatsApp", "incertain", true);
    }
  }

  private async http(url: string, init: RequestInit = {}): Promise<Response> {
    let r: Response;
    try {
      r = await fetch(url, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${this.o.token}` },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      throw new ErreurWhatsApp("WhatsApp n'a pas répondu", "incertain", true);
    }
    if (r.ok) return r;
    const e = ((await r.json().catch(() => ({}))) as any)?.error;
    const passagere = r.status >= 500 || r.status === 429 || e?.is_transient === true || CODES_PASSAGERS.has(e?.code);
    throw new ErreurWhatsApp(
      `WhatsApp HTTP ${r.status}${e ? ` code ${e.code} : ${e.message}` : ""}`,
      r.status >= 500 ? "incertain" : "refus",
      passagere,
    );
  }
}

export class FichierTropGros extends Error {}

function charge(m: MessageSortant) {
  if (m.type === "texte") return { type: "text", text: { body: m.texte } };
  if (m.type === "document") {
    return {
      context: { message_id: m.enReponseA },
      type: "document",
      document: { id: m.mediaId, filename: m.nom, caption: m.legende },
    };
  }
  return {
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: m.texte },
      action: { buttons: m.boutons.map((b) => ({ type: "reply", reply: { id: b.id, title: b.titre } })) },
    },
  };
}

/** « +212 6 12 34 56 78 » → « 212612345678 ». Refuse un numéro sans indicatif de pays. */
export function normaliserNumero(saisie: string): string | undefined {
  const s = saisie.trim().replace(/^00/, "+");
  const chiffres = s.replace(/\D/g, "");
  return /^[+\d\s().-]+$/.test(s) && /^[1-9]\d{7,14}$/.test(chiffres) ? chiffres : undefined;
}
export const masquer = (c: Contact) => "…" + (c.telephone ?? c.cle).slice(-4);
