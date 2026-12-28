-- Réglages complémentaires. Les données existantes de users restent en place.
CREATE TABLE IF NOT EXISTS account_settings (
  user_id CHAR(36) NOT NULL PRIMARY KEY,
  profile_slug VARCHAR(120) NULL,
  auth_version INT UNSIGNED NOT NULL DEFAULT 0,
  avatar BLOB NULL,
  avatar_version CHAR(36) NULL,
  avatar_public TINYINT(1) NOT NULL DEFAULT 0,
  shoe_initial_m INT UNSIGNED NOT NULL DEFAULT 0,
  CONSTRAINT account_settings_owner_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
