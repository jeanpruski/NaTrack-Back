# NaTrack API

Express et MariaDB, authentification JWT. Conserver la base et le fichier `.env` existants.

## Sauvegarde sur l’hébergement

Dans le dossier `natrack-back`, utiliser le `.env` de la base existante. Mettre à disposition le nouveau `package.json`, `backup-db.js`, `bot-data.js`, `purge-bots.js` et les dépendances Node avant toute migration, sans redémarrer l’API. Il faut `mariadb-dump` ou `mysqldump` sur l’hébergement, avec les droits de lecture sur toutes les tables, les vues, les routines, les événements et les déclencheurs. `DB_DUMP_BIN` permet de préciser le chemin de l’exécutable.

```sh
npm run backup
```

La sauvegarde exclut les comptes marqués `is_bot = 1`, leurs séances et les références associées dans les tables de NaTrack. Tous les humains sont conservés, y compris les quatre profils hors classement. Le compte SQL doit aussi disposer du droit `LOCK TABLES` si des bots ou des tables MyISAM sont présents. Un verrou en lecture maintient la cohérence entre les exports filtrés et suspend brièvement les écritures. Prévoir une fenêtre de maintenance. Après suppression des bots, le script utilise un seul export. Le verrou reste nécessaire tant qu’il existe des tables MyISAM.

Le script écrit un dossier privé horodaté sous `~/natrack-sauvegardes`. Pour changer de destination, régler `NATRACK_BACKUP_DIR` sur un dossier privé hors du site et de Git. La commande relit l’archive gzip, vérifie la présence de toutes les tables de la base, puis affiche le chemin de `natrack.sql.gz`. En cas d’échec, interrompre la mise à jour. Ne pas modifier le schéma pendant la sauvegarde. La cohérence transactionnelle concerne les tables InnoDB.

### Sauvegarde mensuelle

La commande `node backup-db.js --monthly` sauvegarde toute la base le premier du mois à 00 h 10, heure de Paris. Elle range le résultat sous `~/natrack-sauvegardes/mensuelles/AAAA-MM/` avec le mois qui vient de se terminer. Elle ne modifie ni les données ni les archives existantes. Seuls les dossiers terminés et vérifiés portent le nom du mois. La sauvegarde est un instantané à l’heure d’exécution, indépendant du courriel.

Sur l’hébergement en UTC, la tâche `10,40 0,1,22,23 1,28-31 * *` lance cette commande sous `flock -n` avec un verrou propre à NaTrack. Elle couvre les changements d’heure et permet une nouvelle tentative jusqu’à 03 h, heure de Paris, si l’export n’a pas abouti. Consulter `~/natrack-private/monthly-backup.log` et vérifier `SHA256SUMS` dans le dossier du mois. Aucune purge automatique.

### Contrôle et restauration

Copier le dossier de sauvegarde hors du serveur, de façon sécurisée. Il contient les données des comptes et des jetons Strava. Dans cette copie, vérifier l’intégrité puis tester la restauration sur une **base de test vide et isolée**, sans application ni tâche planifiée connectée. Adapter le client et le compte de test à l’environnement.

```sh
sha256sum -c SHA256SUMS
gzip -t natrack.sql.gz
gzip -dc natrack.sql.gz | mariadb -u utilisateur_test -p natrack_test
```

Comparer les effectifs et distances par personne et par sport. La requête `SELECT COUNT(*) FROM users WHERE is_bot = 1` doit renvoyer zéro sur la base restaurée. L’export de l’API publique ne contient ni les tables privées ni les liaisons Strava. Il ne suffit pas pour une restauration complète.

## Gestion des séances de l’équipe

Définir `NATRACK_ACTIVITY_ADMIN_ID` dans le `.env` privé de NaTrack avec l’identifiant stable du seul gestionnaire. Vérifier son rôle administrateur actif avant le déploiement. Sans cet identifiant, les modifications et suppressions de séances d’autrui sont désactivées. Le navigateur reçoit uniquement la capacité `can_manage_sessions` dans la réponse du compte connecté.

