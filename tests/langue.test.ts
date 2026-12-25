import assert from "node:assert/strict";
import { test } from "node:test";
import { lireAnnulation, lireNombre, lireValidation } from "../src/ex1/langue.ts";

test("nombres en chiffres et en lettres", () => {
  for (const [t, n] of [["7", 7], ["7,5", 7.5], ["cinq", 5], ["vingt et un", 21], ["soixante douze", 72], ["quatre vingts", 80], ["quatre vingt douze", 92], ["cent vingt", 120], ["deux cents", 200]] as const) {
    assert.equal(lireNombre(t), n, t);
  }
  for (const t of ["", "et", "2 3", "deux plaques", "constructor"]) assert.equal(lireNombre(t), undefined, t);
});

test("validations acceptées", () => {
  for (const t of ["Je valide le devis 2", "je valide le devis deux.", "Oui, je confirme le devis n°2 merci", "JE VALIDE LE DEVIS NUMÉRO 2 !", "Valider le devis 2", "D'accord, je valide le devis 2 s'il vous plaît"]) {
    assert.equal(lireValidation(t), 2, t);
  }
});

test("phrases qui ne doivent jamais valoir commande", () => {
  for (const t of ["oui", "ok", "je valide", "Je ne valide pas le devis 2", "je valide pas le devis 2", "Je valide le devis 2 mais avec 6 plaques", "Est-ce que je valide le devis 2 ?", "Je valide le devis 2 ou 3", "Il a dit je valide le devis 2", "je valide le devis 2,5", "je valide le devis 0"]) {
    assert.equal(lireValidation(t), undefined, t);
  }
});

test("annulations", () => {
  assert.deepEqual(lireAnnulation("Annuler"), {});
  assert.deepEqual(lireAnnulation("J'annule le devis 2"), { numero: 2 });
  for (const t of ["n'annule pas", "Annule les plaques MINI et garde le reste"]) assert.equal(lireAnnulation(t), undefined, t);
});
