-- Une activité en attente ne compte pas dans les totaux.
-- Après refus, seule la référence est conservée pour éviter les relances.
CREATE TABLE IF NOT EXISTS import_reviews (
  id CHAR(36) NOT NULL PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  external_id BIGINT NOT NULL,
  athlete_id BIGINT NULL,
  payload TEXT NULL,
  team_csv TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY review_activity (user_id, external_id),
  CONSTRAINT import_review_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
