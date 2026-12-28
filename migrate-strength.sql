-- Sur la base NaTrack existante, après migrate-walk.sql.
-- Conserver l'ordre des valeurs, le défaut et la collation de l'ENUM.
SELECT DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLLATION_NAME, CHARACTER_MAXIMUM_LENGTH
INTO @kind, @sports, @nullable, @def, @collation, @size
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sessions' AND COLUMN_NAME = 'type';

SET @next_type = CASE
  WHEN @kind = 'enum' AND LOCATE('''strength''', @sports) = 0
    THEN CONCAT(LEFT(@sports, CHAR_LENGTH(@sports) - 1), ',''strength'')')
  WHEN @kind IN ('varchar','char') AND @size < 8 THEN CONCAT(@kind, '(8)')
  ELSE NULL END;
SET @modify_type = IF(@next_type IS NULL, 'SELECT 1',
  CONCAT('ALTER TABLE sessions MODIFY COLUMN type ', @next_type,
         ' COLLATE ', @collation, IF(@nullable = 'YES', ' NULL', ' NOT NULL'),
         CASE WHEN @def IS NULL OR @def = 'NULL' THEN ''
              WHEN LEFT(@def, 1) = '''' THEN CONCAT(' DEFAULT ', @def)
              ELSE CONCAT(' DEFAULT ', QUOTE(@def)) END));
PREPARE stmt FROM @modify_type;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SHOW COLUMNS FROM sessions WHERE Field IN ('type', 'distance', 'duration_s');
