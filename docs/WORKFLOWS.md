# Workflows

Un workflow enchaîne des étapes (appels de connecteurs, boucles, conditions, valeurs retenues, résultats affichés). Il est **décrit en données**, jamais en code : l'IA, l'éditeur en cartes et l'agent produisent le même objet, le *plan*. La Forge vérifie ce plan de façon déterministe, puis un exécuteur l'interprète. La décision et sa suite (planification et exécution sur Rundeck) sont décrites dans l'ADR-002.

**État actuel : étapes 1 à 5.** Elles comprennent :

- le format du plan et sa vérification ;
- l'enregistrement par versions ;
- l'exécution à la demande dans un processus séparé du serveur ;
- l'historique des exécutions ;
- les emplacements de fichiers, reliés à des dossiers ouverts par l'administration ;
- les calculs, l'étape « Traiter » et les formats texte, JSON, CSV, Excel et PDF ;
- l'éditeur en cartes, ouvert depuis « Mes outils » (filtre « Workflows ») ou la carte « Automatiser un traitement » de « Créer un outil » ;
- l'assistant IA, une conversation comme pour la fabrication des outils ;
- l'étape « Confier à un agent IA », qui sollicite un agent IA (voir [Agents IA](#agents-ia)).

Ce qui manque encore : les PDF et classeurs Excel dans les outils HTML (étape 6), puis la planification sur Rundeck.

## L'éditeur en cartes

Le menu **Workflows** liste les workflows de l'agent (en cours, archivés). L'éditeur (`web/src/pages/workflows/`) ne produit que des plans de forme valide ; la vérification reste celle du serveur, relancée à chaque modification.

- **Palette** (à gauche) : les briques par famille (données, fichiers, logique, résultat). Une brique s'ajoute au point d'insertion : après la carte choisie, ou là où l'on a cliqué « Ajouter ici » (dans une boucle, dans « Oui » ou « Non » d'une condition). Une brique de fichiers ajoute au besoin l'emplacement qui lui manque (Entrée, Sortie, Archive).
- **Valeurs de départ** : une nouvelle carte reprend la dernière liste produite (boucle, traitement, dépôt), et le fichier en cours dans une boucle sur des fichiers listés (`fichier.path`).
- **Cartes** (au centre) : titre, résumé, badges d'erreurs et d'avertissements de la vérification, et, si une exécution est affichée, son résultat (✓, ✗, nombre de passages). Monter, descendre, dupliquer, supprimer.
- **Volet** (à droite) : le formulaire de la carte choisie. Chaque valeur se saisit comme valeur fixe, référence (pastille, avec les références disponibles à cet endroit), texte à trous ou calcul (liste fermée). Les colonnes vues lors de la dernière exécution sont proposées. Sans carte choisie : réglages (nom, valeurs demandées, emplacements et leur liaison aux dossiers), résumé en français, exécutions, versions (retour à une version antérieure).
- **Exécutions** : « Tester (simulation) » par défaut ; « Exécuter pour de vrai » demande une confirmation qui dit ce qui sera modifié. Un workflow modifié est enregistré avant de s'exécuter. Pour chaque carte : passages successifs (élément de boucle), entrée, résultat, erreur.

## L'assistant IA

Même logique que pour les outils : **une conversation**. Dans « Créer un outil », l'agent choisit la carte **« Automatiser un traitement »** (proposée tant que les workflows sont ouverts dans l'administration ; ses exemples viennent des skills des workflows) et décrit le traitement avec ses mots — ou part d'une page blanche, ou importe un plan ; la Forge crée le workflow et ouvre l'éditeur sur l'onglet **Assistant**, où la conversation continue (« ajoute un archivage », « pourquoi ça plante ? », « un PDF plutôt qu'un Excel »). Le code est dans `server/src/workflows/assistant.ts` et `web/src/pages/workflows/AssistantPanel.tsx`.

Le déroulé est celui de la fabrication des outils, et réutilise ses briques (journal d'avancement et estimation des durées dans `server/src/pipeline/progress.ts`, panneau d'avancement, journal replié et avis « vous pouvez quitter la page » dans `web/src/chat.tsx` et `web/src/activity.tsx`).

**Application ou workflow ? « Aide-moi à choisir ».** Une carte de plus dans « Créer un outil » (affichée dès qu'il y a au moins deux types à choisir) ouvre une courte conversation (`server/src/pipeline/triage.ts`, `web/src/pages/TriagePage.tsx`). L'IA reçoit les cartes visibles avec le cadre de leur skill et les possibilités ouvertes par la plateforme (dossiers, réglages, espaces de stockage, connecteurs : rien n'est propre à un type), pose au plus 3 questions qui départagent (choix cliquables), puis rend, dans cet ordre, un récapitulatif du besoin écrit comme une demande, une note de 0 à 100 de chaque type avec ses arguments pour et contre, et sa recommandation (le mieux noté) avec le pourquoi. Le traitement tourne en tâche de fond ; son avancement (prise en compte, analyse des fichiers, réflexion, récapitulatif, recommandation) suit la réponse de l'IA reçue au fil de l'eau. L'utilisateur choisit entre les types — la recommandation d'abord — ou modifie le besoin (l'IA revoit alors sa recommandation) ; le type choisi est **créé aussitôt** avec le récapitulatif comme demande et les fichiers acceptés par ce type, sans étape de relecture. Échanges et fichiers sont purgés après 24 h ; les appels sont journalisés (`purpose = triage`).

**Cadrage : quand poser des questions.** Les règles viennent du skill (bloc `clarification`, modifiable dans *Administration › Skills*) : pour `workflow`, demander les traitements quand ils ne sont pas décrits (« le fichier doit être lu et transformé »), un fichier d'exemple quand aucune pièce jointe n'est fournie (avec le choix de continuer sur des hypothèses), et le résultat attendu s'il est flou. L'analyse sait si des pièces jointes sont fournies. Le code fixe seulement le mécanisme : 3 questions par série, 3 séries au plus depuis le dernier scénario ; au-delà, une réponse « questions » est refusée et l'IA doit proposer un scénario avec des hypothèses.

**Filet de bascule.** Quand les workflows sont ouverts, l'analyse d'une nouvelle demande d'application connaît aussi le type « workflow » et son cadre : si le besoin y correspond nettement mieux, le plan porte un champ `workflow` (pourquoi). Le plan de l'application reste complet ; un encadré propose « Créer un workflow à la place », qui envoie directement la demande, les réponses et les fichiers à l'assistant des workflows (la demande d'application reste dans les brouillons).

**Savoir-faire : les skills des workflows.** Ce que l'IA doit savoir faire (cadre, bonnes pratiques, exemples de plans) n'est pas écrit dans le code : ce sont des skills du module `workflows` (`skills/workflow-*/skill.yaml`), éditables et versionnés dans *Administration › Skills*, comme ceux des outils HTML. Un seul est livré : « Automatiser un traitement » (`workflow`), qui couvre le traitement de fichiers et l'appel de connecteurs (bonnes pratiques communes, section « Appeler un connecteur », exemples de plans pour les deux cas). Avec un seul skill, l'analyse n'a rien à choisir ; si l'administration en ajoute d'autres, elle choisit celui qui correspond à la demande (champ `skill`). La construction reçoit les bonnes pratiques et les exemples du skill retenu, à la version de l'analyse ; le journal et le scénario affichent le savoir-faire appliqué. Le code ne fournit que ce qui doit rester exact : la liste des cartes, des valeurs, des calculs et des formats, le catalogue des connecteurs avec leurs quotas, les limites en vigueur, et les contrôles. Un skill ne peut donc ni ajouter une sorte de carte, ni lever une limite. Les skills des workflows n'apparaissent pas dans *Accès des outils* (capacités des outils HTML).

