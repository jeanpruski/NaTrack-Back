-- Colonnes de présentation. Aucun compte ou historique n'est supprimé.
-- La sélection de l'équipe est faite ensuite par npm run team -- --apply.
SET @add_active = IF(EXISTS(
  SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'users' AND COLUMN_NAME = 'tracker_active'),
  'SELECT 1', 'ALTER TABLE users ADD COLUMN tracker_active TINYINT(1) NOT NULL DEFAULT 1');
PREPARE stmt FROM @add_active;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @add_preference = IF(EXISTS(
  SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'users' AND COLUMN_NAME = 'preferred_sport'),
  'SELECT 1', 'ALTER TABLE users ADD COLUMN preferred_sport VARCHAR(8) NULL');
PREPARE stmt FROM @add_preference;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