`PUT` et `DELETE /users/:userId/sessions/:id` appliquent les changements dans NaTrack. Pour un autre membre, la séance doit être publique au moment de l’écriture. Les copies CSV partagées restent en lecture seule. La liaison et les droits GPS restent indépendants. Une nouvelle synchronisation peut rétablir les données de Strava.

## Mon compte

Après la sauvegarde, appliquer `migrate-account.sql` dans la base NaTrack avant de redémarrer l’API avec `account.js` et `app.js`. Cette migration peut être relancée. Le nom, le sport et la paire restent dans `users`. La table complémentaire est alimentée uniquement à la sauvegarde des réglages. Les anciens jetons restent valides jusqu’à leur expiration ou au changement de mot de passe.

- `PUT /me/profile` prend le nom affiché, `preferred_sport` et éventuellement `photo` (JPEG réduit en data URL, null pour retirer). Le premier changement fige le chemin du bilan. La photo est facultative et publique sur un profil actif, même sans connexion. Le serveur fixe `avatar_public`. Le retrait ou le remplacement invalide l’ancienne URL `GET /users/:userId/avatar/:version`.
- `PUT /me/shoes` prend `shoe_name`, `shoe_start_date`, `shoe_target_km` et `shoe_initial_m` (mètres antérieurs à la date). `{"clear":true}` retire la paire sans modifier les séances. Le compteur ajoute les courses depuis la date incluse au kilométrage initial.
- `PUT /me/password` vérifie `currentPassword` puis enregistre `newPassword` (12 caractères minimum, 72 octets maximum). La réponse contient le nouveau jeton pour l’appareil courant. Les anciennes sessions sont révoquées. Ces trois routes sont limitées au titulaire, y compris pour un administrateur.

## Retrait définitif des bots

Désactiver les deux tâches cron `bot-daily.js` et `bot-challenges-daily.js` ainsi que leurs éventuelles copies. Les fichiers fournis sont inactifs. Pendant la maintenance, après avoir vérifié la sauvegarde, lancer la simulation.

```sh
npm run purge-bots
```

La simulation indique les lignes à supprimer et à conserver pour chaque table. La base de production du 28 décembre 2026 comptait 74 bots et 1 562 séances automatiques, pour 12 personnes et 763 séances humaines à conserver. L’ancienne API publique ne montrait que 72 bots et 1 561 séances automatiques. Utiliser les chiffres SQL pour les contrôles.

Si la simulation signale des tables MyISAM, suspendre les écritures de NaTrack et utiliser `npm run purge-bots -- --prepare`. Cette étape distincte prend d’abord une sauvegarde sans bots, convertit uniquement les tables MyISAM concernées en InnoDB et compare le nombre de lignes avant et après chaque conversion. Elle demande le droit `ALTER`. Les conversions déjà effectuées sont persistantes et ignorées à la relance. Aucune ligne n’est supprimée. Sur l’hébergement, les six tables concernées sont `session_likes`, `notifications`, `user_challenges`, `user_card_results`, `user_player_card_results` et `strava_accounts`.

Relancer la simulation `npm run purge-bots`. Une fois les chiffres vérifiés, appliquer la suppression et relancer la simulation.

```sh
npm run purge-bots -- --apply
npm run purge-bots
```

La commande avec `--apply` réalise une nouvelle sauvegarde **sans bots**. Leur suppression est définitive. La transaction InnoDB retire les références aux bots dans les réactions, les notifications, les cartes, les défis et les événements, puis leurs séances et leurs comptes. Les séances humaines ayant permis de réussir un défi sont conservées. Un bot administrateur ou lié à Strava bloque l’opération. Un écart dans les effectifs annule la transaction. La dernière simulation doit annoncer zéro suppression.

## Mise à jour

