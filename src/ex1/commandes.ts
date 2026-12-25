import type { Sql } from "../commun/db.ts";
import type { MessageSortant } from "../commun/whatsapp.ts";

/** Toute décision qui engage PIOLET (prix, stock, commande) est prise ici, jamais par le modèle. */

export interface Produit {
  ref: string;
  nom: string;
  surface_dm2: number;
  prix_centimes: number;
  disponible: number;
}
export interface Demande {
  ref: string;
  quantite?: number;
  surface_m2?: number;
}
export interface LigneDevis {
  ref: string;
  nom: string;
  quantite: number;
  prix_centimes: number;
}
export interface DevisActif {
  id: number;
  numero: number;
  total_centimes: number;
  lignes: LigneDevis[];
}

export const VALIDITE_HEURES = 24;
export const euros = (c: number) => `${Math.floor(c / 100)},${String(c % 100).padStart(2, "0")} €`;
const m2 = (dm2: number) => `${String(dm2 / 100).replace(".", ",")} m²`;
const texte = (t: string): MessageSortant => ({ type: "texte", texte: t });

export const lireCatalogue = (sql: Sql, verrouiller = false) =>
  sql.query<Produit>(
    `SELECT ref, nom, surface_dm2, prix_centimes, stock - reserve AS disponible FROM produits ORDER BY ref${verrouiller ? " FOR UPDATE" : ""}`,
  );

/** On vend des plaques entières : 7 m² en plaques de 3 m² = 3 plaques. */
export function plaquesPour(surface_m2: number, produit: Produit): number {
  return Math.ceil(Math.round(surface_m2 * 100) / produit.surface_dm2);
}

export async function devisActif(sql: Sql, contact: string): Promise<DevisActif | undefined> {
  await sql.query(
    `UPDATE devis SET statut='expire' WHERE contact_cle=$1 AND statut='actif' AND cree_le < now() - interval '${VALIDITE_HEURES} hours'`,
    [contact],
  );
  const d = (await sql.query("SELECT id, numero, total_centimes FROM devis WHERE contact_cle=$1 AND statut='actif'", [contact]))[0];
  return d && { ...(d as DevisActif), lignes: await lignes(sql, d.id) };
}
const lignes = (sql: Sql, id: number) =>
  sql.query<LigneDevis>("SELECT ref, nom, quantite, prix_centimes FROM lignes_devis WHERE devis_id=$1 ORDER BY ref", [id]);

/** Un seul traitement à la fois par conversation. */
export async function ouvrirConversation(sql: Sql, contact: string) {
  await sql.query("INSERT INTO conversations (contact_cle) VALUES ($1) ON CONFLICT DO NOTHING", [contact]);
  await sql.query("SELECT 1 FROM conversations WHERE contact_cle=$1 FOR UPDATE", [contact]);
}

export async function creerDevis(sql: Sql, contact: string, demandes: Demande[]): Promise<MessageSortant> {
  const catalogue = new Map((await lireCatalogue(sql)).map((p) => [p.ref, p]));
  const voulu = new Map<string, { produit: Produit; quantite: number; calculs: string[] }>();
  for (const d of demandes) {
    const produit = catalogue.get(d.ref);
    if (!produit) throw new Error(`référence inconnue : ${d.ref}`);
    const quantite = d.quantite ?? plaquesPour(d.surface_m2!, produit);
    if (!Number.isInteger(quantite) || quantite < 1) throw new Error("quantité invalide");
    const l = voulu.get(d.ref) ?? { produit, quantite: 0, calculs: [] };
    l.quantite += quantite;
    if (d.surface_m2 !== undefined) {
      l.calculs.push(`${m2(Math.round(d.surface_m2 * 100))} demandés = ${quantite} plaque${quantite > 1 ? "s" : ""} de ${m2(produit.surface_dm2)}, soit ${m2(quantite * produit.surface_dm2)}, sans marge de découpe`);
    }
    voulu.set(d.ref, l);
  }
  const lignesVoulues = [...voulu.values()].sort((a, b) => a.produit.ref.localeCompare(b.produit.ref));
  const ancien = await devisActif(sql, contact);

  const manques = lignesVoulues.filter((l) => l.quantite > l.produit.disponible);
  if (manques.length) {
    return texte(
      manques.map(({ produit: p, quantite }) =>
        p.disponible
          ? `${p.nom} (${p.ref}) : vous en demandez ${quantite}, il en reste ${p.disponible}.`
          : `${p.nom} (${p.ref}) est en rupture de stock.`).join("\n") +
        "\nQuelle quantité ou quel autre produit souhaitez-vous ?" +
        (ancien ? `\nLe devis ${ancien.numero} reste valable.` : ""),
    );
  }

  const total = lignesVoulues.reduce((s, l) => s + l.quantite * l.produit.prix_centimes, 0);
  if (ancien) await sql.query("UPDATE devis SET statut='remplace' WHERE id=$1", [ancien.id]);
  const numero = (await sql.query("UPDATE conversations SET dernier_devis=dernier_devis+1 WHERE contact_cle=$1 RETURNING dernier_devis", [contact]))[0]!.dernier_devis as number;
  const id = (await sql.query("INSERT INTO devis (contact_cle, numero, total_centimes) VALUES ($1,$2,$3) RETURNING id", [contact, numero, total]))[0]!.id;
  for (const l of lignesVoulues) {
    await sql.query("INSERT INTO lignes_devis VALUES ($1,$2,$3,$4,$5)", [id, l.produit.ref, l.produit.nom, l.quantite, l.produit.prix_centimes]);
  }
  const corps = lignesVoulues.map((l) =>
    ligneTexte({ ...l.produit, quantite: l.quantite }) + (l.calculs.length ? `\n(${l.calculs.join(" ; ")})` : ""));
  return {
    type: "boutons",
    texte:
      `*Devis ${numero}*${ancien ? ` • Remplace le devis ${ancien.numero}.` : ""}\n${corps.join("\n")}\n` +
      `*Total à payer ${euros(total)}.*\n\n` +
      `Pour commander, écrivez ou dites « Je valide le devis ${numero} ». Vous pouvez aussi modifier la demande ou répondre « Annuler ».`,
    boutons: [{ id: `valider:${numero}`, titre: `Valider le devis ${numero}` }, { id: `annuler:${numero}`, titre: "Annuler" }],
  };
}
const ligneTexte = (l: LigneDevis) =>
  `${l.nom} (${l.ref}), ${l.quantite} ${l.quantite > 1 ? "pièces" : "pièce"} à ${euros(l.prix_centimes)}${l.quantite > 1 ? " chacune" : ""}.`;
