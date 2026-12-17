# Ajouter ou modifier un skill

Un skill est un ensemble versionné : consignes pour le LLM, exemples de bonnes sorties, bibliothèques autorisées et
contrôles complémentaires.

## Modifier un skill existant (console)

**Administration → Skills** : éditer le YAML, ajouter un commentaire, puis cliquer sur **Enregistrer une nouvelle
version**. Chaque version est conservée et peut être consultée ou restaurée. La version utilisée est tracée dans chaque
génération et chaque version d'outil. Si vous modifiez les contrôles du skill, relancez le rescan du catalogue.

## Ajouter un skill (dépôt)

Créer `skills/<id>/skill.yaml` :

```yaml
id: mon-skill                 # identique au nom du dossier
name: Nom affiché
module: web-app               # module qui l'utilise
description: ...
contract: none                # ou forge-run : l'outil expose window.__forge.run(files) pour le test sur échantillon
scope: |                      # ce que le type d'outil peut / ne peut pas faire (utilisé au cadrage)
  ...
clarification: |              # facultatif : règles de cadrage, quand poser des questions (analyse seulement)
  ...
instructions: |               # consignes de génération
  ...
examples:
  - title: ...
    request: ...              # demande type
    file: examples/exemple.html
dependencies:                 # doivent exister dans la liste blanche ET dans allowedDependencies du module
  - name: xlsx
    version: 0.20.3
checks:
  - id: contrat
    title: Point d'entrée présent
    type: requireGlobal       # requireDependency | requireGlobal | requireElement | requireCall | forbidIdentifier
    target: window.__forge
    severity: blocking
files:                        # facultatif : volet « fichiers », ajouté quand l'outil traite des fichiers déposés
  contract: forge-run         # contrat de test appliqué dans ce cas (essai sur les fichiers d'exemple)
  instructions: |             # consignes ajoutées à celles du skill
    ...
  examples: [...]             # placés avant les exemples du skill
  checks: [...]               # ajoutés aux contrôles du skill
```

Le volet `files` est appliqué (`withFiles`, `core/skills.ts`) quand la demande comporte des tableaux d'exemple, quand
le plan validé l'annonce (`"files": true`, demandé au cadrage pour les skills qui ont ce volet) ou quand la version de
départ expose déjà `window.__forge`. C'est ainsi que `html-app` couvre à la fois les traitements de fichiers Excel/CSV
et les petites applications, avec un seul parcours « Créer une application ».

Le bloc `clarification` dit à l'analyse quand poser des questions plutôt que de proposer avec des hypothèses
(traitement non décrit, fichier d'exemple manquant, résultat flou…). Le code ne fixe que le mécanisme : 3 questions
par série, 3 séries au plus (`MAX_QUESTION_ROUNDS`), puis un plan ou un scénario avec des hypothèses. Quand l'IA demande
un fichier d'exemple, l'utilisateur le joint avec ses réponses (bouton « Joindre un fichier » sous les questions). Les
questions ont la même présentation pour une application et un workflow (`QuestionsForm`, `web/src/chat.tsx`) : un choix
se met en surbrillance, ou l'on répond avec ses mots. Les skills des workflows ont le même bloc.

Un skill complète le cadre commun des prompts (dossier `prompts/`, voir `prompts/LISEZMOI.md`) : ce qui est propre à un
type d'outil va dans le skill, ce qui vaut pour tous (règles de sécurité, formats de réponse) reste dans `prompts/`.

Ajoutez ensuite une carte qui pointe vers ce skill dans le manifeste du module (`cards`), puis redémarrez.
L'exemple doit passer tous les contrôles : `server/test/security.test.ts` le vérifie pour les skills livrés.
