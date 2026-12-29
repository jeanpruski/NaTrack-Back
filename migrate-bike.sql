-- Après sauvegarde, uniquement pour la colonne ENUM NaTrack à quatre sports.
-- Ajouter à la fin afin de conserver les valeurs existantes et leur ordre.
ALTER TABLE sessions
  MODIFY COLUMN type ENUM('swim','run','walk','strength','bike')
  CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'swim',
  ALGORITHM=INPLACE, LOCK=NONE;
