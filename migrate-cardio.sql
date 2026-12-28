-- Aucun suivi par défaut. La révocation supprime les mesures et la suppression d'une séance les emporte.
CREATE TABLE IF NOT EXISTS cardio_tracking (
  user_id CHAR(36) NOT NULL PRIMARY KEY,
  athlete_id BIGINT NOT NULL,
  enabled_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT cardio_owner_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS session_cardio (
  session_id CHAR(36) NOT NULL PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  sport VARCHAR(12) NOT NULL,
  average_bpm DECIMAL(4,1) UNSIGNED NOT NULL,
  max_bpm SMALLINT UNSIGNED NULL,
  CONSTRAINT cardio_session_fk FOREIGN KEY (session_id) REFERENCES sessions (id) ON DELETE CASCADE,
  CONSTRAINT cardio_tracking_fk FOREIGN KEY (user_id) REFERENCES cardio_tracking (user_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
