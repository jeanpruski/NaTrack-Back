-- Relevés transmis explicitement par fichier, distincts des valeurs synchronisées.
SET @add_team_csv = IF(EXISTS(
  SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'sessions' AND COLUMN_NAME = 'team_csv'),
  'SELECT 1', 'ALTER TABLE sessions ADD COLUMN team_csv TEXT NULL');
PREPARE stmt FROM @add_team_csv;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
