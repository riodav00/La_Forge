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

Ajoutez ensuite une carte qui pointe vers ce skill dans le manifeste du module (`cards`), puis redémarrez.
L'exemple doit passer tous les contrôles : `server/test/security.test.ts` le vérifie pour les skills livrés.
