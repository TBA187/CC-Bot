CREATE TABLE IF NOT EXISTS cc_bot_state (
    state_key VARCHAR(64) NOT NULL,
    state_json JSON NOT NULL,
    updated_at_ms BIGINT UNSIGNED NOT NULL,
    PRIMARY KEY (state_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
