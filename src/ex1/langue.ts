/** Analyse déterministe du français : nombres, validation et annulation d'un devis. */

const UNITES: Record<string, number> = {
  zero: 0, un: 1, une: 1, deux: 2, trois: 3, quatre: 4, cinq: 5, six: 6, sept: 7, huit: 8, neuf: 9, dix: 10,
  onze: 11, douze: 12, treize: 13, quatorze: 14, quinze: 15, seize: 16, vingt: 20, vingts: 20, trente: 30,
  quarante: 40, cinquante: 50, soixante: 60, cent: 100, cents: 100,
};
export const estNombre = (mot: string) => /^\d+([.,]\d+)?$/.test(mot) || Object.hasOwn(UNITES, mot);

/** « cinq », « vingt et un », « quatre-vingt-douze », « 7,5 ». Undefined si autre chose s'y mêle. */
export function lireNombre(texte: string): number | undefined {
  const t = texte.trim();
  if (/^\d+([.,]\d+)?$/.test(t)) return Number(t.replace(",", "."));
  const mots = t.split(" ");
  if (!t || !mots.every((m, i) => Object.hasOwn(UNITES, m) || (m === "et" && i > 0 && i < mots.length - 1))) return undefined;
  let n = 0;
  for (const m of mots) {
    if (m === "et") continue;
    if (m.startsWith("cent")) n = Math.max(n, 1) * 100;
    else if (m.startsWith("vingt") && n % 100 === 4) n += 76;
    else n += UNITES[m]!;
  }
  return n;
}

/** Minuscules, sans accents ni ponctuation ; « m² » devient « m2 », « 7m2 » devient « 7 m2 ». */
export const normaliser = (s: string) =>
  s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^a-z0-9.,]+/g, " ").replace(/(?<!\d)[.,]|[.,](?!\d)/g, " ")
    .replace(/(\d)(m2|metres?)\b/g, "$1 $2").replace(/\s+/g, " ").trim();

const AVANT = "(?:(?:oui|ok|okay|d accord|parfait|tres bien|c est bon|bonjour|alors|euh) )*";
const APRES = "(?: (?:merci|s il vous plait|s il te plait|svp|stp))*";
const VALIDATION = new RegExp(`^${AVANT}(?:je )?(?:valide|confirme|accepte)[rz]? (?:le |mon )?devis (?:numero |no |n )?(.+?)${APRES}$`);
const ANNULATION = new RegExp(`^${AVANT}(?:j |je )?(?:annule[rz]?)(?: (?:le |mon )?devis(?: (?:numero |no |n )?(.+?))?| tout| ma demande)?${APRES}$`);

/**
 * La phrase entière doit être une validation : « je ne valide pas le devis 2 » ou
 * « je valide le devis 2 mais avec six plaques » ne passent pas.
 */
export function lireValidation(texte: string): number | undefined {
  const m = VALIDATION.exec(normaliser(texte));
  const n = m && lireNombre(m[1]!);
  return n && Number.isInteger(n) ? n : undefined;
}

export function lireAnnulation(texte: string): { numero?: number } | undefined {
  const m = ANNULATION.exec(normaliser(texte));
  if (!m) return undefined;
  if (!m[1]) return {};
  const numero = lireNombre(m[1]);
  return numero && Number.isInteger(numero) ? { numero } : undefined;
}