1. Arrêter les deux tâches cron, réaliser et vérifier la sauvegarde sans bots, puis suivre la procédure de retrait ci-dessus. Vérifier `SHOW CREATE TABLE sessions`. La version précédente doit déjà avoir `strava_activity_id BIGINT NULL UNIQUE`, `start_datetime DATETIME NULL`, `strava_accounts` et `session_likes`.
2. Exécuter `migrate-walk.sql` sur cette base avant la mise à jour de l’API. Il étend l’ENUM en gardant son ordre et ajoute `duration_s` nullable, en secondes. S’il s’agit d’un VARCHAR, vérifier qu’il accepte « walk » et qu’aucune contrainte CHECK ne limite les valeurs. Le script peut être relancé.
3. Exécuter ensuite `migrate-strava.sql` dans cette même base. Le script ajoute le titre facultatif `sessions.strava_name` et la file de notifications `strava_events`. Il peut être relancé. Les tracés GPS ne sont pas stockés.
4. Exécuter `migrate-strength.sql` pour ajouter `strength` à l’ENUM ou élargir une colonne texte trop courte. Le script peut être relancé. Vérifier que les éventuelles contraintes CHECK acceptent ce sport avec un métrage nul (0) et une durée strictement positive.
5. Exécuter `migrate-team.sql` pour ajouter `users.tracker_active` et `users.preferred_sport`. Aucune séance ne change pendant les quatre migrations SQL.
6. Lancer `npm run team` dans `natrack-back`. La simulation vérifie les identifiants des huit comptes et des 127 séances manuelles d’Antoinette. Le relevé du 28 décembre 2026 donne huit membres, quatre autres profils et 127 courses à reclasser au premier passage. En cas d’écart, vérifier l’inventaire avant d’aller plus loin.
7. Lancer `npm run team -- --apply`. Cette commande fait une nouvelle sauvegarde sans bots, puis applique la sélection et le reclassement dans une transaction. Elle s’arrête si les identifiants ne correspondent pas. Relancer `npm run team` doit indiquer zéro course à reclasser.
8. Exécuter `migrate-team-route.sql` pour le champ facultatif `sessions.team_route`. Les séances existantes n’acquièrent aucun tracé. Appliquer ensuite `migrate-team-csv.sql` et `migrate-sync-visibility.sql`. Déployer l’API, y compris `sessions.js`, `strava-activities.js`, `route-analysis.js` et les scripts désactivés `bot-daily.js` et `bot-challenges-daily.js`, puis le front. Les anciennes tables de cartes et défis restent en place et l’application ne les utilise plus. `schema-bot-cards.sql` est une archive à ne pas rejouer.
9. Vérifier `GET /api/health` et tester une marche et une séance de renforcement sur un compte de test. Vérifier la connexion OAuth et l’abonnement au webhook dans Strava.

L’équipe conserve les comptes et les liaisons Strava de Jean, Miruna, Matthieu, Alain, Theodor et Baptiste. Le formulaire propose la marche à Antoinette et la course à Camille. Seules les 127 courses manuelles identifiées d’Antoinette passent en marches. Ses trois nages, les quatre nages et les 36 courses de Camille sont conservées. Les autres comptes humains restent accessibles à leurs propriétaires et sortent des vues publiques et du classement. Aucune liaison Strava n’est modifiée.

Pour un retour à la version précédente, conserver les colonnes ajoutées et toutes les séances. L’ancien client ne comprend pas les types walk et strength.

## Démarrage

En local, utiliser Node 20 ou ultérieur, puis `npm ci`, `node --test *.test.js` et `npm start`. L’API écoute par défaut sur le port 3001. Les chemins répondent sous `/` et `/api`.

Depuis le 28 décembre 2026, l’application PlanetHoster `natrack-api` fonctionne sous Node 24. Passenger charge `app.js` avec `require()`. Conserver la détection de Passenger au démarrage. Sur l’hébergement, garder le lien `node_modules` géré par N0C, le fichier privé `.env` et les règles `.htaccess` existantes. Pour une intervention, sélectionner uniquement `natrack-api`.

Depuis une session `ssh natrack`, les commandes suivantes créent des sauvegardes horodatées dans `~/natrack-sauvegardes` puis vérifient que l’API voit la base. L’archive de code exclut le fichier `.env` et les dépendances. Les jetons Strava sont inclus dans la sauvegarde SQL, qui doit rester privée.

