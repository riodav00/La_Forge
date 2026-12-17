# Architecture

## Stack

| Choix | Pourquoi |
|---|---|
| TypeScript de bout en bout, npm workspaces (`server`, `web`) | Un seul langage, un seul dépôt, des types partagés |
| Node 22 + Fastify | Léger, rapide, multipart et cookies intégrés |
| SQLite via `node:sqlite` | Intégré à Node : aucun module natif à compiler sur un poste Windows |
| React + Vite | Interface simple, build rapide |
| acorn / parse5 / css-tree | Vraie analyse syntaxique (AST) de JS, HTML et CSS, avec le même algorithme de parsing HTML qu'un navigateur |
| playwright-core + Edge/Chrome installé | Test d'exécution headless sans télécharger de navigateur |

## Arborescence

```
config/            app.yaml, llm.yaml, policies.yaml, dependencies.yaml   (valeurs par défaut versionnées)
skills/<id>/       skill.yaml + examples/                                    (skills initiaux)
prompts/           un fichier YAML par prompt envoyé à l'IA, contrôlés au démarrage — prompts/LISEZMOI.md
modules/<id>/      index.ts exportant un GeneratorModule                     (plugins, découverts automatiquement)
server/src/connectors/oauth.ts  OAuth 2.0 des connecteurs (Client Credentials, Authorization Code + PKCE) — docs/CONNECTEURS.md
modules/package.json  "type": "module" : sous tsx, les modules partagent ainsi la même instance des fichiers serveur (classes d'erreur, états)
vendor/            bibliothèques autorisées, embarquées telles quelles (vérifiées par sha256)
samples/           fichiers Excel/CSV synthétiques, dont un fichier piégé
server/src/
  core/            configuration, base, auth, audit, moteur de politiques, skills, liste blanche, documents versionnés
  llm/             passerelle abstraite (gateway) + fournisseurs gemini, openai-compatible, mock
  modules/         contrat GeneratorModule + registre
  pipeline/        orchestrateur, profilage local des fichiers, demandes à l'IA du noyau (textes : prompts/)
  checks/          analyse statique AST, dépendances, CSP, contrôles de skill, test headless, cohérence
  packaging/       embarquement des bibliothèques + CSP à empreintes
  catalog/         droits d'accès, rescan / quarantaine
  usage/           consommation de l'IA, coût par outil, économies (Tokens, dollars, CO2)
  http/            API (port 3000) et origine séparée des outils (port 3001)
web/src/           interface utilisateur et console d'administration
```

## Pipeline

```
cadrage ─► profilage LOCAL ─► clarification/reformulation (LLM, JSON) ─► confirmation utilisateur
   ─► génération (LLM, module + skill) ─► packaging (bibliothèques + CSP) ─► contrôles
        ▲                                                                       │ échec bloquant
        └────────────── rapport renvoyé au LLM (3 essais au total) ◄────────────┘
   ─► relecture LLM (avertissement seulement) ─► aperçu avant/après + essai en iframe
   ─► documentation (LLM) ─► relecture par le concepteur ─► publication
```

