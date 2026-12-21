# ADR-004 — Assistant de conception et solutions

- **Statut** : accepté ; lots 1 à 6 développés (voir docs/SOLUTIONS.md, section « Limites connues ») ; complément du
  2026-12-21 (décisions 20 à 25) après le premier essai
- **Date** : 2026-12-20
- **Portée** : remplace « Aide-moi à choisir » par l'**assistant de conception**, et ajoute un objet, la **solution**,
  qui relie une application, un workflow et un agent IA quand le besoin l'exige vraiment. Les trois fabriques
  existantes (applications, workflows, agents IA) gardent leur fonctionnement : elles gagnent un mode « piloté ».

## Contexte

La Forge sait fabriquer trois sortes d'outils, chacune avec son assistant et le même déroulé (cadrage par questions,
proposition à valider, fabrication en tâche de fond, contrôles, essai, publication) :

- l'**application** : la partie interactive, une page que l'utilisateur ouvre ;
- le **workflow** : les données et les traitements en arrière-plan, sans écran ;
- l'**agent IA** : le jugement sur des contenus non structurés, à l'usage.

Des ponts existent déjà : application → agent (SDK 6 et 7), workflow → agent (carte « Confier à un agent IA »),
workflow ↔ application par les espaces de stockage. Il en manque un : **une application ne peut pas lancer un
workflow**, qui reste personnel à son auteur.

« Aide-moi à choisir » oriente vers **un seul** type, puis s'arrête. Un utilisateur non technique ne sait pas répartir un
besoin complexe entre ces trois dimensions, ni piloter trois conversations de fabrication, ni garder la cohérence de
l'ensemble quand une pièce évolue. À l'inverse, beaucoup de besoins sont simples, et beaucoup d'utilisateurs croient
avoir besoin d'IA alors que des règles suffisent : un assistant qui assemble trop facilement multiplierait les objets,
les coûts et la confusion.

## Décision

**L'assistant de conception comprend le besoin, propose la réponse la plus sobre, et ne fait assembler plusieurs
composants que si c'est indispensable. Il ne fabrique rien lui-même : il fait fabriquer par les assistants existants,
vérifie et teste. La Forge contrôle ce qu'il produit, comme le reste.**

