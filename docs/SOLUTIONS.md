# Assistant de conception et solutions

Décisions et raisons : [ADR-004](ADR-004-SOLUTIONS.md). Ce document décrit ce qui est en place.

## Assistant de conception

« Créer un outil » › carte **Assistant de conception** (adresse `/nouveau/aide`). Il remplace « Aide-moi à choisir ».
Noms gardés dans le code et l'API : `triage` (table `triage_sessions`, routes `/api/triage`, prompt `prompts/triage.yaml`).

| Élément | Où |
| --- | --- |
| Conversation, vérification des scénarios, lancement | `server/src/pipeline/triage.ts` |
| Consigne | `prompts/triage.yaml` |
| Page | `web/src/pages/TriagePage.tsx` |
| Seuil de confiance | `config/app.yaml` › `conception.minConfidence` (60 par défaut) |

### Déroulé

1. **Comprendre.** L'utilisateur décrit son besoin et peut joindre des fichiers d'exemple. L'IA tient le **cahier du
   besoin** en 8 sections : qui l'utilise, ce qui déclenche, données de départ, règles de gestion, résultats attendus,
   volumes et fréquence, cas particuliers, qui voit quoi. Chaque section est *claire*, *hypothèse* ou *à préciser*. Le
   cahier s'affiche à côté de la conversation (au-dessus sur un écran étroit). Une hypothèse se confirme d'un clic
   (« Je confirme ») : la section devient claire, l'IA ne la remet plus en hypothèse.
2. **Questions.** Tant que le besoin n'est pas clair, l'IA pose des séries de 1 à 3 questions à choix (même
   présentation que pour les applications et les workflows). Il n'y a pas de limite fixe de séries ; un garde-fou de
   6 séries oblige ensuite l'IA à proposer avec des hypothèses.
3. **Ce qui existe.** À chaque tour, la Forge cherche les outils proches du besoin que l'utilisateur peut ouvrir :
   applications (recherche des outils similaires), agents IA (recherche des agents similaires), et ses propres
   workflows (mots). Ils sont donnés à l'IA comme DONNÉES, avec ce que l'utilisateur peut en faire : les siens
   s'adaptent par une nouvelle version, ceux du catalogue par une copie, ceux qui lui sont partagés nommément
   s'utilisent tels quels.
4. **Test de nécessité de l'IA.** L'IA vérifie, par des questions factuelles et sur les fichiers joints, si l'IA est
   nécessaire à l'usage (texte libre, documents aux mises en page différentes, jugement qui ne se ramène pas à des
   règles). Le résultat est affiché : « L'IA est-elle nécessaire à l'usage ? », avec les vérifications.
5. **Scénarios.** L'IA propose 2 ou 3 scénarios, dont toujours au moins un sans solution. Chacun : composants (créer,
   adapter, réutiliser), échanges entre eux, indice de confiance (0 à 100), ce qu'il couvre et ce qu'il ne couvre pas,
   raison de l'agent IA s'il y en a un, demande de création. Un scénario à plusieurs composants porte ses **échanges
   structurés** (`flows` : de, vers, quoi ; « user » pour l'utilisateur, `c1…cN` pour les composants, un libellé court
   pour une source ou un dossier). La Forge en dessine le **schéma** (`web/src/solutionDiagram.tsx`), sur la carte du
   scénario et dans l'onglet « Architecture » du dossier.