- **Documentation fonctionnelle** (`pipeline/documentation.ts`). « Publier » ne publie pas tout de suite : la Forge fait
  rédiger par l'IA la documentation de l'outil (utilisation et paramétrages, plan imposé de six parties, plus
  « Nouveautés de cette version » quand la version précédente en avait une). L'IA reçoit le code, la demande validée et
  les capacités déclarées, jamais les fichiers d'exemple ni le contenu des espaces : la documentation est lisible par
  tous ceux qui voient l'outil. Les étapes s'affichent comme la fabrication, avec un compteur de mots en direct (réponse
  diffusée au fil de l'eau, `LlmRequest.onText`). Hors format : un second essai, en citant les sections manquantes.
  Le concepteur relit (état `doc_review`), puis publie, retouche le texte lui-même, ou demande une modification à l'IA
  (le texte seulement ; la conversation, elle, modifie l'outil). Si la rédaction n'aboutit pas (IA en panne, budget),
  il peut publier sans documentation. Le volet « Documentation » de l'outil affiche celle de la version ouverte
  (téléchargeable en `.md`) ; le concepteur peut la retoucher, ou, pour une version qui n'en a pas, la faire rédiger :
  c'est une demande en mode `doc`, suivie dans la conversation comme une publication. C'est le seul appel à l'IA
  possible hors fabrication. L'affichage passe par un lecteur Markdown sans HTML (`web/src/documentation.tsx`).

- **Fichiers d'exemple : deux modes** (`pipeline/sharing.ts`). Formats : Excel/ODS/CSV/TSV, PDF, Word, PowerPoint,
  texte/Markdown, JSON, XML, images.
  - *Profil seul* (méthode d'origine), si le modèle ne lit pas de fichiers ou si l'administrateur l'a imposé
    (Service IA › Fichiers d'exemple) : feuilles, en-têtes, types, 5 lignes tronquées ; court extrait des documents,
    structure des JSON/XML, dimensions des images.
  - *Contenu complet*, si le modèle choisi lit des images et/ou des PDF (`supports_vision` / `supports_pdf_input` de
    `/v1/model/info` sur LiteLLM ; `supportsVision` / `supportsPdf` dans `config/llm.yaml`) : images et PDF joints tels quels
    selon ce que le modèle accepte, texte intégral des autres documents (60 000 caractères par fichier, 200 000 au total),
    200 lignes par feuille. Si cet envoi échoue, nouvel essai automatique avec le profil seul.
  Dans les deux cas, les lignes ou cellules qui ressemblent à une consigne sont masquées, et le texte est encodé en JSON
  dans un bloc délimité par un identifiant aléatoire et présenté comme une donnée. Ce qui a été transmis est indiqué
  à l'utilisateur sur la page de sa demande. Le test d'exécution sur fichiers d'exemple ne porte que sur les tableaux.
- **Le LLM n'écrit que le code applicatif** et déclare ses bibliothèques. Le packager les insère depuis `vendor/` après
  vérification de l'empreinte, puis calcule les empreintes sha256 de tous les scripts pour la CSP :
  `script-src 'sha256-…'` seulement, ce qui rend inexécutable tout script injecté plus tard (innerHTML, `on*`…).

## Import d'une application existante (« Importer une application »)

Un fichier HTML existant n'est jamais réécrit en entier par l'IA : sur un gros outil (180 à 260 Ko, soit 45 à 65 000
tokens), une réécriture complète était tronquée ou altérait l'outil.

1. **Lecture et contrôles, sans IA** (`pipeline/importer.ts`, puis contrôles habituels). Le code n'est envoyé à
   aucune IA à ce stade. Un fichier conforme passe directement à l'essai, sans modification.
2. **Rapport de sécurité, sans IA** (`pipeline/importReport.ts`). Il traduit chaque point en langage simple
   (pourquoi c'est un risque) et dit ce qu'en fera la Forge :
   - correction seule, sans IA ;
   - correction ciblée par l'IA, avec le nombre de morceaux de code et la taille envoyée ;
   - pour information.
   Il signale aussi les données personnelles ou les secrets qui pourraient partir avec un morceau. Il est affiché dans
   la conversation et téléchargeable en PDF (`GET /api/sessions/:id/security-report.pdf`).
   - Tout se corrige sans IA : la correction (étape 3) est proposée directement.
   - Une partie demande l'IA : la Forge propose d'abord l'analyse du fonctionnement (étapes A et B ci-dessous). La
     correction n'est possible qu'après l'évaluation.

   Aucun travail ne démarre sans le clic de l'utilisateur. Le coût estimé de chaque appel à l'IA (tokens, et dollars si
   le prix du modèle est connu) est affiché sur le bouton qui le lance.
3. **Corrections mécaniques, sans IA** (`pipeline/importFix.ts`). Elles sont appliquées au texte d'origine, aux seuls
   endroits concernés :
   - `<link>` (polices Google, styles, icônes) et `@import` en ligne : retirés ;
   - bibliothèque de la liste blanche chargée depuis Internet : la balise est retirée et la bibliothèque déclarée ;
   - `onclick="…"` et autres gestionnaires, dans le HTML comme dans le HTML construit par le code (chaînes, gabarits,
     concaténations) : renommés en `data-forge-onclick="…"` ;
   - `el.innerHTML = …`, `+=`, `outerHTML`, `insertAdjacentHTML` avec un contenu variable : remplacés par
     `__forgeHtml(el, …)`.

   Un petit relais est ajouté avant le premier script :
   - `__forgeHtml` assainit avec DOMPurify, puis insère des nœuds dans le bon contexte (lignes de tableau dans un
     `<tbody>`, options dans un `<select>`).
   - La délégation des événements **n'évalue jamais de code**. Elle ne comprend que des appels de fonctions de l'outil
     avec des valeurs simples (texte, nombre, `this.value`, `event`), vérifiés à l'import, puis de nouveau à chaque
     action.
   - Les noms donnant accès à la fenêtre ou à du code dynamique sont refusés : `window`, `eval`, `setTimeout`,
     `ownerDocument`, `constructor`…
   - Les méthodes de l'élément ou de l'événement sont limitées à une liste (`preventDefault`, `focus`,
     `classList.toggle`…).
   - Un gestionnaire plus complexe est laissé tel quel, pour la correction ciblée.

   Limite connue : DOMPurify conserve les attributs `data-*`. Une donnée piégée peut donc déclencher une fonction de
   l'outil, avec des valeurs simples, mais jamais exécuter du code. Avant correction, elle pouvait exécuter n'importe quel
   code.
4. **Correction ciblée par l'IA** (`pipeline/importRepair.ts`, appel `repair_fragment`) :
   - Les contrôles sont refaits sur le texte corrigé, pour situer chaque problème à la ligne près.
   - Seule l'unité qui le contient part à l'IA : la fonction ou l'instruction (6 000 caractères au plus), ou l'élément
     HTML pour un problème dans la page.
   - Chaque morceau corrigé est vérifié, puis remis à sa place :
     - le JavaScript doit être analysable ;
     - aucun `<script>` n'est accepté dans un morceau HTML ;
     - les scripts de la page doivent rester analysables une fois le morceau remis.
   - L'IA décrit aussi, en mots simples, ce qui change pour l'utilisateur. Ces phrases sont affichées avec le résultat.
   - Tous les contrôles, dont l'essai dans le navigateur isolé, sont relancés après chaque étape (3 corrections ciblées
     au plus).
   - Un échec qui ne peut pas être situé dans le code (par exemple une erreur à l'ouverture de l'outil) arrête la
     correction.

**A. Analyse du fonctionnement (rétro-ingénierie)** (`pipeline/importAssess.ts`, appel `import_retro`) :
- L'IA reçoit le code **allégé** : sans les styles, les longs textes, les longues listes de données ni les images
  intégrées (environ 35 à 40 000 tokens pour un outil de 180 à 260 Ko).
- Elle décrit, en langage simple : à quoi sert l'outil, pour qui, ce qu'on lui fournit, ce qu'il produit, ses fonctions
  avec leurs règles de gestion exactes, les données manipulées, et 0 à 5 questions. Elle note aussi des observations
  techniques, non affichées, qui servent à l'évaluation.
- L'utilisateur répond aux questions ou corrige l'analyse (dans la carte ou dans la conversation) : l'analyse est mise à
  jour **sans renvoyer le code**. Puis il la valide.
- L'analyse est conservée dans `gen_sessions.import_analysis`.

**B. Évaluation** (appel `import_eval`), lancée dès la validation, sans renvoyer le code. Elle part de l'analyse validée,
des observations techniques, de mesures calculées sans IA (fonctions, longueur de la plus longue, gestionnaires,
insertions de HTML) et du rapport de sécurité. L'IA note la sécurité et la conception (1 à 5), l'effort pour sécuriser
l'outil sans le casser, et estime un indice de confiance. La Forge ajuste cet indice par des règles fixes, affichées :
- −20 si des problèmes ne peuvent pas être situés dans le code ;
- −10 au-delà de 15 morceaux à corriger, −20 au-delà de 30 ;
- −10 pour une fonction de plus de 300 lignes ;
- −5 pour un code jugé complexe.

Puis elle recommande :
- **correction** si l'indice est d'au moins 60 % ;
- sinon **reconstruction**, si l'IA la juge possible et qu'il y a 40 fonctions au plus ;
- **refus**, de façon exceptionnelle : indice sous 25 % et reconstruction irréaliste. Ni correction ni reconstruction ne
  sont alors possibles.
- sinon, **correction** présentée comme une tentative.

L'utilisateur choisit (correction ou reconstruction) quelle que soit la recommandation, sauf refus. L'analyse et
l'évaluation se téléchargent en PDF (`GET /api/sessions/:id/analysis.pdf`), conservées dans
`gen_sessions.import_evaluation`.

**C. Reconstruction** (`POST /api/sessions/:id/redesign`) :
- L'utilisateur coche les fonctions à garder : ce qu'il décoche simplifie l'outil.
- Le cahier des charges est tiré de l'analyse validée : fonctions gardées avec leurs règles, fonctions abandonnées
  citées pour ne pas être réalisées, et précisions de l'utilisateur.
- La fabrication habituelle (`generate`) produit un outil neuf avec le skill `html-redesign`, sans reprendre le code
  importé, puis le contrôle comme tout outil.

**Relecture par une seconde IA** (`review.llm`) :
- Elle n'a pas lieu sur un outil importé conforme : son code n'est envoyé à aucune IA sans l'accord de l'utilisateur.
- Après une correction ciblée, elle ne porte que sur les morceaux réécrits par l'IA.
- Un outil reconstruit est relu en entier, comme les outils fabriqués.

Les étapes A et B s'arrêtent et se relancent comme les autres (phases `retro` et `evaluate`).

L'utilisateur peut toujours décrire lui-même une modification dans la conversation : elle suit alors le parcours
habituel de modification. Pendant la validation de l'analyse, un message la corrige.

## Questions ou modifications dans la conversation

- Chaque message (ou demande d'adaptation d'un outil) passe par l'analyse, qui le classe : **simple question**
  (« Comment est calculée la remise ? ») ou **modification**. Le message reste en attente (`gen_sessions.pending_message`)
  tant que l'analyse n'a pas tranché.
- Question : un appel `answer` répond d'après le code de l'outil (version d'essai, sinon version publiée), sans rien
  modifier ; la session retrouve son état (outil prêt, reformulation à confirmer…). Une demande d'adaptation qui
  n'était qu'une question reste ouverte (« answered ») : le message suivant devient la demande.
- Modification : le message complète la demande et la fabrication repart du code en cours, comme avant.
- Toute modification reçoit un **diagnostic** (`core/toolErrors.ts`, `diagnosticsFor`), délimité comme données dans
  l'analyse et dans la génération. Il contient trois choses :
  - les erreurs relevées sur la version de départ, avec la ligne de code en cause, retrouvée dans l'artefact ;
  - les appels aux connecteurs en échec : opération, code HTTP et message, jamais les réponses ;
  - les derniers échanges de la conversation.
- Si l'IA renvoie un code identique à la version de départ, la règle bloquante `module.unchanged` déclenche une
  nouvelle tentative.

## Erreurs des outils (`sdk/forge-watch.js`, `core/toolErrors.ts`)

- **Surveillance.** Le packaging insère la surveillance en tête de chaque outil, avant tout autre script et quelles que
  soient ses capacités. Elle est vérifiée par empreinte comme le SDK (`caps.declared`) : modifiée ou doublée, elle est
  refusée ; absente, elle est tolérée, car les outils publiés avant elle ne l'ont pas. Ils la reçoivent à leur prochaine version.
- **Ce qu'elle relève.** Elle relève les exceptions, les promesses rejetées et `console.error`, avec la ligne et la
  dernière action de l'utilisateur (« Clic sur « Calculer » »), jamais les valeurs saisies.
- **Transmission.** Dans la Forge, chaque erreur est envoyée par `postMessage` à `ToolFrame`, qui vérifie la source et
  l'origine `null` puis la transmet à l'API. Hors de la Forge (outil téléchargé), un bandeau propose de copier le détail.
- **Enregistrement** (`tool_errors`). Les adresses e-mail et les longs numéros sont masqués. Une erreur répétée
  incrémente un compteur au lieu d'ajouter une ligne. Le débit est limité à 30 signalements par heure, par personne et
  par outil. Les erreurs sont conservées 30 jours, purgées au démarrage.
- **Affichage.** `explainError` traduit l'erreur en cause probable, en langage courant. L'utilisateur voit le volet
  « Problèmes » s'ouvrir. Le concepteur voit en plus le résumé de la version actuelle, un badge dans « Mes outils » et
  « Tenter une correction » (`POST /api/tools/:id/fix-errors`), qui ouvre une nouvelle version avec une demande en
  langage courant. Pendant l'essai d'une demande, « Demander la correction » envoie un message dans la conversation.
- **Journal de la séance** (`web/src/journal.tsx`, mode avancé). C'est un onglet du volet de l'outil, et un bloc sous
  l'essai d'une demande. Il est alimenté par deux sources :
  - la surveillance : actions et erreurs ;
  - le pont `ForgeHost`, qui note chaque demande de l'outil (nature, cible, durée, réussite ou échec, sans les données).

  Rien n'est envoyé ni conservé : « Copier le journal » le met dans le presse-papiers.

  Un outil peut enchaîner des centaines de demandes : un import de 350 tâches en fait 700. Pour que le journal ne
  ralentisse rien :
  - ses lignes vont dans un magasin à part (`JournalStore`), que seul le journal affiché écoute ;
  - elles sont publiées par paquets, toutes les 250 ms ;
  - les demandes identiques réussies qui se suivent sont regroupées en une ligne (« ×350, 7 ms en moyenne »).

  Mesure sur cet import : environ 5,5 s avec ou sans journal, volet ouvert compris, contre 11,7 s avant ces corrections.

## Traitements en arrière-plan et brouillons

- L'analyse, la fabrication et le contrôle d'un import tournent sur le serveur (`background()` de l'orchestrateur) :
  quitter la page ou fermer l'onglet ne les interrompt pas.
- **Brouillon** = toute demande (création, modification, copie, import) ni publiée ni abandonnée : elle existe dès sa
  création (`gen_sessions`), est listée par `GET /api/sessions` et apparaît en tête de « Mes outils », où on la reprend
  ou l'abandonne. Ses fichiers d'exemple sont gardés 30 jours (24 h pour les autres).
- **Redémarrage du serveur** : au démarrage, une demande restée « en cours » passe à « arrêtée », avec le bouton
  « Relancer » (demande, réponses et reformulation conservées).
- **Suivi dans le navigateur** (`web/src/activity.tsx`) : brouillons relus toutes les 4 s pendant un traitement
  (30 s sinon). Quand un traitement se termine ou attend l'utilisateur (questions, reformulation, outil prêt,
  corrections, échec) : notification du navigateur si la Forge n'est pas au premier plan (permission demandée sur la
  page de la demande ; contexte sécurisé requis : https ou localhost), message dans la page si la demande n'est pas affichée,
  et pastille « en cours / à reprendre » dans l'en-tête.

## Contrôles (défense en profondeur)

1. **Analyse statique AST** (`checks/static.ts`). Règles et listes de motifs dans `policies.yaml`, éditables en console.
2. **Bibliothèques** (`checks/dependencies.ts`) : nom, version exacte, empreinte, statut actif. Une bibliothèque
   recopiée dans le code est également détectée.
3. **CSP** (`checks/csp.ts`) : présence, place dans `<head>` avant tout script, directives identiques à la politique,
   empreintes exactes.
4. **Contrôles de skill** (`checks/skillChecks.ts`) : déclaratifs (point d'entrée, bibliothèque requise, élément requis…).
5. **Exécution** (`checks/runtime.ts`) : navigateur headless, toute requête interceptée et signalée, erreurs console
   relevées. Si des fichiers d'exemple sont fournis, `window.__forge.run(files)` est appelé et les vérifications de
   cohérence déclarées par le LLM (schéma fermé : `rowCount`, `unique`, `headers`…) sont évaluées par la plateforme.
6. **Relecture LLM** : avertissement uniquement, jamais bloquante (forcé dans le code).

Sévérité effective = la plus stricte entre la politique et le module (`mandatoryChecks` du manifeste).

## Isolement des outils

- Servis sur `127.0.0.1:3001` (hôte et port différents de l'interface : aucun cookie partagé), via un jeton HMAC
  valable 10 minutes.
- En-tête `Content-Security-Policy` = directives de la meta + `sandbox allow-scripts allow-downloads` + `frame-ancestors`.
- Affichage dans `<iframe sandbox="allow-scripts allow-downloads">` : origine opaque, pas de stockage, pas de popup,
  pas de fenêtre modale (`alert`, `confirm`, `prompt`, impression), pas de navigation du parent.
- Seul un outil qui déclare l'impression (`"print": true`) reçoit en plus `allow-modals`, dans l'en-tête et dans
  l'iframe. Ses messages et questions passent par la Forge (`forge.notify`, `forge.confirm`, `"dialogs": true`) ;
  `alert`, `confirm` et `prompt` sont refusés dans le code (règle `js.dialogs`). Voir [CAPACITES.md](CAPACITES.md).
- Un outil en quarantaine ou révoqué est refusé à la fois par l'API et par l'origine des outils.
- La page de l'outil montre d'abord le dernier rescan (`tools.last_check`, contrôles de la version actuelle avec les règles
  du jour) : feu et volet « Contrôles » ; le rapport de publication reste consultable en dessous. Le propriétaire d'un outil
  au rescan rouge peut « Tenter de corriger » (`POST /api/tools/:id/fix`) : une nouvelle version est ouverte avec, pour
  demande, les contrôles en échec (`fixRequest`, `core/reportView.ts`). L'outil reste en quarantaine jusqu'à la publication.
- Accès facultatifs déclarés (dossiers choisis par l'utilisateur, réglages conservés) : servis par l'hôte de l'interface
  (`web/src/forgeHost.ts`) au SDK embarqué, par postMessage, après contrôle `caps.declared`. Voir [CAPACITES.md](CAPACITES.md).
- API : l'outil appelle `forge.call('connecteur.operation', …)` ; la passerelle du serveur (`connectors/gateway.ts`) interroge
  le service du catalogue (URL figée, entrées contrôlées, réponse filtrée, quotas, trace). Voir [CONNECTEURS.md](CONNECTEURS.md).

## Partage, catalogue et abonnements (`catalog/subscriptions.ts`)

- Trois visibilités : privé, partage nommé (personnes ou groupes : l'outil arrive directement dans « Mes outils ›
  Partagés avec moi ») et **catalogue** (valeur `public` en base).
- Un outil du catalogue est ouvrable par tous (on peut l'essayer, lire sa fiche et sa documentation), mais n'entre dans
  « Mes outils › Mes abonnements » que pour ceux qui s'y abonnent : publier pour tout le monde n'encombre plus la liste
  de chacun.
- `tool_subscriptions.seen_version` : une nouvelle version est signalée à l'abonné (« Mis à jour », « voir les
  nouveautés » de la documentation) jusqu'à ce qu'il ouvre la version actuelle.
- Retrait du catalogue (le concepteur repasse l'outil en privé ou en partage nommé, ou un administrateur le retire,
  tracé `tool.catalog.withdraw`) : les abonnés perdent l'accès ; l'abonnement reste listé « Retiré du catalogue » jusqu'à
  ce qu'ils le retirent.

## Outils similaires (`catalog/specs.ts`, `catalog/similar.ts`, `llm/embeddings.ts`)

Avant de créer une application, la Forge propose (au plus 3) les outils existants qui répondent déjà au besoin.

- **Fiche technico-fonctionnelle** (prompt `app.fiche`) : rédigée par l'IA en arrière-plan après chaque publication,
  avec la clé du concepteur (comptée dans la fabrication de l'outil). Besoin, utilisateurs, entrées, sorties, fonctions
  et règles exactes, données, limites, mots du métier ; d'après le code, la demande validée, les accès déclarés, la
  documentation et, pour un import, l'analyse fonctionnelle validée. Jamais les fichiers d'exemple. Table `tool_specs`
  (une fiche par version). Visible par le concepteur et les administrateurs (volet « Fiche » de l'outil), qui peuvent
  la faire rédiger à nouveau. L'administration rédige à la demande les fiches manquantes (avec sa clé).
- **Vecteurs** : modèle d'embeddings et **clé de la plateforme** réglés dans Administration › Service IA (clé chiffrée,
  jamais renvoyée) ; appel standard `/v1/embeddings` du proxy, consommation journalisée sans utilisateur
  (`llm_calls.purpose = embedding:…`, fournisseur `litellm-plateforme`). Le vecteur de chaque fiche est stocké avec son
  modèle ; après un changement de modèle, « Recalculer les vecteurs ». Sans réglage, la recherche se fait par les mots.
- **Recherche** : droits d'abord (outils publiés que la personne pourrait ouvrir en simple membre : les siens, ceux
  partagés avec elle, ceux du catalogue), puis BM25 sur les mots (sans accents) et cosinus sur les vecteurs du même
  modèle, fusionnés par rang réciproque : 6 candidats au plus.
- **Jugement** : dans le premier appel de cadrage (aucun appel en plus), les candidats sont donnés à l'IA comme
  DONNÉES ; elle renvoie `similar` (id, pourquoi, ce qui diffère). Seuls les identifiants des candidats sont retenus.
  Une seule fois par demande (première analyse d'une nouvelle demande d'application) ; une panne de la recherche ne
  bloque jamais l'analyse.
- **Pause** : quand des outils sont proposés, la demande passe à l'état `similar` ; les questions ou le plan du
  cadrage sont mis de côté (dans le message, jamais envoyés au navigateur). Essayer (visionneuse `web/src/viewer.tsx`,
  par-dessus la demande ; aussi utilisée par le catalogue), S'abonner, la documentation dépliée dans la carte, ou la
  page de l'outil (`?demande=…` : lien « Revenir à ma demande ») laissent la demande en attente ; « créer quand même », ou un message écrit dans la conversation, les présente sans
  nouvel appel à l'IA. Audit : `session.similar` (méthode, candidats et scores, outils proposés) et `session.similar-choice`.

## Modèle de données (SQLite)

`users` (dont `skin`, l'apparence choisie), `groups`, `group_members`, `auth_sessions` · `config_versions` (politique, liste blanche, skills : une ligne par
version) · `gen_sessions`, `gen_attempts` (code, artefact, rapport, avant/après de chaque essai) · `tools`,
`tool_versions` (prompt, fournisseur/modèle, skill + version, politique + version, liste blanche + version, rapport,
sha256, documentation validée), `tool_shares`, `tool_subscriptions` (abonnements au catalogue), `tool_specs` (fiche technico-fonctionnelle de chaque version et son vecteur), `tool_contexts` (réglages et derniers dossiers de chaque utilisateur pour un outil) · `connectors`, `connector_versions` (catalogue des connecteurs : une fiche par connecteur et ses versions) · `connector_drafts` (analyses de l'assistant, 7 jours) · `connector_calls` (trace des appels aux connecteurs, rattachée à l'exécution de workflow le cas échéant) · `tool_errors` (erreurs relevées dans les outils, 30 jours) · `workflows`, `workflow_versions` (plans de workflows, une version par enregistrement) · `workflow_runs`, `workflow_run_steps` (exécutions et leur déroulé, conservés `workflows.retentionDays` jours) · `file_roots`, `file_root_access` (dossiers ouverts aux workflows par l'administration, et à qui) · `workflow_bindings` (emplacement d'un workflow relié à un dossier) · `check_results` (statistiques par règle) · `llm_calls` (utilisateur, Tokens, coût) ·
`model_prices` · `audit_log`.

## Apparence de l'interface (skins)

Chaque utilisateur choisit son apparence dans *Préférences* : **Défaut**, **Sombre**, **Terminal** (écran phosphore)
ou **Forge 98** (fenêtres grises en relief sur bureau sarcelle). Le choix est enregistré dans son profil
(`PUT /api/me/skin`, renvoyé à la connexion et par `/api/auth/me`). Une copie locale (`public/skin-init.js`)
l'applique avant le premier affichage, pour éviter un flash.

Un skin ne change que l'**habillage**, jamais l'ergonomie :

- `web/src/styles.css` n'écrit ses couleurs que dans `:root`, sous forme de variables nommées par leur rôle
  (`--surface`, `--sur-encre`, `--regler-fond`…). En Défaut, ces variables reprennent exactement les anciennes valeurs.
- `web/src/skins.css` redéfinit ces variables et ajoute le décor (relief, lueur, lignes de balayage, curseur),
  avec des propriétés d'habillage seulement. Pas de police : une autre police n'a ni la même largeur ni la même
  hauteur de ligne, et décalerait la page. Le décor ajouté ne reçoit jamais les clics, et ses animations
  s'arrêtent quand le poste demande moins d'animations.
- `server/test/skins.test.ts` fait respecter ces règles : une couleur écrite en dur hors de `:root`, ou une
  propriété de mise en page dans un skin, fait échouer les tests.
- Les outils, dans leur cadre, gardent leur propre apparence quel que soit le skin.

Pour ajouter un écran : n'utiliser que les variables de couleur. Pour ajouter un skin : un bloc
`:root[data-skin="…"]` dans `skins.css`, son aperçu (`.apercu-…`), et son entrée dans `SKINS` (`web/src/skin.ts`,
`server/src/http/userRoutes.ts`, `public/skin-init.js`).

## Consommation de l'IA et économies (`usage/usage.ts`)

- **Réponses en flux** (`stream: true`, format `chat/completions`) : le texte arrive au fil de l'eau. Le délai réglé
  par l'administrateur ne compte que les silences ; une longue rédaction (reconstruction d'un outil) n'est donc pas
  coupée tant que l'IA écrit, dans la limite de 20 minutes. Un fournisseur qui ignore le flux répond en JSON classique.
  Une réponse vide indique la raison de fin et les tokens de réflexion consommés.
- **Réflexion de l'IA** (Service IA › « Réflexion de l'IA avant d'écrire », `reasoning_effort`, courte par défaut) :
  les modèles qui raisonnent prennent leur réflexion sur la longueur maximale de la réponse. Constaté avec Claude
  Sonnet via LiteLLM sur une reconstruction d'outil : laissée au modèle, la réflexion consommait les 32 000 tokens
  sans qu'une ligne soit écrite, et le proxy ne transmettait rien pendant plusieurs minutes ; en réflexion courte,
  environ 10 000 tokens de réflexion, transmis au fil de l'eau, puis le code. En mode « laissée au modèle », une
  réponse vide pour cette raison est reprise une fois en réflexion courte.
- **Réponse coupée** à la longueur maximale pendant la fabrication : arrêt immédiat, sans nouvel essai (il serait
  coupé au même endroit), avec le conseil d'augmenter la « Longueur maximale d'une réponse » ou de garder moins de
  fonctions. Un outil d'une dizaine de fonctions peut demander 40 000 tokens ou plus, réflexion comprise.
- **Chaque appel** au modèle enregistre ses Tokens (annoncés par le fournisseur, sinon estimés à 4 caractères par Token)
  et son coût : en-tête `x-litellm-response-cost` de LiteLLM pour une réponse classique, sinon Tokens × prix du modèle. Les prix sont lus sur
  `/v1/model/info` (ou `inputCostPer1M` / `outputCostPer1M` dans `config/llm.yaml`) et mémorisés dans `model_prices`,
  ce qui valorise aussi l'historique.
- **Budget** : lu sur `/key/info` du proxy avec la clé de l'utilisateur (dépense, budget, période, renouvellement ;
  cache 30 s). Une clé peut porter plusieurs budgets (`budget_limits` : par jour, sur 30 jours…, dépense de chacun dans
  `budget_limits_usage`) : tous sont lus et l'alerte suit le plus entamé. Indicateur dans l'en-tête, alerte à 80 % puis 90 % (et à 100 %), refermable jusqu'au seuil suivant.
  Sans budget sur la clé : consommation du jour et du mois.
- **Budget épuisé** : constaté avant l'appel (aucune requête au modèle) ou refusé par le proxy (`budget_exceeded`) →
  `LlmBudgetError`, jamais réessayée ; message avec dépense, plafond, période et date de renouvellement. La relecture
  consultative par l'IA est alors notée « non faite » avec cette cause.
- **Coût d'un outil** = tous les appels de ses sessions (création, corrections, relecture, modifications même abandonnées).
- **Utilisation** = ouverture de l'outil, au plus une par personne et par heure (les copies téléchargées ne sont pas comptées).
- **Équivalent IA d'une utilisation** = dernier appel de génération de l'outil × facteur réglable.
- **Économie nette** = utilisations × équivalent − coût de fabrication ; seuil de rentabilité affiché.
- **Workflows, même logique** : coût de conception = appels de son assistant (`llm_calls.workflow_id`) ; une utilisation =
  une exécution **réelle réussie** (les simulations ne comptent pas) ; équivalent IA d'une exécution = ce qu'une IA aurait
  dû lire (le plan, les données lues dans les fichiers et les réponses des connecteurs) et produire (le contenu des
  fichiers déposés), à 4 caractères par Token, au prix du modèle qui a conçu le workflow, × facteur réglable. Le moteur
  compte ces volumes (`workflow_runs.data_in_chars`, `data_out_chars`) sans rien conserver des données.
- **CO2e** : grammes par millier de Tokens envoyés / produits, réglables (Administration › Service IA). Ordre de grandeur.
- Écrans : catalogue (coût de chaque outil et workflow), volet « Bilan » de l'outil, onglet « Bilan IA » du workflow et
  ligne « Sans IA » du résultat d'une exécution, page **Tableau de bord** (outils et workflows), tuiles administrateur.
  Dans l'en-tête, à côté de la consommation, une puce verte rappelle l'IA évitée par les créations de l'utilisateur
  (dollars et CO2e, comme le bandeau du tableau de bord).
- **Podiums** (tableau de bord, `leaderboards`) : *économies* = IA évitée par les utilisations de chacun (outils
  ouverts, de n'importe qui, et exécutions réelles réussies de ses workflows), classée en CO2e (toujours connu,
  contrairement aux dollars) ; *concepteurs* = exécutions cumulées des outils et workflows de chacun, parmi ceux dont un
  outil sert à au moins un autre collègue. L'utilisateur y est situé (rang, écart au 3ᵉ), avec un message gradué
  (sur le podium, tout près, en dessous, loin) et sa progression : 30 derniers jours contre les 30 précédents.