```sh
~/natrack-private/backup-code
~/natrack-private/backup
curl -fsS https://natrack.prjski.com/api/health
```

Configurer `JWT_SECRET`, `CORS_ORIGIN` (origines séparées par une virgule), `PORT` et `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`. `DB_SOCKET` permet d’utiliser un socket local. Pour Strava, conserver `STRAVA_CLIENT_ID`, `STRAVA_CLIENT_SECRET`, `STRAVA_REDIRECT_URI`, `STRAVA_WEBHOOK_VERIFY_TOKEN` et `STRAVA_POST_AUTH_REDIRECT`.

## Suivi cardiaque privé

Appliquer `migrate-cardio.sql` après sauvegarde, avant de charger les nouveaux modules. Les deux tables InnoDB sont vides par défaut. La désactivation du suivi efface ses mesures en cascade. La suppression d’une séance enlève ses mesures. Une déconnexion Strava ou un changement d’athlète retire le suivi.

- `GET /me/cardio` lit exclusivement les mesures du compte connecté dans NaTrack, sans interroger Strava. Aucune mesure ne passe dans les listes de séances, les classements, les tracés, les exports CSV ou les dossiers d’import.
- `POST /me/cardio/sync` prend une année numérique et un booléen `enable`. Seul le titulaire peut activer le suivi avec `true`. Les actualisations utilisent `false`. Le rapprochement exige le même propriétaire, la même liaison Strava, l’identifiant d’activité, le sport et le jour. Cette opération ne crée et ne modifie aucune séance.
- Une fois activé, le suivi enregistre les moyennes et les pics en bpm lors des synchronisations Strava et des notifications. Une séance en attente de rapprochement peut être reprise en actualisant son année une fois le rapprochement validé.
- `DELETE /me/cardio` supprime les mesures et l’activation du compte courant. Les anciennes archives SQL contiennent les mesures présentes au moment de la sauvegarde et doivent rester privées.

## Repères en course

Après la sauvegarde, appliquer `migrate-run-efforts.sql` dans la base NaTrack avant de redémarrer l’API. La migration est relançable. Le webhook conserve dans `sessions.run_efforts` les temps écoulés en secondes fournis par Strava pour 5 km, 10 km, semi-marathon et marathon. Les clés sont les distances en mètres. Les données GPS et les identifiants des efforts sont exclus. La durée de la séance reste indépendante.

Ces chronos suivent la visibilité du résumé de la course. Une synchronisation par liste sans efforts conserve les temps déjà mesurés. Un changement de distance ou de sport les invalide en l’absence de nouveaux temps. Un CSV ou une saisie manuelle ne peut pas fournir de temps certifiés par Strava.

## Séances