6. **Besoin clair avant une solution.** Une solution ne se fabrique que sur un cahier entièrement clair : le bouton du
   scénario reste verrouillé (« Clarifiez d'abord le besoin (N points) ») et le serveur refuse (409, code `brief`). Un
   outil simple (application ou workflow seul) peut partir avec des hypothèses : sa conversation sert à les lever.

### Ce que la Forge vérifie, sans IA

- **Niveau de sobriété** calculé d'après les composants (`scenarioLevel`), jamais d'après ce que l'IA en dit :

  | Niveau | Scénario |
  | --- | --- |
  | 1 | Rien à créer : un outil existant, réutilisé tel quel |
  | 2 | Adapter un outil existant |
  | 3 | Un seul outil à créer, sans IA |
  | 4 | Un outil à créer qui réutilise un agent ou un workflow existant |
  | 5 | Un nouvel agent IA seul |
  | 6 | Une solution : une application et un workflow ensemble, ou deux composants à créer ensemble (par exemple un workflow et le nouvel agent qu'il sollicite) |

- **Agents écartés** quand le test conclut que l'IA n'est pas nécessaire, même si l'utilisateur en demande un.
- **Existant** : un composant à réutiliser ou adapter doit faire partie de la liste donnée à l'IA (liste fermée), avec
  les droits voulus ; un outil partagé nommément ne s'adapte pas, un workflow d'un autre non plus.
- **Types ouverts** : pas de workflow ni d'agent quand l'administration les a fermés.
- Les scénarios écartés sont listés (« Écartés par la Forge ») avec la raison.
- **Choix** (`markChoosable`) : un scénario **répond au besoin** si son indice atteint le seuil (à défaut, le meilleur
  indice) ; parmi eux, seuls **les plus sobres** (plus petit niveau) se lancent directement. Les autres affichent
  « Justifier ce choix ».

### Justification

Pour un scénario plus lourd, l'utilisateur écrit pourquoi les plus simples ne conviennent pas (15 caractères au
moins). L'IA traite la justification comme une **information sur le besoin** : elle met à jour le cahier, vérifie ce qui
peut l'être, puis revoit les indices de confiance. Si le fait apporté montre qu'un scénario sobre ne couvre plus le
besoin, son indice baisse et le scénario plus lourd devient choisissable par la règle ci-dessus ; sinon la proposition
reste et l'IA explique pourquoi. La revue s'affiche en tête de la proposition ; la justification est gardée dans
l'échange et l'audit (`triage.justification`).

### Lancement

- **Rien à créer** : l'outil existant s'ouvre.
- **Un composant** : la création part comme avant, avec la demande du scénario (complétée des composants réutilisés)
  et les fichiers acceptés par ce type. Adapter une application : nouvelle version si elle est à l'utilisateur, copie
  si elle vient du catalogue ; adapter un workflow ou un agent à soi : la demande part dans sa conversation.
- **Une solution** : voir ci-dessous.

Les appels sont journalisés (`purpose = triage`) et passent par l'usage « Analyse des demandes » (choix du modèle).
Échanges et fichiers sont purgés après 24 h. Audit : `triage.create`, `triage.questions`, `triage.proposal`,
`triage.justification`, `triage.create-from`.

## Lancer un workflow depuis une application

Une application lance un workflow de son concepteur avec `forge.workflow('id').run(valeurs)` (SDK 9). L'exécution
tourne avec les droits de l'utilisateur. La Forge affiche le suivi, puis prévient l'utilisateur à la fin d'un
traitement long. Détails : [CAPACITES.md](CAPACITES.md#workflows-lancés-par-lapplication-sdk-9-adr-004).

## Solutions

Une solution est créée quand le scénario retenu relie plusieurs composants qui s'échangent des données : par exemple
une application et un workflow, ou un workflow et le nouvel agent qu'il sollicite. Code : `server/src/solutions/`.
Page : « Dossier » (`/solutions/:id`, `web/src/pages/SolutionPage.tsx`). Les solutions apparaissent aussi en tête de
« Mes outils ».

### Modèle

| Table | Contenu |
| --- | --- |
| `solutions` | nom, description, statut (`building`, `testing`, `active`, `dissolved`), cahier du besoin, architecture (scénario, échanges, nécessité de l'IA), paramètres, enveloppe, version courante, partage |
| `solution_components` | type, action (réutiliser, adapter, créer), rôle, demande transmise à la fabrique, objet relié, fabrication en cours, **version épinglée**, état |
| `solution_versions` | composants et versions épinglées, paramètres, commentaire |
| `solution_shares` | personnes avec qui la solution est partagée |
| `solution_events` | journal (onglet « Avancement ») |

Les composants restent des **objets normaux** (outils, workflows, agents). Chacun s'ouvre dans sa propre page et peut
appartenir à plusieurs solutions.

### Fabrication

L'ordre est fixe : workflows et agents d'abord, applications ensuite. Une application déclare les identifiants des
composants qu'elle utilise : sa demande les reçoit (« lancer le workflow « … » (identifiant …) avec forge.workflow »).
« Fabriquer » lance la fabrique habituelle du composant :

- une demande d'outil (ou une nouvelle version, ou une copie adaptée d'un outil du catalogue) ;
- la conversation d'un workflow ;
- la conception d'un agent (ou un nouvel agent inspiré d'un agent du catalogue).

L'état est relu dans la fabrique (`syncComponents`). Un composant est **prêt** dans trois cas : une application est
publiée depuis sa demande, un workflow a un plan vérifié, un agent est créé. Il est alors épinglé à sa version. Le
pilotage automatique par l'architecte est décrit plus bas (lot 4).

### Épinglage, paramètres, partage

- **Épinglage.** Une application de la solution lance la version **épinglée** de son workflow, pas la dernière. Une
  version plus récente est signalée (« version N disponible »). La montée de version se fait par une analyse d'impact.
  La sécurité prime : un composant en quarantaine, retiré ou archivé n'est plus utilisable, quelle que soit sa version.
- **Paramètres.** Ils sont communs à la solution. Les applications les lisent avec `forge.solution.settings()`. Un
  workflow lancé par une application de la solution reçoit les paramètres dont le nom correspond à une de ses entrées,
  quand l'application ne donne pas de valeur.
- **Partage.** On partage la solution entière. Ses applications et ses agents deviennent utilisables par les personnes
  choisies, chacune avec ses propres droits. Une solution dissoute ne partage plus rien
  (`server/src/core/solutionAccess.ts`).
- **Résultats.** Les dernières exécutions lancées depuis les applications de la solution s'affichent dans le dossier,
  avec leurs résultats.
- **Dissolution.** Une solution réduite à un composant est proposée à la dissolution. Les composants restent, chacun
  avec ses propres réglages et son propre partage.

Limites actuelles :

- l'épinglage s'applique aux workflows lancés par une application ;
- un agent sollicité par une application utilise sa version courante (la montée de version le signale) ;
- les espaces de stockage restent ceux des applications ; les résultats d'exécution servent d'espace de la solution.

## Pilotage par l'architecte (lot 4)

Dans l'onglet « Avancement », « Confier la fabrication à l'architecte » lance le pilotage. On peut fixer une enveloppe
en dollars pour la fabrication. Code : `server/src/solutions/pilot.ts`. Prompt : `prompts/conception.architecte.yaml`
(usage « Analyse des demandes »).

L'architecte fait avancer chaque fabrique à la place de l'utilisateur :

- il lance les composants dans l'ordre de fabrication ;
- il valide la reformulation d'une demande d'outil et le scénario d'un workflow ;
- il valide la fiche d'un agent ;
- il répond aux questions des fabriques d'après le cahier du besoin et le contrat de la solution (rôle de chaque
  composant, échanges) ;
