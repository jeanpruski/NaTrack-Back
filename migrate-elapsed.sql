-- Durée pauses comprises, distincte de la durée utilisée pour les allures.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS elapsed_s INT UNSIGNED NULL, ALGORITHM=INSTANT;