- `GET /users/public`, `/sessions`, `/users/:userId/sessions/public`, `/dashboard/global` pour les données publiques des sportifs. Le fil, les profils, les totaux et les encouragements partagent le filtre `publicSessionWhere`. Pour les séances liées à Strava, seuls les résumés des membres actifs ayant activé la publication sont visibles sans connexion. Ils donnent le prénom, le jour, le sport, la distance et la durée, y compris les chronos par distance disponibles pour la course. Les heures, le titre, le tracé et l’identifiant externe sont exclus.
- `PUT /me/sync-visibility` avec `{"published":true}` ou `{"published":false}` modifie uniquement le compte actif authentifié. La migration ajoute `users.publish_synced_stats` à zéro, sans réinitialiser les choix en cas de réexécution. L’activation est indépendante de la liaison OAuth et couvre aussi les séances passées, privées sur Strava et importées par identifiant. Le retrait laisse les séances en base. Les résumés publics ne confèrent aucun droit GPS. Voir le partage individuel et les [conditions Strava, articles 5.13 et 6](https://www.strava.com/legal/api_policy).
- `POST /auth/login` avec email et password, puis `GET /auth/me` avec un Bearer JWT.
- `GET /me/sessions` renvoie aussi les imports personnels. Filtres `type=run|walk|swim|strength`, `from` et `to` inclusifs. `limit` (200 maximum) et `page` activent la pagination.
- `POST /me/sessions` avec `{ "date": "2026-02-28", "type": "walk", "distance": 3200, "duration_s": 2100 }`. Pour la course, la marche et la natation, la distance en mètres suffit avec le sport et la date. La durée `duration_s` est prioritaire. À défaut, `speed_kmh` permet de calculer la durée en secondes à partir de la distance. Si les deux mesures manquent, la séance compte pour les distances et reste hors des moyennes de vitesse. `PUT` partiel et `DELETE` sur `/me/sessions/:id`.
- Pour le renforcement, envoyer par exemple `{ "date": "2026-02-28", "type": "strength", "duration_s": 2700 }`. La durée en secondes est obligatoire, la distance vaut 0. Un retour à un sport à distance demande un métrage positif. Le tableau global expose `strength_sessions` et `strength_duration_s`.
- `POST /me/sessions/import` avec `{ "rows": [...] }`, de 1 à 200 séances par transaction. Un identifiant Strava connu peut compléter une durée manquante. Deux activités d’identifiants distincts restent séparées. Sans identifiant, un fichier NaTrack est dédoublonné par date, sport et mètres. Pour le renforcement sans identifiant, on conserve le nombre de séances du fichier par jour.
- `/users/:userId/sessions` permet au gestionnaire désigné de modifier ou de supprimer les séances publiques d’un autre sportif, y compris les séances synchronisées.
- `GET /me/session-likes` et `POST /sessions/:id/like` gèrent les encouragements. `GET /sessions/:id/likes` renvoie les prénoms par ordre alphabétique aux membres actifs connectés pour une séance publique. Un ancien membre reste anonyme. `GET /me/shoe-progress` mesure uniquement la course.
- `GET /seasons`, `/season/active` et `/news` restent disponibles pour les archives.

## Accès individuel aux tracés Strava

Sauvegarder et vérifier la base, puis appliquer `migrate-route-access.sql` avant la mise à jour de `app.js`, `route-access.js`, `route-analysis.js` et `strava-activities.js`. Cette migration idempotente crée une table vide sans coordonnées. Les accords sont liés à la personne, au lecteur et au compte Strava. Le déploiement ne crée aucune demande.

- `GET /me/route-access` liste les profils éligibles et les seules relations du membre connecté.
- `POST /users/:id/route-request` demande l’accès aux parcours de ce profil. Les doublons sont sans effet.
- `POST /me/route-access/:id` accepte une action sur la demande identifiée par son UUID. Le propriétaire peut accepter (`accept`), refuser ou retirer (`withdraw`). Le lecteur peut annuler ou renoncer (`cancel`).
- `GET /users/:id/route-previews?year=AAAA` fournit les identifiants locaux et les polylignes simplifiées. Le filtre facultatif `session` limite la réponse à une séance. Un contrôle d’accès a lieu avant et après lecture, y compris sur un résultat en cache. Aucun flux détaillé ni titre n’est transmis.

Le partage est directionnel et couvre les activités passées et futures. Il requiert deux membres actifs, une liaison valide et des résumés publiés par le propriétaire. Désactiver les résumés suspend le partage. Déconnecter ou changer le compte Strava retire les accords correspondants. Les séances privées ou de visibilité inconnue sont écartées. Les [réglages de visibilité de carte sur Strava](https://support.strava.com/en-us/articles/15402012-how-do-i-edit-my-map-visibility-on-strava) ne se transmettent pas automatiquement. Le propriétaire en est averti avant le partage. La capacité de l’application déclarée par l’administrateur est au plus de 9 999 athlètes. Réexaminer ce périmètre en cas de changement.

## Parcours GPX partagés dans NaTrack

Les membres actifs connectés consultent le parcours d’une séance NaTrack via `GET /sessions/:id/team-route`. La réponse est privée sans cache. La liste publique donne uniquement `has_route`. La création et la modification manuelles acceptent `team_route` (2 à 1 800 couples de latitude et longitude) avec `share_route: true` après validation du partage. Une valeur nulle retire le tracé. Le fichier et ses métadonnées restent locaux. Un rattachement ultérieur à Strava ou le passage au renforcement retire le tracé partagé.

Les routes administrateur revérifient le rôle actif dans la base. Le propriétaire conserve l’accès exclusif aux détails privés de ses séances liées à Strava. Le filtre sur le propriétaire s’applique aussi aux mises à jour et suppressions.

## Strava

`GET /strava/connect`, `/strava/callback`, `/strava/status`, `/strava/logs` et `POST /strava/exchange`, `/strava/disconnect`. Le périmètre OAuth demandé est `activity:read_all`.

### Assistance Strava par l’administrateur

Sous `/users/:userId/strava/`, les routes suivantes exigent un administrateur actif vérifié dans la base et un destinataire actif. Aucun identifiant d’athlète fourni par le client n’est utilisé. Les imports revérifient la liaison et les droits des deux comptes avant écriture dans la transaction.

- `GET status` renvoie seulement `connected`, qui indique la présence d’une liaison en base.
- `POST check` vérifie la lecture des activités et renouvelle le jeton si nécessaire. Il renvoie uniquement `verified`.
- `POST sync` applique la synchronisation habituelle des 30 derniers jours avec une limite de 200 activités.
- `POST recover` avec une année numérique dans `year` complète les durées manquantes des séances déjà liées et rapproche les nouvelles activités des saisies manuelles.

Les imports renvoient uniquement des compteurs. Une liaison absente ou révoquée donne une réponse 409. Une limitation Strava donne 429. Ces routes n’autorisent ni l’accès au GPS, ni l’échange de jetons, ni la connexion d’un tiers. Le lien du profil avec `?connexion=strava` permet au titulaire de s’identifier dans NaTrack et de confirmer la liaison. Seul l’appel authentifié du titulaire à `/strava/connect?reauthorize=1` ouvre la demande de consentement Strava pour son compte.

### Abonnement et contrôle

Conserver l’abonnement s’il pointe déjà sur l’URL publique HTTPS `/api/strava/webhook`. Le même abonnement couvre créations, mises à jour et suppressions. En l’absence d’abonnement, enregistrer cette URL auprès de Strava avec le jeton de vérification configuré. Voir la [gestion des abonnements Strava](https://developers.strava.com/docs/webhooks/). Pour filtrer les notifications d’autres abonnements, définir `STRAVA_WEBHOOK_SUBSCRIPTION_ID` avec l’identifiant numérique de l’abonnement puis relancer l’API. Cet identifiant ne constitue pas une signature.

- `GET /strava/webhook` vérifie `hub.verify_token` lors de la souscription et renvoie le challenge.
- `POST /strava/webhook` met en file les événements d’activité des comptes liés puis répond 200 sans attendre l’API Strava. Un échec de mise en file renvoie 503. Le serveur traite la file en arrière-plan, y compris après redémarrage, avec de nouvelles tentatives en cas de panne ou de limite de débit. Surveiller les erreurs « Strava webhook abandonné » dans les logs si les tentatives sont épuisées.
- Les données sont relues avec le compte de l’athlète. Les notifications de création et modification reprennent le titre, le type, la date et l’heure locales, la distance et la durée. Une activité passée à un sport non suivi est retirée. Une notification de suppression n’efface la séance liée qu’après un 404 de l’API d’activité Strava. Un problème d’autorisation ou une panne ne déclenche aucune suppression.
- Strava signale les modifications du titre, du type et de la confidentialité. Une correction isolée de durée ou de distance peut nécessiter `POST /me/sessions/:id/sync` sur la séance liée, même ancienne. `POST /strava/sync` reprend au maximum 200 activités des 30 derniers jours. Une absence dans la liste ne déclenche jamais une suppression. Les synchronisations reprennent les valeurs de Strava, y compris sur une séance liée modifiée dans NaTrack. Les séances manuelles sans identifiant Strava restent indépendantes.
- `GET /me/route-previews?year=2026` charge les polylignes simplifiées et le dénivelé des sorties personnelles de l’année. La liste Strava paginée est croisée avec les séances NaTrack du propriétaire et son compte lié. Les résultats utilisent les identifiants locaux. Les aperçus sont conservés en mémoire pendant 20 minutes au maximum, par compte et par année. Les synchronisations et les notifications invalident ce cache. Aucune migration SQL.
- Avec `?analysis=1`, le détail charge aussi les flux de distance, de temps, de vitesse, d’altitude et de position lorsqu’un tracé existe. Les mesures sont réduites à environ 3 000 échantillons alignés. Les temps au kilomètre proviennent de `splits_metric`. Une erreur sur les flux préserve le tracé et les statistiques.
- `GET /me/sessions/:id/route` utilise l’identifiant NaTrack, le JWT du propriétaire et son compte Strava. La réponse privée sans mise en cache contient le nom, la polyligne, la durée et le dénivelé positif disponibles. Le tracé détaillé est prioritaire, suivi du tracé simplifié, puis de `null` pour une séance sans GPS. Les anciens imports avec identifiant sont compatibles. Le fond OpenStreetMap se charge dans le navigateur sur demande.

### Test après déploiement

Avec un compte de test, importer une marche puis modifier son nom dans Strava. Contrôler le nouveau nom et le tracé sur le profil connecté et contrôler le résumé sans titre, heure ni GPS sur la vue publique si le partage est activé. Désactiver le partage et vérifier la disparition du résumé. Supprimer ensuite la marche de test dans Strava et vérifier sa disparition côté NaTrack. Le profil se recharge au retour sur l’onglet ou avec le bouton d’actualisation.

Run, TrailRun et VirtualRun donnent une course, Walk et Hike une marche, Swim une nage et WeightTraining, Workout ou Pilates du renforcement. Les autres sports sont ignorés. NaTrack utilise la date locale. Le renforcement suit le temps écoulé, repos compris, ou à défaut le temps de déplacement. Pour les trois autres sports, NaTrack utilise le temps de déplacement, puis le temps écoulé, puis la vitesse moyenne Strava en m/s avec la distance. En l’absence de ces trois mesures, une synchronisation conserve une durée déjà enregistrée. La vitesse se calcule sur les seules séances chronométrées avec distance. La visibilité des résumés est évaluée à chaque lecture depuis MySQL.

### Partage par fichier

Appliquer `migrate-team-csv.sql` avant cette version. Le champ facultatif `sessions.team_csv` reste vide à la migration. Un membre actif qui n’a pas activé la publication de ses résumés peut cocher le partage de son fichier personnel lors du POST `/me/sessions/import` avec `shareArchive: true`. Ce mode est incompatible avec `linkManual`. Seuls la date, le sport, la distance et la durée fournis sont copiés. Un nouvel envoi consenti met à jour ces valeurs. Les synchronisations automatiques ne les modifient jamais. La suppression de la séance retire aussi ce partage.

`GET /team/imports` est réservé aux membres connectés et exclut les comptes inactifs, les bots, les séances sans partage et les résumés déjà publics. Le partage de fichier est conservé séparément et redevient visible par les membres connectés après le retrait des résumés publics. `DELETE /me/team-imports` retire les relevés partagés du membre sans supprimer ses séances.

### Compléter les mesures manquantes

`POST /strava/recover` avec `{"year":2026}` est réservé au propriétaire connecté. Cette action ponctuelle charge les pages d’une année locale puis vérifie la liaison du compte dans une transaction. Elle complète uniquement les durées manquantes sur les identifiants de même date et sport. Elle ajoute les sorties absentes et utilise le rapprochement ci-dessous pour les saisies manuelles. Une référence liée absente du relevé annuel pour ce sport et ce jour empêche toute association automatique. Les listes et bilans lisent MySQL. Les tracés GPS sont chargés séparément des totaux MySQL.


### Rapprochement des imports Strava

Appliquer `migrate-import-reviews.sql` avant la mise à jour de l’API. La nouvelle table ne contient aucun tracé ni jeton. L’installation ne traite aucune séance rétroactivement.

Les notifications, la synchronisation récente et le rattrapage annuel utilisent les mêmes règles pour une nouvelle référence Strava. En CSV, `linkManual: true` active les associations automatiques. Sans cette option ou avec `shareArchive`, une correspondance manuelle demande confirmation.

- Même propriétaire, date locale, sport et distance à 5 % près de la saisie manuelle, avec un écart maximal de 1 000 m. La durée ne sert jamais de critère. Pas de rapprochement automatique sans distance, avec un GPX manuel ou si plusieurs candidats ou imports se disputent une saisie.
- En cas de doute, `uncertain` compte les activités à vérifier, exclues des totaux. `GET /me/import-reviews` fournit les choix du membre et, pour un administrateur actif, ceux des membres qui publient leurs résumés. L’heure éventuelle reste réservée au propriétaire.
- `POST /me/import-reviews/:id` accepte `{"action":"create"}`, `{"action":"ignore"}` ou `{"action":"update","candidate":{"id":"…","distance":5000,"has_route":0}}`. La distance et la présence du GPX servent à vérifier que la cible n’a pas changé. La transaction contrôle les droits, la liaison, le sport et le jour. Un conflit renvoie 409 et nécessite de recharger la liste.
- Une association conserve l’identifiant NaTrack, les mentions « J’aime » et la durée connue si la nouvelle mesure manque. Un GPX manuel est retiré après choix explicite. Un refus vide les valeurs à importer et conserve une référence pour ne pas redemander la même activité.

## Bilan mensuel privé

La commande `monthly-report.js` vit à côté de l’API sans route HTTP. Elle lit les séances visibles au classement du membre connecté, y compris les statistiques des fichiers explicitement partagés. Elle ne modifie aucune table et n’interroge pas Strava. Elle classe les distances par sport et la durée du renforcement. Les durées manquantes ne retirent aucune distance.

Dans `~/natrack-private/monthly-report` (mode 700, hors du site), définir `recipient.json` (mode 600) avec les champs `id` et `email` du seul destinataire, tous deux sous forme de chaînes. Le compte doit toujours être l’administrateur actif désigné par `NATRACK_ACTIVITY_ADMIN_ID` et conserver cette même adresse. Un changement bloque la remise. Ne pas versionner ce fichier ni les messages produits.

- `node monthly-report.js --preview 2026-12` produit le courriel MIME sur la sortie standard sans envoi et sans réservation. L’aperçu contient des données personnelles.
- `node monthly-report.js --send-due` remet le bilan au programme local `/usr/sbin/sendmail` à 23 h 59 le dernier jour du mois, heure de Paris. Le script accepte un rattrapage le 1er avant 3 h, notamment après un échec explicite. Aucun argument ne permet de forcer le destinataire ou la période en mode envoi.
- Sur l’hébergement en UTC, utiliser une seule entrée cron `9,59 * 1,28-31 * *` avec le binaire Node de NaTrack et le chemin absolu de la commande. Rediriger les deux sorties vers un journal dans le dossier privé. Le script détermine lui-même la date parisienne et gère le changement d’heure.
- La création exclusive de `AAAA-MM.status` bloque toute seconde remise pour le mois. L’état `accepted` indique l’acceptation locale, sans garantir la livraison finale. Si l’état reste `pending`, vérifier les journaux de messagerie avant toute intervention pour éviter les doublons. Pour arrêter les envois, retirer uniquement l’entrée de cette commande.

## Vélo extérieur

Après sauvegarde, vérifier que le type de séance est bien l’ENUM à quatre sports de NaTrack puis appliquer `migrate-bike.sql` avant la mise en service. Les synchronisations et le webhook classent Ride, MountainBikeRide et GravelRide en `bike`. Les activités identifiées comme électriques, virtuelles ou sur home trainer sont exclues. Le vélo compte au classement général et possède son propre classement. Terrestre reste limité à la course et à la marche.
