-- Tracés fournis directement dans NaTrack et partagés avec les membres connectés.
SET @add_team_route = IF(EXISTS(
  SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'sessions' AND COLUMN_NAME = 'team_route'),
  'SELECT 1', 'ALTER TABLE sessions ADD COLUMN team_route TEXT NULL');
PREPARE stmt FROM @add_team_route;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
