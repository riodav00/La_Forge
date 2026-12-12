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
| `buildGenerationRequest` / `buildRepairRequest` | Prompts de génération et de correction |
| `parseGeneration` | Extraction de la proposition du LLM |
| `package` | **Packager** : produit l'artefact rangé au catalogue (lever `PackagingError(ruleId, …)` pour un refus) |
| `check` | Contrôles de l'artefact (rejoués aussi lors du rescan) |
| `reviewSource` | Partie soumise à la relecture LLM |
| `serveHeaders` | En-têtes HTTP utilisés par le catalogue |

## Exemple : le module workflow

Le squelette `modules/workflow-skeleton/index.ts` est livré **désactivé**. Il montre la cible visée :

1. **Entrées** : description, éventuels fichiers d'exemple (profilés par le noyau comme pour web-app).
2. **Plan intermédiaire** : le LLM produit un JSON neutre (`WorkflowPlanSchema` : déclencheur, étapes, connecteurs),
   validé par schéma. Le LLM ne produit jamais directement le format de la cible.
3. **Renderers par cible** : `renderers['power-automate'].render(plan)` traduit le plan. Ajouter une cible = ajouter
   un renderer, sans toucher au reste.
4. **Contrôles** : conformité au schéma, connecteurs autorisés (`ALLOWED_CONNECTORS`) ; à compléter (destinataires
   internes uniquement, pas de connecteur HTTP générique, fréquence de déclenchement, etc.).

Pour l'activer :
1. compléter le renderer Power Automate et les contrôles ;
2. créer `skills/workflow-power-automate/skill.yaml` avec `module: workflow` ;
3. passer `enabled: true` dans le manifeste et redémarrer.

Les règles propres au module peuvent être ajoutées dans `config/policies.yaml` (préfixe libre, ex. `workflow.*`) pour
devenir réglables en console. Le rescan, l'audit, le versionnage et les statistiques s'appliquent sans autre travail.
