-- Migration 112: cloud-identity support for operational FK tables.
--
-- Allows anchor-less (Supabase-UUID) sessions to own operational records
-- WITHOUT a local users row. Each affected table gains a nullable
-- `supabase_user_id` column; the legacy `user_id` / `owner_id` reference is
-- relaxed to NULLable so a cloud-only identity stores NULL there and the
-- Supabase UUID in `supabase_user_id`. Existing rows are preserved verbatim
-- (their user_id/owner_id values are copied unchanged; supabase_user_id = NULL).
--
-- Foreign keys are PRESERVED (user_id/owner_id still reference users(id) with
-- their original ON DELETE action). A NULL child value satisfies the FK.
-- Indexes are recreated. The migration runner owns the transaction and the
-- PRAGMA foreign_keys handling; this file is DDL/DML only.
--
-- Rollback: reverse rebuilds restore NOT NULL and drop supabase_user_id, without
-- deleting any operational record.

-- ── audit_logs: user_id already nullable; just add the cloud reference ───────
ALTER TABLE audit_logs ADD COLUMN supabase_user_id TEXT;
CREATE INDEX IF NOT EXISTS idx_audit_sbuser ON audit_logs(supabase_user_id);

-- ── notifications ───────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS notifications_new (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL DEFAULT 'default',
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  supabase_user_id TEXT,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  message TEXT,
  entity_type TEXT,
  entity_id TEXT,
  is_read INTEGER DEFAULT 0,
  read_at DATETIME,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO notifications_new
  (id, company_id, user_id, supabase_user_id, type, title, message, entity_type, entity_id, is_read, read_at, created_at)
SELECT id, company_id, user_id, NULL, type, title, message, entity_type, entity_id, is_read, read_at, created_at
FROM notifications;
DROP TABLE notifications;
ALTER TABLE notifications_new RENAME TO notifications;
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id);
CREATE INDEX IF NOT EXISTS idx_notifications_unread ON notifications(user_id, is_read);
CREATE INDEX IF NOT EXISTS idx_notifications_sbuser ON notifications(supabase_user_id, is_read);

-- ── collection_assignments ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS collection_assignments_new (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL DEFAULT 'default',
  contact_id TEXT NOT NULL,
  bill_id TEXT,
  owner_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  supabase_owner_id TEXT,
  priority TEXT NOT NULL DEFAULT 'NORMAL' CHECK (priority IN ('LOW', 'NORMAL', 'HIGH', 'CRITICAL')),
  status TEXT NOT NULL DEFAULT 'NEW' CHECK (status IN ('NEW', 'CONTACT_PENDING', 'CONTACTED', 'PROMISED', 'PARTIALLY_COLLECTED', 'DISPUTED', 'ESCALATED', 'COLLECTED', 'CLOSED')),
  last_contact_date TEXT,
  next_followup_date TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (contact_id) REFERENCES contacts(id) ON DELETE CASCADE,
  FOREIGN KEY (bill_id) REFERENCES bills(id) ON DELETE SET NULL
);
INSERT INTO collection_assignments_new
  (id, company_id, contact_id, bill_id, owner_id, supabase_owner_id, priority, status, last_contact_date, next_followup_date, created_at, updated_at)
SELECT id, company_id, contact_id, bill_id, owner_id, NULL, priority, status, last_contact_date, next_followup_date, created_at, updated_at
FROM collection_assignments;
DROP TABLE collection_assignments;
ALTER TABLE collection_assignments_new RENAME TO collection_assignments;
CREATE INDEX IF NOT EXISTS idx_coll_assign_contact ON collection_assignments(contact_id, company_id);
CREATE INDEX IF NOT EXISTS idx_coll_assign_owner ON collection_assignments(owner_id, company_id);
CREATE INDEX IF NOT EXISTS idx_coll_assign_status ON collection_assignments(status, company_id);
CREATE INDEX IF NOT EXISTS idx_coll_assign_bill ON collection_assignments(bill_id, company_id);
CREATE INDEX IF NOT EXISTS idx_coll_assign_sbowner ON collection_assignments(supabase_owner_id, company_id);

-- ── collection_activities ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS collection_activities_new (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL DEFAULT 'default',
  contact_id TEXT NOT NULL,
  bill_id TEXT,
  assignment_id TEXT,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  supabase_user_id TEXT,
  activity_type TEXT NOT NULL CHECK (activity_type IN ('PHONE_CALL', 'WHATSAPP', 'EMAIL', 'MEETING', 'REMINDER', 'PROMISE', 'ESCALATION', 'NOTE')),
  activity_date TEXT NOT NULL,
  result TEXT,
  next_action TEXT,
  next_action_date TEXT,
  notes TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (contact_id) REFERENCES contacts(id) ON DELETE CASCADE,
  FOREIGN KEY (bill_id) REFERENCES bills(id) ON DELETE SET NULL,
  FOREIGN KEY (assignment_id) REFERENCES collection_assignments(id) ON DELETE SET NULL
);
INSERT INTO collection_activities_new
  (id, company_id, contact_id, bill_id, assignment_id, user_id, supabase_user_id, activity_type, activity_date, result, next_action, next_action_date, notes, created_at)
SELECT id, company_id, contact_id, bill_id, assignment_id, user_id, NULL, activity_type, activity_date, result, next_action, next_action_date, notes, created_at
FROM collection_activities;
DROP TABLE collection_activities;
ALTER TABLE collection_activities_new RENAME TO collection_activities;
CREATE INDEX IF NOT EXISTS idx_coll_act_contact ON collection_activities(contact_id, company_id);
CREATE INDEX IF NOT EXISTS idx_coll_act_date ON collection_activities(activity_date, company_id);
CREATE INDEX IF NOT EXISTS idx_coll_act_sbuser ON collection_activities(supabase_user_id, company_id);

-- ── customer_disputes ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS customer_disputes_new (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL DEFAULT 'default',
  contact_id TEXT NOT NULL,
  bill_id TEXT,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  supabase_user_id TEXT,
  reason TEXT NOT NULL,
  disputed_amount REAL NOT NULL,
  customer_message TEXT,
  internal_notes TEXT,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'IN_REVIEW', 'RESOLVED', 'REJECTED', 'CLOSED')),
  owner_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  supabase_owner_id TEXT,
  resolution_reason TEXT,
  resolution_date TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (contact_id) REFERENCES contacts(id) ON DELETE CASCADE,
  FOREIGN KEY (bill_id) REFERENCES bills(id) ON DELETE SET NULL
);
INSERT INTO customer_disputes_new
  (id, company_id, contact_id, bill_id, user_id, supabase_user_id, reason, disputed_amount, customer_message, internal_notes, status, owner_id, supabase_owner_id, resolution_reason, resolution_date, created_at, updated_at)
SELECT id, company_id, contact_id, bill_id, user_id, NULL, reason, disputed_amount, customer_message, internal_notes, status, owner_id, NULL, resolution_reason, resolution_date, created_at, updated_at
FROM customer_disputes;
DROP TABLE customer_disputes;
ALTER TABLE customer_disputes_new RENAME TO customer_disputes;
CREATE INDEX IF NOT EXISTS idx_disputes_contact ON customer_disputes(contact_id, company_id);
CREATE INDEX IF NOT EXISTS idx_disputes_status ON customer_disputes(status, company_id);
CREATE INDEX IF NOT EXISTS idx_disputes_company ON customer_disputes(company_id);
CREATE INDEX IF NOT EXISTS idx_disputes_bill ON customer_disputes(bill_id, company_id);
CREATE INDEX IF NOT EXISTS idx_disputes_sbuser ON customer_disputes(supabase_user_id, company_id);