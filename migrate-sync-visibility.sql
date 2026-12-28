-- Le partage des résumés est désactivé par défaut. Ne modifie aucune préférence existante.
SET @add_visibility = IF(EXISTS(
  SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'users' AND COLUMN_NAME = 'publish_synced_stats'),
  'SELECT 1', 'ALTER TABLE users ADD COLUMN publish_synced_stats TINYINT(1) NOT NULL DEFAULT 0');
PREPARE stmt FROM @add_visibility;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
