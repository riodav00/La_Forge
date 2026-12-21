# ADR-005 — Fichiers renvoyés par un connecteur

- **Statut** : accepté, développé (voir docs/CONNECTEURS.md, section « Opérations qui renvoient un fichier »)
- **Date** : 2026-12-21
- **Portée** : catalogue des connecteurs, passerelle, applications, workflows, agents IA, assistant de référencement.

## Contexte

En paramétrant le connecteur Gmail, l'administrateur veut récupérer les pièces jointes des messages. L'assistant de
référencement classe la fonction `GET /gmail/v1/users/me/messages/{messageId}/attachments/{id}` parmi celles que la
Forge ne sait pas utiliser (« fichier binaire »).

Ce n'est pas une règle de sécurité. La fonction répond en JSON (`{"size": …, "data": "<base64url>"}`), et la passerelle
saurait le transmettre. Mais un outil recevrait alors un long texte encodé, à décoder lui-même, sans que la Forge
sache ce qu'il contient : un exécutable, un classeur à macros ou un PDF actif pourraient arriver dans l'outil, puis
dans un dossier de l'utilisateur, et s'ouvrir ensuite dans Office ou Acrobat. D'autres API renvoient le fichier
lui-même (`application/octet-stream`, `application/pdf`) : la passerelle, qui n'accepte que du JSON, le refuse.

Les besoins sont réels : relevés CSV joints à des messages, classeurs, factures PDF, comptes rendus Word.

## Décision

1. **Une opération peut renvoyer un fichier.** Le catalogue le déclare (`output.file`) :
   - `field` : chemin du champ qui contient le fichier encodé dans la réponse JSON (ex. `data`) ; absent, la réponse
     **est** le fichier (contenu brut, quel que soit son type annoncé) ;
   - `encoding` : `base64url` ou `base64` (avec `field`) ;
   - `nameField` (facultatif) : champ de la réponse qui donne le nom du fichier ;
   - `types` (facultatif) : familles acceptées, parmi celles du point 2 (par défaut : toutes) ;
   - `maxKb` (facultatif) : taille maximale du fichier, 10 240 Ko (10 Mo) au plus et par défaut.

   Une opération « fichier » est une lecture (GET). Elle ne restreint pas sa réponse (`pick`), sans objet ici.
2. **Types acceptés**, reconnus par la Forge d'après le **contenu**, jamais d'après le nom ou le type annoncé :
   - données : CSV, TSV, texte, JSON, XML ;
   - documents bureautiques : Word, Excel, PowerPoint (formats `.docx`, `.xlsx`, `.pptx`), OpenDocument (`.odt`,
     `.ods`, `.odp`) ;
   - PDF.
3. **Refusés** :
   - fichiers à macros : `.docm`, `.xlsm`, `.pptm`, et tout document Office qui contient un projet de macros
     (`vbaProject.bin`), tout OpenDocument qui contient des scripts (`Basic/`, `Scripts/`) ;
   - anciens formats binaires d'Office (`.doc`, `.xls`, `.ppt`) : ils peuvent porter des macros que la Forge ne sait
     pas repérer ;
   - PDF actifs : JavaScript, lancement d'application, fichiers incorporés ;
   - tout le reste (exécutables, archives, images…).

   Un refus est un échec clair de l'appel (« Fichier refusé par la Forge : … »), tracé sans contenu.
4. **Nom du fichier** : le champ `nameField`, sinon le nom proposé par l'appelant (l'application, la carte de
   workflow), sinon « fichier ». L'extension est **toujours** celle du type reconnu : un nom qui annonce autre chose est
   corrigé.
5. **Remise du fichier, selon l'outil** :
   - **application** : `forge.call` renvoie un objet `File` (nom, type, taille, contenu), comme un fichier lu dans un
     dossier. Le code existant (lecture Excel, texte, PDF) s'en sert tel quel. Le SDK ne change pas : c'est l'interface
     de la Forge qui construit le `File` ;
   - **workflow** : la carte de l'appel dépose le fichier dans un **emplacement** (`save_to`), avec les règles de
     l'emplacement (droits, extensions, nouveau nom s'il existe). Son résultat décrit le fichier déposé (nom, chemin,
     type, taille), que les cartes suivantes peuvent lire ou confier à un agent. En simulation, rien n'est déposé ;
   - **agent IA** : le modèle reçoit la description du fichier et son **texte extrait** par la Forge (borné), jamais
     le fichier lui-même. Un PDF scanné ou sans texte est signalé comme illisible.
6. **Les autres garde-fous ne changent pas** : déclaration de l'opération, quotas, débit, trace (avec le type reconnu
   et la taille), `withFolderData`, outil sans réseau.
7. **Assistant de référencement** : il reconnaît ces fonctions (champ en base64, réponse binaire) et les propose comme
   « renvoie un fichier » au lieu de les écarter. Pour une spécification OpenAPI, la Forge les repère elle-même
   (`format: binary` ou `byte`, réponse non JSON).

## Conséquences

- Les applications, workflows et agents existants ne changent pas. Une opération qui devient « fichier » change la
  forme de sa réponse : le calcul d'impact de la console le signale comme un changement qui peut casser un outil.
- Le contrôle de type est fait par la Forge, sans antivirus. Les formats retenus sont ceux qui n'exécutent rien à
  l'ouverture une fois les macros et les PDF actifs écartés. Brancher un antivirus de l'entreprise reste possible, à la
  passerelle.
- Le fichier transite en mémoire par le serveur, jamais sur son disque (sauf dépôt dans un emplacement de workflow).

## Écarté pour l'instant

- **Images** (scans de factures, photos) : utiles pour les agents ; à ajouter comme nouvelle famille si le besoin se
  confirme.
- **Archives** (zip) : contenu non contrôlable sans les ouvrir.
- **Envoi de fichiers vers une API** : écriture, hors du périmètre de cette décision.
