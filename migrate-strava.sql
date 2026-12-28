-- À exécuter après migrate-walk.sql dans la même base. Aucune coordonnée GPS stockée.
SET @add_title = IF(EXISTS(
  SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'sessions' AND COLUMN_NAME = 'strava_name'),
  'SELECT 1', 'ALTER TABLE sessions ADD COLUMN strava_name VARCHAR(255) CHARACTER SET utf8mb4 NULL');
PREPARE stmt FROM @add_title;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- Accuser réception après écriture, puis traiter hors de la requête HTTP.
CREATE TABLE IF NOT EXISTS strava_events (
  id CHAR(36) NOT NULL PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  athlete_id BIGINT NOT NULL,
  activity_id BIGINT NOT NULL,
  aspect ENUM('create', 'update', 'delete') NOT NULL,
  attempts SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  available_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY pending_activity (athlete_id, activity_id, aspect),
  KEY due (available_at)
) ENGINE=InnoDB;
