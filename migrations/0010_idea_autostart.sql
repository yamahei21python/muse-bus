-- Phase C2: distinguish automatic claims for completion/failure reporting.
-- Additive only; existing ideas default to manual.
ALTER TABLE ideas ADD COLUMN claimed_via TEXT NOT NULL DEFAULT 'manual' CHECK (claimed_via IN ('manual', 'auto'));
