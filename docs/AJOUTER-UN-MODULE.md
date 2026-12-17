# Ajouter un module générateur

Un module est un dossier `modules/<id>/` dont `index.ts` exporte par défaut un `GeneratorModule`
(contrat : `server/src/modules/types.ts`). Le registre le découvre au démarrage : **aucune modification du noyau**.
Le test `server/test/extensibility.test.ts` le vérifie avec un module fictif.

## Ce que le module déclare

| Élément | Rôle |
|---|---|
| `manifest.id`, `name`, `description`, `version`, `enabled` | Identité ; `enabled: false` = chargé mais non proposé |
| `manifest.cards` | Cartes affichées à l'utilisateur (une carte = un skill) |
| `manifest.inputs` | Types de fichiers acceptés, fichiers obligatoires ou non, champs |
| `manifest.skills` | Skills utilisables |
| `manifest.allowedDependencies` | Sous-ensemble de la liste blanche autorisé pour ce module |
| `manifest.mandatoryChecks` | Règles imposées et sévérité minimale (l'administrateur ne peut pas les assouplir) |
| `manifest.output` | Nature du fichier produit (type MIME, extension) |
| `buildGenerationRequest` / `buildRepairRequest` | Prompts de génération et de correction (textes dans `prompts/`, voir `prompts/LISEZMOI.md`) |
| `parseGeneration` | Extraction de la proposition du LLM |
| `package` | **Packager** : produit l'artefact rangé au catalogue (lever `PackagingError(ruleId, …)` pour un refus) |
| `check` | Contrôles de l'artefact (rejoués aussi lors du rescan) |
| `reviewSource` | Partie soumise à la relecture LLM |
| `serveHeaders` | En-têtes HTTP utilisés par le catalogue |

## Et les workflows ?

Les workflows ne sont pas un module générateur : leur plan est exécuté par la Forge elle-même (voir
[WORKFLOWS.md](WORKFLOWS.md)). Ils apparaissent pourtant comme une carte de « Créer un outil » (« Automatiser un
traitement »), ajoutée par le serveur tant que les workflows sont ouverts dans l'administration ; leur savoir-faire est
porté par les skills du module `workflows`. L'ancien squelette `modules/workflow-skeleton` (export vers Power Automate)
a été retiré.

Les règles propres au module peuvent être ajoutées dans `config/policies.yaml` (préfixe libre, ex. `workflow.*`) pour
devenir réglables en console. Le rescan, l'audit, le versionnage et les statistiques s'appliquent sans autre travail.
