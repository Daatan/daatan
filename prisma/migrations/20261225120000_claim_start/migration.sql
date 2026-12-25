-- First day of the time period the claim text states (daatan#2695). The time correction counts
-- no time before it. Null = the text states no beginning, and the number is computed as before.
ALTER TABLE "predictions" ADD COLUMN "claim_start" TIMESTAMP(3);
