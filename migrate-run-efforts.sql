-- Les durées sur des distances précises restent distinctes du temps total de la séance.
SET @add_run_efforts = IF(EXISTS(
  SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'sessions' AND COLUMN_NAME = 'run_efforts'),
  'SELECT 1', 'ALTER TABLE sessions ADD COLUMN run_efforts VARCHAR(128) NULL');
PREPARE stmt FROM @add_run_efforts;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