- il publie en privé les applications prêtes : on partage la solution entière.

Il **remonte** à l'utilisateur au lieu de répondre dans les cas suivants :

- un écart au contrat ;
- une hypothèse nouvelle que le cahier ne tranche pas ;
- une question de droits ou de données sensibles ;
- une fabrique qui attend une décision qu'il ne prend pas : outil proche existant, plan non conforme, refus ;
- une fabrication qui n'aboutit pas.

Une question sans réponse de l'architecte est remontée : rien n'est supposé en silence. Le composant concerné attend
alors l'arbitrage, signalé sur le dossier et par un avis. Les autres composants continuent. La décision de l'utilisateur
(« Trancher ») est transmise à la fabrique comme une réponse, puis le pilotage reprend.

- **Enveloppe.** Le coût de fabrication de la solution compte :
  - les conversations de ses fabriques ;
  - les appels de l'architecte (`llm_calls.solution_id`).

  À l'enveloppe, l'architecte s'arrête et le signale. Si l'on tranche en donnant un montant, l'enveloppe est relevée.
- **Reprendre la main.** Le bouton figure sur le dossier et sur le bandeau des conversations pilotées (demande d'outil,
  workflow, conception d'agent). Le pilotage s'arrête et chaque conversation se poursuit avec l'utilisateur.
- **Fin.** Quand tous les composants sont prêts, la solution passe « en recette » et les contrôles se lancent (lot 5).
- **Redémarrage.** Au démarrage du serveur, le pilotage des solutions pilotées reprend.

Limite : en mode piloté, les conversations ne sont pas verrouillées. L'utilisateur peut y écrire, ce qui revient à
reprendre la main sur ce composant.

## Contrôles, recette et mise en service (lot 5, complément du 2026-12-21)

L'onglet « Contrôles et recette » enchaîne deux étapes. Les **contrôles** se lancent à la fin d'une fabrication
pilotée ; « Relancer les contrôles » les rejoue. Code :
`server/src/solutions/assembly.ts`. Ils n'utilisent **pas d'IA**. Un écart (rouge) bloque la mise en service ; un
point « à surveiller » (orange) la laisse possible.

| Vérification | Écart (bloquant) | À surveiller |
| --- | --- | --- |
| Chaque composant est prêt et utilisable | non fabriqué ; quarantaine, retrait, archive (la sécurité prime sur la version épinglée) | — |
| Chaque application déclare les workflows de la solution | workflow non déclaré | aucun lancement lisible dans le code |
| Chaque lancement `forge.workflow('id').run({…})` donne les entrées obligatoires | entrée obligatoire absente (et non couverte par un paramètre de la solution ou une valeur par défaut) | — |
| Chaque workflow, à sa version épinglée, passe ses contrôles | plan non conforme | — |
| Chaque workflow s'exécute en simulation (aucune écriture) | — | simulation en échec, par exemple des dossiers à relier |
| Chaque application déclare les agents de la solution | — | agent non déclaré (il peut servir à un workflow) |
| Chaque agent a passé ses contrôles | — | contrôles non joués ou incomplets |

Pour une simulation, chaque entrée reçoit dans l'ordre : le paramètre de la solution de même nom, sinon la valeur par
défaut, sinon un exemple.

**Recette, obligatoire.** Les contrôles disent que les composants s'accordent, pas que la solution répond au besoin. La
recette, si : un point par section utile du cahier (déclencheur, résultats, règles, cas particuliers, accès), que
l'utilisateur valide (« Conforme ») ou refuse avec une remarque d'au moins 5 caractères. Un point refusé propose
« Faire évoluer le besoin » : la conversation de la solution s'ouvre, la remarque déjà saisie. La recette est attachée
aux versions épinglées : si l'une change, elle est à refaire.

**Mise en service.** Elle demande des contrôles sans écart et une recette entièrement validée (sinon 409, code
`recette`). Elle fige une version (`solution_versions`) et passe la solution « en service ». Il n'y a plus de version
manuelle : la version naît de la mise en service, d'une évolution ou d'une montée de version, avec un commentaire
automatique (« Mise en service », « Remise en service », « Évolution : … »).

## Conversation et évolution d'une solution (complément du 2026-12-21)

- **La conversation appartient à la solution.** La conversation de conception est rattachée à la solution
  (`triage_sessions.solution_id`) et n'est jamais purgée tant que la solution n'est pas dissoute. L'onglet « Besoin »
  la rouvre (« Clarifier ou faire évoluer le besoin »). En mode solution, l'assistant ne propose plus de scénarios : il
  met le cahier à jour et pose ses questions.
- **Évolution.** Quand le cahier a changé et qu'il est entièrement clair, « Faire évoluer la solution » demande à
  l'architecte ce qui change pour chaque composant (prompt `prompts/conception.evolution.yaml`, code
  `server/src/solutions/evolution.ts`). Le plan s'affiche dans l'onglet « Avancement » : composants à reprendre, avec
  ce qui change, et composants réemployés que la solution ne modifie pas. « Lancer l'évolution » reprend chaque
  composant concerné par une nouvelle version, en fabrication pilotée ; viennent ensuite les contrôles, la recette, et
  la mise en service crée la nouvelle version de la solution. Sans composant à reprendre, seul le cahier est mis à jour.
