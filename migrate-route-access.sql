-- Un accord concerne une seule direction et une seule liaison Strava.
-- Aucun GPS ni jeton dans cette table. Aucun accord implicite.
CREATE TABLE IF NOT EXISTS route_access (
  id CHAR(36) NOT NULL PRIMARY KEY,
  owner_id CHAR(36) NOT NULL,
  viewer_id CHAR(36) NOT NULL,
  athlete_id BIGINT NOT NULL,
  requested_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  granted_at DATETIME NULL,
  UNIQUE KEY route_pair (owner_id, viewer_id),
  CONSTRAINT route_owner_fk FOREIGN KEY (owner_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT route_viewer_fk FOREIGN KEY (viewer_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
