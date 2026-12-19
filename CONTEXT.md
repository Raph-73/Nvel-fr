# CONTEXT.md — Contexte du dépôt Ney73 Sources

> Dépôt personnel de sources Synthetiq Books. Langue des modules : français.
> Catalogue : `ney73.sources` ("Ney73 Sources", propriétaire `ney73`).

## Modules publiés (`index.json`)

| Module (`id` / `familyID`) | Site | Version | Type de contenu | Transport |
|---|---|---|---|---|
| `novelfrance` / `ney73.novelfrance` (dossier `modules/novelfrance`) | https://novelfrance.fr | 1.0.8 | `text` | API JSON (`/api/...`) via `fetchv2` |
| `noveldelaube-v1` / `noveldelaube-v1` (dossier `modules/noveldelaube`) | https://noveldelaube.com | 0.3.3 | `text` | HTML parsé via `fetchv2` (cartes, JSON-LD, données flight Next.js) |

Les dossiers des 43 autres modules du dépôt d'origine ont été supprimés : seuls
les modules listés dans `index.json` sont visibles par l'appli. Détail par module :
voir `modules/<slug>/manifest.json` (identité, capacités, hôtes, limites).

### Spécificités NovelFrance (`novelfrance`)
- Recherche côté serveur (`/api/search`) + repli : si une requête multi-mots rend
  0 résultat, réessai mot à mot avec intersection stricte (ET préservé).
- Découverte : flux `popular` (`/api/novels?sort=views`) + `latest`.
- Chapitres : pagination `skip/take` suivie jusqu'au bout, chapitres premium
  exclus, liste complète triée. Un chapitre dont le statut gratuit n'est pas
  prouvé (`isPremium === false` et `freeAt === null`) est ignoré au lieu de
  faire échouer toute la liste.
- Rechargements bornés : chaque appel `fetchv2` expire après 10 s et la liste
  complète après 25 s (sous la limite de 30 s du manifeste : l'appli reçoit une
  erreur avant sa propre coupure) ; un chargement partagé qui expire est relancé
  une fois pour l'appelant ; seules les listes non vides sont mises en cache.
  Concurrence ramenée à 2 requêtes (comme les modules officiels `lnori` et
  `novelfire`, manifeste inclus) pour rester sous la limite du pont WebKit iOS.
  Identifiants et références de chapitre tolérants (formes relatives, composites,
  clés de Bibliothèque, préfixes `ney73.nvl-fr` et `ney73.novelfrance`, clés
  d'édition `books-edition-v1:<b64>.<b64>.<b64>` décodées, objets JSON
  `{id, href, url, chapterID, remoteSectionID…}`, URL encodées, identifiant vide
  après un premier chargement validé, URL de chapitre intégrée dans une clé
  composite). Un slug de chapitre nu (`chapter-12`) n'est jamais pris pour un
  roman et ne remplace jamais le dernier roman mémorisé.
- `extractText` ne fait plus qu'une requête (le chapitre), comme `lnori` : le
  lecteur n'attend plus ni n'échoue sur une requête de détails séparée pour le
  chapitre suivant. Les contrôles de sécurité restent sur le chapitre lui-même
  (`slug`, `isPremium`, `freeAt`, paragraphes non vides).
- Découverte : `discoveryFeed` retombe sur `popular` pour un flux inconnu, et
  `searchResults("__feed:popular"|"__feed:latest")` sert aussi les flux (forme
  acceptée par les modules officiels).
- Filtre de sécurité : seuls les marqueurs sexuels explicites bloquent
  (`porn`, `hentai`, `smut`, `explicit`, `erotica`…), jamais les tags grand public
  (`Mature`, `Harem`, `Ecchi`, `Yaoi`, `Yuri`…).
