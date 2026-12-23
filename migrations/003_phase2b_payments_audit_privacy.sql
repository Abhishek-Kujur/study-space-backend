-- =============================================================
-- Migration 003: Phase 2B — Payments, Audit Logs & Privacy
-- Fixes: S5 (payments + pending holds), PR3 (audit_logs), PR1/PR2
-- =============================================================

CREATE TABLE IF NOT EXISTS `audit_logs` (
  `id`          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `actor_id`    INT UNSIGNED    NOT NULL,
  `action`      VARCHAR(100)    NOT NULL,
  `target_type` VARCHAR(50)     NOT NULL,
  `target_id`   VARCHAR(100)    NOT NULL,
  `metadata`    JSON            NULL,
  `created_at`  TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_audit_actor_created` (`actor_id`, `created_at`),
  KEY `idx_audit_target` (`target_type`, `target_id`),
  CONSTRAINT `fk_audit_actor` FOREIGN KEY (`actor_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `payments` (
  `id`                  INT UNSIGNED   NOT NULL AUTO_INCREMENT,
  `subscription_id`     INT UNSIGNED   NOT NULL,
  `user_id`             INT UNSIGNED   NOT NULL,
  `provider`            ENUM('razorpay', 'pay_at_desk', 'wallet') NOT NULL,
  `provider_order_id`   VARCHAR(100)   NULL,
  `provider_payment_id` VARCHAR(100)   NULL,
  `amount`              DECIMAL(10, 2) NOT NULL,
  `currency`            CHAR(3)        NOT NULL DEFAULT 'INR',
  `status`              ENUM('created', 'captured', 'failed', 'expired') NOT NULL DEFAULT 'created',
  `confirmed_by`        INT UNSIGNED   NULL,
  `created_at`          TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`          TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_payments_order` (`provider_order_id`),
  KEY `idx_payments_sub` (`subscription_id`),
  KEY `idx_payments_user` (`user_id`),
  CONSTRAINT `fk_payments_sub` FOREIGN KEY (`subscription_id`) REFERENCES `subscriptions`(`id`) ON DELETE RESTRICT,
  CONSTRAINT `fk_payments_user` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