- **Lien fort.** Un composant créé pour la solution, ou copié pour elle, lui **appartient** (`solution_components.owned`).
  Une fois prêt, il ne se modifie que depuis la solution : les fabriques (application, workflow, agent) refusent
  (409, code `solution`) et sa page affiche un bandeau. Il reste utilisable, réemployable et copiable.
  « Détacher » (carte du composant) le rend indépendant : la solution le traite alors comme un composant réemployé
  (versions épinglées, montée de version après analyse d'impact). Un composant réemployé n'est jamais modifié par une
  solution.



## Vie de la solution (lot 6)

L'onglet « Vie » du dossier est réservé au concepteur. Code : `server/src/solutions/life.ts`.

- **Diagnostic sans IA.** La Forge relève les signaux des 7 derniers jours :
  - exécutions en échec lancées depuis les applications de la solution, par workflow et par étape, avec le dernier
    message et une piste (par exemple « relier leur dossier ») ;
  - erreurs des applications, à leur version épinglée ;
  - composants devenus indisponibles ;
  - versions plus récentes ;
  - contrôles d'agents incomplets.
- **Avis.** Un nouvel échec d'une solution en service est signalé à son concepteur par un avis (`/api/solutions/alerts`,
  type `signal`).
- **Analyse par l'IA, sur demande seulement.** Son coût estimé s'affiche avant le lancement. Elle part du diagnostic
  (prompt `prompts/conception.diagnostic.yaml`), explique les causes probables et propose des actions. Elle ne modifie
  rien. Son coût est rattaché à la solution.
