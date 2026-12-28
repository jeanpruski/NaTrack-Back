-- Sur la base NaTrack existante, avant de démarrer la nouvelle API.
-- Les anciennes séances gardent leur métrage et une durée inconnue (NULL).
-- Ajouter walk en fin d'ENUM préserve les indices, les autres valeurs et le défaut.
SELECT DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLLATION_NAME
INTO @kind, @sports, @nullable, @def, @collation
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sessions' AND COLUMN_NAME = 'type';

SET @modify_type = IF(@kind = 'enum' AND LOCATE('''walk''', @sports) = 0,
  CONCAT('ALTER TABLE sessions MODIFY COLUMN type ', LEFT(@sports, LENGTH(@sports) - 1),
         ',''walk'') COLLATE ', @collation, IF(@nullable = 'YES', ' NULL', ' NOT NULL'),
         CASE WHEN @def IS NULL OR @def = 'NULL' THEN ''
              WHEN LEFT(@def, 1) = '''' THEN CONCAT(' DEFAULT ', @def)
              ELSE CONCAT(' DEFAULT ', QUOTE(@def)) END),
  'SELECT 1');
PREPARE stmt FROM @modify_type;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @add_duration = IF(EXISTS(
  SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'sessions' AND COLUMN_NAME = 'duration_s'),
  'SELECT 1', 'ALTER TABLE sessions ADD COLUMN duration_s INT UNSIGNED NULL');
PREPARE stmt FROM @add_duration;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SHOW COLUMNS FROM sessions WHERE Field IN ('type', 'duration_s', 'strava_activity_id', 'start_datetime');
