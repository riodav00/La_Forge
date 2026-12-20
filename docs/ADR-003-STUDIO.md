# ADR-003 — Studio : agents IA dans la Forge

- **Statut** : accepté (POC, première tranche développée — voir [STUDIO.md](STUDIO.md))
- **Date** : 2026-12-19
- **Portée** : projet dans le projet. Le Studio ne modifie pas le fonctionnement des applications ni des workflows :
  il ajoute un module (`server/src/studio/`), une capacité facultative des applications (`agent`) et une page.

## Contexte

La Forge fabrique des applications HTML et des workflows : l'IA propose, la plateforme contrôle, et l'IA n'intervient
qu'à la conception. Les utilisateurs demandent maintenant une couche d'IA **à l'utilisation** : traiter des documents
(PDF, images, PowerPoint) pour une finalité métier, converser avec un assistant spécialisé, enrichir une application ou
un workflow d'un raisonnement.

Réimplémenter dans la Forge ce que les modèles savent faire (lecture de documents, exécution de code) limiterait
l'utilité des agents et alourdirait la maintenance. À l'inverse, aucun contrat avec un fournisseur ne protège contre
l'injection de consignes ni contre l'abus de droits.

## Décision

**Le LLM de confiance raisonne et calcule ; la Forge détient les accès, les actions, les droits, ce qui sort, le
budget et la trace.**

| # | Décision |
|---|---|
| 1 | Les modèles « de confiance » (contrat : pas d'entraînement, conservation maîtrisée, UE) sont désignés par l'administration ; validation DPO et RSSI. |
| 2 | Outils natifs du modèle ouverts agent par agent : lecture des documents et interpréteur de code (bac à sable du fournisseur, sans accès au SI) ; recherche web coupée par défaut. Chaque agent reçoit un **score de confiance** calculé sans IA d'après ce qu'il fait. |
| 3 | API des agents : **Responses** (via LiteLLM). L'existant (applications, workflows) reste en `chat/completions`. |
| 4 | L'état des conversations est **gardé par la Forge** (`store: false` chez le fournisseur). |
| 5 | Coût à l'usage : clé LiteLLM de la personne qui utilise l'agent ; plafonds par agent (tours, appels d'outils, dépense par jour et par personne). |
| 6 | Une application intègre une conversation avec un **composant de la Forge** qu'elle place où elle veut. Le contenu de la conversation est dessiné par la Forge, hors du document de l'application : l'application ne peut ni le lire ni l'enregistrer. Elle ne reçoit que les résultats que l'utilisateur choisit de lui « appliquer ». Un contrôle statique complète ce cloisonnement. |
| 7 | Lecture **et écriture** dès le départ ; toute écriture demandée par un agent est **confirmée par l'utilisateur** dans une carte de la Forge. |
| 8 | Connecteurs et serveurs MCP : droits de l'utilisateur d'abord ; le compte de la Forge (Client Credentials) est permis dès que l'administration l'a paramétré. Le connecteur déclare où il est utilisable : applications, workflows, agents. |
| 9 | MCP : HTTP seulement, OAuth 2.1 au nom de l'utilisateur, jamais appelé directement par le fournisseur du modèle. |
| 10 | Plateformes tierces : la Forge exposera `/v1/responses` (le modèle désigne l'agent), avec l'identité OAuth (Entra) de l'utilisateur. |
| 11 | La connexion unique Entra ID est un préalable aux droits délégués « On-Behalf-Of » et au canal tiers. |
| 12 | Un workflow qui appelle un agent consomme réellement de l'IA, même en simulation ; le coût estimé est affiché avant. |
| 13 | Pas de migration de l'existant vers l'API Responses. |

## Sécurité propre au LLM embarqué

| Menace | Parade de la Forge |
|---|---|
| Injection indirecte (réponses d'API, espaces, documents) | Résultats d'outils présentés comme DONNÉES, lignes ressemblant à des consignes masquées ; consigne système fixée par la plateforme. |
| Abus d'outils | Seuls les outils déclarés dans la fiche ; arguments revalidés par la passerelle ; nombre d'appels borné ; écritures confirmées. |
| Fuite de la consigne | Jeton témoin aléatoire dans la consigne : une réponse qui le contient est remplacée et tracée. |
| Exfiltration par la réponse | Images Markdown retirées, liens affichés en texte, secrets masqués (motifs `data.secrets`). |
| Capture des conversations par une application | Conversation dessinée par la Forge ; règle `agent.capture` (une application qui ouvre une conversation ne peut pas écrire dans un espace commun modifiable par tous). |
| Consommation non bornée | Plafonds par tour, conversation, jour et personne ; budget LiteLLM vérifié avant chaque appel. |
| Fichier piégé produit par l'interpréteur | Contenu vérifié par type (signature, structure Office sans macro, texte sans balise active) ; HTML, SVG et scripts jamais remis ; téléchargement en pièce jointe, CSP `sandbox`. |
| Outil MCP empoisonné (description) ou modifié après revue (« rug pull ») | Revue outil par outil par l'administration ; seules les descriptions nettoyées vont au modèle ; empreinte de la définition revue comparée à chaque appel : outil fermé si elle change. |
| Modification d'un service externe | Opération « write » : jamais ouverte aux applications, toujours confirmée dans un agent (même si la fiche ne le demande pas), non faite en simulation, jamais rejouée. |

Référentiel : OWASP Top 10 for LLM Applications 2025 (LLM01, LLM02, LLM06, LLM07, LLM10).

## Conséquences

- Les modèles marqués « de confiance » reçoivent des données métier : le contrat et la classification des données
  deviennent des prérequis d'exploitation.
- La Forge maintient une couche d'adaptation par fournisseur pour les outils natifs (plus légère qu'une
  réimplémentation).
- Le score de confiance et les plafonds deviennent des éléments de gouvernance visibles par l'utilisateur.

## Découpage

| Lot | Contenu | État |
|---|---|---|
| 0 | Cet ADR, validation DPO/RSSI des modèles de confiance, vérification de LiteLLM (Responses, outils hébergés, conservation) | ADR écrit |
| 1 | Socle : fiche d'agent, conversation gardée par la Forge, boucle, garde-fous, budget, adaptateur Responses, simulateur | **fait (première tranche)** |
| 2 | Studio : liste, éditeur, essai, score de confiance | **fait (version simple)** |
| 3 | Conception assistée par l'IA (même déroulé que les applications et les workflows) : analyse, validation (impact compris), création, sécurité, essais | **fait** |
| 4 | Contrôles avant publication : jeux d'essais, corpus d'attaques, documentation ; impact d'une modification sur les workflows et applications ; partage par groupes (rejeu périodique des agents publiés compris) | **fait** |
| 5 | Outils natifs étendus : rapatriement des fichiers produits par l'interpréteur (**fait** : contrôle du contenu, carte de la conversation, `run`, dépôt par les workflows, attaque « fichier piégé »), recherche web encadrée (à faire) | en partie |
| 6 | Intégrations : composant de conversation et `run` pour les applications (**fait**), carte « Confier à un agent IA » des workflows (**fait**) | fait |
| 7 | Écriture par les connecteurs et `usableBy` (**fait**), serveurs MCP HTTP avec revue outil par outil, instantané (« rug pull »), OAuth 2.1 au nom de l'utilisateur (**fait**), On-Behalf-Of Entra ID (à faire, après la connexion unique) | en partie |
| 8 | Canal `/v1/responses` pour les plateformes tierces | à faire |
