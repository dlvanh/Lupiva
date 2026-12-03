-- 2026-12-03: AI Pipeline Performance Telemetry, PII-Free Field Edit Analytics, and Patient-Scoped Audit Logs.

ALTER TABLE audit_logs
  ADD COLUMN IF NOT EXISTS patient_profile_id uuid REFERENCES patient_profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS study_id text;

CREATE INDEX IF NOT EXISTS audit_logs_patient_created_idx
  ON audit_logs (patient_profile_id, created_at);

CREATE INDEX IF NOT EXISTS audit_logs_study_created_idx
  ON audit_logs (study_id, created_at);

CREATE TABLE IF NOT EXISTS ai_pipeline_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  submission_id uuid REFERENCES crf_submissions(id) ON DELETE CASCADE,
  patient_profile_id uuid REFERENCES patient_profiles(id) ON DELETE SET NULL,
  study_id text,
  pipeline_intake_id text UNIQUE,
  pipeline_case_id text,
  engine text NOT NULL DEFAULT 'gemini',
  model_name text,
  status text NOT NULL DEFAULT 'queued',
  document_count integer NOT NULL DEFAULT 0,
  ocr_duration_ms real,
  deid_duration_ms real,
  ai_extraction_duration_ms real,
  total_duration_ms real,
  deid_blocked_count integer NOT NULL DEFAULT 0,
  deid_held_count integer NOT NULL DEFAULT 0,
  extracted_field_count integer NOT NULL DEFAULT 0,
  auto_review_eligible_count integer NOT NULL DEFAULT 0,
  ocr_agreement_count integer NOT NULL DEFAULT 0,
  ocr_disagreement_count integer NOT NULL DEFAULT 0,
  reviewed_field_count integer NOT NULL DEFAULT 0,
  unchanged_field_count integer NOT NULL DEFAULT 0,
  edited_field_count integer NOT NULL DEFAULT 0,
  manual_entry_count integer NOT NULL DEFAULT 0,
  accuracy_rate real,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_pipeline_runs_submission_idx ON ai_pipeline_runs (submission_id);
CREATE INDEX IF NOT EXISTS ai_pipeline_runs_patient_idx ON ai_pipeline_runs (patient_profile_id);
CREATE INDEX IF NOT EXISTS ai_pipeline_runs_study_idx ON ai_pipeline_runs (study_id);
CREATE INDEX IF NOT EXISTS ai_pipeline_runs_case_idx ON ai_pipeline_runs (pipeline_case_id);
CREATE INDEX IF NOT EXISTS ai_pipeline_runs_created_idx ON ai_pipeline_runs (created_at);
CREATE INDEX IF NOT EXISTS ai_pipeline_runs_engine_idx ON ai_pipeline_runs (engine, model_name);

CREATE TABLE IF NOT EXISTS ai_field_edits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid REFERENCES ai_pipeline_runs(id) ON DELETE CASCADE,
  submission_id uuid NOT NULL REFERENCES crf_submissions(id) ON DELETE CASCADE,
  patient_profile_id uuid NOT NULL REFERENCES patient_profiles(id) ON DELETE CASCADE,
  study_id text,
  field_code text NOT NULL,
  field_section text NOT NULL,
  edit_source text NOT NULL,
  edit_kind text NOT NULL,
  ai_confidence real,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_field_edits_run_idx ON ai_field_edits (run_id);
CREATE INDEX IF NOT EXISTS ai_field_edits_submission_idx ON ai_field_edits (submission_id);
CREATE INDEX IF NOT EXISTS ai_field_edits_patient_idx ON ai_field_edits (patient_profile_id, created_at);
CREATE INDEX IF NOT EXISTS ai_field_edits_field_idx ON ai_field_edits (field_code, field_section);