**Pièces jointes.** Comme pour un outil, l'agent peut joindre des fichiers d'exemple à sa demande, à la création (carte « Automatiser un traitement ») comme dans la suite de la conversation (trombone de l'onglet Assistant, ou bouton « Joindre un fichier » sous les questions de l'assistant). Mêmes règles que pour les outils (`server/src/workflows/attachments.ts`, qui réutilise `pipeline/profile.ts` et `pipeline/sharing.ts`) :

- formats, nombre (5 par workflow, pièces déjà jointes comprises) et taille (10 Mo) : section `uploads` de `config/app.yaml` ; un fichier refusé ne crée pas de workflow ;
- **si le modèle sait lire des fichiers** (images, PDF) et que l'administration ne l'a pas interdit (*Service IA*, partage des fichiers) : images et PDF joints tels quels, texte des documents, tableaux jusqu'à 200 lignes par feuille ; **sinon** : un résumé (structure et quelques lignes, `profile.sampleRows`) ; si l'envoi complet échoue, nouvel essai avec le résumé ;
- les données sont délimitées comme DONNÉES, jamais comme consignes ; l'IA s'en sert pour les noms exacts des colonnes et les formats, sans recopier les valeurs dans le plan ;
- les pièces jointes restent attachées au workflow (la conversation continue) et sont lues à chaque analyse et construction (étape « Lecture de vos pièces jointes ») ; l'agent les retire une à une (×), elles partent avec le workflow supprimé et ne sont pas copiées par « Dupliquer » ; rangées sous `data/workflow-files/<workflow>/` (table `workflow_attachments`) ;
- elles ne servent qu'à la conception : une exécution lit les fichiers des emplacements reliés, jamais les pièces jointes.

**1. Analyse.** L'IA lit la demande, le workflow actuel, les **limites et quotas** en vigueur et le **journal des dernières exécutions** (avec leur durée et leurs appels), puis répond par l'une de ces formes (JSON court, sans plan) :

| Réponse | Effet |
| --- | --- |
| `scenario` | Un scénario en français à valider : nom, résumé, déroulé étape par étape, ce qui change, hypothèses (dont les limites proposées et leur raison). Bouton « C'est bien ça, construire le workflow » ; ou l'agent écrit ce qu'il faut changer, et l'analyse reprend. |
| `questions` | Trois questions au plus, avec des choix cliquables, si la demande est trop vague pour proposer quoi que ce soit. |
| `answer` | Une réponse à une question sur le workflow. Rien ne change. |
| `refused` | La demande sort du cadre (courriel, Internet libre, écriture dans une application, code…) : le motif et une alternative. Rien ne change. |