| # | Décision |
|---|---|
| 1 | « Aide-moi à choisir » devient l'**assistant de conception**, porte d'entrée unique quand l'utilisateur ne sait pas quoi créer. |
| 2 | **Sobriété d'abord.** L'assistant parcourt une échelle fixe (ci-dessous) et ne descend d'un cran que si le précédent ne suffit pas. Il réutilise d'abord le catalogue (applications, workflows, agents). |
| 3 | Il rend **2 ou 3 scénarios**, dont toujours un sans solution et, si c'est envisageable, un sans IA. Chacun porte un **indice de confiance** (0 à 100), ce qu'il ne couvre pas, le coût de fabrication, le coût à chaque utilisation et la maintenance. |
| 4 | **Choix limité aux scénarios les plus sobres qui répondent au besoin.** Pour un scénario plus lourd, l'utilisateur doit **justifier** ; la justification est analysée comme une information sur le besoin (cahier mis à jour, fichiers vérifiés) et les scénarios sont **repondérés**. Justification et effet sont gardés dans le cahier et l'audit. |
| 5 | **Test de nécessité de l'IA**, par des questions factuelles et la vérification des fichiers joints. S'il conclut « pas d'IA », **aucun agent n'est proposé**, même sur demande ; seul un fait nouveau (un fichier qui contredit le test) peut le rouvrir. Quand l'IA est retenue, sa raison est écrite dans le scénario. |
| 6 | **Besoin simple : pas de solution.** L'assistant crée le composant et passe la main à sa conversation habituelle, comme aujourd'hui. On n'empile pas outils et solutions. |
| 7 | Une **solution** est un objet à part entière (nom, description, paramètres, versions, cahier du besoin, architecture, contrats, essais, bilan). Elle **relie** des composants qui restent des objets normaux de la Forge ; elle ne contient pas de code. |
| 8 | Un composant peut appartenir à **plusieurs solutions**. |
| 9 | **Cohérence par épinglage** : une version de solution référence une version précise de chaque composant. Une nouvelle version d'un composant n'entre qu'après analyse d'impact et rejeu des essais, par une **montée de version** proposée par l'assistant. La **sécurité passe avant l'épinglage** : une version en quarantaine, révoquée ou retirée bloque la solution. |
| 10 | **Intégrables** : ses propres composants et ceux du catalogue. Un composant qui n'est pas à soi et que la solution doit **modifier** est copié (il appartient alors à l'auteur de la solution, avec un lien vers l'original). |
| 11 | **Partage au niveau de la solution entière** : l'usage des composants épinglés est hérité à travers elle, comme une application hérite des accès de ses agents. |
| 12 | Un workflow lancé depuis une solution s'exécute **avec les droits de la personne qui l'utilise** : ses dossiers, ses connexions. |
| 13 | Les **espaces de stockage** d'une solution lui appartiennent ; chaque composant y accède selon le contrat. Un composant réutilisé n'écrit jamais dans l'espace d'une autre solution. |
| 14 | Les **paramètres de la solution** descendent dans les composants : lus par le SDK dans une application, injectés comme valeurs de lancement pour un workflow ou un agent. Un même composant reçoit des paramètres différents selon la solution qui l'appelle. |
| 15 | **Autonomie pendant la fabrication** : l'assistant répond lui-même aux questions des assistants des composants d'après le cahier, et valide seul ce qui est conforme au contrat (résumé montré à l'utilisateur). Il ne soumet que les écarts au contrat, les hypothèses nouvelles, le coût hors enveloppe, les droits et les données sensibles. |
| 16 | **Enveloppe** de fabrication et d'essais annoncée avant de lancer ; l'assistant travaille dedans, coût réel affiché au fil de l'eau, et ne demande que pour la dépasser. |
| 17 | Une application lance un workflow et **suit son exécution** : suivi affiché par la Forge si elle est courte, notification et résultats dans un espace de la solution si elle dure. |
| 18 | **Vie de la solution** : erreurs d'application, exécutions en échec, agent retiré au rejeu, nouvelle version d'un composant épinglé remontent à l'assistant, qui diagnostique sans IA d'abord et **notifie avec une proposition**. L'analyse par l'IA part au clic (coût sur le bouton) ; rien n'est modifié sans accord. |
| 19 | Une solution réduite à un seul composant est **dissoute** sur proposition : le composant redevient un outil ordinaire. |

## Complément du 2026-12-21 : retour du premier essai

Le premier essai réel (factures PDF reçues par e-mail, tableau de bord des dépenses) a montré cinq manques : une
solution partie en fabrication avec un cahier encore en « hypothèse » ; la conversation de conception perdue au bout de
24 h, sans moyen de revenir au besoin ; des composants modifiables hors de la solution ; aucun schéma ; un onglet
« Essais » qui ne fait que des contrôles et une « nouvelle version » manuelle sans objet.

| # | Décision |
|---|---|
| 20 | **Besoin clair avant de fabriquer une solution.** Une solution ne se crée que si les 8 sections du cahier sont « claires ». Une hypothèse se lève par une réponse, ou par l'utilisateur qui la **confirme** d'un clic (« claire, confirmée par vous ») ; une section « à préciser » demande une réponse. Le cahier affiche « Reste à clarifier » et le scénario solution reste grisé tant que la liste n'est pas vide. Les outils simples (un seul composant) gardent la souplesse actuelle : hypothèses affichées, non bloquantes. |
| 21 | **La conversation de conception appartient à la solution** : jamais purgée tant que la solution existe, rouverte depuis l'onglet Besoin (« Clarifier ou faire évoluer le besoin »). Rouverte, elle ne propose plus de scénarios : elle met le cahier à jour. |
| 22 | **Évolution d'une solution.** Quand le cahier change, l'utilisateur demande « Faire évoluer la solution » : l'architecte (IA) dit quels composants **fabriqués par la solution** sont touchés et ce qui change pour chacun ; l'utilisateur valide ce plan ; les fabriques reprennent ces composants (nouvelle version), pilotées comme à la création ; contrôles puis recette ; la mise en service fige une **nouvelle version de la solution, créée automatiquement** avec la note de l'évolution. Un composant réemployé n'est jamais modifié par une évolution : l'architecte le signale. |
| 23 | **Lien fort avec ce que la solution fabrique.** Un composant **créé** par la solution (ou copié du catalogue pour elle) lui appartient : il ne se modifie que depuis elle (sa page le dit et renvoie au dossier ; ses assistants refusent une modification directe). Il reste **réemployable** ailleurs tel quel, à sa version publiée, ou par copie. « **Détacher de la solution** » (concepteur) le rend indépendant : la solution le garde alors comme un composant réemployé (lien faible, épinglage et montée de version). Un composant **réemployé** garde le lien faible (décision 9). |
| 24 | **Schéma de la solution dessiné par la Forge**, jamais par l'IA : l'IA décrit les échanges sous forme structurée (de qui, vers qui, quoi) ; la Forge dessine les cases (vous, chaque composant, les sources et dossiers) et les flèches. Mini-schéma sur chaque scénario solution, schéma complet dans l'onglet Architecture. |
| 25 | **Contrôles, puis recette obligatoire.** L'onglet « Essais » devient « Contrôles » (cohérence sans IA, inchangés). S'y ajoute la **recette** : une liste de vérifications tirée du cahier (résultats attendus, règles, cas particuliers, accès), que l'utilisateur coche en utilisant la solution avec ses fichiers d'exemple. La mise en service exige des contrôles sans écart bloquant **et** une recette entièrement validée pour les versions épinglées en cours (un composant qui change l'invalide). Un point refusé ouvre une évolution, sa remarque en tête. Le bouton manuel « Publier une nouvelle version » disparaît : les versions naissent de la mise en service, d'une évolution ou d'une montée de version. |

## L'échelle de sobriété

| Cran | Réponse | Quand |
|---|---|---|
| 1 | Rien à créer | Un outil du catalogue répond déjà (Essayer, S'abonner). Recherche des similaires étendue aux trois types. |
| 2 | Adapter l'existant | Une copie d'un outil du catalogue, légèrement modifiée. |
| 3 | Une application seule, ou un workflow seul | Sans IA à l'usage. |
| 4 | Un composant qui réutilise un agent ou un workflow du catalogue | |
| 5 | Un nouvel agent IA | Seulement si le test de nécessité l'exige. |
| 6 | Une solution | Seulement s'il y a un **vrai échange** entre composants (un écran **et** un traitement en arrière-plan qui se passent des données). Deux besoins côte à côte font deux outils, pas une solution. |

**Test de nécessité de l'IA** (exemples de questions) : les fichiers ont-ils toujours les mêmes colonnes, dans le même
ordre ? L'information est-elle toujours au même endroit, ou dans un texte libre ? La décision suit-elle des règles
qu'on pourrait écrire (seuils, listes, correspondances) ? Les documents viennent-ils d'émetteurs aux mises en page
différentes ? Avec des fichiers joints, l'assistant vérifie lui-même (même structure d'un fichier à l'autre) et le dit :
« vos deux fichiers ont les mêmes colonnes : des règles suffisent, sans IA à chaque utilisation ».

## Parcours

1. **Comprendre.** Le **cahier du besoin** se remplit sous les yeux de l'utilisateur : qui l'utilise, ce qui déclenche,
   données de départ, règles de gestion, résultats, volumes et fréquence, cas particuliers, qui voit quoi. Chaque
   section est *claire*, *hypothèse* ou *à préciser*. Questions par séries à choix (présentation actuelle), sans
   limite fixe de séries : on s'arrête quand tout est clair ou que les hypothèses sont acceptées.
2. **Proposer.** Scénarios comparés (décisions 3 à 5). Si le choix ne demande pas de solution, la création se fait
   comme aujourd'hui (décision 6) : fin du parcours.
3. **Concevoir la solution** (seulement si un scénario la retient). Architecture en langage simple, avec un schéma :
   composants, rôle, raison de chaque agent, **contrats** (forme des données partagées, entrées et résultats du workflow,
   forme du résultat de l'agent, déclencheurs), paramètres, enveloppe. « C'est bien ça » ou une demande de changement.
4. **Faire fabriquer.** Ordre déduit des dépendances, en parallèle quand les contrats le permettent. Chaque assistant
   reçoit son cahier des charges tiré du dossier et travaille en **mode piloté** (décision 15).
5. **Essayer.**
   - Contrôles propres à chaque composant (déjà en place) : contrôles de l'application, simulation du workflow, cas
     d'essai et attaques de l'agent.
   - **Essais d'assemblage** : vérification sans IA des contrats (champs lus bien rendus, espaces déclarés, entrées
     présentes) ; scénarios tirés du cahier ; simulation du workflow avec les fichiers d'exemple ; application testée
     dans le navigateur sans écran, avec un hôte qui répond pour le workflow et l'agent selon le contrat.
   - Essai de la solution entière par l'utilisateur.
6. **Publier** : une version de solution, partagée comme un tout.
7. **Faire vivre** : décisions 9 et 18.

## Ce qu'il faut ajouter au socle

- **Application → workflow** : SDK 8, `forge.workflow(id).start(valeurs, { files })`, suivi et résultat ; déclaration
  `capabilities.workflows`, contrôle `caps.declared`, accès hérités, analyse d'impact ; confirmation par la Forge
  avant une exécution réelle qui écrit. Suivi dessiné par la Forge, comme la conversation d'un agent.
- **Workflow à interface déclarée** : valeurs d'entrée et résultats stables, qui servent de contrat et nourrissent
  l'impact (sur le modèle de l'impact des agents, `studio/impact.ts`, `workflows/agentRefs.ts`).
- **Workflows utilisables par d'autres** à travers une solution, avec leurs droits (décision 12) : chacun relie ses
  propres dossiers ; le panneau « Accès et données » de la solution rassemble ce que chacun doit faire.
- **Exécution d'une version épinglée** pour les agents et les workflows (aujourd'hui, la version en vigueur est appelée).
- **Objet solution** : tables (solutions, versions, composants épinglés, paramètres, événements), espaces de stockage
  portés par la solution, partage, dissolution.
- **Mode piloté** dans les trois fabriques : origine « solution » ; questions et validations envoyées à l'assistant de
  conception ; conversation lisible en lecture seule ; « Reprendre la main ».
- **Prompts** `conception.*.yaml` (cadrage, scénarios, architecture, pilotage, diagnostic) ; usages IA dans
  `llm/routing.ts` (l'analyse pour le cadrage et les scénarios ; un usage « Pilotage » à créer si son coût le justifie).
- **Écran** calqué sur la page d'une demande : conversation au centre, volet « Dossier » à onglets (Besoin,
  Architecture, Avancement, Essais, Coûts). Mêmes cartes d'arbitrage, mêmes indicateurs d'activité et notifications.

## Sécurité

| Risque | Parade |
|---|---|
| L'assistant de conception dérive (consignes injectées par un fichier ou une réponse de service) | Il ne produit que des données (cahier, scénarios, contrats) vérifiées par la Forge ; fichiers et réponses présentés comme DONNÉES ; chaque composant passe ses contrôles habituels. |
| Une version épinglée garde des droits retirés depuis | Règle existante maintenue : une ancienne version n'a **jamais plus de droits que la version actuelle** (`usableCapabilities`). L'épinglage fige le comportement, pas les droits. |
| Un composant dangereux maintenu au nom de la cohérence | La quarantaine, la révocation et le retrait au rejeu bloquent la solution (décision 9). |
| Redistribution du travail d'autrui | Seuls le catalogue et ses propres composants sont intégrables ; une modification passe par une copie (décision 10). |
| Un workflow partagé agit avec les droits de son auteur | Exécution avec les droits de la personne qui utilise la solution (décision 12). |
| Fuite de données entre solutions | Espaces portés par la solution (décision 13). |
| Consommation non bornée par le pilotage et les essais | Enveloppe annoncée et respectée (décision 16), plafonds existants des agents et des workflows. |

## Conséquences

- Moins d'objets créés et moins d'IA à l'usage : la sobriété devient visible (scénarios, raisons de chaque agent), dans
  la continuité du bilan IA et des économies déjà affichés.
- La conception d'une solution coûte plus cher qu'un outil seul (plusieurs fabrications et un pilotage) : l'enveloppe le
  rend explicite avant de lancer.
- Les workflows sortent du strict usage personnel ; leurs droits deviennent ceux de l'utilisateur, ce qui demande un
  parcours d'installation soigné (dossiers à relier).
- Les espaces de stockage changent de propriétaire possible (application ou solution) : migration et règles d'accès à
  prévoir.
- Les essais d'assemblage introduisent un hôte simulé pour tester une application sans appeler réellement le workflow ni
  l'agent.

## Points à préciser au développement

- Valeur et forme de l'indice de confiance (notation par l'IA ajustée par des règles fixes et affichées, comme
  l'évaluation d'un import ?).