- **Montée de version.** Pour un composant dont une version plus récente existe, « Analyser l'impact » compare, sans IA :
  - pour un workflow : entrées ajoutées, devenues obligatoires ou retirées, résultats, nouveaux emplacements, contrôles
    du plan ;
  - pour une application : workflows déclarés ;
  - pour un agent : forme de réponse et accès (même analyse que les agents).

  La montée rejoue ensuite les contrôles. En cas d'écart, l'ancienne version reste épinglée. Si la solution
  est en service, une nouvelle version de la solution est figée.
- **Adoption.** L'onglet indique le nombre de personnes qui utilisent la solution et, par composant :
  - les utilisateurs de l'application ;
  - les exécutions des workflows sur 30 jours ;
  - les conversations avec les agents sur 30 jours.

## Limites connues

- Une application lancée hors de la Forge (fichier téléchargé) ne lance pas de workflow : `forge.workflow` exige la
  Forge.
- L'épinglage s'applique aux workflows lancés par une application. Un agent sollicité utilise sa version courante, et la
  montée de version d'un agent sert à suivre et à rejouer les contrôles.
- En mode piloté, les conversations des fabriques restent modifiables. Écrire dans une conversation revient à reprendre
  la main sur ce composant.
- Pendant une évolution, une application reprise sert sa nouvelle version dès qu'elle est publiée par sa fabrique : une
  application sert toujours sa version courante. Les workflows, eux, restent à la version épinglée jusqu'à la mise en
  service.
- Les espaces de stockage restent ceux des applications. Le dossier de la solution réunit les résultats des
  exécutions.
- Le savoir-faire `html-app` enregistré en base avant le lot 2 doit recevoir la capacité `workflow`
  (Administration › Savoir-faire) pour que les applications puissent lancer des workflows.
