# La Forge (POC)

Plateforme interne où des utilisateurs non techniques décrivent un petit outil (traitement Excel/CSV, mini-application),
qu'un LLM génère sous forme d'**un seul fichier HTML autonome**. La plateforme le **contrôle de façon déterministe**
(analyse AST, liste blanche de bibliothèques, CSP à empreintes, test dans un navigateur sans réseau), le fait essayer,
puis le range dans un catalogue où il reste utilisable **sans IA et sans connexion**.

> **L'IA propose, la plateforme contrôle.** Un outil qui échoue à un contrôle bloquant n'est jamais publié.

## Lancement local

Prérequis : Node.js ≥ 22.13, Microsoft Edge ou Google Chrome installé (pour le test d'exécution headless).

```bash
npm install
npm run setup                # vérifie les bibliothèques embarquées (sha256) et génère les fichiers d'exemple
copy .env.example .env       # puis renseigner GEMINI_API_KEY (clé de test)
npm start                    # construit l'interface et lance http://localhost:3000
```

- Interface : http://localhost:3000. Les outils sont servis depuis une **origine séparée** : http://127.0.0.1:3001.
- Comptes de démonstration : `alice/alice`, `bob/bob` (utilisateurs), `admin/admin` (administrateur).
- Développement avec rechargement à chaud : `npm run dev`, puis http://localhost:5173.
- Sans clé API : `$env:FORGE_LLM_PROVIDER='mock'; npm start` (PowerShell) lance un LLM simulé et déterministe.
- Tests : `npm test` (corpus de code malveillant, pipeline de bout en bout, rescan, extensibilité).
- Données : `data/forge.db` (SQLite). Supprimer `data/` pour repartir de zéro.

## Scénario d'acceptation

1. Se connecter avec `alice`, cliquer sur **Créer un outil**, puis sur **Créer une application** (ou **Assistant de conception** pour être guidé vers la réponse la plus simple).
2. Choisir l'exemple « Fusionne les fichiers en dédoublonnant les factures, puis inverse les colonnes B et C ».
3. Déposer `samples/factures_janvier.xlsx` et `samples/factures_fevrier.xlsx`.
4. Valider la reformulation, puis observer les contrôles (feux tricolores) et l'aperçu avant/après (70 lignes).
5. Essayer l'outil dans l'iframe, confirmer la conformité, publier.
6. Ouvrir l'outil depuis le catalogue avec `samples/factures_mars.xlsx` : il fonctionne sans aucun appel au LLM.
7. Avec `admin`, ouvrir **Règles de contrôle**, passer `js.size` en bloquant avec `maxKb = 1`, puis **Relancer les
   contrôles** : l'outil passe en quarantaine, avec le motif.

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Ajouter un module (exemple : workflow)](docs/AJOUTER-UN-MODULE.md)
- [Ajouter ou modifier un skill](docs/AJOUTER-UN-SKILL.md)
- [Capacités des outils : dossiers choisis et réglages conservés](docs/CAPACITES.md)
- [Connecteurs : interroger des API par la Forge](docs/CONNECTEURS.md)
- [Workflows : traitements en blocs exécutés par la Forge](docs/WORKFLOWS.md)
- [Agents IA](docs/STUDIO.md)
- [Assistant de conception et solutions](docs/SOLUTIONS.md)
- [Changer de fournisseur LLM](docs/CHANGER-DE-LLM.md)
- [Simplifications volontaires du POC](docs/POC-LIMITES.md)
