/** Les quatre PDF fournis, hors ligne : vrai code, Meta simulée. */
import { banc, fixture } from "./outils.ts";

const b = await banc("ordonnances");
const [P1, P2] = ["33611111111", "212622222222"];
console.log("LE MÉDECIN, dans /admin");
for (const [code, tel] of [["P01", P1], ["P02", P2]] as const) {
  await b.admin("/admin/patients", { code, nom: `Patient fictif ${code}`, telephone: "+" + tel });
  const id = String((await b.db.query("SELECT id FROM patients WHERE code=$1", [code]))[0]!.id);
  const pdf = new File([new Uint8Array(fixture(`ordonnances/ordonnance-${code}.pdf`))], "o.pdf");
  console.log(`  ordonnance ${code} : ${(await b.admin("/admin/ordonnances", { patient: id, pdf })).message}`);
  console.log(`  ordonnance ${code} : ${(await b.admin(`/admin/ordonnances/${id}/autoriser`, {})).message}`);
}
const scene = async (titre: string, tel: string, bilan: string) => {
  console.log(`\n${titre}`);
  for (const e of await b.envoyer(tel, b.pdf(fixture(`bilans/bilan-${bilan}.pdf`)))) {
    const quoi = e.pdf && ["P01", "P02"].find((p) => e.pdf!.equals(fixture(`ordonnances/ordonnance-${p}.pdf`)));
    console.log(`  → +${e.a} : ${quoi ? `[ordonnance-${quoi}.pdf] ` : ""}${e.texte}`);
  }
};
await scene("P01 envoie son bilan", P1, "P01");
await scene("P01 renvoie le même bilan", P1, "P01");
await scene("P02 envoie par erreur le bilan de P01", P2, "P01");
await scene("P02 envoie son bilan", P2, "P02");
await scene("Un inconnu envoie le bilan de P01", "33699999999", "P01");
await b.fermer();
