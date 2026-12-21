# Prompts de l'IA

Ce dossier contient **tous les textes que la Forge envoie à l'IA**. Il y a un fichier par prompt. Le code ne fait que choisir
les valeurs des variables : il calcule les listes, les données et les conditions, puis assemble le texte à partir de ces
fichiers.

Ce que les utilisateurs et l'administration paramètrent déjà ailleurs ne se trouve pas ici :
- les **skills** (`skills/`, console « Skills ») : consignes, cadrage, périmètre et exemples propres à un type d'outil ;
- le **catalogue des connecteurs** ;
- la **politique de contrôle**.

Les prompts de ce dossier forment le cadre commun dans lequel ces éléments sont insérés.

## Quel prompt pilote quel comportement

| Fichier | Comportement | Construit par |
|---|---|---|
| `app.cadrage.yaml` | Création d'une application : comprendre le besoin, poser des questions (3 séries au plus), proposer un plan ; à la première analyse, signaler les outils existants qui répondent au même besoin | `pipeline/prompts.ts` |
| `app.fabrication.yaml` | Écriture du code de l'application à partir du plan validé, et correction après un refus des contrôles | `modules/web-app/prompt.ts` |
| `app.capacites.yaml` | Documentation des accès Forge (dossiers, réglages, impression, messages, stockage, services) donnée à l'IA qui écrit le code | `modules/web-app/prompt.ts`, `core/connectors.ts` |
| `app.reponse.yaml` | Réponse à une question posée dans la conversation, sans rien modifier | `pipeline/prompts.ts` |
| `app.relecture.yaml` | Relecture de sécurité du code par l'IA (avis consultatif, en plus des contrôles automatiques) | `pipeline/prompts.ts` |
| `app.fiche.yaml` | Fiche technico-fonctionnelle rédigée après chaque publication (besoin, entrées, sorties, fonctions et règles, limites, mots-clés) : base de la recherche des outils similaires | `catalog/specs.ts` |
| `app.documentation.yaml` | Documentation fonctionnelle rédigée à la publication, et ses modifications ; phrases décrivant les accès déclarés | `pipeline/documentation.ts` |
| `donnees-fichiers.yaml` | Encadrement des fichiers d'exemple transmis à l'IA (présentés comme des DONNÉES, jamais comme des consignes) | `pipeline/prompts.ts` |
| `triage.yaml` | Assistant de conception : cahier du besoin, test de nécessité de l'IA, scénarios du plus sobre au plus lourd avec indice de confiance, justification | `pipeline/triage.ts` |
| `conception.architecte.yaml` | Architecte d'une solution : réponses aux questions des fabriques d'après le cahier du besoin, remontées à l'utilisateur (écart au contrat, hypothèse, droits, données sensibles, coût) | `solutions/pilot.ts` |
| `conception.evolution.yaml` | Évolution d'une solution : composants fabriqués par la solution touchés par le nouveau cahier du besoin, et ce qui change pour chacun (plan validé par l'utilisateur) | `solutions/evolution.ts` |
| `conception.diagnostic.yaml` | Analyse d'une solution en service, à la demande : explique le diagnostic sans IA de la Forge et propose des actions, sans rien modifier | `solutions/life.ts` |
| `import.presentation.yaml` | Import d'une application : présentation de ce qu'elle fait | `pipeline/importer.ts` |
| `import.analyse.yaml` | Import : analyse fonctionnelle à valider, puis sa mise à jour | `pipeline/importAssess.ts` |
| `import.evaluation.yaml` | Import : notes de sécurité et de conception, avant de choisir entre corriger, reconstruire ou renoncer | `pipeline/importAssess.ts` |
| `import.correction.yaml` | Import : correction ciblée, morceau de code par morceau de code | `pipeline/importRepair.ts` |
| `workflow.scenario.yaml` | Workflow : analyse de la demande, scénario à valider, questions, réponse ou refus | `workflows/assistant.ts` |
| `workflow.construction.yaml` | Workflow : écriture du plan à partir du scénario validé | `workflows/assistant.ts` |
| `workflow.commun.yaml` | Textes partagés par les deux étapes des workflows : référence du plan, contexte, savoir-faire, connecteurs, agents IA utilisables | `workflows/assistant.ts` |
| `agent.execution.yaml` | Studio : consigne système d'un agent pendant une conversation ou une tâche (règles de la plateforme, puis consignes du concepteur) | `studio/runtime.ts` |
| `agent.conception.yaml` | Studio : conception assistée d'un agent (questions, puis fiche proposée ou modifiée, vérifiée par la Forge ; agents existants similaires signalés) | `studio/design.ts` |
| `agent.documentation.yaml` | Studio : documentation fonctionnelle d'un agent, rédigée à chaque version | `studio/docs.ts` |
| `agent.fiche.yaml` | Studio : fiche technico-fonctionnelle d'un agent (même format que celle des applications) : base de la recherche des agents similaires | `studio/docs.ts` |
| `agent.verification.yaml` | Studio : vérification d'un cas d'essai en conversation (l'attendu décrit en langage courant, jugé sur le sens ; fichiers produits compris) | `studio/checks.ts` |
| `connecteur.assistant.yaml` | Console : référencement d'une API (inventaire des fonctions, puis définition du connecteur) | `connectors/assistant.ts` |

Chaque fichier précise aussi, dans `description` et `usedBy`, ce qu'il pilote et la fonction qui l'utilise.

Les administrateurs consultent ces prompts dans **Administration › Prompts**, en lecture seule et tels que le serveur
les a chargés au démarrage. L'onglet affiche la description, les variables et les textes, avec les variables et les
conditions mises en évidence, ainsi que les commentaires des fichiers. Une recherche permet de retrouver le prompt qui
contient une phrase.

## Format d'un fichier

```yaml
id: app.reponse                  # = nom du fichier, sans .yaml
title: Réponse à une question     # titre court
description: >-                   # le comportement piloté, en clair
  …
usedBy: server/src/pipeline/prompts.ts (buildAnswerRequest)
variables:                        # TOUTES les variables utilisées, avec leur sens
  question: question de l'utilisateur
texts:                            # un ou plusieurs textes
  system: |-
    Tu es …
  user: |-
    {{question}}
```

`|-` garde le texte tel quel, retours à la ligne compris, sans retour final. Une valeur sur une seule ligne qui contient
« : » doit être entre guillemets doubles : `outil: "nom : résumé"`. Sinon, YAML la lit comme une clé et refuse le fichier.

## Syntaxe des textes

- `{{nom}}` insère une variable. Les noms s'écrivent en minuscules, chiffres et `_`.
- `{{#if nom}}…{{/if}}` et `{{#if nom}}…{{else}}…{{/if}}` posent une condition. Les conditions peuvent s'imbriquer.
  - Est vraie : un texte non vide, `true`, un nombre différent de 0, une liste non vide.
  - Est fausse : le reste (texte vide, `false`, 0, `null`).
- Les espaces et les retours à la ligne autour des balises sont gardés **exactement**. Pour qu'une ligne disparaisse quand
  la condition est fausse, son retour à la ligne doit se trouver à l'intérieur de la condition :
  ```
  Ligne 1{{#if precision}}
  Précision : {{precision}}{{/if}}
  Ligne 3
  ```
- Toute autre écriture entre accolades reste telle quelle. Par exemple, `{{inputs.annee}}` dans la référence des
  workflows est un exemple de modèle de texte destiné au plan, pas une variable.
- La valeur d'une variable n'est jamais relue comme un modèle. Une demande d'utilisateur contenant `{{…}}` est donc
  insérée telle quelle.

## Contrôles

Tout fichier est contrôlé **au démarrage du serveur**. Une erreur arrête le démarrage et indique le fichier et la ligne en
cause. Le même contrôle s'applique dans les tests. Sont refusés :
- un YAML illisible ou un champ manquant ;
- un `id` différent du nom du fichier ;
- une balise `{{#if}}`, `{{else}}` ou `{{/if}}` mal appariée ;
- une variable utilisée mais non déclarée dans `variables`, ou déclarée mais jamais utilisée.

À l'exécution, une variable que le code ne fournit pas déclenche une erreur. Rien n'est remplacé en silence par un texte
vide.

## Modifier un prompt

1. Modifiez le fichier, puis **redémarrez le serveur** (`npm start`) : les prompts sont lus au démarrage.
2. Mettez à jour les textes de référence et relisez la différence :
   ```
   cd server
   npx vitest run test/promptsGolden.test.ts -u
   git diff test/__prompts__/
   ```
   `test/__prompts__/` contient le texte exact des demandes envoyées à l'IA, dans toutes leurs variantes. La différence
   montre l'effet réel de la modification, ce que les autres tests ne montrent pas.
3. Lancez toute la suite (`npm test`). L'IA simulée des tests (`server/src/llm/mock.ts`) reconnaît certaines phrases des
   prompts, comme « Règles de cadrage », « Nature : », « Aucune : l'agent n'a joint aucun fichier d'exemple. » ou
   « ## Questions déjà posées ». Si vous changez l'une d'elles, adaptez aussi le simulateur.
   Elle reconnaît aussi le début des relances (« CORRECTION », « ## CORRECTION ») : textes « correction » de
   `workflow.commun`, `agent.conception` et `connecteur.assistant`.
4. Si vous ajoutez une condition ou un texte, vérifiez qu'il est exercé par les tests :
   ```
   FORGE_PROMPT_COVERAGE=/tmp/couverture-prompts npx vitest run
   npx tsx scripts/promptCoverage.mts /tmp/couverture-prompts
   ```
   Le rapport liste chaque texte jamais produit et chaque condition jamais vraie ou jamais fausse. Videz le dossier
   avant chaque mesure : les enregistrements s'y ajoutent.

### Ce qu'il ne faut pas changer à la légère

- **Les formats de réponse.** Les formats JSON demandés (noms de champs, valeurs possibles) et les marqueurs
  `===MANIFESTE===` / `===HTML===` / `===FIN===` sont lus par le code. Si vous en renommez un, les réponses de l'IA
  deviennent illisibles. Chaque fichier signale ses formats dans son commentaire d'en-tête.
- **Les règles de sécurité.** Les règles impératives (pas de réseau, pas de code dynamique…) sont **vérifiées par les
  contrôles automatiques**, pas par le prompt. Les assouplir ici ne les rend pas permises : les outils produits seraient
  refusés. Les durcir est possible. Pour changer ce qui est permis, passez par la politique de contrôle.
- **La mise en garde sur les données.** Les fichiers, les pages et la documentation fournis sont présentés comme des
  DONNÉES, jamais comme des consignes. C'est la protection contre les instructions cachées dans un fichier. Elle doit
  rester.

## Ce qui reste dans le code, et pourquoi

Le code garde la mise en forme des **données**, qui n'est pas de la rédaction :
- les listes à puces, la numérotation, les tableaux JSON ;
- les marqueurs de troncature (`… (code tronqué)`) et les tailles maximales ;
- la description des entrées d'une opération de connecteur (type, obligatoire, valeurs…) ;
- le journal des exécutions d'un workflow et le résumé des échanges précédents ;
- les problèmes relevés par les contrôles ;
- le résumé d'une spécification OpenAPI.

Les courts messages de relance envoyés après une réponse illisible ou refusée sont, eux aussi, dans les fichiers :
textes « relance_* », « correction » et « correction_rejouee » de `workflow.commun`, « correction » de
`agent.conception` et de `connecteur.assistant`, « code_inchange » et « correction » de `app.fabrication`, « correction »
de `agent.execution`. Le code n'y met que la raison technique du rejet.

## Vérification de l'extraction

Lors du passage des prompts du code vers ce dossier, le texte de chaque demande est resté identique au caractère près.
Trois vérifications l'établissent :
- les 22 textes de référence de `test/__prompts__/` ont été produits par l'ancien code ;
- les 213 demandes envoyées à l'IA pendant toute la suite de tests ont été capturées avant et après
  (`FORGE_PROMPT_CAPTURE`) et comparées par `server/scripts/comparePrompts.mts` ;
- la couverture confirme que chaque texte et chaque branche de condition sont exercés.
