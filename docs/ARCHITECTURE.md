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
modules/<id>/      index.ts exportant un GeneratorModule                     (plugins, découverts automatiquement)
vendor/            bibliothèques autorisées, embarquées telles quelles (vérifiées par sha256)
samples/           fichiers Excel/CSV synthétiques, dont un fichier piégé
server/src/
  core/            configuration, base, auth, audit, moteur de politiques, skills, liste blanche, documents versionnés
  llm/             passerelle abstraite (gateway) + fournisseurs gemini, openai-compatible, mock
  modules/         contrat GeneratorModule + registre
  pipeline/        orchestrateur, profilage local des fichiers, prompts du noyau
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
   ─► relecture LLM (avertissement seulement) ─► aperçu avant/après + essai en iframe ─► publication
```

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

## Questions ou modifications dans la conversation

- Chaque message (ou demande d'adaptation d'un outil) passe par l'analyse, qui le classe : **simple question**
  (« Comment est calculée la remise ? ») ou **modification**. Le message reste en attente (`gen_sessions.pending_message`)
  tant que l'analyse n'a pas tranché.
- Question : un appel `answer` répond d'après le code de l'outil (version d'essai, sinon version publiée), sans rien
  modifier ; la session retrouve son état (outil prêt, reformulation à confirmer…). Une demande d'adaptation qui
  n'était qu'une question reste ouverte (« answered ») : le message suivant devient la demande.
- Modification : le message complète la demande et la fabrication repart du code en cours, comme avant.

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
  pas de navigation du parent.
- Un outil en quarantaine ou révoqué est refusé à la fois par l'API et par l'origine des outils.
- Accès facultatifs déclarés (dossiers choisis par l'utilisateur, réglages conservés) : servis par l'hôte de l'interface
  (`web/src/forgeHost.ts`) au SDK embarqué, par postMessage, après contrôle `caps.declared`. Voir [CAPACITES.md](CAPACITES.md).
- API : l'outil appelle `forge.call('connecteur.operation', …)` ; la passerelle du serveur (`connectors/gateway.ts`) interroge
  le service du catalogue (URL figée, entrées contrôlées, réponse filtrée, quotas, trace). Voir [CONNECTEURS.md](CONNECTEURS.md).

## Modèle de données (SQLite)

`users`, `groups`, `group_members`, `auth_sessions` · `config_versions` (politique, liste blanche, skills : une ligne par
version) · `gen_sessions`, `gen_attempts` (code, artefact, rapport, avant/après de chaque essai) · `tools`,
`tool_versions` (prompt, fournisseur/modèle, skill + version, politique + version, liste blanche + version, rapport,
sha256), `tool_shares`, `tool_contexts` (réglages et derniers dossiers de chaque utilisateur pour un outil) · `connectors`, `connector_versions` (catalogue des connecteurs : une fiche par connecteur et ses versions) · `connector_drafts` (analyses de l'assistant, 7 jours) · `connector_calls` (trace des appels aux connecteurs, rattachée à l'exécution de workflow le cas échéant) · `workflows`, `workflow_versions` (plans de workflows, une version par enregistrement) · `workflow_runs`, `workflow_run_steps` (exécutions et leur déroulé, conservés `workflows.retentionDays` jours) · `file_roots`, `file_root_access` (dossiers ouverts aux workflows par l'administration, et à qui) · `workflow_bindings` (emplacement d'un workflow relié à un dossier) · `check_results` (statistiques par règle) · `llm_calls` (utilisateur, Tokens, coût) ·
`model_prices` · `audit_log`.

## Consommation de l'IA et économies (`usage/usage.ts`)

- **Chaque appel** au modèle enregistre ses Tokens (annoncés par le fournisseur, sinon estimés à 4 caractères par Token)
  et son coût : en-tête `x-litellm-response-cost` de LiteLLM, sinon Tokens × prix du modèle. Les prix sont lus sur
  `/v1/model/info` (ou `inputCostPer1M` / `outputCostPer1M` dans `config/llm.yaml`) et mémorisés dans `model_prices`,
  ce qui valorise aussi l'historique.
- **Budget** : lu sur `/key/info` du proxy avec la clé de l'utilisateur (dépense, budget, période, renouvellement ;
  cache 30 s). Indicateur dans l'en-tête, alerte à 80 % puis 90 % (et à 100 %), refermable jusqu'au seuil suivant.
  Sans budget sur la clé : consommation du jour et du mois.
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