Si la dernière exécution a échoué, l'IA ajoute d'elle-même un **diagnostic** (champ `diagnosis`), affiché au-dessus de sa réponse. Une exécution en échec propose aussi « Faire analyser l'erreur par l'assistant » dans l'onglet Exécutions : c'est un
**diagnostic seul** (message marqué `diagnose`), comme une question sur une application. L'IA explique la cause sans
scénario ni construction ; si le workflow est en cause, elle décrit une correction (champ `fix`, « rien n'est modifié »)
que le bouton « Appliquer cette correction » transmet comme une demande ordinaire (scénario à valider, puis construction).
Un échec extérieur au workflow (arrêt du serveur, service indisponible, quota atteint) donne seulement le conseil de relancer.

**2. Construction**, une fois le scénario validé : jusqu'à `pipeline.maxAttempts` essais (3), chacun suivi dans le journal :

1. l'IA écrit le plan complet (`{"plan": …}`, usage `workflow_build`) ;
2. **contrôle de cohérence** : la même vérification que l'éditeur (schéma, références, emplacements, calculs de la liste fermée, connecteurs) ;
3. **vérifications de sécurité** (`safetyChecks`, dans `verify.ts`) : plan en données sans code ; connecteurs du catalogue, ouverts aux workflows ; fichiers seulement dans les emplacements déclarés, avec les droits voulus ; aucun chemin qui sortirait des dossiers ouverts (absolu, lecteur, partage, « .. ») ; aucun fichier écrasé ; taille dans les limites.

Un essai qui échoue (réponse illisible ou **coupée** à la limite de longueur, incohérence, sécurité) est renvoyé au modèle avec les problèmes relevés. Le plan retenu devient une **nouvelle version** (source `assistant`), aussitôt affichée en cartes. Après 3 essais, un plan sûr mais encore incohérent est enregistré avec ses erreurs signalées, à corriger ; un plan qui échoue à la sécurité n'est jamais enregistré.

**Avancement et tâche de fond.** Chaque étape s'affiche avec sa durée et une estimation (moyenne des 10 derniers appels au même modèle). L'état est rangé en base (`workflow_assistant`) : on peut quitter la page, l'indicateur d'activité de l'en-tête et une notification préviennent à la fin. Arrêter ignore la réponse tardive du modèle ; un redémarrage du serveur marque le traitement interrompu. Dans les deux cas, « Relancer » reprend l'analyse ou la construction.

**Garde-fous.**

- L'IA ne produit que des données, contrôlées comme ci-dessus. Rien ne s'exécute : l'agent relit les cartes, teste en simulation, ajuste à la main ou clique « Annuler cette modification » (retour à la version précédente, noté dans la conversation).
- Le modèle reçoit le plan actuel, sa vérification, le journal des 3 dernières exécutions (statut, message, étapes en erreur, nombres de lignes) et les **noms** des colonnes lues ; jamais les valeurs des fichiers traités ni les chemins des dossiers. Seules exceptions : les **pièces jointes** que l'agent fournit lui-même (ci-dessous).
- Les modifications non enregistrées sont enregistrées avant l'envoi d'un message ; pendant que l'IA travaille, les cartes sont verrouillées. Une version enregistrée entre-temps par ailleurs n'est jamais écrasée (la construction s'arrête, avec un message).
- L'IA n'intervient qu'à la conception, jamais à l'exécution.
- Appels journalisés dans `llm_calls` (usages `workflow` pour l'analyse, `workflow_build` pour la construction), comptés dans les Tokens de l'agent. La longueur de réponse n'est pas bridée par l'assistant : c'est celle configurée pour le modèle. Le fournisseur simulé (`mock`) produit des scénarios et des plans déterministes pour les tests et la démonstration.

## Le plan

```json
{
  "name": "Entreprises actives",
  "trigger": { "type": "manual", "inputs": [{ "name": "nom", "label": "Nom de l'entreprise", "required": true }] },
  "steps": [
    { "id": "recherche", "type": "connector", "operation": "entreprises.rechercher",
      "input": { "q": { "kind": "ref", "path": "inputs.nom" }, "per_page": { "kind": "literal", "value": 5 } } },
    { "id": "boucle", "type": "for_each", "items": { "kind": "ref", "path": "steps.recherche.results" }, "as": "entreprise",
      "steps": [
        { "id": "active", "type": "if",
          "condition": { "match": "all", "rules": [{ "left": { "kind": "ref", "path": "entreprise.etat_administratif" }, "op": "eq", "right": { "kind": "literal", "value": "A" } }] },
          "then": [{ "id": "montrer", "type": "output", "label": "Entreprise",
                     "value": { "kind": "template", "text": "{{entreprise.nom_complet}} ({{entreprise.siren}})" } }] }
      ] }
  ]
}
```

| Étape (`type`) | Rôle | Résultat (`steps.<id>`) |
| --- | --- | --- |
| `connector` | Appelle une opération du catalogue, par la passerelle | La réponse de l'API |
| `for_each` | Répète ses étapes pour chaque élément d'une liste (`as` nomme l'élément) ; avec `collect`, récupère une ligne par passage | `{ count }`, et `rows` avec `collect` |
| `if` | Exécute `then` ou `else` selon une condition (`all` : toutes les règles, `any` : l'une d'elles) | `{ branch }` |
| `set` | Retient des valeurs, lisibles ensuite par `vars.<nom>` | Les valeurs retenues |
| `output` | Affiche un résultat à la fin de l'exécution | La valeur affichée |
| `stop` | Arrête l'exécution, en succès ou en échec, avec un message facultatif | Aucun |
| `list_files` | Liste les fichiers d'un emplacement (`folder`, `pattern` comme `*.csv;*.txt`, `recursive`) | `[{ name, path, folder, extension, size, modified }]` |
| `read_file` | Lit un fichier dans un format (`as`, voir « Formats ») | `{ name, path, size, content, … }` |
| `write_file` | Dépose un fichier dans un format (`as` ; `if_exists` : `rename` ou `fail`) | `{ name, path, size, renamed, simulated }` |
| `transform` | Traite une liste de lignes : filtrer, calculer, regrouper, trier… (voir « Traiter ») | La liste obtenue |
| `move_file` | Déplace un fichier d'un emplacement à un autre (`folder` à l'arrivée, `if_exists`) | `{ name, path, from, renamed, simulated }` |

Les étapes n'acceptent que quatre sortes de **valeurs** :

- `literal` : une valeur fixe ;
- `ref` : une référence, qui deviendra une pastille dans l'éditeur ;
- `template` : un texte à trous `{{chemin}}` ;
- `calc` : un calcul pris dans une liste fermée, ses valeurs étant elles-mêmes des valeurs : `{ "kind": "calc", "fn": "round", "args": [<valeur>, { "kind": "literal", "value": 2 }] }`.

Il n'existe aucune expression libre : ni texte interprété, ni code. Une référence part de l'une de ces racines :

| Racine | Ce qu'elle désigne |
| --- | --- |
| `inputs.<nom>` | Une valeur demandée au lancement (Réglages : libellé, type, obligatoire, valeur par défaut ; la valeur par défaut pré-remplit le lanceur et s'applique si le champ est laissé vide) |
| `steps.<étape>` | Le résultat d'une étape précédente |
| `vars.<nom>` | Une valeur retenue plus haut par une étape `set` |
| `<élément>`, `<élément>_position` | Dans une boucle : l'élément courant et sa position (à partir de 1) |

Un chemin absent vaut `null`. Un segment de chemin peut contenir espaces et accents, par exemple une colonne de CSV : `ligne.Montant HT`. Il ne peut contenir ni point, ni accolade, ni crochet, ni guillemet ; pour une telle colonne, on utilise le calcul `field`.

Les comparaisons disponibles sont `eq`, `ne`, `gt`, `ge`, `lt`, `le`, `contains`, `not_contains`, `starts_with`, `ends_with`, `empty` et `not_empty`.

Les comparaisons lisent les nombres à la française (« 1 234,56 ») et comparent les dates (« 2026-03-31 », « 31/03/2026 ») en tant que dates.

### Récupérer une ligne par passage

Pour compléter chaque ligne d'un fichier avec un connecteur, la boucle récupère une ligne à la fin de chaque passage :

```json
{ "id": "lignes", "type": "for_each", "items": { "kind": "ref", "path": "steps.lecture.content" }, "as": "ligne",
  "steps": [{ "id": "geo", "type": "connector", "operation": "geocodage.rechercher", "input": { "q": { "kind": "ref", "path": "ligne.Adresse" } } }],
  "collect": { "item": true, "columns": { "Adresse complète": { "kind": "ref", "path": "steps.geo.features.0.properties.label" } } } }
```

Les résultats des étapes d'une boucle (`steps.<id>`) valent pour un passage : une étape sautée par un « Si » ne garde pas le résultat du passage précédent. Après la boucle restent ceux du dernier passage ; les valeurs retenues (`vars`) se gardent d'un passage à l'autre.

La ligne part de l'élément parcouru (`item`), puis reçoit les colonnes calculées. Ces colonnes voient l'élément et les résultats des étapes du passage. `steps.lignes.rows` se dépose ensuite tel quel dans un classeur Excel (`write_file`, `as: "excel"`), ou se traite avec `transform`. Le nombre de lignes est borné par `limits.maxRows`. L'assistant IA doit procéder ainsi, et jamais assembler un fichier en concaténant du texte.

### Rassembler des lignes : « Ajouter à une liste » et « Ajouter à un fichier »

Pour fusionner des données de toute nature au fil d'une boucle (lignes de plusieurs CSV ou Excel, résumés d'un agent,
lignes d'alerte), deux cartes ajoutent des lignes, une ligne (`"add": "row"`, ses `columns`) ou toutes les lignes d'une
liste (`"add": "rows"`, `value`, complétées des `columns` facultatives, ex. « Source » = le nom du fichier) :

- **`append`** (« Ajouter à une liste », groupe Données) : la liste est gardée en mémoire dans `vars.<list>`, créée au
  premier ajout ; plusieurs cartes peuvent y ajouter. Après la boucle, `write_file` la dépose en une fois. Les colonnes
  peuvent varier d'une ligne à l'autre. Bornée par `maxRows` et par `limits.maxListKb` (50 Mo par défaut) : au-delà,
  l'exécution s'arrête. Résultat : `{ ajoutees, total }`.
- **`append_file`** (« Ajouter à un fichier », groupe Fichiers) : pour les gros volumes, les lignes sont écrites au fur
  et à mesure dans un fichier temporaire de la Forge (`data/workflow-appends`), puis le fichier est déposé sous son nom
  à la fin d'une exécution réussie, avec les règles habituelles (jamais d'écrasement, simulé en simulation). En cas
  d'échec, rien n'est déposé. En CSV, les colonnes sont fixées par les premières lignes (une colonne nouvelle est une
  erreur) ; en Excel (`.xlsx`), le classeur est construit à la fin et les colonnes peuvent varier. Toutes les cartes qui
  visent le même fichier y écrivent. Résultat, à la fin : `{ total, fichier }`.

```json
{ "id": "boucle", "type": "for_each", "items": { "kind": "ref", "path": "steps.liste" }, "as": "fichier", "steps": [
  { "id": "lecture", "type": "read_file", "location": "entree", "path": { "kind": "ref", "path": "fichier.path" }, "as": "csv", "header": true },
  { "id": "ajout", "type": "append", "list": "lignes", "add": "rows", "value": { "kind": "ref", "path": "steps.lecture.content" },
    "columns": { "Source": { "kind": "ref", "path": "fichier.name" } } } ] },
{ "id": "depot", "type": "write_file", "location": "sortie", "path": { "kind": "literal", "value": "fusion.xlsx" },
  "content": { "kind": "ref", "path": "vars.lignes" }, "as": "excel", "if_exists": "rename" }
```

## Calculs

La liste est fermée (`workflows/calc.ts`) et publiée par `GET /api/workflows/catalog` (`calculations`). Un calcul ne voit que les valeurs qu'on lui donne. À données égales, le résultat est toujours le même ; seuls `today` et `now` dépendent de l'horloge.

| Famille | Calculs |
| --- | --- |
| Nombres | `add`, `subtract`, `multiply`, `divide`, `round`, `abs`, `min`, `max`, `number` (texte → nombre), `format_number` (« 1 234,50 ») |
| Texte | `concat`, `upper`, `lower`, `trim`, `replace` (texte simple, jamais d'expression régulière), `substring`, `pad_start`, `split`, `length` |
| Dates | `today`, `now`, `format_date` (`JJ/MM/AAAA`…), `add_days`, `add_months`, `days_between` |
| Listes | `count`, `sum`, `average`, `join`, `pick` (une colonne de chaque élément) |
| Autres | `field` (colonne par son nom), `if_empty` (« Première valeur non vide » : de 2 à 10 valeurs, la première qui n'est pas vide), `text`, `parse_json` (« Lire du JSON » : un texte JSON devient un objet ou une liste, lisible ensuite par ses champs ; jamais exécuté), `chunk` (« Découper en paquets » : une liste en paquets de N éléments, à parcourir avec une boucle) |

**Selon les cas.** Partout où une valeur est attendue, la sorte `cases` choisit selon des conditions, sans carte « Si » ni « Retenir » :

```json
{ "kind": "cases",
  "cases": [{ "condition": { "match": "all", "rules": [{ "left": { "kind": "ref", "path": "steps.geo.error" }, "op": "not_empty" }] },
              "value": { "kind": "ref", "path": "steps.geo.error.message" } }],
  "otherwise": { "kind": "literal", "value": "ok" } }
```

La valeur est celle du premier cas vrai, sinon `otherwise` (rien s'il est absent). Les conditions sont celles d'une carte « Si », vérifiées de même ; au plus 20 cas.

Un nombre attendu qui n'en est pas un fait échouer l'étape, avec un message qui dit quel calcul, quelle valeur et, dans un traitement, quelle ligne. La division par zéro échoue de même.

## Traiter une liste

L'étape `transform` applique ses opérations dans l'ordre à une liste de lignes ; la liste d'origine n'est pas modifiée. Dans les valeurs et conditions d'une opération, la ligne en cours se nomme `ligne`, ou le nom donné par `as`, et sa position `ligne_position`.

```json
{ "id": "synthese", "type": "transform", "items": { "kind": "ref", "path": "steps.lire.content" },
  "operations": [
    { "op": "filter", "condition": { "rules": [{ "left": { "kind": "ref", "path": "ligne.Montant HT" }, "op": "gt", "right": { "kind": "literal", "value": 0 } }] } },
    { "op": "compute", "column": "TTC", "value": { "kind": "calc", "fn": "multiply", "args": [{ "kind": "ref", "path": "ligne.Montant HT" }, { "kind": "literal", "value": 1.2 }] } },
    { "op": "group", "by": ["Région"], "aggregates": [{ "fn": "sum", "column": "TTC", "as": "Total TTC" }, { "fn": "count", "as": "Ventes" }] },
    { "op": "sort", "by": [{ "column": "Total TTC", "order": "desc" }] }
  ] }
```

| Opération (`op`) | Effet |
| --- | --- |
| `filter` | Garde les lignes qui remplissent la condition |
| `compute` | Ajoute ou remplace une colonne : une valeur (`value`), ou des cas (`cases` : condition → valeur, puis `otherwise`) |
| `select`, `remove` | Garde, ou retire, des colonnes |
| `rename` | Renomme des colonnes (`[{ from, to }]`) |
| `sort` | Trie sur une ou plusieurs colonnes (`asc`, `desc`) ; les valeurs vides vont à la fin |
| `group` | Regroupe par colonnes (aucune : toute la liste) avec `count`, `count_distinct`, `sum`, `average`, `min`, `max`, `first`, `last`, `join` |
| `distinct` | Une seule ligne par valeur des colonnes données (aucune : lignes identiques) |
| `limit` | Garde `count` lignes au plus, après en avoir sauté `offset` |

Une liste traitée compte au plus `limits.maxRows` lignes. Un nom de colonne n'est jamais interprété ; une colonne « `__proto__` » venue d'un fichier reste une simple colonne.

## Formats

Le format est choisi par `as` dans `read_file` et `write_file`. Le serveur ne lit et n'écrit que des octets. Le décodage et la production des fichiers se font **dans le processus d'exécution**, sous ses limites de mémoire et de durée : un fichier piégé ne touche pas le serveur.

| Format | Lecture (`content` et autres champs) | Écriture (`content` attendu) | Extensions écrites |
| --- | --- | --- | --- |
| `text` | Le texte (`encoding` : UTF-8, UTF-16 ou Windows-1252, deviné) | Un texte | `.txt .md .csv .tsv .json .xml` |
| `json` | La valeur | Une valeur quelconque | `.json .txt` |
| `csv` | Les lignes (`columns`, `rowCount`, `delimiter` deviné ou imposé, `header`) | Une liste de lignes (UTF-8 avec BOM, `;`, décimales à virgule : s'ouvre tel quel dans Excel) | `.csv .tsv .txt` |
| `excel` | Les lignes d'une feuille (`sheet`, `sheets`, `columns`, `rowCount`) ; dates en texte ISO | Une liste de lignes (feuille `sheet`), ou `{ "Feuille": lignes, … }` | `.xlsx .xls .ods` |
| `pdf` | Le texte (`pages`, `pageCount`) ; un PDF scanné n'a pas de texte | Voir ci-dessous (`heading`, `orientation`) | `.pdf` |

**Bibliothèques.**

- **Excel :** SheetJS, déjà autorisé pour les outils et utilisé par le serveur.
- **Lecture des PDF :** pdfjs-dist (Mozilla, Apache 2.0), sans formulaire XFA, sans police système et sans réseau.
- **Création des PDF :** pdfmake (MIT).

La Forge construit elle-même la définition pdfmake, champ par champ, à partir de données. Le PDF ne peut donc contenir ni image, ni lien, ni fichier local, ni adresse web. Seules les polices fournies avec pdfmake sont lues.

Le contenu d'un PDF peut être :

- un texte ;
- une liste de lignes (un tableau) ;
- une liste de valeurs (une liste à puces) ;
- un document `{ "title", "blocks": [...] }`.

Chaque bloc d'un document est l'un des éléments suivants : un texte, `{ "heading" }`, `{ "text", "bold" }`, `{ "table": lignes, "columns" }`, `{ "list": valeurs }`, `{ "page_break": true }`, ou une liste.

## Fichiers : emplacements et dossiers

Un plan ne contient **jamais de chemin**. Il déclare des emplacements, comme les outils HTML :

```json
"locations": [
  { "id": "entree", "label": "Entrée", "access": "read_write", "accept": [".csv"] },
  { "id": "archive", "label": "Archive", "access": "write" }
]
```

Les droits d'un emplacement (`access`) :

| Droit | Ce qu'il permet |
| --- | --- |
| `read` | Lister et lire |
| `write` | Déposer |
| `read_write` | Tout, y compris déplacer un fichier **hors** de l'emplacement |

**Dossiers ouverts par l'administration.** L'onglet *Administration › Workflows*, section « Dossiers ouverts aux workflows », déclare les dossiers que les workflows peuvent utiliser (table `file_roots`). Pour chacun :

- un identifiant ;
- un chemin vu **par le serveur** : dossier local ou partage réseau ;
- des droits ;
- les extensions permises ;
- les agents ou groupes à qui il est ouvert ;
- un interrupteur pour le couper.

Un dossier relié à un workflow ne se supprime pas ; on le coupe.

**Liaison.** L'auteur relie chaque emplacement de son workflow à l'un des dossiers qui lui sont ouverts, éventuellement à un sous-dossier : `PUT /api/workflows/:id/bindings/:emplacement`. La liaison est refusée si les droits ou les extensions ne correspondent pas. Elle est indépendante du plan : un même plan pourra être relié ailleurs, par exemple sur un nœud Rundeck.

À l'écran, sous chaque emplacement (réglages et cartes de fichiers), « Relié au dossier : » choisit le dossier réel et un sous-dossier ; le résultat s'affiche « Archive → entreprise\Archive » (le chemin sur le serveur en info-bulle). Un emplacement est un nom du plan (ce qu'il contient : « Fichiers à traiter », « Résultats », « Archive ») ; le dossier est le répertoire réel. La liaison est **enregistrée aussitôt**, sans créer de version (« ✓ Dossier enregistré ») : le bouton **Enregistrer** ne concerne que le plan (cartes, valeurs, emplacements déclarés, réglages) et crée une nouvelle version ; lancer une exécution enregistre d'abord un plan modifié.

**Garde-fous à chaque opération** (`workflows/files.ts`) :

- **chemins :** un chemin venu du workflow est toujours relatif. Sont refusés : chemin absolu, lecteur, chemin réseau, `..`, caractère ou nom réservé. Le chemin final, y compris en suivant les liens (chemin réel), doit rester dans le dossier de l'emplacement. Les liens ne sont jamais suivis lors d'un listage ;
- **droits :** ceux du dossier **et** ceux de l'emplacement. Les extensions écrites restent dans la liste blanche des outils ;
- **pas d'écrasement :** écriture exclusive, déplacement par lien physique ou copie exclusive. Si le nom est pris, le fichier reçoit un nouveau nom (`rapport (2).csv`), ou l'étape échoue avec `if_exists: fail`. Aucune suppression n'est possible ;
- **limites :** taille lue, taille écrite et nombre de fichiers listés (*Administration › Workflows*) ;
- **simulation :** les lectures sont réelles. Les dépôts et les déplacements sont calculés, nom final compris, mais **rien n'est modifié** ; l'étape renvoie `simulated: true`.

## Espaces des outils

Un workflow peut lire et écrire dans les **espaces de stockage des outils** de la Forge (voir [CAPACITES.md](CAPACITES.md#espaces-de-stockage)),
avec les droits de **son propriétaire** : ses propres données dans un espace personnel, les espaces communs en lecture,
et en écriture seulement s'il est le concepteur de l'outil ou si l'espace est ouvert à tous (`edit: users`).

```json
{ "id": "clients", "type": "read_store", "tool": "<id outil>", "store": "clients", "read": "records", "where": { "ville": { "kind": "literal", "value": "Lyon" } } }
{ "id": "doc", "type": "read_store", "tool": "<id outil>", "store": "documentation", "read": "file", "name": { "kind": "literal", "value": "tarifs.csv" }, "as": "csv" }
{ "id": "maj", "type": "write_store", "tool": "<id outil>", "store": "clients", "write": "record", "record_id": { "kind": "ref", "path": "ligne.siren" }, "fields": { "statut": { "kind": "literal", "value": "à jour" } }, "value": { "kind": "ref", "path": "ligne" } }
{ "id": "export", "type": "write_store", "tool": "<id outil>", "store": "exports", "write": "file", "name": { "kind": "literal", "value": "synthese.csv" }, "content": { "kind": "ref", "path": "steps.traitement" }, "as": "csv" }
```

| Lecture (`read`) | Résultat |
| --- | --- |
| `records` (espace de données) | `{ items, total }` : chaque élément avec son `id` et `_version`, `_updatedAt`, `_updatedBy` ; `where` (égalité) et `limit` facultatifs |
| `file_list` (espace de fichiers) | liste de `{ name, size, type, updatedAt }` |
| `file` | comme `read_file` (formats texte, JSON, CSV, Excel, PDF) |

Écriture (`write`) : `record` ajoute ou **remplace** l'élément de même identifiant (champs un à un dans `fields`, et/ou
un objet issu du workflow dans `value`) ; `file` dépose un fichier et **remplace** celui du même nom, comme dans l'outil.
En simulation, les lectures sont réelles ; les écritures sont contrôlées (droits, type, nom) mais pas faites.
L'interrupteur « Espaces de stockage » de la console s'applique aussi aux workflows. Les écritures passent par l'hôte
(serveur), jamais par l'exécuteur isolé. Dans l'éditeur, cartes « Lire un espace d'outil » et « Écrire dans un espace
d'outil » (groupe « Espaces des outils ») ; l'assistant IA reçoit la liste des espaces accessibles à l'agent.

## Agents IA

L'étape `agent` confie une tâche précise à un **agent IA** (voir [STUDIO.md](STUDIO.md)) : comprendre un
document, extraire des informations d'un texte libre, classer, résumer. C'est la seule étape qui fait appel à l'IA
pendant une exécution ; tout le reste reste déterministe.

```json
{ "id": "extraire", "type": "agent", "agent": "<id agent>",
  "input": { "consigne": { "kind": "literal", "value": "Fournisseur et montant TTC" } },
  "documents": [{ "location": "entree", "path": { "kind": "ref", "path": "fichier.path" } }],
  "on_error": { "action": "continue" } }
```

- **Résultat** : l'objet JSON de la forme de l'agent (`output` de sa fiche), réutilisable ensuite
  (`steps.extraire.fournisseur`), comme la réponse d'un connecteur. Sans forme, la réponse arrive dans `reponse`. Une
  forme peut contenir des objets et des listes d'objets (`steps.extraire.tva.0.montant`) : une liste se parcourt avec
  « Pour chaque élément » ou se traite avec « Traiter une liste », et l'éditeur propose les champs de ses éléments.
  Un champ qui contient seulement un texte JSON (ancienne fiche, « liste de textes ») se relit avec le calcul
  « Lire du JSON » (`parse_json`) dans une carte « Retenir ». Cas type : pour chaque PDF d'un
  dossier, l'agent extrait des champs, la boucle récupère une ligne par fichier, le workflow dépose un tableau.
- **Champs vérifiés** : la vérification refuse un champ que l'agent ne rend pas (`steps.extraire.ttc` alors que la
  forme dit `montant_ttc`), y compris dans les lignes d'une de ses listes parcourue par une boucle ou un traitement.
  Si le concepteur de l'agent change sa forme, l'éditeur de l'agent lui montre avant d'enregistrer les workflows et les étapes
  que cela casserait.
- **Connexions héritées** : un service lu par l'agent qui demande la connexion personnelle de l'utilisateur (Gmail…)
  est une connexion du workflow : listée dans « Connexions nécessaires » du panneau de lancement, avec « Se connecter »,
  et exigée avant de lancer (comme celles des étapes « Appeler un service »).
- **Résultat attendu** (`result`, réglage « Résultat attendu » de la carte) :
  - `json` : les champs du **résultat structuré** de la fiche (`steps.<id>.fournisseur`) ; l'agent doit ouvrir cet usage ;
  - `text` : une réponse rédigée, dans `steps.<id>.reponse` ;
  - `files` : les fichiers que l'agent **produit** avec l'interpréteur de code (un classeur de résumés, un graphique…),
    déposés dans `files_to` (obligatoire) et listés dans `steps.<id>.fichiers` ; son message dans `reponse`. Aucun
    fichier produit : l'étape échoue (kind `file`). Exige l'interpréteur de code dans la fiche de l'agent.
    `files_folder` (facultatif) : sous-dossier de `files_to` où les déposer, créé au besoin (ex. `vars.dossier`, un nom
    daté calculé avant) ; une remontée `..` est refusée.
  Absent : `json` si l'agent rend un résultat structuré, sinon `text`. Seul `json` demande une réponse JSON au modèle :
  un agent de conversation qui fabrique un Excel n'a pas besoin de forme de résultat.
- **Agent permis** : utilisable par le propriétaire du workflow, non archivé ; les agents IA doivent être ouverts par l'administration. La vérification le contrôle, et l'exécution le revérifie
  avec les droits du propriétaire. Seuls les agents du plan vérifié peuvent être sollicités.
- **Ce qui est transmis** : des paramètres (valeurs du workflow, 16 Ko au plus) et jusqu'à 5 documents lus dans les
  emplacements du workflow (droits de lecture, formats des agents : PDF, images, Word, Excel, CSV, texte…, 10 Mo au
  plus). Les fichiers sont lus par le serveur, jamais par l'exécuteur isolé, et ne sont pas conservés.
- **Plusieurs fichiers en une demande** : `{ "location": "entree", "list": <ref d'une liste> }` à la place de `path`
  confie tous les fichiers d'une liste (chemins, ou fichiers listés `{ path }`) : comparer, synthétiser. Plafond
  `limits.maxAgentDocuments` (20 par défaut, 50 Mo en tout) : au-delà, l'étape échoue ; le calcul `chunk` (« Découper en
  paquets ») et une boucle confient la liste paquet par paquet.
- **Aucune écriture par l'agent** : ses outils d'écriture lui sont retirés pour une demande confiée par un workflow
  (personne n'est là pour confirmer). C'est le workflow qui écrit ensuite (`write_file`, `append`, `append_file`, `write_store`).
- **Simulation** : l'agent répond vraiment (une lecture, avec un coût) ; seules les écritures du workflow sont simulées.
- **Fichiers produits** (agent avec l'interpréteur de code) : `files_to: "<emplacement>"` les dépose dans cet emplacement
  (droit d'écriture exigé, jamais d'écrasement : « nom (2).csv »), simulés en simulation. Le résultat de l'étape porte
  alors `fichiers` (`nom`, `chemin`, `taille`, `simule`). Sans `files_to`, ils ne sont pas gardés. Un `files_to` sur un
  agent sans interpréteur est signalé (une erreur pour `result: "files"`).
- **Limites** : `maxAgentCalls` (100 demandes par exécution par défaut, *Administration › Workflows*), `plan.limits.agent_calls`,
  et le plafond du jour des agents (réglages des agents IA) : atteint, l'exécution s'arrête (kind `daily_quota`, jamais
  contourné). Les autres refus (agent sans résultat structuré, document illisible…) se contournent avec « En cas d'erreur ».
- **Coût** : chaque appel au modèle est noté dans `llm_calls` (`purpose = 'agent'`, `workflow_run_id`) ; le résultat
  d'une exécution affiche le coût des agents, et le **Bilan IA** du workflow le déduit de l'économie nette.

Dans l'éditeur : carte « Confier à un agent IA » (groupe « IA »), qui propose tous les agents utilisables, le choix du
résultat attendu (champs structurés, texte rédigé, fichiers produits ; un choix que l'agent ne permet pas est grisé, avec
la raison), les champs correspondants dans les références, et, dans une boucle sur des fichiers, confie le fichier en cours. L'assistant IA reçoit la
liste des agents utilisables avec la forme de leur résultat.

## Vérification

`workflows/verify.ts` relève des erreurs, qui bloquent l'exécution, et des avertissements. Elle contrôle :

- **la forme du plan :** schéma strict, identifiants uniques, nombre d'étapes et imbrication bornés ;
- **les étapes `connector` :**
  - l'opération existe et son connecteur est disponible ;
  - le connecteur est ouvert aux workflows (`usableBy`, ou à défaut `skills`, doit contenir `workflows`) ;
  - une opération qui **modifie** le service (`effect: write`) est listée parmi les effets d'écriture (`operation:<ref>`) et dans le résumé (« Modifier dans … ») : elle n'est **pas faite en simulation** (résultat `{ simule: true }`), n'est faite qu'au lancement réel confirmé, et n'est jamais rejouée ;
  - les paramètres sont décrits au catalogue, les paramètres obligatoires sont renseignés, et chaque valeur fixe est conforme (type, motif, bornes) ;
- **les calculs :** chacun est connu, avec le bon nombre de valeurs, sur 8 niveaux d'imbrication au plus ;
- **les formats :** un fichier déposé sous un nom fixe a une extension conforme à son format, et un format qui lit un type précis (Excel, PDF) ne lit que lui. Une option sans effet pour le format choisi est signalée ;
- **les traitements :** la ligne en cours n'est connue que dans les opérations ; un regroupement a des colonnes, et ses calculs ont la colonne qu'il leur faut ;
- **les emplacements :** chaque emplacement utilisé est déclaré et ses droits suffisent pour l'étape (lire, déposer, déplacer hors de l'emplacement). Le nom d'un fichier déposé, s'il est fixe, a une extension permise ;
- **les espaces d'outils :** l'outil existe et est utilisable, l'espace est déclaré par sa version courante et du bon type (données ou fichiers) ; les champs utiles sont renseignés (fichier à lire, élément ou fichier à écrire) ;
- **les références :** chacune doit exister à cet endroit du plan. Une étape suivante, une entrée non déclarée ou l'élément d'une boucle utilisé hors de cette boucle sont refusés ;
- **la cohérence :** conditions complètes ; les étapes placées après une étape `stop` sont signalées.

La vérification renvoie aussi la **déclaration** du plan (les opérations appelées), ses **effets** (emplacements et espaces d'outils lus ou écrits : `espace:<outil>/<espace>`) et un **résumé en français**. Ce résumé est produit sans IA pour rester fidèle à ce qui s'exécutera.

Un plan incomplet s'enregistre comme brouillon, mais il ne s'exécute pas.

## Erreurs : délais, nouvelles tentatives, « En cas d'erreur »

**Choisir une opération dans la palette.** « Interroger un connecteur » déplie les connecteurs ouverts aux workflows, un groupe par connecteur titré « Fournisseur · Nom » (ex. « Google · Gmail »), chacun repliable. La petite zone de recherche filtre sur le fournisseur, le nom, les types de service de la fiche (`serviceTypes`) et le libellé des opérations, sans tenir compte des accents ni des majuscules : chaque mot tapé doit s'y retrouver. « Entreprise » montre l'Annuaire Entreprise ; « Mail » montre tous les connecteurs dont la fiche déclare ce type de service (Gmail, Outlook…). Les groupes trouvés s'ouvrent d'eux-mêmes ; Échap efface la recherche.

**Délai et nouvelles tentatives d'un appel.** Chaque fiche de connecteur fixe un délai (`timeoutMs`) et des nouvelles tentatives (`retry: { attempts: 0..3, backoffMs }`, 1 tentative par défaut). La passerelle réessaie seulement une panne passagère : délai dépassé, réseau, HTTP 429 ou 5xx. Un refus (4xx) n'est jamais réessayé. L'attente double à chaque essai ; un `Retry-After` du service prime, dans la limite de 10 s. Chaque essai perdu est tracé dans `connector_calls` (« essai N, nouvel essai ») et compte dans les quotas. Une carte « connecteur » peut remplacer ces réglages : `timeout_s` (1 à 60) et `retries` (0 à 3).

**En cas d'erreur.** Les cartes qui peuvent échouer (connecteur, lister, lire, déposer, déplacer) ont l'option `on_error`. Absente, une erreur arrête le workflow, comme avant.

| `on_error` | Effet |
| --- | --- |
| `{ "action": "continue" }` | L'exécution poursuit. `steps.<id>` vaut `{ "error": { "kind", "message" } }` ; `steps.<id>.error` est vide en cas de succès. |
| `{ "action": "fallback", "value": <valeur> }` | L'exécution poursuit ; `steps.<id>` vaut la valeur de repli. |

`kind` vaut `timeout`, `network`, `quota`, `not_found`, `refused`, `unavailable`, `invalid_response`, `invalid_input`, `file` ou `error`. L'étape contournée est notée `recovered` dans le déroulé (en orange dans l'éditeur), et le message de l'exécution réussie compte les erreurs contournées. Les limites d'exécution (durée, appels, étapes, lignes, taille) et l'arrêt demandé ne sont **jamais** contournés.

Un géocodage ligne à ligne s'écrit ainsi avec une seule carte connecteur (`retries: 2`, `on_error: continue`), une colonne `if_empty` et une colonne « Statut » de sorte `cases`, au lieu d'une chaîne de cartes « Si » et « Retenir ».

## Exécution

Le flux d'une exécution :

1. `POST /api/workflows/:id/runs` lance un **processus séparé** (`workflows/runnerProcess.ts`).
2. Ce processus ne reçoit que :
   - le plan ;
   - les valeurs de lancement, validées ;
   - les limites.

   Il n'a ni secret (variables d'environnement filtrées), ni accès à la base.
3. Chaque appel de connecteur est demandé au serveur, qui le fait passer par la passerelle. La passerelle applique :
   - la **déclaration du plan vérifié** : une opération absente du plan est refusée ;
   - les quotas de l'agent ;
   - la trace dans `connector_calls`, rattachée à l'exécution (`workflow_run_id`).

   Il en va de même pour chaque opération sur un fichier, faite par le serveur dans les dossiers reliés au lancement. Les demandes du processus sont revalidées.
4. Le serveur note le déroulé étape par étape dans `workflow_run_steps`, avec la position dans les boucles et un aperçu borné de l'entrée et de la sortie.

**Modes d'exécution :**

- `simulation` est le mode par défaut. Les lectures sont réelles ; les dépôts et les déplacements sont montrés sans être faits.
- `real` exige `confirm: true`.

**Plafonds de l'administration** (*Administration › Workflows*, versionnés dans `config_versions`, type `workflows` ; valeurs de départ dans la section `workflows` de `config/app.yaml`) :

- un interrupteur général, `enabled` ;
- durée d'une exécution (**15 min** par défaut ; le processus est arrêté au-delà) et mémoire ;
- appels de connecteurs (**1000** par défaut), demandes à des agents IA (**100**), éléments par boucle, étapes exécutées, lignes, taille des valeurs ;
- taille des fichiers lus et déposés, fichiers par liste ; étapes et imbrication d'un plan ;
- exécutions simultanées, par agent (2) et pour toute la Forge (6) ; conservation de l'historique.

**Limites d'un workflow** (`plan.limits`, onglet « Réglages » du workflow) : `timeout_min`, `connector_calls`, `agent_calls`, `iterations`, chacune facultative. La limite appliquée est la plus basse des deux ; une limite au-dessus d'un plafond est signalée par la vérification et ramenée au plafond. Inutile d'aller au plafond pour un petit traitement : une limite basse arrête vite une boucle qui s'emballe. L'assistant en propose à la création, d'après le traitement, les quotas et la durée des exécutions passées, et le dit dans les hypothèses du scénario.

**Quotas des connecteurs.** La fiche de chaque connecteur fixe un quota par jour et par agent, et un rythme par minute. Une exécution ne peut pas aller au-delà :

- au lancement, chaque connecteur appelé reçoit ce qui reste du quota du jour de l'agent (24 h glissantes) ; épuisé, le lancement est refusé avec la raison (« le service … accepte 500 appels par jour et par agent (fiche du connecteur). Réessayez demain, ou demandez à l'administration de relever ce quota ») ;
- l'exécution s'arrête quand ce reste est consommé, avec la même explication ; un quota du jour refusé par la passerelle (kind `daily_quota`) n'est jamais contourné par « En cas d'erreur » ;
- le rythme par minute ne fait pas échouer un workflow : la passerelle **cadence** ses appels (elle attend qu'une place se libère), alors qu'un outil HTML reçoit un refus. 500 appels à 30 par minute prennent donc au moins 17 min : la vérification le signale quand c'est plus que la durée permise ;
- les refus de quota ne sont pas comptés dans `connector_calls`.

Le lanceur affiche les limites appliquées (celles du workflow, ou les plafonds) et, pour chaque connecteur appelé, son quota, ce qu'il en reste aujourd'hui et la durée minimale au rythme permis, avec la raison quand ils bornent l'exécution (`GET /api/workflows/catalog` : `limits`, `quotas`). Il prévient aussi si la dernière exécution a été arrêtée par une limite, ou en a consommé plus de 70 %. Les quotas se relèvent sur la fiche du connecteur ; l'onglet *Workflows* montre ceux qui limitent une exécution avant les plafonds.

**Historique :** les exécutions sont purgées au-delà de `retentionDays` (90 jours par défaut). Au redémarrage du serveur, celles qui étaient en cours sont notées comme interrompues.

**Droits :** chaque agent ne voit que ses workflows ; un administrateur peut les consulter. Seul l'auteur modifie ou exécute.

**Dans « Mes outils ».** Les workflows sont listés avec les outils, du plus récent au plus ancien, avec leur dernière exécution. Filtres : *Tout / Outils / Workflows*, et « Afficher les archivés » (outils et workflows archivés sont masqués par défaut). Les workflows étant personnels, ils n'apparaissent pas dans « Partagés avec moi ». L'ancienne adresse `/workflows` mène à « Mes outils » filtré sur les workflows.

**Opérations sur un workflow** (menu « ⋯ » de « Mes outils » et de l'éditeur, comme pour les outils) :

- **Dupliquer** : la version enregistrée devient la version 1 d'un nouveau workflow de l'agent, nommé « … (copie) ». Ni l'historique, ni les exécutions, ni la conversation ne suivent. Les dossiers reliés sont repris pour son propre workflow ; la copie d'un workflow d'un autre agent (par un administrateur) est à relier.
- **Exporter le plan** : un fichier `*.workflow.json` (`format: forge-workflow`) qui ne contient que le plan, donc aucun chemin de dossier ni donnée d'exécution. **Importer un plan** (carte « Automatiser un traitement ») le recrée chez l'agent, vérifié comme tout plan reçu ; un plan seul est aussi accepté. Les emplacements sont ensuite à relier.
- **Archiver / Désarchiver** : l'auteur range le workflow ; il ne s'exécute plus, rien n'est perdu.
- **Supprimer** : l'auteur ou un administrateur, définitivement, avec les versions, les exécutions et leur déroulé, la conversation et les dossiers reliés. Les fichiers déjà déposés et la trace des appels aux connecteurs (quotas) restent. Refusé pendant une exécution ou un traitement de l'assistant.

Chaque opération est notée au journal d'audit (`workflow.duplicate`, `workflow.export`, `workflow.import`, `workflow.archive`, `workflow.delete`).

**Bilan IA (consommation et économies), comme pour les outils.** L'IA sert à concevoir un workflow ; chaque exécution se fait ensuite sans elle, sauf ses étapes « agent ».

- **Conception** : les appels de l'assistant du workflow (analyse, construction, corrections), en Tokens, dollars et CO2e. Ils sont rattachés au workflow (`llm_calls.workflow_id`) ; ceux faits avant cette évolution l'ont été d'après le journal d'audit (dernière demande de l'auteur à l'assistant qui précède l'appel).
- **Utilisation** : une exécution réelle réussie. Les simulations sont des essais et ne comptent pas (le résultat d'une simulation indique ce qu'elle éviterait en réel).
- **Équivalent IA d'une exécution** : ce qu'une IA aurait dû lire (la consigne, c'est-à-dire le plan exécuté, plus les données lues dans les fichiers et les réponses des connecteurs) et produire (le contenu des fichiers déposés), à 4 caractères par Token, valorisé au prix du modèle qui a conçu le workflow, × le facteur « Équivalent IA d'une exécution de workflow » (Administration › Service IA, 1 par défaut). Le moteur ne compte que des volumes (`data_in_chars`, `data_out_chars` de chaque exécution) ; aucune donnée n'est conservée pour ce calcul.
- **Agents IA sollicités** : l'IA réellement consommée par les étapes « agent », simulations comprises (l'agent y répond vraiment).
- **Économie nette** = somme des équivalents des exécutions − coût de conception − agents sollicités ; elle augmente à chaque exécution. Le seuil de rentabilité (nombre d'exécutions) est affiché.
- **Où** : la ligne du workflow dans « Mes outils » (« Conception : … · N exécutions sans IA · économisés »), l'onglet **Bilan IA** de l'éditeur, la ligne « Sans IA » du résultat d'une exécution, le **Tableau de bord** (bandeau d'économies commun aux outils et workflows, tableau « Mes workflows », « Dont conception de workflows ») et les tuiles de l'administration.

## Planification : petit orchestrateur et Rundeck

La Forge peut lancer un workflow seule, pour éprouver un traitement avant de confier sa planification à Rundeck (onglet **Planification** de l'éditeur ; code : `server/src/workflows/schedule.ts`).

- **Deux façons de lancer** :
  - **À heure fixe** : préréglages (chaque jour, du lundi au vendredi, chaque semaine, chaque mois, chaque heure, toutes les N minutes) traduits en expression cron à 5 champs, ou expression saisie. Heure du serveur. Au plus un lancement toutes les 5 minutes.
  - **À l'arrivée de fichiers** : un emplacement lisible est regardé toutes les N minutes (1 min à 24 h), avec un motif (`*.pdf`). Les fichiers présents à l'activation ne déclenchent rien. Chaque nouveau fichier (reconnu par nom, taille et date) lance le workflow ; la liste des nouveaux chemins, un par ligne, est passée dans la valeur `fichiers`, que le workflow doit déclarer.
  - Les autres valeurs demandées au lancement sont fixées dans la planification.
- **Ce qui est lancé** : une exécution **réelle** de la version enregistrée en vigueur, avec les droits du propriétaire. La planification n'est possible que si le workflow est vérifié sans erreur et qu'une simulation de cette version a réussi. Si une nouvelle version est enregistrée sans simulation, la planification se met en pause à l'échéance suivante (« à revoir »).
- **Garde-fous** :
  - jamais deux exécutions du même workflow en même temps : le lancement est sauté et noté ;
  - pause automatique après 3 échecs de suite ;
  - plafond de lancements automatiques simultanés (Administration › Workflows, 2 par défaut) ;
  - interrupteur général des lancements automatiques (même page). Les lancements à la main restent possibles.
- **Suivi** : prochaine échéance, dernier lancement et son issue, échecs de suite, lancements sautés. Boutons « Lancer maintenant », « Mettre en pause », « Reprendre ». Dans l'historique, une exécution porte son origine (planifiée, arrivée de fichiers, Rundeck). Un échec ou une pause automatique affiche un message dans la Forge (et une notification du navigateur si la Forge n'est pas au premier plan). L'administration voit toutes les planifications (Administration › Workflows).
- **Rundeck** :
  - un **jeton propre au workflow** (`fwt_…`) permet d'appeler `POST /api/workflows/:id/trigger` sans session (en-tête `Authorization: Bearer …`) ;
  - le jeton est montré une seule fois et seul son condensé est gardé ; il est révocable, et en créer un nouveau invalide l'ancien ;
  - le lancement suit les mêmes règles et garde-fous que la planification interne (réponse 202 avec `runId`, ou 409 avec `skipped`) ;
  - `GET /api/workflows/:id/trigger/:runId` donne l'état de l'exécution (sans ses données) ;
  - « Exporter pour Rundeck » produit un job YAML : planification reprise en syntaxe Quartz (2 h chaque nuit par défaut), option sécurisée `FORGE_TOKEN` à ranger dans le Key Storage, script `curl` qui lance puis suit l'exécution jusqu'à sa fin ;
  - quand Rundeck prend le relais, mettez la planification de la Forge en pause ou retirez-la (le jeton est gardé).
- **Hors du périmètre** : dépendances entre workflows, nouvelles tentatives automatiques, fuseaux horaires.

## Routes

| Méthode | Route | Rôle |
| --- | --- | --- |
| GET | `/api/workflows/catalog` | Opérations utilisables dans un workflow, avec les plafonds et les quotas restants de l'agent |
| POST | `/api/workflows/verify` | Vérifie un plan (éditeur) |
| GET | `/api/workflows` | Les workflows de l'agent (`?archived=1` : archivés ; `?archived=all` : tous, pour « Mes outils ») |
| POST | `/api/workflows` | Crée un workflow (`plan`, `comment`) |
| GET | `/api/workflows/:id` | Plan (`?version=`), vérification, versions, dernières exécutions |
| PUT | `/api/workflows/:id` | Nouvelle version (`plan`, `baseVersion`, `comment`) ; 409 si une autre version a été enregistrée entre-temps |
| POST | `/api/workflows/:id/restore` | Revient à une version (`version`) |
| POST | `/api/workflows/assistant` | Crée un workflow à partir d'une description (`message`, et fichiers d'exemple en multipart `files`) ; l'assistant propose le premier scénario |
| GET, POST | `/api/workflows/:id/assistant` | Conversation (messages, état, journal d'avancement) ; envoi d'un message (`message`, fichiers d'exemple en multipart `files`) ; l'état donne aussi `attachments` et `uploads` |
| POST | `/api/workflows/:id/assistant/stop` | Arrête la réponse en cours (la réponse tardive du modèle est ignorée) |
| POST | `/api/workflows/:id/assistant/confirm` | Valide le scénario proposé : construction du plan |
| POST | `/api/workflows/:id/assistant/resume` | Relance l'analyse ou la construction arrêtée ou en échec |
| GET | `/api/workflows/assistant/activity` | Traitements de l'assistant en cours ou récents (indicateur d'activité, notifications) |
| PUT | `/api/workflows/:id/archived` | Archive ou restaure |
| GET | `/api/workflows/file-roots` | Dossiers que l'agent peut relier à ses emplacements |
| PUT | `/api/workflows/:id/bindings/:emplacement` | Relie un emplacement à un dossier (`rootId`, `folder`) ou le délie (`rootId: null`) |
| POST | `/api/workflows/:id/duplicate` | Copie du workflow (version enregistrée) chez l'agent |
| DELETE | `/api/workflows/:id` | Suppression définitive (auteur ou administrateur) |
| GET | `/api/workflows/:id/export` | Le plan en fichier JSON (`?version=` facultatif) |
| POST | `/api/workflows/import` | Nouveau workflow à partir d'un fichier exporté ou d'un plan |
| DELETE | `/api/workflows/:id/attachments/:attachmentId` | Retire une pièce jointe de la conversation |
| GET, PUT | `/api/admin/workflow-settings` | Administration : réglages des workflows (plafonds, simultanéité, fichiers), versions, quotas des connecteurs ; enregistrement d'une nouvelle version |
| GET | `/api/admin/workflow-settings/versions/:v` | Administration : une version précédente des réglages |
| GET, POST | `/api/admin/file-roots` | Administration : liste des dossiers (avec joignabilité et usage), création |
| PUT, DELETE | `/api/admin/file-roots/:id` | Administration : modification, suppression (refusée si le dossier est utilisé) |
| POST | `/api/workflows/:id/runs` | Exécute (`mode`, `confirm`, `inputs`, `version`) |
| GET | `/api/workflows/:id/runs` | Historique |
| GET | `/api/workflow-runs/:runId` | Détail d'une exécution : résultats, déroulé et `aiEquivalent` (exécution réussie : IA évitée, comptée si elle est réelle) |
| GET | `/api/workflows/:id/usage` | Bilan IA : conception, exécutions réelles réussies, simulations, équivalent par exécution, IA évitée, économie nette, seuil de rentabilité |
| POST | `/api/workflow-runs/:runId/cancel` | Arrête une exécution en cours |
| GET, PUT, DELETE | `/api/workflows/:id/schedule` | Planification par la Forge (`{type:'cron', cron, inputs}` ou `{type:'files', location, pattern, everyMinutes, inputs}`) et conditions remplies ou non |
| PUT | `/api/workflows/:id/schedule/status` | Pause ou reprise (`status`) |
| POST | `/api/workflows/:id/schedule/run-now` | Lancement immédiat, aux conditions de la planification |
| GET | `/api/workflows/schedule-alerts` | Échecs et pauses récents des planifications de l'agent (messages dans la Forge) |
| POST, DELETE | `/api/workflows/:id/trigger-token` | Crée (rendu une fois) ou révoque le jeton d'appel externe |
| GET | `/api/workflows/:id/rundeck` | Job Rundeck (YAML) |
| POST | `/api/workflows/:id/trigger` | Appel externe, avec le jeton du workflow (`inputs`) |
| GET | `/api/workflows/:id/trigger/:runId` | État d'une exécution, avec le jeton du workflow |
| GET | `/api/admin/workflow-schedules` | Administration : toutes les planifications |

Les actions sont tracées dans le journal d'audit : `workflow.create`, `workflow.update`, `workflow.restore`, `workflow.archive`, `workflow.unarchive`, `workflow.run`, `workflow.cancel`, `workflow.bind`, `workflow.schedule.*` (enregistrement, pause, reprise, retrait, lancement immédiat, lancement sauté, erreur, pause automatique), `workflow.trigger` et `workflow.trigger.token` / `workflow.trigger.revoke`, `workflow.assistant.*` (message, scénario, validation, proposition, questions, réponse, refus, arrêt, relance, échec), ainsi que `fileroot.create`, `fileroot.update` et `fileroot.delete` pour les dossiers.