- Identité rendue par `extractDetails` : un identifiant fourni sous forme d'URL de
  roman (ex. ligne de Bibliothèque enregistrée avec l'URL) est renvoyé tel quel
  (l'URL) ; un slug nu reste le slug. La Bibliothèque, l'écran titre et le lecteur
  gardent ainsi la même clé.
- `extractText` renvoie `{ title, content }` (forme des modules texte officiels).
- `familyID` = `ney73.novelfrance` ; l'`id` reste `novelfrance` et `legacyIDs`
  est conservé. Évite la collision avec l'ancien module officiel retiré
  `novelfrance` (0.4.2, même `id`) : l'appli réserve un emplacement par
  `familyID` et résout certaines lignes de Bibliothèque par famille. Effet de
  bord possible : cache de chapitres et progression de lecture Android indexés
  par l'ancien `familyID` peuvent se réinitialiser.

### Spécificités Novel de l'aube (`noveldelaube-v1`)
- Pas d'API : tout est extrait du HTML (cartes `kado_project`, secours
  titres/liens, secours JSON-LD `ItemList`).
- Découverte : flux `all` (catalogue) + `originals` (créations). **Tout identifiant
  de flux inconnu renvoie le catalogue** (jamais d'écran vide).
- Recherche : filtre client insensible aux accents sur le catalogue (+ slug).
- Détails : titre, couverture (`og:image`), auteur, genres, statut mappé
  (`Terminé→Completed`, `En cours→Ongoing`, `En attente→On hold`), synopsis.
- Chapitres : préfixés `Tome X - …` (titres `Tome N` parsés, sinon détecteur :
  `Prologue`/`Chapitre 1` après `Postface`/`Épilogue`/`Bonus`, ou numéros qui
  redémarrent). Pages `illustrations` exclues (pas de texte).
- Créations originales : un slug nu est cherché sous `/notre_catalogue/`, puis
  (si 404) sous `/creations_originales/` ; les URL de chapitres
  `/creations_originales/...` sont acceptées.
- Identité rendue par `extractDetails` : une URL de roman fournie en entrée est
  renvoyée telle quelle ; un slug nu reste le slug.
- Identifiants tolérants comme NovelFrance : clés composites (`source|slug|uuid`),
  URL encodées (`%3A%2F%2F`), JSON (`"..."`, `{"id":"..."}`), objets
  `{id,href,url,slug}`, URL de chapitre acceptées pour détails/chapitres ; UUID
  opaque ou identifiant vide → dernier roman mémorisé. Chapitre résolu par URL
  complète, chemin relatif, clé composite ou slug nu déjà vu dans la session.
- Texte : paragraphes `<p>` des données flight, plus longue séquence retenue,
  mentions boilerplate écartées, plafond 1 Mio ; renvoie `{ title, content }`.
- Alias d'affichage : `TITLE_ALIASES` (ex. "Saijo no Osewa" → "Rich Girl Caretaker").
- Sécurité : échec silencieux (listes vides) sur les parcours Browse/Recherche ;
  échec strict sur détails/chapitres/texte (identifiants, hôtes, challenges,
  genres explicites dont `Hentai`). Jamais de `User-Agent` sur `fetchv2`.
- En-têtes pont : `Accept`, `Accept-Language`, `Referer` uniquement.

## Structure des fichiers

```text
index.json                        # catalogue : 2 entrées (chemin + sha256 du manifest et de l'icône)
package.json                      # scripts npm (voir ci-dessous)
docs/                             # guides (FORMAT, AUTHORING, SECURITY, TESTING…)
scripts/                          # validate.mjs, finalize-hashes.mjs, verify-repository.mjs,
                                  # source-contract-audit.mjs, module-tester.mjs, certifier…
tests/                            # source-test-policy.json (1 entrée par module publié),
                                  # documentation.test.mjs (+ anciens tests des modules supprimés, hors suite)
certification/                    # artefacts de certification
modules/novelfrance/              # index.js, manifest.json, icon.png (128×128), fixtures/, test.mjs
modules/noveldelaube/             # idem (fixtures/ + expected.json : sorties exactes attendues)
reports/                          # rapports générés (non versionnés comme sources)
```

`index.json` → `modules/<slug>/manifest.json` → `index.js` + `icon.png` : chaque
niveau épingle le suivant par SHA-256. `legacyIDs` conserve les anciens
identifiants (`ney73.nvl-fr` pour `novelfrance`, identifiant d'origine des
lignes Bibliothèque).

## Règles de versioning (semver)

- `0.0.x → 0.1.x…` : correctif (ex. capacités refusées par l'appli).
- `0.x → 0.y` mineur : nouvelle fonctionnalité (flux discovery, détecteur de tomes…).
- **Bump à chaque changement**, même métadonnées seules.
- Ne jamais modifier les octets d'une version publiée : bumper d'abord.
- Après chaque bump : `node scripts/finalize-hashes.mjs` (NE PAS l'utiliser pour
  autre chose : il reformate aussi les autres manifests), puis `npm test`.
- `manifest.json` et `index.json` doivent porter la **même version**, et l'index
  le **même sha256 du manifest**.

## Commandes

```bash
npm test                                   # suite complète (doit être verte)
node --test modules/<slug>/test.mjs       # tests d'un module
node scripts/validate.mjs --skip-hashes    # itération rapide
node scripts/finalize-hashes.mjs           # APRÈS bump, jamais avant
```

## Publication (appli lit GitHub, pas ce dossier)

1. Pousser les fichiers sur `main` de `ney73/Nvel-fr`.
2. Dans l'appli : supprimer le module → supprimer/ré-ajouter le dépôt
   `https://raw.githubusercontent.com/ney73/Nvel-fr/main/index.json` → réinstaller.
3. Vérifier Browse, Recherche, détails, chapitres, texte des deux sources.

## Limites connues

- Pas de test iOS/WebKit ici : l'installation réelle dans l'appli reste la
  preuve finale (`IOS_RUNTIME_PASS` jamais revendiqué).
- `npm run test:module:fixtures -- <slug>` (harnais générique) est incompatible
  avec ces modules ; les suites dédiées `modules/*/test.mjs` font foi.
- `pagev2`/`interactivePage` : non utilisé, non certifié (fetch direct suffit).
