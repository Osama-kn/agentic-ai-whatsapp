import { extractText, getDocumentProxy } from "unpdf";

export const PDF_MAX = 10 * 1024 * 1024;
export interface Analyse {
  type: "bilan" | "ordonnance" | "inconnu";
  /** Identifiants patient distincts lus dans le document. */
  codes: string[];
}

/**
 * Lit le texte du PDF. Un scan sans texte, un fichier chiffré ou abîmé donne « inconnu » :
 * dans ce cas rien ne part automatiquement.
 */
export async function analyserPdf(pdf: Uint8Array): Promise<Analyse | undefined> {
  if (Buffer.from(pdf.subarray(0, 1024)).indexOf("%PDF-") < 0) return undefined;
  let brut: string;
  try {
    const doc = await getDocumentProxy(new Uint8Array(pdf));
    if (doc.numPages > 50) return { type: "inconnu", codes: [] };
    brut = (await extractText(doc, { mergePages: true })).text;
  } catch {
    return { type: "inconnu", codes: [] };
  }
  const t = brut.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const type = /\bordonnance\b/.test(t) ? "ordonnance" : /\b(bilan|resultats?|analyses?)\b/.test(t) ? "bilan" : "inconnu";
  const codes = [...t.matchAll(/identifiant patient(?: fictif)?\s*[/:]\s*([a-z0-9][a-z0-9-]*)/g)].map((m) => m[1]!.toUpperCase());
  return { type, codes: [...new Set(codes)] };
}
