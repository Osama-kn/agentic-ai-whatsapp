# Test technique : assistants WhatsApp

Deux applications WhatsApp en TypeScript, dans un seul dépôt :

1. **PIOLET** : prise de commande de plaques par message ou note vocale, jusqu'à la confirmation.
2. **Cabinet médical** : réception d'un résultat d'analyse en PDF et envoi de l'ordonnance déjà autorisée.

## Où trouver chaque livrable

| Livrable | Emplacement |
|---|---|
| Exercice 1 | [`src/ex1`](src/ex1), tests dans [`tests/ex1.test.ts`](tests/ex1.test.ts) |
| Exercice 2 | [`src/ex2`](src/ex2), tests dans [`tests/ex2.test.ts`](tests/ex2.test.ts) |
| Partie commune (webhook, files, envoi) | [`src/commun`](src/commun) |
| PDF fictifs fournis | [`fixtures`](fixtures) |
| Terraform | [`infra/main.tf`](infra/main.tf) |
| CI/CD, option GitHub Actions | [`.github/workflows/ci.yml`](.github/workflows/ci.yml) |
| Démonstration WhatsApp réelle | Vidéos : [exercice 1](demo/exercice-1.mp4), [exercice 2](demo/exercice-2.mp4) ; [étapes pour la reproduire](#démonstration-whatsapp-réelle) |

## Essayer en deux minutes, sans compte

Il faut Node.js 22 ou plus récent. Aucune base à installer : PostgreSQL est embarqué (PGlite).

```bash
npm ci
npm run demo:ex1   # la conversation de l'énoncé
npm run demo:ex2   # les quatre PDF fournis
npm test
```

Les démos exécutent le vrai code face à un faux serveur Meta. L'exercice 1 y utilise un agent à règles, sans IA, et la transcription des notes vocales est simulée.

## Commandes testées et étapes proposées

| Commande | État |
|---|---|
| `npm ci`, `npm run typecheck`, `npm run build` | Testé |
| `npm test` | Testé, sur la base embarquée et sur PostgreSQL 16 |
| `npm run demo:ex1`, `npm run demo:ex2` | Testé |
| `npm run dev:ex1` | Testé avec un vrai compte Meta et une clé Gemini |
| `node dist/main.js` | Testé avec des identifiants factices : démarrage, `/sante`, `/admin` |
| `docker build`, démarrage de l'image, `/sante` | Testé avec des identifiants factices |
| `terraform fmt -check`, `init -backend=false`, `validate` | Testé avec Terraform 1.10 |
| `npm run eval:gemini` | Testé avec `gemini-3.5-flash-lite` : 12 cas sur 13 au dernier passage. Écart : « il me faut 8 de standard » a donné un devis de 8 plaques au lieu d'une question |
| WhatsApp réel, exercice 1 | Testé avec le numéro de test Meta, [vidéo](demo/exercice-1.mp4) : note vocale, devis 1, devis 2 qui le remplace, refus du devis 1, commande confirmée par le bouton. Validation par note vocale : essayée, notes non comprises |
| WhatsApp réel, exercice 2 | Testé avec le numéro de test Meta, [vidéo](demo/exercice-2.mp4) : ordonnance P01 reçue, même bilan refusé la seconde fois, bilan d'un autre patient mis en contrôle |
| `terraform plan`, `apply` | Proposé : demande un projet Google Cloud |
| Pipeline GitHub Actions : `tests`, `terraform`, `image` | Testé : réussi au premier push |
| Déploiement Cloud Run (tâche `deploiement`) | Proposé : demande un projet Google Cloud |

## Architecture

```mermaid
flowchart LR
  T[Client WhatsApp] <--> M[WhatsApp Cloud API]
  M -->|webhook signé| W[/webhook/]
  W --> E[(File entrante)]
  E --> H{Exercice 1 ou 2}
  H <--> G[Gemini : exercice 1 seulement]
  H --> S[(File sortante)]
  S --> M
  H -->|ordonnance PDF| M
  A[Page /admin] --> D[(PostgreSQL)]
  H <--> D
```

La même image sert les deux exercices : `APP=commandes` ou `APP=ordonnances`. En production, ce sont deux services avec deux identités et deux bases, pour que les données de santé restent à part.

- Le webhook vérifie la signature de Meta, enregistre le message, puis répond 200. Un message rejoué par Meta est ignoré grâce à son identifiant unique.
- Les messages d'une même conversation sont traités dans l'ordre. Ceux de clients différents avancent en parallèle.
- Un échec passager est réessayé quatre fois au total. Ensuite, le client reçoit un message clair.

## Exercice 1 : PIOLET

**Le modèle comprend, le code décide.** L'agent Gemini transcrit les notes vocales, puis choisit parmi des outils : consulter le catalogue, calculer une quantité, créer un devis, poser une question, annuler. Prix, totaux, stock et texte du devis viennent du code.

**Le modèle ne peut pas commander.** Aucun outil de validation ne lui est proposé. Une commande n'existe que si le code reconnaît une phrase entière comme « Je valide le devis 2 », ou un appui sur le bouton. « Ok », « je ne valide pas le devis 2 » ou « je valide le devis 2 mais avec six plaques » ne commandent rien.

| Règle | Choix |
|---|---|
| Surface | Arrondie à la plaque entière : 7 m² en STD = 3 plaques, 27,60 €. Sans marge de découpe, le devis le dit. |
| Ambiguïté | « Hydrofuge » ou « plaques » sans précision entraîne une question. |
| Nouveau devis | Remplace le précédent, qui ne peut plus être validé. |
| Durée de validité | 24 heures. |
| Stock | Vérifié au devis, puis réservé à la validation dans une transaction. Deux clients ne peuvent pas obtenir la même plaque. |
| Double validation | Une seule commande par devis. |

## Exercice 2 : ordonnances

L'ordonnance part seulement si **toutes** ces conditions sont réunies :

1. L'expéditeur correspond à un patient enregistré. Son numéro vient de Meta, dans un webhook signé.
2. Le fichier est un PDF lisible, reconnu comme un résultat d'analyse.
3. L'identifiant patient lu dans le PDF est celui de l'expéditeur.
4. Une ordonnance a été autorisée par le médecin pour ce patient.
5. Ni cette ordonnance ni ce résultat n'ont déjà servi à un envoi. Deux index uniques de la base le garantissent.

**Si le résultat arrive avant l'autorisation**, il est gardé. Dès que le médecin autorise l'ordonnance, elle part automatiquement après les mêmes contrôles. Au-delà de 23 heures, rien ne part, car WhatsApp limite les réponses libres à 24 heures : `/admin` indique au médecin de demander un nouvel envoi du résultat.

À l'ajout d'une ordonnance, l'identifiant du PDF est aussi comparé au patient choisi.

**Si la réponse de Meta se perd**, on ne sait pas si le document est parti. L'application ne le renvoie pas : l'envoi passe « À vérifier » et le médecin tranche dans `/admin`. Un envoi à contrôler est moins grave qu'un doublon.

**Configuration sans toucher au code.** Dans `/admin`, le médecin change son numéro WhatsApp, enregistre ses patients, ajoute les ordonnances, les autorise ou les retire. Il saisit simplement le numéro : l'identifiant technique est retrouvé auprès de Meta, et un numéro étranger au compte est refusé.

**Numéros masqués.** Depuis 2026, un utilisateur WhatsApp peut cacher son numéro derrière un nom d'utilisateur ; Meta fournit alors un identifiant, le BSUID. L'application le mémorise au premier échange pour reconnaître le patient ensuite. Si un même numéro se présente avec un autre BSUID, rien ne part, car la ligne a pu être réattribuée.

## Démonstration WhatsApp réelle

Les vidéos sont dans [`demo`](demo). Dans celle de l'exercice 2, les passages où le téléphone affichait des fichiers personnels ont été coupés.

### 1. Créer l'application Meta

1. Sur [developers.facebook.com](https://developers.facebook.com), créer une application avec le cas d'usage WhatsApp.
2. Dans **WhatsApp > API Setup**, relever le jeton, l'identifiant du compte WhatsApp Business (WABA) et celui du numéro de test. Ajouter votre téléphone aux destinataires autorisés.
3. Dans **App settings > Basic**, relever l'App Secret.

Le jeton affiché est temporaire. Pour une démo plus longue, créer un utilisateur système avec les droits `whatsapp_business_messaging` et `whatsapp_business_management`.

### 2. Lancer l'exercice 1

```bash
cp .env.example .env      # remplir les valeurs, dont GEMINI_API_KEY
npm run dev:ex1           # port 3001
cloudflared tunnel --url http://localhost:3001
```

### 3. Brancher le webhook

Dans **WhatsApp > Configuration**, indiquer `https://ADRESSE-DU-TUNNEL/webhook`, le `WHATSAPP_VERIFY_TOKEN` choisi, puis s'abonner au champ `messages`. Si aucun message n'arrive, relier le compte à l'application :

```bash
curl -X POST "https://graph.facebook.com/v26.0/$WHATSAPP_WABA_ID/subscribed_apps" \
  -H "Authorization: Bearer $WHATSAPP_TOKEN"
```

Si le webhook reste muet, vérifier aussi que l'application Meta est publiée.

### 4. Dérouler le scénario

1. Note vocale : « Il me faut sept mètres carrés de plaques standard. » → devis 1, 27,60 €
2. Message : « Non, finalement cinq plaques hydrofuges grand format » → devis 2, 74,00 €
3. « Je valide le devis 2 » → « Votre commande est confirmée ! »

Le stock et la commande sont visibles dans `http://localhost:3001/admin` (utilisateur `admin`).

### 5. Lancer l'exercice 2

Démarrer `npm run dev:ex2`, ouvrir un tunnel vers le port 3002 et y diriger le webhook. Une seule application Meta n'a qu'une adresse de webhook : avec un seul numéro de test, on montre les exercices l'un après l'autre.

Dans `http://localhost:3002/admin`, enregistrer le patient `P01` avec votre numéro, ajouter `ordonnance-P01.pdf`, l'autoriser, puis envoyer `bilan-P01.pdf` depuis WhatsApp. Renvoyer ensuite le même fichier, puis `bilan-P02.pdf`, pour voir les refus.

## CI/CD : GitHub Actions

| Tâche | Dépend de | Déclencheur | Contenu |
|---|---|---|---|
| `tests` | – | pull request, push sur `main`, manuel | Types, tests sur base embarquée puis PostgreSQL |
| `terraform` | – | idem | `fmt -check`, `init -backend=false`, `validate` |
| `image` | `tests`, `terraform` | idem | Construction, puis démarrage réel de l'image |
| `deploiement` | `image` | manuel, depuis `main` | Publication et mise à jour des deux services, après approbation |

Tout échec arrête la suite. Le déploiement s'authentifie auprès de Google sans clé enregistrée (Workload Identity Federation) et demande les variables `GCP_PROJECT`, `GCP_REGION`, `GCP_WIF_PROVIDER` et `GCP_DEPLOY_SA`.

## Limites connues

- **Notes vocales** : la transcription peut échouer, surtout sur une phrase courte. Le client est alors invité à recommencer ou à écrire, et rien n'est commandé. Le bouton et le message écrit restent disponibles pour valider.
- **Disponibilité de Gemini** : en cas de surcharge ou de quota dépassé, le message est réessayé, puis le client est prévenu. Le modèle se change avec `GEMINI_MODEL`.
- **PDF scannés** : sans texte lisible, un résultat passe en contrôle manuel. La reconnaissance repose sur le format des documents fournis et serait à adapter à de vrais laboratoires.
- **Un numéro par patient** : une famille qui partage un téléphone n'est pas gérée.
- **Annulation d'une commande confirmée** : hors périmètre, le client est renvoyé vers PIOLET.
- **Accès à `/admin`** : un seul mot de passe. En production : comptes nominatifs, double authentification et journal des accès.
- **Données de santé réelles** : elles exigeraient un hébergement conforme, une durée de conservation et une analyse juridique, y compris sur l'usage de WhatsApp. Ce projet ne traite que des données fictives.
