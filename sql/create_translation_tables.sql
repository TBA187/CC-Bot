-- Stores channel auto-translation rules, learned runtime state, provider usage and cached translations.
CREATE TABLE IF NOT EXISTS `cc_translation_rules` (
  `rule_key` varchar(128) NOT NULL,
  `target_type` varchar(16) NOT NULL,
  `target_id` bigint NOT NULL,
  `target_language` varchar(16) NOT NULL,
  `counterpart_language` varchar(16) NOT NULL,
  `bidirectional` tinyint(1) NOT NULL DEFAULT 1,
  `paused` tinyint(1) NOT NULL DEFAULT 0,
  `rule_json` json NOT NULL,
  `updated_at` datetime(6) NOT NULL DEFAULT current_timestamp(6) ON UPDATE current_timestamp(6),
  PRIMARY KEY (`rule_key`),
  KEY `idx_translation_rules_target` (`target_type`,`target_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `cc_translation_state` (
  `state_key` varchar(160) NOT NULL,
  `channel_id` bigint DEFAULT NULL,
  `state_value` json NOT NULL,
  `updated_at` datetime(6) NOT NULL DEFAULT current_timestamp(6) ON UPDATE current_timestamp(6),
  PRIMARY KEY (`state_key`),
  KEY `idx_translation_state_channel` (`channel_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `cc_translation_usage` (
  `usage_key` varchar(128) NOT NULL,
  `period_type` varchar(16) NOT NULL,
  `period_key` varchar(16) NOT NULL,
  `provider` varchar(32) NOT NULL,
  `requests_count` bigint unsigned NOT NULL DEFAULT 0,
  `chars_count` bigint unsigned NOT NULL DEFAULT 0,
  `cache_hits` bigint unsigned NOT NULL DEFAULT 0,
  `errors_count` bigint unsigned NOT NULL DEFAULT 0,
  `rate_limits_count` bigint unsigned NOT NULL DEFAULT 0,
  `cooldown_until` datetime(6) DEFAULT NULL,
  `last_error` varchar(255) DEFAULT NULL,
  `updated_at` datetime(6) NOT NULL DEFAULT current_timestamp(6) ON UPDATE current_timestamp(6),
  PRIMARY KEY (`usage_key`),
  KEY `idx_translation_usage_period` (`period_type`,`period_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `cc_translation_cache` (
  `cache_key` char(64) NOT NULL,
  `source_lang` varchar(16) NOT NULL,
  `target_lang` varchar(16) NOT NULL,
  `detected_source_lang` varchar(16) DEFAULT NULL,
  `provider` varchar(32) NOT NULL,
  `source_text` text NOT NULL,
  `translated_text` text NOT NULL,
  `hits` bigint unsigned NOT NULL DEFAULT 1,
  `last_used_at` datetime(6) NOT NULL,
  `created_at` datetime(6) NOT NULL,
  PRIMARY KEY (`cache_key`),
  KEY `idx_translation_cache_used` (`last_used_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