- Une solution peut-elle être publiée au catalogue, et avec quels contrôles (essais d'assemblage tous passés ?).
- Place des composants d'une solution dans « Mes outils » (regroupés sous la solution, filtre « Solutions »).
- Ouverture des dossiers aux utilisateurs d'une solution partagée (aujourd'hui personne par personne ou à tous,
  `file_root_access`).
- Copie d'un composant du catalogue : sort des données de ses espaces.

## Découpage

| Lot | Contenu | Utile seul ? |
|---|---|---|
| 1 | Assistant de conception sans solution : cahier du besoin, échelle de sobriété, recherche des similaires sur les trois types, test de nécessité de l'IA, scénarios avec indice de confiance, justification et repondération. Remplace « Aide-moi à choisir ». | Oui |
| 2 | Application → workflow : SDK 8, interface déclarée du workflow, droits de l'utilisateur, suivi court ou notification, impact. | Oui |
| 3 | Objet solution : tables, versions, épinglage (exécution d'une version épinglée), paramètres, espaces de solution, partage, dissolution, écran « Dossier ». | Avec 4 |
| 4 | Pilotage : mode piloté des trois fabriques, réponses aux questions, validation au contrat, enveloppe. | Avec 3 |
| 5 | Essais d'assemblage (contrats, scénarios, hôte simulé) et publication de la solution. | |
| 6 | Vie de la solution : signaux de production, diagnostic, montée de version, adoption d'un composant retiré. | |