const reference = (id: number) => `CMD-${String(id).padStart(5, "0")}`;

/** Réserve le stock et crée la commande, ou ne change rien. */
export async function validerDevis(sql: Sql, contact: string, numero: number): Promise<MessageSortant> {
  const actif = await devisActif(sql, contact);
  const d = (await sql.query(
    "SELECT d.id, d.statut, d.total_centimes, c.id AS commande FROM devis d LEFT JOIN commandes c ON c.devis_id=d.id WHERE d.contact_cle=$1 AND d.numero=$2",
    [contact, numero]))[0];
  const suite = actif ? ` Pour commander, dites « Je valide le devis ${actif.numero} ».` : " Dites-moi ce qu'il vous faut et je prépare un nouveau devis.";
  if (!d) return texte(`Je ne trouve pas de devis ${numero}.${suite}`);
  if (d.statut === "commande") return texte(`Le devis ${numero} est déjà commandé, référence ${reference(d.commande)}. Rien n'a été commandé en double.`);
  if (d.statut !== "actif") {
    const motif = { remplace: "a été remplacé", annule: "a été annulé", expire: "a expiré" }[d.statut as string];
    return texte(`Le devis ${numero} ${motif}, il ne peut plus être commandé.${suite}`);
  }
  const l = await lignes(sql, d.id);
  // Verrou dans l'ordre des références : pas d'interblocage entre deux clients.
  const stock = new Map((await lireCatalogue(sql, true)).map((p) => [p.ref, p.disponible]));
  const manque = l.filter((x) => x.quantite > stock.get(x.ref)!);
  if (manque.length) {
    await sql.query("UPDATE devis SET statut='annule' WHERE id=$1", [d.id]);
    return texte(
      `Le stock a changé depuis le devis ${numero}, rien n'a été commandé.\n` +
        manque.map((x) => `${x.nom} (${x.ref}) : ${x.quantite} demandées, ${stock.get(x.ref)} disponibles.`).join("\n") +
        "\nQuelle quantité souhaitez-vous ?",
    );
  }
  for (const x of l) await sql.query("UPDATE produits SET reserve=reserve+$2 WHERE ref=$1", [x.ref, x.quantite]);
  await sql.query("UPDATE devis SET statut='commande' WHERE id=$1", [d.id]);
  const id = (await sql.query("INSERT INTO commandes (devis_id) VALUES ($1) RETURNING id", [d.id]))[0]!.id;
  return texte(`Votre commande est confirmée !\nRéférence ${reference(id)}\n${l.map(ligneTexte).join("\n")}\nTotal ${euros(d.total_centimes)}. Le stock est réservé.`);
}

export async function annulerDevis(sql: Sql, contact: string, numero?: number): Promise<MessageSortant> {
  const actif = await devisActif(sql, contact);
  if (!actif) return texte("Vous n'avez aucun devis en cours. Une commande déjà confirmée ne s'annule pas ici : contactez PIOLET.");
  if (numero !== undefined && numero !== actif.numero) return texte(`Le devis ${numero} n'est plus actif. Le devis en cours est le devis ${actif.numero}.`);
  await sql.query("UPDATE devis SET statut='annule' WHERE id=$1", [actif.id]);
  return texte(`Le devis ${actif.numero} est annulé, rien n'a été commandé.`);
}

export async function rappelerValidation(sql: Sql, contact: string): Promise<MessageSortant> {
  const a = await devisActif(sql, contact);
  return texte(a
    ? `Pour commander, écrivez ou dites « Je valide le devis ${a.numero} » (total ${euros(a.total_centimes)}).`
    : "Vous n'avez aucun devis en cours. Dites-moi quelles plaques il vous faut.");
}

export async function presenterCatalogue(sql: Sql): Promise<MessageSortant> {
  const p = await lireCatalogue(sql);
  return texte(
    "Nos plaques :\n" +
      p.map((x) => `• ${x.nom} (${x.ref}), ${m2(x.surface_dm2)}, ${euros(x.prix_centimes)} pièce, ${x.disponible} disponibles`).join("\n") +
      "\nDonnez-moi une surface ou un nombre de plaques.",
  );
}
